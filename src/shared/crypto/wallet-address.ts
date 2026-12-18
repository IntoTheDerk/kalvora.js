import { blake3 } from '@noble/hashes/blake3.js';
import { sha3_256, sha3_512, shake256 } from '@noble/hashes/sha3.js';
import bs58 from 'bs58';

import type { WalletHash } from '../../../proto/generated/txn_pb.js';

// Numeric IDs are shared with txn.proto. Keep the wallet-only entry free of protobuf runtime imports.
export const WALLET_HASH = {
  BLAKE3_256: 1,
  BLAKE3_512: 2,
  BLAKE3_1024: 3,
  BLAKE3_2048: 4,
  BLAKE3_4096: 5,
  BLAKE3_9001: 6,
  SHA3_256: 7,
  SHA3_512: 8,
  SHAKE256_1024: 9,
  SHAKE256_2048: 10,
  SHAKE256_4096: 11
} as const;

export function isValidWalletHash(walletHash: unknown): walletHash is WalletHash {
  return typeof walletHash === 'number' && Number.isInteger(walletHash) && walletHash >= 1 && walletHash <= 11;
}

/** Hash a canonical wallet identity preimage (e.g. Merkle root or policy descriptor) once. */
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
