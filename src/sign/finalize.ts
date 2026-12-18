/**
 * Kalvora Transaction Signing
 *
 * All signing workflows for Kalvora transactions in one place.
 *
 * ## Standard Transactions (Vote, Contract, SmartContract, Registration, Key Lifecycle)
 * - `signAndFinalize(txn, signer)` — sign with any KalvoraSigner
 * - `signWithKey(txn, privateKey, publicKeyId)` — sign with a private key
 *
 * ## CoinTXN (multi-input)
 * - `signCoinTXN(txn, signers[])` — sign with KalvoraSigner instances
 * - `signCoinTXNWithKeys(txn, keys[])` — sign with private key pairs
 *
 * @module sign/finalize
 */

import { clone, create, isMessage, toBinary, type Message } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import {
  ActivateWalletKeyTXNSchema,
  CoinTXNSchema,
  FeePayerSchema,
  UpdateWalletKeysTXNSchema,
  WalletRegistrationSchema,
  WalletWitnessSchema,
  type BaseTXN,
  type CoinTXN,
  type KeyAlgorithm,
  type PublicKey,
  type UpdateWalletKeysTXN,
  type WalletHash,
  type WalletPolicy
} from '../../proto/generated/txn_pb.js';
import { getSchemaForTypeName } from '../adapter/serialization.js';
import { decodeFalconPublicKey, selectedWalletHash } from '../adapter/signing-account.js';
import { decodeWalletAddress, deriveFalconAddress, falconVariantFromKey, WALLET_HASH } from '../shared/crypto/falcon-address.js';
import {
  isCanonicalPqcPublicKey,
  isCanonicalPqcSignature,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  pqcAlgorithmName,
  type SupportedKeyAlgorithm,
  verifyPqcSignature
} from '../shared/crypto/pqc-algorithms.js';
import { createTransactionHash, signTransactionData } from '../shared/crypto/signature-utils.js';
import {
  deriveMerkleWalletAddress,
  verifyDirectKeyBinding,
  verifyWalletMerkleProof
} from '../shared/crypto/wallet-merkle.js';
import { assertTransactionTimeBounds } from '../shared/tx/expiry.js';
import { bytesEqual } from '../shared/utils/byte-utils.js';
import { derivePolicyAddress, policyAllowsExpiry, policyAuthorization } from '../wallet-registration/policy.js';
import { createSignedDirectKeyBinding, type DirectKeyBindingCredential } from '../wallet-registration/update-keys.js';

import { assertTransactionContext, type TransactionContext } from './context.js';
import { allowsFeePayer, assertAuthenticationBudget } from './resources.js';
import type { KalvoraSigner } from './signer.js';

export interface PolicySigner {
  policy: WalletPolicy;
  walletHash: WalletHash;
  /** Participating registered single-key wallets, in ascending permanent slot order. */
  members: readonly { slot: number; signer: KalvoraSigner }[];
}

export type TransactionSigner = KalvoraSigner | PolicySigner;

export function resolveSignerAlgorithm(signer: KalvoraSigner): SupportedKeyAlgorithm {
  const candidate = signer.algorithm ?? (signer.variant as SupportedKeyAlgorithm | undefined);
  if (!isSupportedKeyAlgorithm(candidate)) {
    throw new Error(`Unsupported or missing signer KeyAlgorithm: ${String(candidate)}`);
  }
  if (signer.algorithm !== undefined && signer.variant !== undefined && signer.algorithm !== signer.variant) {
    throw new Error('Signer KeyAlgorithm does not match its FalconVariant');
  }
  return candidate;
}

function qualifyingSigner(signer: TransactionSigner | null): boolean {
  return !!signer && 'policy' in signer && policyAuthorization(signer.policy, signer.members.map(m => m.slot)) === 'multisig';
}

function signingContext(signer: TransactionSigner, supplied?: TransactionContext): TransactionContext | undefined {
  const pin = 'policy' in signer ? signer.members[0]?.signer.chainId : signer.chainId;
  return supplied ?? (pin ? { chainId: pin } : undefined);
}

function assertUnchanged(a: Uint8Array, b: Uint8Array): void {
  if (a.length !== b.length || a.some((v, i) => v !== b[i])) throw new Error('Signing bytes changed while collecting proofs');
}

