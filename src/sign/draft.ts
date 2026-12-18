import { clone, create, isMessage, toBinary, type Message } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import {
  CoinTXNSchema,
  WalletPolicySchema,
  WalletRegistrationSchema,
  WalletWitnessSchema,
  type BaseTXN,
  type WalletHash,
  type WalletPolicy
} from '../../proto/generated/txn_pb.js';
import { deserializeTransaction, getSchemaForTypeName, serializeTransaction, type SerializedTransaction } from '../adapter/serialization.js';
import { decodeFalconPublicKey, selectedWalletHash } from '../adapter/signing-account.js';
import { deriveFalconAddress, falconVariantFromKey, WALLET_HASH } from '../shared/crypto/falcon-address.js';
import {
  isCanonicalPqcPublicKey,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  pqcAlgorithmName,
  pqcSignatureSize,
  type SupportedKeyAlgorithm,
  verifyPqcSignature
} from '../shared/crypto/pqc-algorithms.js';
import { deriveMerkleWalletAddress, verifyWalletMerkleProof } from '../shared/crypto/wallet-merkle.js';
import { bytesEqual, bytesToHex, hexToBytes } from '../shared/utils/byte-utils.js';
import { selectMultisigWitnessSlots, singletonPolicyClasses } from '../wallet-registration/class-policy.js';
import { derivePolicyAddress, policyAuthorization } from '../wallet-registration/policy.js';

import type { TransactionContext } from './context.js';
import {
  countersignTransaction,
  finalizeTransactionHash,
  getTransactionSigningBytes,
  governanceCoinAuthority,
  resolveSignerAlgorithm,
  singleProof
} from './finalize.js';
import { assertAuthenticationBudget } from './resources.js';
import type { KalvoraSigner } from './signer.js';

type Transaction = Message & { base?: BaseTXN };
export interface DraftPolicy { policy: WalletPolicy; walletHash: WalletHash }
export interface DraftProofTarget {
  /** Required for Coin, absent for an ordinary owner. */
  inputSlot?: number;
  /** Permanent descriptor slot for a policy member; absent for single-key authorizers. */
  memberSlot?: number;
}
/** A JSON-safe response. The address is the policy or single-key authorizer, not a relay identity. */
export interface DetachedTransactionProof extends DraftProofTarget {
  authorizerAddress: string;
  publicKey: string;
  walletHash: WalletHash;
  /** KeyAlgorithm (1..9) used by this proof. */
  algorithm?: SupportedKeyAlgorithm;
  /** Hexadecimal detached PQC proof over the entire canonical transaction. */
  signature: string;
}
export interface SigningDraftSnapshot {
  version: 1;
  transaction: SerializedTransaction;
  policies: { policy: SerializedTransaction; walletHash: WalletHash }[];
  proofs: DetachedTransactionProof[];
}
export interface SigningDraft<T extends Transaction = Transaction> {
  /** Returns an independent copy for display before prompting the signer. */
  transaction(): T;
  signingBytes(): Uint8Array;
  sign(target: DraftProofTarget, signer: KalvoraSigner): Promise<DetachedTransactionProof>;
  attach(proof: DetachedTransactionProof): void;
  export(): SigningDraftSnapshot;
  finalize(): T;
  finalizeSponsored(sponsor: KalvoraSigner, nonce: bigint): Promise<T>;
}

function readEnvelope(envelope: SerializedTransaction): Message {
  const message = deserializeTransaction(envelope);
  const canonical = serializeTransaction(message);
  if (envelope.type !== canonical.type || envelope.data !== canonical.data) throw new Error('Noncanonical draft protobuf envelope');
  return message;
}

