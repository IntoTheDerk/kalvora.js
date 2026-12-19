import { clone, create, isMessage, toBinary, type Message } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import {
  CoinTXNSchema,
  MultisigPolicySchema,
  MultisigSignatureSchema,
  MultisigWalletRegistrationSchema,
  UpdateMultisigTXNSchema,
  WalletRegistrationSchema,
  type BaseTXN,
  type MultisigPolicy,
  type WalletHash
} from '../../proto/generated/txn_pb.js';
import { deserializeTransaction, getSchemaForTypeName, serializeTransaction, type SerializedTransaction } from '../adapter/serialization.js';
import { decodePqcPublicKey } from '../adapter/signing-account.js';
import {
  deriveMultisigAddressV2,
  encodeCanonicalMultisigPolicy,
  evaluateMultisigPolicy,
  policyAllowsMultisigExpiry,
  sortMultisigSignatures,
  type MultisigPolicyInput
} from '../shared/crypto/multisig-policy.js';
import {
  isCanonicalPqcPublicKey,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  pqcAlgorithmName,
  pqcSignatureSize,
  type SupportedKeyAlgorithm,
  verifyPqcSignature
} from '../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress, isWalletAddressBytes, WALLET_HASH } from '../shared/crypto/wallet-address.js';
import {
  deriveMerkleWalletAddress,
  deriveSingleKeyMerkleAddress,
  verifyWalletMerkleProof
} from '../shared/crypto/wallet-merkle.js';
import { bytesEqual, bytesToHex, hexToBytes } from '../shared/utils/byte-utils.js';
import { fromProtoMultisigPolicy, toProtoMultisigPolicy } from '../wallet-registration/multisig.js';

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

export interface DraftPolicy {
  policy: MultisigPolicyInput | MultisigPolicy;
  walletAddress?: string | Uint8Array;
  salt?: Uint8Array;
  walletHash?: WalletHash;
}

export interface DraftProofTarget {
  /** Required for CoinTXN, absent for an ordinary owner. */
  inputSlot?: number;
  /** Optional Base58 registered 0x04 member wallet address for a 0x05 multisig draft. */
  memberAddress?: string;
}