export async function singleProof(signer: KalvoraSigner, address: Uint8Array, bytes: Uint8Array, chainId: Uint8Array, requireKey = false) {
  if (!signer.walletAddress || bs58.encode(address) !== signer.walletAddress) throw new Error('Signer does not control the selected wallet address');
  if (signer.chainId && (signer.chainId.length !== chainId.length || signer.chainId.some((v, i) => v !== chainId[i]))) {
    throw new Error('Signer chainId does not match the transaction');
  }
  const algorithm = resolveSignerAlgorithm(signer);
  const raw = signer.rawPublicKey?.slice() ?? (signer.publicKey.length >= 2400 ? decodeFalconPublicKey(signer.publicKey) : undefined);
  if (requireKey && !raw) throw new Error('A PQC public key is required to verify this proof');
  if (raw) {
    if (!isCanonicalPqcPublicKey(algorithm, raw)) {
      throw new Error(`Signer public key does not match ${pqcAlgorithmName(algorithm)}`);
    }
    if ('merkleRoot' in signer && signer.merkleRoot instanceof Uint8Array) {
      const pqc = signer as KalvoraSigner & {
        merkleRoot: Uint8Array;
        leafSalt?: Uint8Array;
        leafIndex?: number;
        merkleProof?: readonly Uint8Array[];
      };
      if (pqc.leafSalt instanceof Uint8Array && Number.isInteger(pqc.leafIndex) && Array.isArray(pqc.merkleProof)) {
        if (!verifyWalletMerkleProof({
          algorithm,
          rawPublicKey: raw,
          leafSalt: pqc.leafSalt,
          leafIndex: pqc.leafIndex as number,
          merkleProof: pqc.merkleProof,
          expectedRoot: pqc.merkleRoot
        })) {
          throw new Error('Signer Merkle proof does not match its merkleRoot');
        }
      }
      const hash = signer.walletHash ?? WALLET_HASH.BLAKE3_256;
      if (bs58.encode(deriveMerkleWalletAddress(pqc.merkleRoot, hash)) !== signer.walletAddress) {
        throw new Error('Signer key does not match its wallet address');
      }
    } else if (signer.algorithm === undefined && (algorithm === KEY_ALGORITHM.FN_DSA_512 || algorithm === KEY_ALGORITHM.FN_DSA_1024)) {
      const hash = signer.walletHash ?? selectedWalletHash(raw, signer.walletAddress);
      if (bs58.encode(deriveFalconAddress(raw, hash)) !== signer.walletAddress) throw new Error('Signer key does not match its wallet address');
    }
  }
  const signature = (await signer.sign(bytes.slice())).slice();
  if (!isCanonicalPqcSignature(algorithm, signature)) {
    throw new Error(algorithm === KEY_ALGORITHM.FN_DSA_1024
      ? 'Expected the padded Falcon-1024 signature'
      : `Expected canonical ${pqcAlgorithmName(algorithm)} signature`);
  }
  if (raw && !verifyPqcSignature(algorithm, raw, bytes, signature)) {
    throw new Error(algorithm === KEY_ALGORITHM.FN_DSA_512 || algorithm === KEY_ALGORITHM.FN_DSA_1024
      ? 'Signer returned an invalid Falcon signature'
      : `Signer returned an invalid ${pqcAlgorithmName(algorithm)} signature`);
  }
  return signature;
}

async function signRegistered(key: PublicKey, signer: TransactionSigner, bytes: Uint8Array, chainId: Uint8Array, requireKey: boolean) {
  if (!key.walletAddress || key.single.length || key.multi || key.governanceAuth !== undefined || key.smartContractAuth !== undefined || key.parentContract !== undefined) {
    throw new Error('Expected a registered wallet address identity');
  }
  if (!('policy' in signer)) return { signature: await singleProof(signer, key.walletAddress, bytes, chainId, requireKey), witnesses: [], multisig: false };
  const { policy, walletHash, members } = signer;
  if (bs58.encode(derivePolicyAddress(policy, walletHash)) !== bs58.encode(key.walletAddress)) throw new Error('Policy does not match signer address');
  const authorization = policyAuthorization(policy, members.map(m => m.slot));
  if (!authorization) {
    throw new Error('Selected witnesses do not satisfy a policy pattern');
  }
  const seen = new Set<string>();
  const witnesses = await Promise.all(members.map(async ({ slot, signer: memberSigner }) => {
    const member = policy.members[slot];
    if (!member) throw new Error('Unknown policy member slot');
    let normalizedSigner = memberSigner;
    if (requireKey || (memberSigner.algorithm === undefined && memberSigner.variant === undefined)) {
      const raw = memberSigner.rawPublicKey ?? decodeFalconPublicKey(memberSigner.publicKey);
      if (requireKey) {
        const encoded = bs58.encode(raw);
        if (seen.has(encoded)) throw new Error('Policy members must control distinct Falcon keys');
        seen.add(encoded);
      }
      if (memberSigner.algorithm === undefined && memberSigner.variant === undefined) {
        normalizedSigner = { ...memberSigner, variant: falconVariantFromKey(raw) };
      }
    }
    return create(WalletWitnessSchema, { slot, signature: await singleProof(normalizedSigner, member.walletAddress, bytes, chainId, requireKey) });
  }));
  return { signature: undefined, witnesses, multisig: authorization === 'multisig' };
}

