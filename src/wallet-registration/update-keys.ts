import { create } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import {
  DirectKeyBindingSchema,
  PublicKeyEntrySchema,
  UpdateWalletKeysTXNSchema,
  type DirectKeyBinding,
  type UpdateWalletKeysTXN
} from '../../proto/generated/txn_pb.js';
import { decodeWalletAddress, isWalletAddressBytes } from '../shared/crypto/falcon-address.js';
import {
  isCanonicalPqcPublicKey,
  isCanonicalPqcSignature,
  isSupportedKeyAlgorithm,
  type SupportedKeyAlgorithm
} from '../shared/crypto/pqc-algorithms.js';
import {
  computeDirectKeyBindingDigest,
  DIRECT_KEY_BINDING_NONCE_BYTES,
  isZeroMerkleRoot,
  signDirectKeyBinding,
  verifyDirectKeyBinding,
  WALLET_MERKLE_HASH_BYTES,
  type DirectKeyBindingInput
} from '../shared/crypto/wallet-merkle.js';
import { buildStandardTransaction, type StandardTXNOptions } from '../shared/tx/standard.js';
import { bytesEqual } from '../shared/utils/byte-utils.js';

export type { DirectKeyBindingInput } from '../shared/crypto/wallet-merkle.js';

export interface UpdateWalletKeysInput {
  readonly walletAddress: string | Uint8Array;
  readonly signingAlgorithm: SupportedKeyAlgorithm;
  readonly newMerkleRoot?: Uint8Array;
  readonly clearMerkleRoot?: boolean;
  readonly addKeys?: readonly DirectKeyBindingInput[];
  readonly rotateKeys?: readonly DirectKeyBindingInput[];
  readonly removeAlgorithms?: readonly SupportedKeyAlgorithm[];
}

export interface DirectKeyBindingTarget {
  readonly chainId: Uint8Array;
  readonly walletAddress: string | Uint8Array;
  readonly baseNonce: bigint | number;
  readonly algorithm: SupportedKeyAlgorithm;
  readonly rawPublicKey: Uint8Array;
  readonly bindingNonce?: Uint8Array;
}

export type DirectKeyBindingCredential =
  | Uint8Array
  | {
      signDirectKeyBinding(params: {
        chainId: Uint8Array;
        walletAddress?: Uint8Array;
        baseNonce: bigint | number;
        bindingNonce?: Uint8Array;
      }): Promise<DirectKeyBindingInput>;
    }
  | {
      sign(digest: Uint8Array): Promise<Uint8Array>;
    };

function normalizeAddress(address: string | Uint8Array): { base58: string; raw: Uint8Array } {
  if (typeof address === 'string') {
    return { base58: address, raw: decodeWalletAddress(address) };
  }
  if (address instanceof Uint8Array && isWalletAddressBytes(address)) {
    const raw = address.slice();
    return { base58: bs58.encode(raw), raw };
  }
  throw new Error('walletAddress must be a valid Base58 wallet address or canonical raw address bytes');
}

function randomBindingNonce(): Uint8Array {
  const nonce = new Uint8Array(DIRECT_KEY_BINDING_NONCE_BYTES);
  globalThis.crypto.getRandomValues(nonce);
  return nonce;
}

/**
 * Create a signed `DirectKeyBinding` over `KAL_KEY_BIND_V1` BEFORE computing `base.signature`.
 * Accepts a raw secret key (`Uint8Array`), a `PqcKey`-like object with `signDirectKeyBinding`,
 * or a digest signer `{ sign(digest) }`.
 */