/** A JSON-safe response. `authorizerAddress` is the multisig or single-key authorizer; `signerAddress` is the 0x04 signer. */
export interface DetachedTransactionProof {
  inputSlot?: number;
  authorizerAddress: string;
  signerAddress?: string;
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
  policies: { walletAddress: string; policy: SerializedTransaction }[];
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

function toPolicyInput(policy: MultisigPolicyInput | MultisigPolicy): MultisigPolicyInput {
  if ('$typeName' in policy) return fromProtoMultisigPolicy(policy);
  encodeCanonicalMultisigPolicy(policy);
  return policy;
}

function hasMemberAddress(policy: MultisigPolicyInput, address: Uint8Array): boolean {
  return policy.tiers.some(tier => tier.memberAddresses.some(member => bytesEqual(member, address)));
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

  const policies = new Map<string, MultisigPolicyInput>();
  const registration = isMessage(prepared, WalletRegistrationSchema) ? prepared : undefined;
  const multisigRegistration = isMessage(prepared, MultisigWalletRegistrationSchema) ? prepared : undefined;
  const updateMultisig = isMessage(prepared, UpdateMultisigTXNSchema) ? prepared : undefined;

  function resolvePolicyAddress(entry: DraftPolicy): Uint8Array {
    const input = toPolicyInput(entry.policy);
    if (entry.walletAddress !== undefined) {
      const addr = typeof entry.walletAddress === 'string'
        ? decodeWalletAddress(entry.walletAddress)
        : entry.walletAddress;
      if (!isWalletAddressBytes(addr)) throw new Error('Invalid draft policy walletAddress');
      if (entry.salt !== undefined && !bytesEqual(deriveMultisigAddressV2(input, entry.salt, entry.walletHash), addr)) {
        throw new Error('Multisig policy and salt do not derive the supplied walletAddress');
      }
      return addr;
    }
    if (entry.salt !== undefined) {
      return deriveMultisigAddressV2(input, entry.salt, entry.walletHash);
    }
    const walletKeys = keys.filter(key => key.walletAddress !== undefined);
    if (walletKeys.length === 1 && walletKeys[0]?.walletAddress) {
      return walletKeys[0].walletAddress;
    }
    throw new Error('DraftPolicy requires walletAddress (or salt) when multiple authorizers are present');
  }

  function addPolicy(entry: DraftPolicy) {
    const policy = toPolicyInput(entry.policy);
    const address = resolvePolicyAddress(entry);
    if (!keys.some(key => key.walletAddress && bytesEqual(key.walletAddress, address))) {
      throw new Error('Policy does not match a draft authorizer');
    }
    policies.set(bs58.encode(address), policy);
  }

  for (const policy of options.policies ?? []) addPolicy(policy);

  if (registration) {
    if (base.expiresAt) throw new Error('WalletRegistration (0x04 multiPqc) cannot carry base.expiresAt');
    if (registration.identity.case !== 'multiPqc') throw new Error('Missing registration multiPqc identity');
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
  } else if (multisigRegistration) {
    if (!multisigRegistration.policy || !base.publicKey.walletAddress) {
      throw new Error('Invalid MultisigWalletRegistration identity');
    }
    const policy = fromProtoMultisigPolicy(multisigRegistration.policy);
    if (!bytesEqual(
      deriveMultisigAddressV2(policy, multisigRegistration.salt, multisigRegistration.walletHash),
      base.publicKey.walletAddress
    )) {
      throw new Error('MultisigWalletRegistration address does not match policy and salt');
    }
    addPolicy({
      policy,
      walletAddress: base.publicKey.walletAddress,
      salt: multisigRegistration.salt,
      walletHash: multisigRegistration.walletHash
    });
  } else if (updateMultisig) {
    if (!updateMultisig.policy) throw new Error('UpdateMultisigTXN requires a replacement policy');
    fromProtoMultisigPolicy(updateMultisig.policy);
  }

  const proofs: DetachedTransactionProof[] = [];
  const extended = base.expiresAt !== undefined;

  function assertExpiryPossible() {
    if (!extended) return;
    for (const key of keys) {
      if (!key.walletAddress) continue;
      const descriptor = policies.get(bs58.encode(key.walletAddress));
      if (descriptor && policyAllowsMultisigExpiry(descriptor)) return;
    }
    throw new Error('Explicit expiry requires a qualifying >= 2-signer multisig authorizer');
  }
  assertExpiryPossible();

  function resolve(target: DraftProofTarget) {
    const { inputSlot, memberAddress } = target;
    if (coin ? !Number.isInteger(inputSlot) : inputSlot !== undefined) throw new Error('Invalid Coin input slot');
    const key = keys[inputSlot ?? 0];
    if (!key?.walletAddress) throw new Error('Expected a registered wallet at the selected input slot');
    const authorizerAddress = bs58.encode(key.walletAddress);
    const descriptor = policies.get(authorizerAddress);
    const signerAddress = descriptor ? memberAddress : undefined;
    if (descriptor && memberAddress !== undefined) {
      const memberBytes = decodeWalletAddress(memberAddress);
      if (!hasMemberAddress(descriptor, memberBytes)) {
        throw new Error('Signer is not a member of this multisig policy');
      }
    }
    const address = signerAddress ? decodeWalletAddress(signerAddress) : key.walletAddress;
    const slotAlgorithm = coin ? coin.auth?.signatureAlgorithm[inputSlot ?? 0] : base?.signatureAlgorithm;
    return { address, authorizerAddress, descriptor, slotAlgorithm };
  }

  function assemble(): T {
    const result = copyPrepared();
    const resultCoin = isMessage(result, CoinTXNSchema) ? result : undefined;
    const auth = resultCoin?.auth;
    if (!result.base?.publicKey) throw new Error('Missing draft owner');
    const owners = auth?.publicKey ?? [result.base.publicKey];
    let qualifiesExpiry = false;

    for (const [i, owner] of owners.entries()) {
      const selected = proofs.filter(proof => proof.inputSlot === (auth ? i : undefined));
      let signature: Uint8Array | undefined;
      if (owner.walletAddress) {
        const authorizerAddress = bs58.encode(owner.walletAddress);
        const policy = policies.get(authorizerAddress);
        if (policy) {
          const unsorted = selected.map(proof => {
            const addrStr = proof.signerAddress;
            if (!addrStr) throw new Error('Multisig detached proof requires signerAddress');
            const algo = proof.algorithm;
            if (!isSupportedKeyAlgorithm(algo)) throw new Error('Multisig detached proof requires KeyAlgorithm');
            return create(MultisigSignatureSchema, {
              walletAddress: decodeWalletAddress(addrStr),
              signatureAlgorithm: algo,
              signature: hexToBytes(proof.signature)
            });
          });
          const sorted = sortMultisigSignatures(unsorted);
          const evaluation = evaluateMultisigPolicy(policy, sorted.map(entry => entry.walletAddress));
          if (!evaluation.satisfied) {
            throw new Error('Selected multisig signatures do not satisfy any policy combination');
          }
          qualifiesExpiry ||= evaluation.qualifiesForExpiry;
          owner.multisigSignatures = sorted;
        } else {
          if (!selected[0]) throw new Error('Missing registered wallet proof');
          signature = hexToBytes(selected[0].signature);
        }
      }
      if (auth) auth.signature.push(signature ?? new Uint8Array());
      else if (signature) result.base.signature = signature;
    }
    if (extended && !qualifiesExpiry) {
      throw new Error('Explicit expiry requires >= 2 valid signers and a satisfied >= 2-signer combination');
    }
    assertAuthenticationBudget(result);
    return result;
  }

  return {
    transaction: copyPrepared,
    signingBytes,
    async sign(target, signer) {
      const { inputSlot } = target;
      const signerAddr = signer.walletAddress;
      if (!signerAddr) throw new Error('Signer must specify walletAddress');
      const normalizedTarget: DraftProofTarget = {
        ...target,
        ...(target.memberAddress === undefined && policies.has(
          bs58.encode(keys[inputSlot ?? 0]?.walletAddress ?? new Uint8Array())
        ) && { memberAddress: signerAddr })
      };
      const { authorizerAddress, address, descriptor, slotAlgorithm } = resolve(normalizedTarget);
      if (bs58.encode(address) !== signerAddr) {
        throw new Error('Signer does not match the selected draft target address');
      }
      const algorithm = resolveSignerAlgorithm(signer);
      if (!descriptor && slotAlgorithm !== undefined && slotAlgorithm !== KEY_ALGORITHM.UNSPECIFIED && slotAlgorithm !== algorithm) {
        throw new Error('Signer KeyAlgorithm does not match draft transaction slot');
      }
      const raw = signer.rawPublicKey?.slice() ?? decodePqcPublicKey(signer.publicKey, algorithm).rawPublicKey;
      if (!isCanonicalPqcPublicKey(algorithm, raw)) {
        throw new Error(`Signer public key is not canonical for ${pqcAlgorithmName(algorithm)}`);
      }
      const walletHash = signer.walletHash ?? WALLET_HASH.BLAKE3_256;
      const signature = await singleProof(signer, address, signingBytes(), base.chainId, true);
      return {
        ...(inputSlot !== undefined && { inputSlot }),
        authorizerAddress,
        signerAddress: bs58.encode(address),
        publicKey: bs58.encode(raw),
        walletHash,
        algorithm,
        signature: bytesToHex(signature)
      };
    },
    attach(inputProof) {
      if (proofs.length >= 128) throw new Error('Too many detached proofs');
      const {
        inputSlot,
        authorizerAddress: claimedAuthorizer,
        signerAddress: claimedSigner,
        publicKey,
        walletHash,
        algorithm: claimedAlgo,
        signature
      } = inputProof;
      const key = keys[inputSlot ?? 0];
      if (!key?.walletAddress) throw new Error('Expected a registered wallet at the selected input slot');
      const expectedAuthorizer = bs58.encode(key.walletAddress);
      if (claimedAuthorizer !== expectedAuthorizer) {
        throw new Error('Detached proof has the wrong authorizer address');
      }
      const descriptor = policies.get(expectedAuthorizer);
      const effectiveSignerAddress = descriptor
        ? claimedSigner
        : (claimedSigner ?? expectedAuthorizer);
      if (!effectiveSignerAddress) {
        throw new Error('Multisig detached proof requires signerAddress');
      }
      if (!descriptor && effectiveSignerAddress !== expectedAuthorizer) {
        throw new Error('Single-key detached proof signerAddress must match authorizerAddress');
      }

      const proof: DetachedTransactionProof = {
        ...(inputSlot !== undefined && { inputSlot }),
        authorizerAddress: claimedAuthorizer,
        signerAddress: effectiveSignerAddress,
        publicKey,
        walletHash,
        ...(claimedAlgo !== undefined && { algorithm: claimedAlgo }),
        signature
      };

      const { address, slotAlgorithm } = resolve({
        ...(inputSlot !== undefined && { inputSlot }),
        ...(descriptor && { memberAddress: effectiveSignerAddress })
      });

      if (proofs.some(p => p.inputSlot === proof.inputSlot && (
        descriptor
          ? p.signerAddress === effectiveSignerAddress
          : true
      ))) {
        throw new Error('Duplicate detached proof for this authorizer slot');
      }
      if (descriptor && proofs.some(p => p.inputSlot === proof.inputSlot && p.publicKey === proof.publicKey)) {
        throw new Error('Duplicate member public key in multisig detached proofs');
      }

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

      let verifyAlgo: SupportedKeyAlgorithm;
      let raw: Uint8Array;
      if (resolvedAlgo === undefined) {
        const decoded = decodePqcPublicKey(proof.publicKey);
        verifyAlgo = decoded.algorithm;
        raw = decoded.rawPublicKey;
      } else {
        verifyAlgo = resolvedAlgo;
        raw = decodePqcPublicKey(proof.publicKey, verifyAlgo).rawPublicKey;
      }

      if (registration?.identity.case === 'multiPqc') {
        const initialKey = registration.identity.value.initialKey;
        if (!initialKey || verifyAlgo !== initialKey.algorithm || !bytesEqual(raw, initialKey.rawPublicKey)) {
          throw new Error('Detached key does not match multiPqc registration initialKey');
        }
      } else if (!descriptor && claimedAlgo === undefined &&
          !bytesEqual(deriveSingleKeyMerkleAddress(verifyAlgo, raw, { walletHash: proof.walletHash }), address)) {
        throw new Error('Detached key does not match its member or owner address');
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
      policies: [...policies.entries()].map(([walletAddress, policy]) => ({
        walletAddress,
        policy: serializeTransaction(toProtoMultisigPolicy(policy))
      })),
      proofs: proofs.map(p => ({ ...p }))
    }),
    finalize: () => finalizeTransactionHash(assemble(), context),
    finalizeSponsored: (sponsor, nonce) => countersignTransaction(assemble(), sponsor, nonce, context)
  };
}

/** Re-create the draft from serialized bytes and check every imported detached proof. */
export function importSigningDraft<T extends Transaction = Transaction>(snapshot: SigningDraftSnapshot, options: {
  context: TransactionContext;
}): SigningDraft<T> {
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.policies) || !Array.isArray(snapshot.proofs)) {
    throw new Error('Unsupported signing draft snapshot');
  }
  const policies = snapshot.policies.map(({ walletAddress, policy }) => {
    const descriptor = readEnvelope(policy);
    if (!isMessage(descriptor, MultisigPolicySchema)) throw new Error('Expected a multisig policy descriptor');
    return { walletAddress, policy: fromProtoMultisigPolicy(descriptor) };
  });
  const draft = createSigningDraft(readEnvelope(snapshot.transaction) as T, { context: options.context, policies });
  for (const proof of snapshot.proofs) draft.attach(proof);
  return draft;
}