/** Require the same treasury on the Coin base and governance-authorized inputs. */
export function governanceCoinAuthority(coin: CoinTXN): Uint8Array | undefined {
  const authority = coin.base?.publicKey?.governanceAuth;
  const governance = coin.auth?.publicKey.filter(key => key.governanceAuth !== undefined) ?? [];
  if (!authority && !governance.length) return undefined;
  if (!authority?.length || !governance.length || !governance.every(key => key.governanceAuth && bytesEqual(key.governanceAuth, authority)) ||
      coin.auth?.allowanceAddress.length || coin.auth?.allowanceNonce.length || coin.auth?.publicKey.length !== coin.inputTransfers.length) {
    throw new Error('Invalid governance Coin input authority or allowance');
  }
  assertAuthenticationBudget(coin);
  return authority;
}

function checkExpiryEnvelope(txn: { $typeName?: string; base?: BaseTXN }, context?: TransactionContext): void {
  if (!txn.base?.expiresAt) return;
  assertTransactionTimeBounds(txn.base, context);
  if (txn.$typeName === 'kal_txn.ValidatorRegistration' ||
      txn.$typeName === 'kal_txn.ActivateWalletKeyTXN' ||
      txn.$typeName === 'kal_txn.UpdateWalletKeysTXN' ||
      (!txn.base.publicKey?.walletAddress && txn.$typeName !== 'kal_txn.CoinTXN')) {
    throw new Error('Explicit expiry requires a qualifying multisig owner or Coin input');
  }
}

/** Attach a sponsor's proof after the owner's single signature or policy witnesses. */
export async function countersignTransaction<T extends Message & { base?: BaseTXN }>(
  txn: T, sponsor: KalvoraSigner, nonce: bigint, context?: TransactionContext
): Promise<T> {
  if (!sponsor.walletAddress || !txn.base?.publicKey?.walletAddress) throw new Error('Sponsorship requires registered wallet identities');
  if (bs58.encode(txn.base.publicKey.walletAddress) === sponsor.walletAddress) throw new Error('Sponsor must differ from the owner');
  if (nonce <= 0n || nonce > 0xffffffffffffffffn) throw new Error('Sponsor nonce must be a positive uint64');
  const sponsorAlgorithm = resolveSignerAlgorithm(sponsor);
  const selected = signingContext(sponsor, context);
  const schema = getSchemaForTypeName(txn.$typeName);
  if (!schema) throw new Error('Unsupported sponsored transaction');
  const original = toBinary(schema, txn);
  const copy = clone(schema, txn) as T;
  const address = decodeWalletAddress(sponsor.walletAddress);
  const feePayer = create(FeePayerSchema, {
    publicKey: { walletAddress: address },
    nonce,
    signatureAlgorithm: sponsorAlgorithm
  });
  if (!copy.base) throw new Error('Missing sponsor base envelope');
  copy.base.feePayer = feePayer;
  const bytes = getSponsorSigningBytes(copy, selected);
  feePayer.signature = await singleProof(sponsor, address, bytes, copy.base.chainId, !!copy.base.expiresAt);
  assertUnchanged(original, toBinary(schema, txn));
  finalizeTransactionHash(copy, selected);
  if (!copy.base.hash) throw new Error('Missing signed transaction hash');
  txn.base.feePayer = feePayer;
  txn.base.hash = copy.base.hash;
  return txn;
}

export { countersignTransaction as sponsorTransaction };

// ============================================================================
// INTERNAL HELPER — Generic toBinary using schema registry
// ============================================================================