export async function createSignedDirectKeyBinding(
  target: DirectKeyBindingTarget,
  credential: DirectKeyBindingCredential
): Promise<DirectKeyBindingInput> {
  if (!target || typeof target !== 'object') {
    throw new Error('createSignedDirectKeyBinding: target is required');
  }
  const { raw: walletAddress } = normalizeAddress(target.walletAddress);
  if (!(target.chainId instanceof Uint8Array) || target.chainId.length !== 32) {
    throw new Error('chainId must be a 32-byte Uint8Array');
  }
  if (!isSupportedKeyAlgorithm(target.algorithm)) {
    throw new Error(`Unsupported DirectKeyBinding KeyAlgorithm: ${String(target.algorithm)}`);
  }
  if (!isCanonicalPqcPublicKey(target.algorithm, target.rawPublicKey)) {
    throw new Error('DirectKeyBinding rawPublicKey is not canonical for its KeyAlgorithm');
  }
  const bindingNonce = target.bindingNonce !== undefined ? target.bindingNonce.slice() : randomBindingNonce();
  if (!(bindingNonce instanceof Uint8Array) || bindingNonce.length !== DIRECT_KEY_BINDING_NONCE_BYTES) {
    throw new Error(`bindingNonce must be exactly ${DIRECT_KEY_BINDING_NONCE_BYTES} bytes`);
  }

  const params = {
    chainId: target.chainId,
    walletAddress,
    baseNonce: target.baseNonce,
    algorithm: target.algorithm,
    rawPublicKey: target.rawPublicKey.slice(),
    bindingNonce
  };

  let ownershipSignature: Uint8Array;
  if (credential instanceof Uint8Array) {
    ownershipSignature = signDirectKeyBinding(params, credential);
  } else if (credential && typeof credential === 'object' && 'signDirectKeyBinding' in credential) {
    const signed = await credential.signDirectKeyBinding({
      chainId: params.chainId,
      walletAddress: params.walletAddress,
      baseNonce: params.baseNonce,
      bindingNonce: params.bindingNonce
    });
    if (signed.key.algorithm !== params.algorithm || !bytesEqual(signed.key.rawPublicKey, params.rawPublicKey)) {
      throw new Error('Credential key does not match DirectKeyBinding target key');
    }
    if (!bytesEqual(signed.bindingNonce, params.bindingNonce)) {
      throw new Error('Credential bindingNonce mismatch');
    }
    ownershipSignature = signed.ownershipSignature.slice();
  } else if (credential && typeof credential === 'object' && 'sign' in credential) {
    const digest = computeDirectKeyBindingDigest(params);
    ownershipSignature = (await credential.sign(digest)).slice();
  } else {
    throw new Error('DirectKeyBinding credential must be a secret key, PqcKey, or digest signer');
  }

  if (!verifyDirectKeyBinding(params, ownershipSignature)) {
    throw new Error('Generated DirectKeyBinding ownershipSignature failed verification');
  }

  return {
    key: {
      algorithm: params.algorithm,
      rawPublicKey: params.rawPublicKey
    },
    bindingNonce,
    ownershipSignature
  };
}

function validateAndCloneBinding(
  binding: DirectKeyBindingInput,
  label: string,
  seenAlgorithms: Set<SupportedKeyAlgorithm>
): DirectKeyBinding {
  if (!binding || typeof binding !== 'object' || !binding.key) {
    throw new Error(`${label} entry must include key`);
  }
  const { algorithm, rawPublicKey } = binding.key;
  if (!isSupportedKeyAlgorithm(algorithm)) {
    throw new Error(`${label} contains unsupported KeyAlgorithm: ${String(algorithm)}`);
  }
  if (seenAlgorithms.has(algorithm)) {
    throw new Error(`Duplicate KeyAlgorithm ${algorithm} across addKeys/rotateKeys/removeAlgorithms`);
  }
  seenAlgorithms.add(algorithm);
  if (!isCanonicalPqcPublicKey(algorithm, rawPublicKey)) {
    throw new Error(`${label} rawPublicKey is not canonical for KeyAlgorithm ${algorithm}`);
  }
  if (!(binding.bindingNonce instanceof Uint8Array) || binding.bindingNonce.length !== DIRECT_KEY_BINDING_NONCE_BYTES) {
    throw new Error(`${label} bindingNonce must be ${DIRECT_KEY_BINDING_NONCE_BYTES} bytes`);
  }
  if (!(binding.ownershipSignature instanceof Uint8Array)) {
    throw new Error(`${label} ownershipSignature must be a Uint8Array`);
  }
  if (binding.ownershipSignature.length > 0 && !isCanonicalPqcSignature(algorithm, binding.ownershipSignature)) {
    throw new Error(`${label} ownershipSignature is not canonical for KeyAlgorithm ${algorithm}`);
  }
  return create(DirectKeyBindingSchema, {
    key: create(PublicKeyEntrySchema, {
      algorithm,
      rawPublicKey: rawPublicKey.slice()
    }),
    bindingNonce: binding.bindingNonce.slice(),
    ownershipSignature: binding.ownershipSignature.slice()
  });
}

