/**
 * Kalvora Transaction Signing
 *
 * All signing workflows for Kalvora transactions in one place.
 *
 * ## Standard Transactions (Vote, Contract, SmartContract, Registration, Key Lifecycle, Multisig)
 * - `signAndFinalize(txn, signer)` — sign with any KalvoraSigner or MultisigSigner
 * - `signWithKey(txn, privateKey, publicKeyId)` — sign with a private key
 *
 * ## CoinTXN (multi-input)
 * - `signCoinTXN(txn, signers[])` — sign with KalvoraSigner or MultisigSigner instances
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
  MultisigSignatureSchema,
  MultisigWalletRegistrationSchema,
  UpdateMultisigTXNSchema,
  UpdateWalletKeysTXNSchema,
  ValidatorRegistrationSchema,
  WalletRegistrationSchema,
  type BaseTXN,
  type CoinTXN,
  type KeyAlgorithm,
  type MultisigSignature,
  type PublicKey,
  type UpdateWalletKeysTXN
} from '../../proto/generated/txn_pb.js';
import { getSchemaForTypeName } from '../adapter/serialization.js';
import { decodePqcPublicKey } from '../adapter/signing-account.js';
import {
  deriveMultisigAddressV2,
  encodeCanonicalMultisigPolicy,
  evaluateMultisigPolicy,
  sortMultisigSignatures
} from '../shared/crypto/multisig-policy.js';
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
import { decodeWalletAddress, WALLET_HASH } from '../shared/crypto/wallet-address.js';
import {
  deriveMerkleWalletAddress,
  verifyDirectKeyBinding,
  verifyWalletMerkleProof
} from '../shared/crypto/wallet-merkle.js';
import { assertTransactionTimeBounds } from '../shared/tx/expiry.js';
import { bytesEqual } from '../shared/utils/byte-utils.js';
import {
  fromProtoMultisigPolicy,
  type MultisigSigner
} from '../wallet-registration/multisig.js';
import { createSignedDirectKeyBinding, type DirectKeyBindingCredential } from '../wallet-registration/update-keys.js';

import { assertTransactionContext, type TransactionContext } from './context.js';
import { allowsFeePayer, assertAuthenticationBudget } from './resources.js';
import type { KalvoraSigner } from './signer.js';

export type { MultisigSigner };
export type TransactionSigner = KalvoraSigner | MultisigSigner;

export function resolveSignerAlgorithm(signer: KalvoraSigner): SupportedKeyAlgorithm {
  if (!isSupportedKeyAlgorithm(signer.algorithm)) {
    throw new Error(`Unsupported or missing signer KeyAlgorithm: ${String(signer.algorithm)}`);
  }
  return signer.algorithm;
}

function qualifyingMultisigSigner(signer: TransactionSigner | null): boolean {
  if (!signer || !('policy' in signer)) return false;
  const addresses = signer.members
    .map(member => member.walletAddress ? decodeWalletAddress(member.walletAddress) : undefined)
    .filter((addr): addr is Uint8Array => addr !== undefined);
  if (addresses.length !== signer.members.length) return false;
  try {
    return evaluateMultisigPolicy(signer.policy, addresses).qualifiesForExpiry;
  } catch {
    return false;
  }
}

function signingContext(signer: TransactionSigner, supplied?: TransactionContext): TransactionContext | undefined {
  const pin = 'policy' in signer ? signer.members[0]?.chainId : signer.chainId;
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
  const raw = signer.rawPublicKey?.slice()
    ?? (!signer.publicKey.includes('_') ? decodePqcPublicKey(signer.publicKey, algorithm).rawPublicKey : undefined);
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

async function signRegistered(
  key: PublicKey,
  signer: TransactionSigner,
  bytes: Uint8Array,
  chainId: Uint8Array,
  requireKey: boolean
): Promise<{
  signature: Uint8Array | undefined;
  multisigSignatures: MultisigSignature[];
  qualifiesForExpiry: boolean;
}> {
  if (!key.walletAddress || key.single.length || key.multi || key.governanceAuth !== undefined || key.smartContractAuth !== undefined || key.parentContract !== undefined) {
    throw new Error('Expected a registered wallet address identity');
  }
  if (!('policy' in signer)) {
    return {
      signature: await singleProof(signer, key.walletAddress, bytes, chainId, requireKey),
      multisigSignatures: [],
      qualifiesForExpiry: false
    };
  }
  const { policy, members, salt, walletHash } = signer;
  encodeCanonicalMultisigPolicy(policy);
  if (salt !== undefined && !bytesEqual(deriveMultisigAddressV2(policy, salt, walletHash), key.walletAddress)) {
    throw new Error('Multisig policy and salt do not derive signer address');
  }

  const signerAddresses = members.map(member => {
    if (!member.walletAddress) throw new Error('Each multisig member signer must supply walletAddress');
    return decodeWalletAddress(member.walletAddress);
  });
  const preEval = evaluateMultisigPolicy(policy, signerAddresses);
  if (!preEval.satisfied) {
    throw new Error('Selected multisig signers do not satisfy any policy combination');
  }

  const rawEntries = await Promise.all(members.map(async (memberSigner, index) => {
    const memberAddress = signerAddresses[index] as Uint8Array;
    const signatureAlgorithm = resolveSignerAlgorithm(memberSigner);
    const signature = await singleProof(memberSigner, memberAddress, bytes, chainId, requireKey);
    return create(MultisigSignatureSchema, {
      walletAddress: memberAddress,
      signatureAlgorithm,
      signature
    });
  }));

  const sorted = sortMultisigSignatures(rawEntries);
  const evaluation = evaluateMultisigPolicy(policy, sorted.map(entry => entry.walletAddress));
  if (!evaluation.satisfied) {
    throw new Error('Selected multisig signatures do not satisfy any policy combination');
  }
  return {
    signature: undefined,
    multisigSignatures: sorted,
    qualifiesForExpiry: evaluation.qualifiesForExpiry
  };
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
      txn.$typeName === 'kal_txn.WalletRegistration' ||
      txn.$typeName === 'kal_txn.ActivateWalletKeyTXN' ||
      txn.$typeName === 'kal_txn.UpdateWalletKeysTXN' ||
      (!txn.base.publicKey?.walletAddress && txn.$typeName !== 'kal_txn.CoinTXN')) {
    throw new Error('Explicit expiry requires a qualifying multisig owner or Coin input');
  }
}

/** Attach a single 0x04 sponsor's proof after the owner's single signature or multisigSignatures. */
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
  if (txn.base.publicKey) txn.base.publicKey.multisigSignatures = [];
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
  if (copy.$typeName === 'kal_txn.CoinTXN' && copy.base?.publicKey?.multisigSignatures.length) {
    throw new Error('CoinTXN base.publicKey.multisigSignatures must be empty');
  }
  prepareBaseForSigning(copy, context);
  if (copy.$typeName === 'kal_txn.CoinTXN') {
    const coin = copy as unknown as CoinTXN;
    if (!coin.auth || coin.auth.publicKey.length === 0 || coin.auth.nonce.length !== coin.auth.publicKey.length) {
      throw new Error('CoinTXN auth public keys and nonce slots must be populated before signing');
    }
    coin.auth.signature = [];
    for (const key of coin.auth.publicKey) {
      key.multisigSignatures = [];
      if (key.multi) key.multi.signatures = [];
    }
    governanceCoinAuthority(coin);
  }
  if (copy.base?.publicKey?.walletAddress) assertAuthenticationBudget(copy);
  return messageToBytes(copy);
}