function messageToBytes(msg: unknown): Uint8Array {
  const typedMsg = msg as { $typeName?: string; toBinary?: () => Uint8Array };
  if (typedMsg.$typeName) {
    const schema = getSchemaForTypeName(typedMsg.$typeName);
    if (schema) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return toBinary(schema as any, msg as any);
    }
  }
  if (typeof typedMsg.toBinary === 'function') {
    return typedMsg.toBinary();
  }
  throw new Error('Cannot serialize message: no $typeName found and no toBinary method');
}

// ============================================================================
// INTERNAL HELPER — Base envelope preparation
// ============================================================================

function prepareBaseForSigning(txn: { $typeName?: string; base?: BaseTXN }, context?: TransactionContext): BaseTXN {
  if (!txn.base) {
    throw new Error('Cannot sign transaction: it has no base (BaseTXN) envelope');
  }
  assertTransactionContext(txn, context);
  checkExpiryEnvelope(txn, context);
  delete txn.base.signature;
  delete txn.base.hash;
  delete txn.base.feePayer;
  if (txn.base.publicKey) txn.base.publicKey.witnesses = [];
  if (txn.base.publicKey?.multi) txn.base.publicKey.multi.signatures = [];
  if (txn.$typeName === 'kal_txn.ValidatorRegistration') {
    (txn as unknown as { generatedSignature: Uint8Array }).generatedSignature = new Uint8Array(0);
  }
  return txn.base;
}

/** Canonical V1 bytes for offline and multisig signers; leaves the input intact. */
export function getTransactionSigningBytes<T extends Message & { base?: BaseTXN }>(txn: T, context?: TransactionContext): Uint8Array {
  const schema = getSchemaForTypeName(txn.$typeName);
  if (!schema) throw new Error(`Unsupported transaction type: ${txn.$typeName}`);
  const copy = clone(schema, txn) as T;
  prepareBaseForSigning(copy, context);
  if (copy.$typeName === 'kal_txn.CoinTXN') {
    const coin = copy as unknown as CoinTXN;
    if (!coin.auth || coin.auth.publicKey.length === 0 || coin.auth.nonce.length !== coin.auth.publicKey.length) {
      throw new Error('CoinTXN auth public keys and nonce slots must be populated before signing');
    }
    coin.auth.signature = [];
    for (const key of coin.auth.publicKey) {
      key.witnesses = [];
      if (key.multi) key.multi.signatures = [];
    }
    governanceCoinAuthority(coin);
  }
  if (copy.base?.publicKey?.walletAddress) assertAuthenticationBudget(copy);
  return messageToBytes(copy);
}

/** Sponsor approval covers the user signature plus the sponsor key, nonce, and algorithm. */
export function getSponsorSigningBytes<T extends Message & { base?: BaseTXN }>(txn: T, context?: TransactionContext): Uint8Array {
  assertTransactionContext(txn, context);
  checkExpiryEnvelope(txn, context);
  if (txn.base?.expiresAt && (txn.base.publicKey?.witnesses.length ?? 0) < 2) throw new Error('A sponsor cannot authorize explicit expiry');
  if (txn.base?.expiresAt && isMessage(txn, WalletRegistrationSchema)) {
    const owner = txn.base.publicKey;
    if (txn.identity.case !== 'policy' || !owner?.walletAddress ||
        !bytesEqual(derivePolicyAddress(txn.identity.value, txn.walletHash), owner.walletAddress) ||
        !policyAllowsExpiry(txn.identity.value, owner.witnesses.map(w => w.slot))) {
      throw new Error('Sponsored registration requires a qualifying multisig owner for explicit expiry');
    }
  }
  if (!allowsFeePayer(txn.$typeName)) {
    throw new Error('This transaction type cannot use base.feePayer sponsorship');
  }
  const hasUserSignature = txn.base?.signature?.length || txn.base?.publicKey?.witnesses.length || txn.base?.publicKey?.multi?.signatures.some(signature => signature.length > 0);
  const payer = txn.base?.feePayer;
  if (txn.base?.publicKey?.walletAddress) {
    assertAuthenticationBudget(txn);
    const key = payer?.publicKey;
    if (!key?.walletAddress || key.single.length || key.multi || key.governanceAuth || key.smartContractAuth || key.parentContract !== undefined ||
        bs58.encode(key.walletAddress) === bs58.encode(txn.base.publicKey.walletAddress)) {
      throw new Error('Sponsor must use a distinct registered single-key wallet address');
    }
    if (payer && payer.signatureAlgorithm !== KEY_ALGORITHM.UNSPECIFIED && !isSupportedKeyAlgorithm(payer.signatureAlgorithm)) {
      throw new Error('Sponsor signatureAlgorithm must be a supported KeyAlgorithm');
    }
  }
  if (!(payer?.publicKey?.walletAddress?.length || payer?.publicKey?.single.length) || !hasUserSignature || payer.nonce <= 0n || payer.publicKey.witnesses.length) {
    throw new Error('Sponsor signing requires a user-signed transaction and a single-key feePayer with its nonce');
  }
  const schema = getSchemaForTypeName(txn.$typeName);
  if (!schema) throw new Error(`Unsupported transaction type: ${txn.$typeName}`);
  const copy = clone(schema, txn) as T;
  const base = copy.base;
  if (!base?.feePayer) throw new Error('Missing sponsor envelope');
  delete base.hash;
  base.feePayer.signature = new Uint8Array(0);
  return messageToBytes(copy);
}