/** Build an unsigned `UpdateWalletKeysTXN` (`UPDATE_WALLET_KEYS_TYPE = 27`). */
export async function buildUpdateWalletKeys(
  input: UpdateWalletKeysInput,
  options: StandardTXNOptions = {}
): Promise<UpdateWalletKeysTXN> {
  if (!input || typeof input !== 'object') {
    throw new Error('buildUpdateWalletKeys: input object is required');
  }
  if (options.expiresAt !== undefined) {
    throw new Error('UpdateWalletKeysTXN cannot carry expiresAt');
  }
  const { base58: walletAddress, raw: walletAddressBytes } = normalizeAddress(input.walletAddress);
  if (!isSupportedKeyAlgorithm(input.signingAlgorithm)) {
    throw new Error('UpdateWalletKeysTXN requires a supported signingAlgorithm (1..9)');
  }

  const newMerkleRoot = input.newMerkleRoot;
  const hasNewRoot = newMerkleRoot !== undefined;
  const clearRoot = input.clearMerkleRoot === true;
  if (hasNewRoot && clearRoot) {
    throw new Error('newMerkleRoot and clearMerkleRoot are mutually exclusive');
  }
  if (hasNewRoot) {
    if (
      !(newMerkleRoot instanceof Uint8Array) ||
      newMerkleRoot.length !== WALLET_MERKLE_HASH_BYTES ||
      isZeroMerkleRoot(newMerkleRoot)
    ) {
      throw new Error('newMerkleRoot must be 32 non-zero bytes');
    }
  }

  const addKeysInput = input.addKeys ?? [];
  const rotateKeysInput = input.rotateKeys ?? [];
  const removeInput = input.removeAlgorithms ?? [];
  if (!hasNewRoot && !clearRoot && addKeysInput.length === 0 && rotateKeysInput.length === 0 && removeInput.length === 0) {
    throw new Error('UpdateWalletKeysTXN requires at least one mutation');
  }
  if (addKeysInput.length + rotateKeysInput.length > 64) {
    throw new Error('UpdateWalletKeysTXN exceeds maximum 64 direct key bindings');
  }

  const seenAlgorithms = new Set<SupportedKeyAlgorithm>();
  const addKeys = addKeysInput.map((b, i) => validateAndCloneBinding(b, `addKeys[${i}]`, seenAlgorithms));
  const rotateKeys = rotateKeysInput.map((b, i) => validateAndCloneBinding(b, `rotateKeys[${i}]`, seenAlgorithms));
  const removeAlgorithms: SupportedKeyAlgorithm[] = [];
  for (const [i, algo] of removeInput.entries()) {
    if (!isSupportedKeyAlgorithm(algo)) {
      throw new Error(`removeAlgorithms[${i}] contains unsupported KeyAlgorithm: ${String(algo)}`);
    }
    if (seenAlgorithms.has(algo)) {
      throw new Error(`Duplicate KeyAlgorithm ${algo} across addKeys/rotateKeys/removeAlgorithms`);
    }
    seenAlgorithms.add(algo);
    removeAlgorithms.push(algo);
  }

  const txn = await buildStandardTransaction({
    operation: 'buildUpdateWalletKeys',
    schema: UpdateWalletKeysTXNSchema,
    publicKeyId: walletAddress,
    signatureAlgorithm: input.signingAlgorithm,
    fields: {
      ...(hasNewRoot ? { newMerkleRoot: newMerkleRoot.slice() } : {}),
      clearMerkleRoot: clearRoot,
      addKeys,
      rotateKeys,
      removeAlgorithms
    },
    options
  });

  if (txn.base) {
    for (const binding of [...txn.addKeys, ...txn.rotateKeys]) {
      if (binding.ownershipSignature.length > 0 && binding.key) {
        const ok = verifyDirectKeyBinding(
          {
            chainId: txn.base.chainId,
            walletAddress: walletAddressBytes,
            baseNonce: txn.base.nonce,
            algorithm: binding.key.algorithm as SupportedKeyAlgorithm,
            rawPublicKey: binding.key.rawPublicKey,
            bindingNonce: binding.bindingNonce
          },
          binding.ownershipSignature
        );
        if (!ok) {
          throw new Error('Invalid DirectKeyBinding ownershipSignature for UpdateWalletKeysTXN');
        }
      }
    }
  }

  return txn;
}