/** Sponsor approval covers the user signature plus the single 0x04 sponsor key, nonce, and algorithm. */
export function getSponsorSigningBytes<T extends Message & { base?: BaseTXN }>(txn: T, context?: TransactionContext): Uint8Array {
  assertTransactionContext(txn, context);
  checkExpiryEnvelope(txn, context);
  if (txn.base?.expiresAt && (txn.base.publicKey?.multisigSignatures.length ?? 0) < 2) {
    throw new Error('A sponsor cannot authorize explicit expiry');
  }
  if (txn.base?.expiresAt && isMessage(txn, MultisigWalletRegistrationSchema)) {
    const owner = txn.base.publicKey;
    if (!owner?.walletAddress || !txn.policy ||
        !bytesEqual(deriveMultisigAddressV2(fromProtoMultisigPolicy(txn.policy), txn.salt, txn.walletHash), owner.walletAddress) ||
        !evaluateMultisigPolicy(fromProtoMultisigPolicy(txn.policy), owner.multisigSignatures.map(s => s.walletAddress)).qualifiesForExpiry) {
      throw new Error('Sponsored registration requires a qualifying multisig owner for explicit expiry');
    }
  }
  if (!allowsFeePayer(txn.$typeName)) {
    throw new Error('This transaction type cannot use base.feePayer sponsorship');
  }
  const hasUserSignature = txn.base?.signature?.length || txn.base?.publicKey?.multisigSignatures.length ||
    txn.base?.publicKey?.multi?.signatures.some(signature => signature.length > 0);
  const payer = txn.base?.feePayer;
  if (txn.base?.publicKey?.walletAddress) {
    assertAuthenticationBudget(txn);
    const key = payer?.publicKey;
    if (!key?.walletAddress || key.single.length || key.multi || key.multisigSignatures.length ||
        key.governanceAuth || key.smartContractAuth || key.parentContract !== undefined ||
        bs58.encode(key.walletAddress) === bs58.encode(txn.base.publicKey.walletAddress)) {
      throw new Error('Sponsor must use a distinct registered single 0x04 wallet address');
    }
    if (payer && (!isSupportedKeyAlgorithm(payer.signatureAlgorithm))) {
      throw new Error('Sponsor signatureAlgorithm must be a supported KeyAlgorithm');
    }
  }
  if (!(payer?.publicKey?.walletAddress?.length || payer?.publicKey?.single.length) ||
      !hasUserSignature || payer.nonce <= 0n || payer.publicKey.multisigSignatures.length) {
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
    if (base.expiresAt && !qualifyingMultisigSigner(signer)) {
      throw new Error('Explicit expiry requires a qualifying >= 2-signer multisig owner');
    }

    if (!('policy' in signer)) {
      if (isMessage(copy, MultisigWalletRegistrationSchema) || isMessage(copy, UpdateMultisigTXNSchema)) {
        throw new Error('Multisig transactions require a MultisigSigner');
      }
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
      if (isMessage(copy, WalletRegistrationSchema) ||
          isMessage(copy, ActivateWalletKeyTXNSchema) ||
          isMessage(copy, UpdateWalletKeysTXNSchema) ||
          isMessage(copy, ValidatorRegistrationSchema)) {
        throw new Error(`${copy.$typeName} requires a single 0x04 KalvoraSigner`);
      }
      base.signatureAlgorithm = KEY_ALGORITHM.UNSPECIFIED;
      if (isMessage(copy, MultisigWalletRegistrationSchema)) {
        if (!copy.policy) throw new Error('MultisigWalletRegistration requires a policy');
        const protoPolicy = fromProtoMultisigPolicy(copy.policy);
        if (!bytesEqual(encodeCanonicalMultisigPolicy(signer.policy), encodeCanonicalMultisigPolicy(protoPolicy)) ||
            !bytesEqual(deriveMultisigAddressV2(protoPolicy, copy.salt, copy.walletHash), base.publicKey.walletAddress ?? new Uint8Array())) {
          throw new Error('Invalid MultisigWalletRegistration policy or address');
        }
      } else if (isMessage(copy, UpdateMultisigTXNSchema)) {
        if (!copy.policy) throw new Error('UpdateMultisigTXN requires a replacement policy');
        fromProtoMultisigPolicy(copy.policy);
      }
    }

    const bytes = getTransactionSigningBytes(copy, selected);
    const proof = await signRegistered(base.publicKey, signer, bytes, base.chainId, !!base.expiresAt);
    if (base.expiresAt && !proof.qualifiesForExpiry) {
      throw new Error('Explicit expiry requires >= 2 valid signers and a satisfied >= 2-signer combination');
    }
    if ((isMessage(copy, MultisigWalletRegistrationSchema) || isMessage(copy, UpdateMultisigTXNSchema)) &&
        !proof.multisigSignatures.length) {
      throw new Error('Multisig transaction requires multisigSignatures');
    }
    if (proof.signature) base.signature = proof.signature;
    else delete base.signature;
    base.publicKey.multisigSignatures = proof.multisigSignatures;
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
    if (txn.base.publicKey?.multisigSignatures.length) throw new Error('CoinTXN base.publicKey.multisigSignatures must be empty');
    if (signers.length !== txn.auth.publicKey.length) throw new Error('Coin requires one signer per authorization slot');
    const copy = clone(CoinTXNSchema, txn);
    const original = toBinary(CoinTXNSchema, txn);
    const chainId = prepareBaseForSigning(copy, selected).chainId;
    const auth = copy.auth;
    if (!auth) throw new Error('Coin requires authorization slots');
    const authority = governanceCoinAuthority(copy);
    if (copy.base?.expiresAt && !signers.some((signer, i) => auth.publicKey[i]?.walletAddress && qualifyingMultisigSigner(signer))) {
      throw new Error('Explicit expiry requires a qualifying >= 2-signer multisig Coin input');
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
    } else {
      auth.signatureAlgorithm = [];
    }

    const txnBytes = getTransactionSigningBytes(copy, selected);
    const proofs = await Promise.all(auth.publicKey.map((key, i) => {
      const signer = signers[i];
      if (authority && key.governanceAuth !== undefined && signer === null) {
        return { signature: undefined, multisigSignatures: [], qualifiesForExpiry: false };
      }
      if (!signer) throw new Error(`Missing signer at index ${i}`);
      return signRegistered(key, signer, txnBytes, chainId, !!copy.base?.expiresAt);
    }));
    if (copy.base?.expiresAt && !proofs.some(proof => proof.qualifiesForExpiry)) {
      throw new Error('Explicit expiry requires a qualifying >= 2-signer multisig Coin input');
    }
    auth.signature = proofs.map(proof => proof.signature ?? new Uint8Array());
    auth.publicKey.forEach((key, i) => { key.multisigSignatures = proofs[i]?.multisigSignatures ?? []; });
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