/** Hash a completed transaction with every proof in place. */
export function finalizeTransactionHash<T extends Message & { base?: BaseTXN }>(txn: T, context?: TransactionContext): T {
  assertTransactionContext(txn, context);
  checkExpiryEnvelope(txn, context);
  const schema = getSchemaForTypeName(txn.$typeName);
  if (!schema) throw new Error(`Unsupported transaction type: ${txn.$typeName}`);
  const copy = clone(schema, txn) as T;
  if (!copy.base || !txn.base) throw new Error('Cannot hash transaction without a base envelope');
  delete copy.base.hash;
  const hash = createTransactionHash(messageToBytes(copy));
  copy.base.hash = hash;
  if (copy.base.publicKey?.walletAddress || copy.base.publicKey?.governanceAuth) assertAuthenticationBudget(copy);
  txn.base.hash = hash;
  return txn;
}

// ============================================================================
// STANDARD TRANSACTIONS — External Signer
// ============================================================================

export async function signAndFinalize<T extends { base?: BaseTXN }>(
  txn: T,
  signer: TransactionSigner,
  context?: TransactionContext
): Promise<T> {
  if ((txn as { $typeName?: string }).$typeName === 'kal_txn.CoinTXN') throw new Error('Use signCoinTXN for CoinTXN authorization signatures');
  const selected = signingContext(signer, context);
  if (txn.base?.publicKey?.walletAddress) {
    const message = txn as T & Message;
    const schema = getSchemaForTypeName(message.$typeName);
    if (!schema) throw new Error('Unsupported transaction type');
    const copy = clone(schema, message) as T & Message;
    const original = toBinary(schema, message);
    const base = prepareBaseForSigning(copy, selected);
    if (!base.publicKey) throw new Error('Missing signer identity');
    if (base.expiresAt && !qualifyingSigner(signer)) throw new Error('Explicit expiry requires a qualifying multisig owner');

    if (!('policy' in signer)) {
      const algorithm = resolveSignerAlgorithm(signer);
      base.signatureAlgorithm = algorithm;

      if (isMessage(copy, WalletRegistrationSchema)) {
        const identity = copy.identity;
        if (identity.case !== 'multiPqc') throw new Error('Invalid single-key registration identity');
        const reg = identity.value;
        if (!reg.initialKey || reg.initialKey.algorithm !== algorithm ||
            !verifyWalletMerkleProof({
              algorithm: reg.initialKey.algorithm,
              rawPublicKey: reg.initialKey.rawPublicKey,
              leafSalt: reg.leafSalt,
              leafIndex: reg.leafIndex,
              merkleProof: reg.merkleProof,
              expectedRoot: reg.merkleRoot
            }) ||
            !bytesEqual(deriveMerkleWalletAddress(reg.merkleRoot, copy.walletHash), base.publicKey.walletAddress ?? new Uint8Array()) ||
            (signer.rawPublicKey && !bytesEqual(signer.rawPublicKey, reg.initialKey.rawPublicKey))) {
          throw new Error('Invalid single-key registration proof');
        }
      } else if (isMessage(copy, ActivateWalletKeyTXNSchema)) {
        if (!copy.key || copy.key.algorithm !== algorithm ||
            !isCanonicalPqcPublicKey(algorithm, copy.key.rawPublicKey) ||
            (signer.rawPublicKey && !bytesEqual(signer.rawPublicKey, copy.key.rawPublicKey))) {
          throw new Error('ActivateWalletKeyTXN key does not match signer');
        }
      } else if (isMessage(copy, UpdateWalletKeysTXNSchema)) {
        const walletAddress = base.publicKey.walletAddress ?? new Uint8Array();
        for (const binding of [...copy.addKeys, ...copy.rotateKeys]) {
          if (!binding.key || !isSupportedKeyAlgorithm(binding.key.algorithm) ||
              !binding.ownershipSignature.length ||
              !verifyDirectKeyBinding({
                chainId: base.chainId,
                walletAddress,
                baseNonce: base.nonce,
                algorithm: binding.key.algorithm,
                rawPublicKey: binding.key.rawPublicKey,
                bindingNonce: binding.bindingNonce
              }, binding.ownershipSignature)) {
            throw new Error('UpdateWalletKeysTXN requires valid DirectKeyBinding ownershipSignature before base signature');
          }
        }
      }
    } else {
      base.signatureAlgorithm = KEY_ALGORITHM.UNSPECIFIED;
      if (isMessage(copy, WalletRegistrationSchema)) {
        const identity = copy.identity;
        if (identity.case !== 'policy' ||
            !bytesEqual(derivePolicyAddress(identity.value, copy.walletHash), base.publicKey.walletAddress ?? new Uint8Array())) {
          throw new Error('Invalid policy registration proof');
        }
      }
    }

    const bytes = getTransactionSigningBytes(copy, selected);
    const proof = await signRegistered(base.publicKey, signer, bytes, base.chainId, !!base.expiresAt);
    if (base.expiresAt && !proof.multisig) throw new Error('Explicit expiry requires a qualifying multisig owner');
    if (isMessage(copy, WalletRegistrationSchema) && copy.identity.case === 'policy' && !proof.witnesses.length) {
      throw new Error('Invalid policy registration proof');
    }
    if (proof.signature) base.signature = proof.signature;
    base.publicKey.witnesses = proof.witnesses;
    finalizeTransactionHash(copy, selected);
    assertUnchanged(original, toBinary(schema, message));
    Object.assign(txn, copy);
    return txn;
  }
  if ('policy' in signer || signer.walletAddress) throw new Error('Registered signer requires a wallet address in the transaction');
  const baseData = prepareBaseForSigning(txn, selected);
  if (baseData.publicKey?.multi) throw new Error('Use getTransactionSigningBytes to collect base multisig signatures');
  const bytes = messageToBytes(txn);
  const signature = await signer.sign(bytes);
  baseData.signature = signature;

  const signedBytes = messageToBytes(txn);
  baseData.hash = createTransactionHash(signedBytes);

  return txn;
}