/** Freeze the prepared transaction and its registered descriptors before requesting proofs. */
export function createSigningDraft<T extends Transaction>(transaction: T, options: {
  context: TransactionContext; policies?: readonly DraftPolicy[];
}): SigningDraft<T> {
  const schema = getSchemaForTypeName(transaction.$typeName);
  if (!schema || !options.context) throw new Error('A concrete transaction and trusted context are required');
  const context = { ...options.context, chainId: typeof options.context.chainId === 'string' ? options.context.chainId : options.context.chainId.slice() };
  const prepared = clone(schema, transaction) as T;
  const copyPrepared = () => clone(schema, prepared) as T;
  const base = prepared.base;
  if (!base?.publicKey || prepared.$typeName === 'kal_txn.ValidatorRegistration') throw new Error('Unsupported draft authorization');
  const signingBytes = () => getTransactionSigningBytes(prepared, context);
  if (!bytesEqual(toBinary(schema, prepared), signingBytes())) throw new Error('A draft must start with the unsigned transaction without proofs or sponsor');
  assertAuthenticationBudget(prepared);
  const coin = isMessage(prepared, CoinTXNSchema) ? prepared : undefined;
  if (coin) governanceCoinAuthority(coin);
  const keys = coin?.auth?.publicKey ?? [base.publicKey];
  if (!keys.some(key => key.walletAddress) || keys.some(key => !key.walletAddress && !key.governanceAuth)) {
    throw new Error('A draft requires registered wallet authorizers');
  }
  if (coin && !base.publicKey.walletAddress && !base.publicKey.governanceAuth) throw new Error('Missing Coin owner address');
  const policies = new Map<string, DraftPolicy>();
  const registration = isMessage(prepared, WalletRegistrationSchema) ? prepared : undefined;
  function addPolicy({ policy, walletHash }: DraftPolicy) {
    const address = derivePolicyAddress(policy, walletHash);
    if (!keys.some(key => key.walletAddress && bytesEqual(key.walletAddress, address))) throw new Error('Policy does not match a draft authorizer');
    policies.set(bs58.encode(address), { policy: clone(WalletPolicySchema, policy), walletHash });
  }
  for (const policy of options.policies ?? []) addPolicy(policy);
  if (registration) {
    if (registration.identity.case === 'policy') addPolicy({ policy: registration.identity.value, walletHash: registration.walletHash });
    else if (registration.identity.case === 'multiPqc') {
      const { merkleRoot, initialKey, leafSalt, leafIndex, merkleProof } = registration.identity.value;
      if (!base.publicKey.walletAddress || !initialKey || !isSupportedKeyAlgorithm(initialKey.algorithm) ||
          base.signatureAlgorithm !== initialKey.algorithm ||
          !verifyWalletMerkleProof({
            algorithm: initialKey.algorithm,
            rawPublicKey: initialKey.rawPublicKey,
            leafSalt,
            leafIndex,
            merkleProof,
            expectedRoot: merkleRoot
          }) ||
          !bytesEqual(deriveMerkleWalletAddress(merkleRoot, registration.walletHash), base.publicKey.walletAddress)) {
        throw new Error('Invalid registration identity');
      }
    } else throw new Error('Missing registration identity');
  }
  const proofs: DetachedTransactionProof[] = [];
  const extended = base.expiresAt !== undefined;
  // A collected singleton-class witness cannot be removed from this draft at assembly.
  // Other Coin inputs can still independently authorize an extended deadline.
  function assertExpiryPossible(next?: DraftProofTarget) {
    if (!extended) return;
    for (const [index, key] of keys.entries()) {
      const descriptor = key.walletAddress && policies.get(bs58.encode(key.walletAddress))?.policy;
      if (!descriptor) continue;
      const rules = { classIds: descriptor.members.map(m => m.classId), patterns: descriptor.patterns.map(p => p.thresholds) };
      const singleton = singletonPolicyClasses(rules);
      const input = coin ? index : undefined;
      const required = next ? [...proofs, next] : proofs;
      if (required.some(p => {
        const classId = p.memberSlot === undefined ? undefined : rules.classIds[p.memberSlot];
        return p.inputSlot === input && classId !== undefined && singleton.has(classId);
      })) continue;
      if (selectMultisigWitnessSlots(rules, [...rules.classIds.keys()], true)) return;
    }
    throw new Error('Explicit expiry requires a qualifying multisig authorizer');
  }
  assertExpiryPossible();
  function resolve({ inputSlot, memberSlot }: DraftProofTarget) {
    if (coin ? !Number.isInteger(inputSlot) : inputSlot !== undefined) throw new Error('Invalid Coin input slot');
    const key = keys[inputSlot ?? 0];
    if (!key?.walletAddress) throw new Error('Expected a registered wallet at the selected input slot');
    const authorizerAddress = bs58.encode(key.walletAddress);
    const descriptor = policies.get(authorizerAddress);
    if (descriptor ? !Number.isInteger(memberSlot) : memberSlot !== undefined) throw new Error('Invalid policy member slot');
    const address = descriptor && memberSlot !== undefined ? descriptor.policy.members[memberSlot]?.walletAddress : key.walletAddress;
    if (!address) throw new Error('Unknown policy member slot');
    const slotAlgorithm = coin ? coin.auth?.signatureAlgorithm[inputSlot ?? 0] : base?.signatureAlgorithm;
    return { address, authorizerAddress, descriptor, slotAlgorithm };
  }
  function assemble(): T {
    const result = copyPrepared();
    const resultCoin = isMessage(result, CoinTXNSchema) ? result : undefined;
    const auth = resultCoin?.auth;
    if (!result.base?.publicKey) throw new Error('Missing draft owner');
    const owners = auth?.publicKey ?? [result.base.publicKey];
    let multisig = false;
    for (const [i, owner] of owners.entries()) {
      const selected = proofs.filter(proof => proof.inputSlot === (auth ? i : undefined));
      let signature: Uint8Array | undefined;
      if (owner.walletAddress) {
        const policy = policies.get(bs58.encode(owner.walletAddress))?.policy;
        if (policy) {
          const witnesses = selected.map(p => {
            if (p.memberSlot === undefined) throw new Error('Missing policy member slot');
            return create(WalletWitnessSchema, { slot: p.memberSlot, signature: hexToBytes(p.signature) });
          }).sort((a, b) => a.slot - b.slot);
          const authorization = policyAuthorization(policy, witnesses.map(w => w.slot));
          if (!authorization) throw new Error('Selected witnesses do not satisfy a policy pattern');
          multisig ||= authorization === 'multisig';
          owner.witnesses = witnesses;
        } else {
          if (!selected[0]) throw new Error('Missing registered wallet proof');
          signature = hexToBytes(selected[0].signature);
        }
      }
      if (auth) auth.signature.push(signature ?? new Uint8Array());
      else if (signature) result.base.signature = signature;
    }
    if (extended && !multisig) throw new Error('Explicit expiry requires a qualifying multisig authorizer');
    assertAuthenticationBudget(result);
    return result;
  }
  return {
    transaction: copyPrepared,
    signingBytes,
    async sign(target, signer) {
      const { memberSlot, inputSlot } = target;
      const { authorizerAddress, address, descriptor, slotAlgorithm } = resolve(target);
      assertExpiryPossible(target);
      const algorithm = resolveSignerAlgorithm(signer);
      if (!descriptor && slotAlgorithm !== undefined && slotAlgorithm !== KEY_ALGORITHM.UNSPECIFIED && slotAlgorithm !== algorithm) {
        throw new Error('Signer KeyAlgorithm does not match draft transaction slot');
      }
      const raw = signer.rawPublicKey?.slice()
        ?? (signer.publicKey.length >= 2400 ? decodeFalconPublicKey(signer.publicKey) : bs58.decode(signer.publicKey));
      if (!isCanonicalPqcPublicKey(algorithm, raw)) {
        throw new Error(`Signer public key is not canonical for ${pqcAlgorithmName(algorithm)}`);
      }
      const walletHash = signer.walletHash
        ?? (signer.algorithm === undefined ? selectedWalletHash(raw, bs58.encode(address)) : WALLET_HASH.BLAKE3_256);
      const signature = await singleProof(signer, address, signingBytes(), base.chainId, true);
      return {
        authorizerAddress,
        publicKey: bs58.encode(raw),
        walletHash,
        algorithm,
        signature: bytesToHex(signature),
        ...(memberSlot !== undefined && { memberSlot }),
        ...(inputSlot !== undefined && { inputSlot })
      };
    },
    attach({ authorizerAddress: claimedAddress, publicKey, walletHash, algorithm: claimedAlgo, signature, memberSlot, inputSlot }) {
      if (proofs.length >= 64) throw new Error('Too many detached proofs');
      const proof: DetachedTransactionProof = {
        authorizerAddress: claimedAddress,
        publicKey,
        walletHash,
        ...(claimedAlgo !== undefined && { algorithm: claimedAlgo }),
        signature,
        ...(memberSlot !== undefined && { memberSlot }),
        ...(inputSlot !== undefined && { inputSlot })
      };
      const { authorizerAddress, address, descriptor, slotAlgorithm } = resolve(proof);
      assertExpiryPossible(proof);
      if (proof.authorizerAddress !== authorizerAddress) throw new Error('Detached proof has the wrong authorizer address');
      if (proofs.some(p => p.memberSlot === proof.memberSlot && p.inputSlot === proof.inputSlot)) throw new Error('Duplicate detached proof slot');

      if (claimedAlgo !== undefined && !isSupportedKeyAlgorithm(claimedAlgo)) {
        throw new Error(`Unsupported detached proof KeyAlgorithm: ${String(claimedAlgo)}`);
      }
      if (!descriptor && slotAlgorithm !== undefined && slotAlgorithm !== KEY_ALGORITHM.UNSPECIFIED &&
          claimedAlgo !== undefined && claimedAlgo !== slotAlgorithm) {
        throw new Error('Detached proof KeyAlgorithm does not match draft transaction slot');
      }

      const resolvedAlgo: SupportedKeyAlgorithm | undefined = claimedAlgo ?? (
        !descriptor && slotAlgorithm !== undefined && slotAlgorithm !== KEY_ALGORITHM.UNSPECIFIED
          ? (slotAlgorithm as SupportedKeyAlgorithm)
          : undefined
      );

      let raw: Uint8Array;
      let verifyAlgo: SupportedKeyAlgorithm;
      if (resolvedAlgo === undefined) {
        raw = decodeFalconPublicKey(proof.publicKey);
        verifyAlgo = falconVariantFromKey(raw) as SupportedKeyAlgorithm;
        if (!bytesEqual(deriveFalconAddress(raw, proof.walletHash), address)) {
          throw new Error('Detached key does not match its member or owner address');
        }
      } else {
        verifyAlgo = resolvedAlgo;
        raw = bs58.decode(proof.publicKey);
        if (!isCanonicalPqcPublicKey(verifyAlgo, raw)) {
          throw new Error(`Detached public key is not canonical for ${pqcAlgorithmName(verifyAlgo)}`);
        }
        if (descriptor) {
          if (!bytesEqual(deriveFalconAddress(raw, proof.walletHash), address)) {
            throw new Error('Detached key does not match its member or owner address');
          }
        } else if (registration?.identity.case === 'multiPqc') {
          const initialKey = registration.identity.value.initialKey;
          if (!initialKey || verifyAlgo !== initialKey.algorithm || !bytesEqual(raw, initialKey.rawPublicKey)) {
            throw new Error('Detached key does not match multiPqc registration initialKey');
          }
        } else if (claimedAlgo === undefined && (verifyAlgo === KEY_ALGORITHM.FN_DSA_512 || verifyAlgo === KEY_ALGORITHM.FN_DSA_1024)) {
          if (!bytesEqual(deriveFalconAddress(raw, proof.walletHash), address)) {
            throw new Error('Detached key does not match its member or owner address');
          }
        }
      }

      if (proof.memberSlot !== undefined && proofs.some(p => p.inputSlot === proof.inputSlot && p.publicKey === proof.publicKey)) {
        throw new Error('Policy members must control distinct Falcon keys');
      }

      const expectedHexLength = pqcSignatureSize(verifyAlgo) * 2;
      if (typeof proof.signature !== 'string' || proof.signature.length !== expectedHexLength ||
          !/^[0-9a-f]+$/iu.test(proof.signature) ||
          !verifyPqcSignature(verifyAlgo, raw, signingBytes(), hexToBytes(proof.signature))) {
        throw new Error(verifyAlgo === KEY_ALGORITHM.FN_DSA_512 || verifyAlgo === KEY_ALGORITHM.FN_DSA_1024
          ? 'Invalid detached Falcon signature'
          : `Invalid detached ${pqcAlgorithmName(verifyAlgo)} signature`);
      }
      proofs.push(proof);
    },
    export: () => ({
      version: 1,
      transaction: serializeTransaction(prepared),
      policies: [...policies.values()].map(p => ({ policy: serializeTransaction(p.policy), walletHash: p.walletHash })),
      proofs: proofs.map(p => ({ ...p }))
    }),
    finalize: () => finalizeTransactionHash(assemble(), context),
    finalizeSponsored: (sponsor, nonce) => countersignTransaction(assemble(), sponsor, nonce, context)
  };
}

/** Load with an independently pinned context and verify every saved proof before exposing the draft. */
export function importSigningDraft<T extends Transaction = Transaction>(snapshot: SigningDraftSnapshot, options: { context: TransactionContext }): SigningDraft<T> {
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.policies) || snapshot.policies.length > 64 ||
      !Array.isArray(snapshot.proofs) || snapshot.proofs.length > 64) throw new Error('Invalid signing draft snapshot');
  const policies = snapshot.policies.map(({ policy, walletHash }) => {
    const descriptor = readEnvelope(policy);
    if (!isMessage(descriptor, WalletPolicySchema)) throw new Error('Expected a wallet policy descriptor');
    return { policy: descriptor, walletHash };
  });
  const draft = createSigningDraft(readEnvelope(snapshot.transaction) as T, { ...options, policies });
  for (const proof of snapshot.proofs) draft.attach(proof);
  return draft;
}
