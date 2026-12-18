import { blake3 } from '@noble/hashes/blake3.js';
import { sha3_256, sha3_512, shake256 } from '@noble/hashes/sha3.js';
import bs58 from 'bs58';

import type { FalconVariant, WalletHash } from '../../../proto/generated/txn_pb.js';

import { isCanonicalPqcPublicKey, KEY_ALGORITHM } from './pqc-algorithms.js';

// Numeric IDs are shared with txn.proto. Keep the wallet-only entry free of protobuf runtime imports.
export const FALCON_VARIANT = { FALCON_512: 1, FALCON_1024: 2 } as const;
export const WALLET_HASH = {
  BLAKE3_256: 1, BLAKE3_512: 2, BLAKE3_1024: 3, BLAKE3_2048: 4, BLAKE3_4096: 5, BLAKE3_9001: 6,
  SHA3_256: 7, SHA3_512: 8, SHAKE256_1024: 9, SHAKE256_2048: 10, SHAKE256_4096: 11
} as const;

export function isValidWalletHash(walletHash: unknown): walletHash is WalletHash {
  return typeof walletHash === 'number' && Number.isInteger(walletHash) && walletHash >= 1 && walletHash <= 11;
}

export function falconVariantFromKey(rawPublicKey: Uint8Array): FalconVariant {
  if (!(rawPublicKey instanceof Uint8Array)) {
    throw new Error('Invalid Falcon public key');
  }
  if (rawPublicKey.length === 897 && rawPublicKey[0] === 0x09) {
    if (!isCanonicalPqcPublicKey(KEY_ALGORITHM.FN_DSA_512, rawPublicKey)) {
      throw new Error('Non-canonical Falcon public key coefficient');
    }
    return FALCON_VARIANT.FALCON_512;
  }
  if (rawPublicKey.length === 1793 && rawPublicKey[0] === 0x0a) {
    if (!isCanonicalPqcPublicKey(KEY_ALGORITHM.FN_DSA_1024, rawPublicKey)) {
      throw new Error('Non-canonical Falcon public key coefficient');
    }
    return FALCON_VARIANT.FALCON_1024;
  }
  throw new Error('Invalid Falcon public key length or header');
}

export function falconSignatureSize(variant: FalconVariant): number {
  if (variant === FALCON_VARIANT.FALCON_512) return 666;
  if (variant === FALCON_VARIANT.FALCON_1024) return 1280;
  throw new Error('Unknown Falcon variant');
}

/** Hash the complete raw Falcon key or the canonical policy descriptor once. */
export function hashWalletIdentity(bytes: Uint8Array, walletHash: WalletHash): Uint8Array {
  switch (walletHash) {
  case WALLET_HASH.BLAKE3_256: return blake3(bytes);
  case WALLET_HASH.BLAKE3_512: return blake3(bytes, { dkLen: 64 });
  case WALLET_HASH.BLAKE3_1024: return blake3(bytes, { dkLen: 128 });
  case WALLET_HASH.BLAKE3_2048: return blake3(bytes, { dkLen: 256 });
  case WALLET_HASH.BLAKE3_4096: return blake3(bytes, { dkLen: 512 });
  case WALLET_HASH.BLAKE3_9001: {
    const digest = blake3(bytes, { dkLen: 1126 });
    digest[1125] = (digest[1125] as number) & 0x80;
    return digest;
  }
  case WALLET_HASH.SHA3_256: return sha3_256(bytes);
  case WALLET_HASH.SHA3_512: return sha3_512(bytes);
  case WALLET_HASH.SHAKE256_1024: return shake256(bytes, { dkLen: 128 });
  case WALLET_HASH.SHAKE256_2048: return shake256(bytes, { dkLen: 256 });
  case WALLET_HASH.SHAKE256_4096: return shake256(bytes, { dkLen: 512 });
  default: throw new Error('Unknown wallet hash');
  }
}

export function deriveFalconAddress(rawPublicKey: Uint8Array, walletHash: WalletHash = WALLET_HASH.BLAKE3_256): Uint8Array {
  falconVariantFromKey(rawPublicKey);
  return hashWalletIdentity(rawPublicKey, walletHash);
}

export function isWalletAddressBytes(address: Uint8Array): boolean {
  if (address.length === 1126) return ((address[1125] as number) & 0x7f) === 0;
  return [32, 64, 128, 256, 512].includes(address.length);
}

/** Decode a wallet's display address. Base58 preserves every leading zero. */
export function decodeWalletAddress(address: string): Uint8Array {
  // Bound the input before base-x's quadratic conversion.
  if (typeof address !== 'string' || address.length < 32 || address.length > 1538) {
    throw new Error('Invalid wallet address length');
  }
  const raw = bs58.decode(address);
  if (!isWalletAddressBytes(raw)) throw new Error('Invalid wallet address width or padding');
  return raw;
}

export function isWalletAddress(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    decodeWalletAddress(value);
    return true;
  } catch {
    return false;
  }
}