/**
 * Sign `UpdateWalletKeysTXN`: attaches `DirectKeyBinding.ownershipSignature` values
 * over `KAL_KEY_BIND_V1` BEFORE computing `base.signature` and `base.hash`.
 */
export async function signUpdateWalletKeys(
  txn: UpdateWalletKeysTXN,
  ownerSigner: KalvoraSigner,
  bindingCredentials?: {
    readonly addKeys?: readonly DirectKeyBindingCredential[];
    readonly rotateKeys?: readonly DirectKeyBindingCredential[];
  },
  context?: TransactionContext
): Promise<UpdateWalletKeysTXN> {
  const copy = clone(UpdateWalletKeysTXNSchema, txn);
  const base = copy.base;
  if (!base?.publicKey?.walletAddress) {
    throw new Error('UpdateWalletKeysTXN requires a registered wallet address');
  }
  const selected = signingContext(ownerSigner, context);
  assertTransactionContext(copy, selected);

  if (bindingCredentials?.addKeys) {
    if (bindingCredentials.addKeys.length !== copy.addKeys.length) {
      throw new Error('Supply one binding credential per addKeys entry');
    }
    for (let i = 0; i < copy.addKeys.length; i++) {
      const binding = copy.addKeys[i];
      const cred = bindingCredentials.addKeys[i];
      if (!binding?.key || !cred || !isSupportedKeyAlgorithm(binding.key.algorithm)) {
        throw new Error(`Invalid addKeys[${i}] binding or credential`);
      }
      const signed = await createSignedDirectKeyBinding({
        chainId: base.chainId,
        walletAddress: base.publicKey.walletAddress,
        baseNonce: base.nonce,
        algorithm: binding.key.algorithm,
        rawPublicKey: binding.key.rawPublicKey,
        bindingNonce: binding.bindingNonce
      }, cred);
      binding.ownershipSignature = signed.ownershipSignature;
    }
  }

  if (bindingCredentials?.rotateKeys) {
    if (bindingCredentials.rotateKeys.length !== copy.rotateKeys.length) {
      throw new Error('Supply one binding credential per rotateKeys entry');
    }
    for (let i = 0; i < copy.rotateKeys.length; i++) {
      const binding = copy.rotateKeys[i];
      const cred = bindingCredentials.rotateKeys[i];
      if (!binding?.key || !cred || !isSupportedKeyAlgorithm(binding.key.algorithm)) {
        throw new Error(`Invalid rotateKeys[${i}] binding or credential`);
      }
      const signed = await createSignedDirectKeyBinding({
        chainId: base.chainId,
        walletAddress: base.publicKey.walletAddress,
        baseNonce: base.nonce,
        algorithm: binding.key.algorithm,
        rawPublicKey: binding.key.rawPublicKey,
        bindingNonce: binding.bindingNonce
      }, cred);
      binding.ownershipSignature = signed.ownershipSignature;
    }
  }

  await signAndFinalize(copy, ownerSigner, selected);
  Object.assign(txn, copy);
  return txn;
}

// ============================================================================
// STANDARD TRANSACTIONS — Private Key
// ============================================================================

export function signWithKey<T extends { base?: BaseTXN }>(
  txn: T,
  privateKey: string,
  publicKeyId: string,
  context?: TransactionContext
): T {
  if (txn.base?.expiresAt) throw new Error('Explicit expiry requires a qualifying multisig owner');
  if (txn.base?.publicKey?.walletAddress) throw new Error('Use signAndFinalize with a registered PQC signer');
  if ((txn as { $typeName?: string }).$typeName === 'kal_txn.CoinTXN') throw new Error('Use signCoinTXNWithKeys for CoinTXN authorization signatures');
  const baseData = prepareBaseForSigning(txn, context);
  if (baseData.publicKey?.multi) throw new Error('Use getTransactionSigningBytes to collect base multisig signatures');
  const bytes = messageToBytes(txn);
  const signature = signTransactionData(bytes, privateKey, publicKeyId);
  baseData.signature = signature;

  const signedBytes = messageToBytes(txn);
  baseData.hash = createTransactionHash(signedBytes);

  return txn;
}

// ============================================================================
// COIN TXN — External Signer (multi-input)
// ============================================================================

export async function signCoinTXN(
  txn: CoinTXN,
  signers: readonly (TransactionSigner | null)[],
  context?: TransactionContext
): Promise<CoinTXN> {
  if (!signers || signers.length === 0) {
    throw new Error('At least one signer is required');
  }

  if (!txn.base) {
    throw new Error('Cannot sign CoinTXN: it has no base (BaseTXN) envelope');
  }
  const first = signers.find(signer => signer !== null);
  if (!first) throw new Error('At least one wallet signer is required');
  const selected = signingContext(first, context);
  if (txn.auth?.publicKey.some(key => key.walletAddress)) {
    if (txn.base.feePayer) throw new Error('Coin sponsorship uses a zero-amount authorization input');
    if (signers.length !== txn.auth.publicKey.length) throw new Error('Coin requires one signer per authorization slot');
    const copy = clone(CoinTXNSchema, txn);
    const original = toBinary(CoinTXNSchema, txn);
    const chainId = prepareBaseForSigning(copy, selected).chainId;
    const auth = copy.auth;
    if (!auth) throw new Error('Coin requires authorization slots');
    const authority = governanceCoinAuthority(copy);
    if (copy.base?.expiresAt && !signers.some((signer, i) => auth.publicKey[i]?.walletAddress && qualifyingSigner(signer))) {
      throw new Error('Explicit expiry requires a qualifying multisig Coin input');
    }

    const signatureAlgorithms: KeyAlgorithm[] = auth.publicKey.map((key, i) => {
      const signer = signers[i];
      if (authority && key.governanceAuth !== undefined && signer === null) {
        return KEY_ALGORITHM.UNSPECIFIED;
      }
      if (!signer) throw new Error(`Missing signer at index ${i}`);
      if ('policy' in signer) return KEY_ALGORITHM.UNSPECIFIED;
      const algo = resolveSignerAlgorithm(signer);
      const existing = auth.signatureAlgorithm[i];
      if (existing !== undefined && existing !== KEY_ALGORITHM.UNSPECIFIED && existing !== algo) {
        throw new Error(`Coin authorization slot ${i} signatureAlgorithm does not match signer`);
      }
      return algo;
    });
    if (signatureAlgorithms.some(algo => algo !== KEY_ALGORITHM.UNSPECIFIED)) {
      auth.signatureAlgorithm = signatureAlgorithms;
    }

    const txnBytes = getTransactionSigningBytes(copy, selected);
    const proofs = await Promise.all(auth.publicKey.map((key, i) => {
      const signer = signers[i];
      if (authority && key.governanceAuth !== undefined && signer === null) {
        return { signature: undefined, witnesses: [], multisig: false };
      }
      if (!signer) throw new Error(`Missing signer at index ${i}`);
      return signRegistered(key, signer, txnBytes, chainId, !!copy.base?.expiresAt);
    }));
    if (copy.base?.expiresAt && !proofs.some(proof => proof.multisig)) throw new Error('Explicit expiry requires a qualifying multisig Coin input');
    auth.signature = proofs.map(proof => proof.signature ?? new Uint8Array());
    auth.publicKey.forEach((key, i) => { key.witnesses = proofs[i]?.witnesses ?? []; });
    finalizeTransactionHash(copy, selected);
    assertUnchanged(original, toBinary(CoinTXNSchema, txn));
    Object.assign(txn, copy);
    return txn;
  }
  const txnBytes = getTransactionSigningBytes(txn, selected);
  if (txn.base.expiresAt) throw new Error('Explicit expiry requires a qualifying multisig Coin input');
  prepareBaseForSigning(txn, context);
  if (!txn.auth) throw new Error('CoinTXN requires authorization slots before signing');
  const authData = txn.auth;
  authData.signature = authData.publicKey.map(() => new Uint8Array(0));
  for (const key of authData.publicKey) if (key.multi) key.multi.signatures = [];
  if (signers.length > authData.publicKey.length) throw new Error('More signers than CoinTXN authorization slots');

  for (let i = 0; i < signers.length; i++) {
    const signer = signers[i];
    if (!signer) throw new Error(`Signer at index ${i} is undefined`);
    if ('policy' in signer || signer.walletAddress) throw new Error('Registered Coin signers require wallet addresses in authorization slots');

    try {
      const signature = await signer.sign(txnBytes);
      if (authData.publicKey[i]?.multi) throw new Error('Use getTransactionSigningBytes to collect Coin multisig signatures');
      authData.signature[i] = signature;
    } catch (error) {
      throw new Error(`Failed to sign with signer ${i}: ${(error as Error).message}`);
    }
  }

  const signedBytes = messageToBytes(txn);
  txn.base.hash = createTransactionHash(signedBytes);

  return txn;
}

// ============================================================================
// COIN TXN — Private Keys (multi-input)
// ============================================================================

export interface CoinTXNKeyPair {
  publicKey: string;
  privateKey: string;
}

export function signCoinTXNWithKeys(
  txn: CoinTXN,
  keys: CoinTXNKeyPair[],
  context?: TransactionContext
): CoinTXN {
  if (txn.base?.expiresAt) throw new Error('Explicit expiry requires a qualifying multisig Coin input');
  if (txn.auth?.publicKey.some(key => key.walletAddress)) throw new Error('Use signCoinTXN with registered PQC signers');
  if (!keys || keys.length === 0) {
    throw new Error('At least one key pair is required');
  }

  if (!txn.base) {
    throw new Error('Cannot sign CoinTXN: it has no base (BaseTXN) envelope');
  }
  const txnBytes = getTransactionSigningBytes(txn, context);
  prepareBaseForSigning(txn, context);
  if (!txn.auth) throw new Error('CoinTXN requires authorization slots before signing');
  const authData = txn.auth;
  authData.signature = authData.publicKey.map(() => new Uint8Array(0));
  for (const key of authData.publicKey) if (key.multi) key.multi.signatures = [];
  if (keys.length > authData.publicKey.length) throw new Error('More keys than CoinTXN authorization slots');

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!key) throw new Error(`Key pair at index ${i} is undefined`);
    if (!key.privateKey || !key.publicKey) {
      throw new Error(`Key pair at index ${i} is missing privateKey or publicKey`);
    }

    try {
      const signature = signTransactionData(txnBytes, key.privateKey, key.publicKey);
      if (authData.publicKey[i]?.multi) throw new Error('Use getTransactionSigningBytes to collect Coin multisig signatures');
      authData.signature[i] = signature;
    } catch (error) {
      throw new Error(`Failed to sign with key ${i}: ${(error as Error).message}`);
    }
  }

  const signedBytes = messageToBytes(txn);
  txn.base.hash = createTransactionHash(signedBytes);

  return txn;
}
