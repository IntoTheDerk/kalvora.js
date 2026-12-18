import { sha3_256 } from '@noble/hashes/sha3.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';

import type { WalletHash } from '../../../proto/generated/txn_pb.js';

import {
  getPqcPublicKey,
  isCanonicalPqcPublicKey,
  isSupportedKeyAlgorithm,
  signPqc,
  type SupportedKeyAlgorithm,
  verifyPqcSignature
} from './pqc-algorithms.js';
import { hashWalletIdentity, isValidWalletHash, WALLET_HASH } from './wallet-address.js';

export const WALLET_MERKLE_MAX_DEPTH = 8;
export const WALLET_MERKLE_MAX_LEAVES = 256;
export const WALLET_MERKLE_HASH_BYTES = 32;
export const WALLET_LEAF_SALT_BYTES = 32;
export const DIRECT_KEY_BINDING_NONCE_BYTES = 32;
export const ZERO_LEAF_SALT: Uint8Array = new Uint8Array(WALLET_LEAF_SALT_BYTES);

const EMPTY_DOMAIN = concatBytes(Uint8Array.of(0x00), utf8ToBytes('KAL_KEY_EMPTY_V1'));
const LEAF_DOMAIN = concatBytes(Uint8Array.of(0x00), utf8ToBytes('KAL_KEY_LEAF_V1'));
const NODE_DOMAIN = concatBytes(Uint8Array.of(0x01), utf8ToBytes('KAL_KEY_NODE_V1'));
const MERKLE_ADDRESS_DOMAIN = utf8ToBytes('KAL_WALLET_MERKLE_V1');
const DIRECT_KEY_BIND_DOMAIN = utf8ToBytes('KAL_KEY_BIND_V1');

export interface PublicKeyEntryInput {
  readonly algorithm: SupportedKeyAlgorithm;
  readonly rawPublicKey: Uint8Array;
}

export interface WalletMerkleEntry {
  readonly algorithm: SupportedKeyAlgorithm;
  readonly rawPublicKey: Uint8Array;
  readonly leafSalt: Uint8Array;
}

export interface WalletMerkleLeaf {
  readonly algorithm: SupportedKeyAlgorithm;
  readonly rawPublicKey: Uint8Array;
  readonly leafSalt: Uint8Array;
  readonly leafIndex: number;
  readonly merkleProof: readonly Uint8Array[];
}

export interface WalletMerkleTree {
  readonly root: Uint8Array;
  readonly depth: number;
  readonly leaves: readonly WalletMerkleLeaf[];
}

export interface VerifyWalletMerkleProofInput {
  readonly algorithm: number;
  readonly rawPublicKey: Uint8Array;
  readonly leafSalt: Uint8Array;
  readonly leafIndex: number;
  readonly merkleProof: readonly Uint8Array[];
  readonly expectedRoot: Uint8Array;
}

export interface MultiKeyRegistrationInput {
  readonly merkleRoot: Uint8Array;
  readonly initialKey: PublicKeyEntryInput;
  readonly leafSalt: Uint8Array;
  readonly leafIndex: number;
  readonly merkleProof: readonly Uint8Array[];
}

export interface ActivateWalletKeyInput {
  readonly walletAddress: string | Uint8Array;
  readonly key: PublicKeyEntryInput;
  readonly leafSalt: Uint8Array;
  readonly leafIndex: number;
  readonly merkleProof: readonly Uint8Array[];
  readonly expectedMerkleRoot?: Uint8Array;
}

export interface DirectKeyBindingParams {
  readonly chainId: Uint8Array;
  readonly walletAddress: Uint8Array;
  readonly baseNonce: bigint | number;
  readonly algorithm: SupportedKeyAlgorithm;
  readonly rawPublicKey: Uint8Array;
  readonly bindingNonce: Uint8Array;
}

export interface DirectKeyBindingInput {
  readonly key: PublicKeyEntryInput;
  readonly bindingNonce: Uint8Array;
  readonly ownershipSignature: Uint8Array;
}

function encodeU16Be(value: number): Uint8Array {
  return Uint8Array.of((value >>> 8) & 0xff, value & 0xff);
}

function encodeU64Be(value: bigint | number): Uint8Array {
  let big: bigint;
  if (typeof value === 'bigint') {
    big = value;
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    big = BigInt(value);
  } else {
    throw new Error('baseNonce must be a positive safe integer or bigint');
  }
  if (big <= 0n || big > 0xffffffffffffffffn) {
    throw new RangeError('baseNonce must be in [1, 2^64 - 1]');
  }
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, big, false);
  return buf;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
}

export function isZeroMerkleRoot(root: Uint8Array): boolean {
  if (!(root instanceof Uint8Array) || root.length !== WALLET_MERKLE_HASH_BYTES) return false;
  let acc = 0;
  for (let i = 0; i < root.length; i++) {
    acc |= root[i] as number;
  }
  return acc === 0;
}

export function emptyWalletLeafHash(): Uint8Array {
  return sha3_256(EMPTY_DOMAIN);
}

export function computeWalletLeafHash(
  algorithm: SupportedKeyAlgorithm,
  rawPublicKey: Uint8Array,
  leafSalt: Uint8Array
): Uint8Array {
  if (!isSupportedKeyAlgorithm(algorithm)) {
    throw new Error(`Unsupported KeyAlgorithm: ${String(algorithm)}`);
  }
  if (!isCanonicalPqcPublicKey(algorithm, rawPublicKey)) {
    throw new Error('Non-canonical PQC public key for wallet leaf');
  }
  if (!(leafSalt instanceof Uint8Array) || leafSalt.length !== WALLET_LEAF_SALT_BYTES) {
    throw new Error(`leafSalt must be exactly ${WALLET_LEAF_SALT_BYTES} bytes`);
  }
  return sha3_256(concatBytes(LEAF_DOMAIN, encodeU16Be(algorithm), rawPublicKey, leafSalt));
}

export function computeWalletNodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (!(left instanceof Uint8Array) || left.length !== WALLET_MERKLE_HASH_BYTES) {
    throw new Error(`Left Merkle node must be ${WALLET_MERKLE_HASH_BYTES} bytes`);
  }
  if (!(right instanceof Uint8Array) || right.length !== WALLET_MERKLE_HASH_BYTES) {
    throw new Error(`Right Merkle node must be ${WALLET_MERKLE_HASH_BYTES} bytes`);
  }
  return sha3_256(concatBytes(NODE_DOMAIN, left, right));
}

export function buildWalletMerkleTree(entries: readonly WalletMerkleEntry[]): WalletMerkleTree {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > WALLET_MERKLE_MAX_LEAVES) {
    throw new Error(`Wallet Merkle tree requires 1..${WALLET_MERKLE_MAX_LEAVES} entries`);
  }

  const normalized = entries.map(entry => {
    if (!isSupportedKeyAlgorithm(entry.algorithm)) {
      throw new Error(`Unsupported KeyAlgorithm: ${String(entry.algorithm)}`);
    }
    if (!isCanonicalPqcPublicKey(entry.algorithm, entry.rawPublicKey)) {
      throw new Error(`Non-canonical public key for algorithm ${entry.algorithm}`);
    }
    if (!(entry.leafSalt instanceof Uint8Array) || entry.leafSalt.length !== WALLET_LEAF_SALT_BYTES) {
      throw new Error(`leafSalt must be exactly ${WALLET_LEAF_SALT_BYTES} bytes`);
    }
    return {
      algorithm: entry.algorithm,
      rawPublicKey: entry.rawPublicKey.slice(),
      leafSalt: entry.leafSalt.slice()
    };
  });

  normalized.sort((a, b) => a.algorithm - b.algorithm);
  for (let i = 1; i < normalized.length; i++) {
    const prev = normalized[i - 1];
    const curr = normalized[i];
    if (prev && curr && prev.algorithm === curr.algorithm) {
      throw new Error(`Duplicate KeyAlgorithm in wallet Merkle tree: ${curr.algorithm}`);
    }
  }

  let width = 1;
  let depth = 0;
  while (width < normalized.length) {
    width <<= 1;
    depth += 1;
  }
  if (depth > WALLET_MERKLE_MAX_DEPTH) {
    throw new Error(`Wallet Merkle tree depth exceeds ${WALLET_MERKLE_MAX_DEPTH}`);
  }

  const emptyLeaf = emptyWalletLeafHash();
  const level0: Uint8Array[] = normalized.map(entry =>
    computeWalletLeafHash(entry.algorithm, entry.rawPublicKey, entry.leafSalt)
  );
  while (level0.length < width) {
    level0.push(emptyLeaf.slice());
  }

  const levels: Uint8Array[][] = [level0];
  for (let lvl = 0; lvl < depth; lvl++) {
    const prev = levels[lvl];
    if (!prev) throw new Error('Internal Merkle construction error');
    const next: Uint8Array[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      const left = prev[i];
      const right = prev[i + 1];
      if (!left || !right) throw new Error('Internal Merkle construction error');
      next.push(computeWalletNodeHash(left, right));
    }
    levels.push(next);
  }

  const root = levels[depth]?.[0];
  if (!root || isZeroMerkleRoot(root)) {
    throw new Error('Computed invalid zero wallet Merkle root');
  }

  const leaves: WalletMerkleLeaf[] = normalized.map((entry, idx) => {
    const merkleProof: Uint8Array[] = [];
    for (let lvl = 0; lvl < depth; lvl++) {
      const siblingIdx = (idx >> lvl) ^ 1;
      const sibling = levels[lvl]?.[siblingIdx];
      if (!sibling) throw new Error('Internal Merkle proof construction error');
      merkleProof.push(sibling.slice());
    }
    return {
      algorithm: entry.algorithm,
      rawPublicKey: entry.rawPublicKey,
      leafSalt: entry.leafSalt,
      leafIndex: idx,
      merkleProof
    };
  });

  return {
    root: root.slice(),
    depth,
    leaves
  };
}

export function verifyWalletMerkleProof(input: VerifyWalletMerkleProofInput): boolean {
  try {
    const { algorithm, rawPublicKey, leafSalt, leafIndex, merkleProof, expectedRoot } = input;
    if (!(expectedRoot instanceof Uint8Array) || expectedRoot.length !== WALLET_MERKLE_HASH_BYTES) {
      return false;
    }
    if (isZeroMerkleRoot(expectedRoot)) return false;
    if (!Array.isArray(merkleProof)) return false;
    const depth = merkleProof.length;
    if (depth > WALLET_MERKLE_MAX_DEPTH) return false;
    if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= (1 << depth)) return false;
    if (!(leafSalt instanceof Uint8Array) || leafSalt.length !== WALLET_LEAF_SALT_BYTES) return false;
    if (!isSupportedKeyAlgorithm(algorithm) || !isCanonicalPqcPublicKey(algorithm, rawPublicKey)) return false;

    let current = computeWalletLeafHash(algorithm, rawPublicKey, leafSalt);
    for (let level = 0; level < depth; level++) {
      const sibling = merkleProof[level];
      if (!(sibling instanceof Uint8Array) || sibling.length !== WALLET_MERKLE_HASH_BYTES) {
        return false;
      }
      const isRightChild = ((leafIndex >> level) & 1) !== 0;
      current = isRightChild
        ? computeWalletNodeHash(sibling, current)
        : computeWalletNodeHash(current, sibling);
    }
    return constantTimeEqual(current, expectedRoot);
  } catch {
    return false;
  }
}

export function deriveMerkleWalletAddress(
  merkleRoot: Uint8Array,
  walletHash: WalletHash = WALLET_HASH.BLAKE3_256
): Uint8Array {
  if (!(merkleRoot instanceof Uint8Array) || merkleRoot.length !== WALLET_MERKLE_HASH_BYTES) {
    throw new Error(`merkleRoot must be ${WALLET_MERKLE_HASH_BYTES} bytes`);
  }
  if (isZeroMerkleRoot(merkleRoot)) {
    throw new Error('merkleRoot cannot be all zeros');
  }
  if (!isValidWalletHash(walletHash)) {
    throw new Error(`Unknown wallet hash: ${String(walletHash)}`);
  }
  return hashWalletIdentity(concatBytes(MERKLE_ADDRESS_DOMAIN, merkleRoot), walletHash);
}

export function deriveSingleKeyMerkleRoot(
  algorithm: SupportedKeyAlgorithm,
  rawPublicKey: Uint8Array,
  leafSalt: Uint8Array = ZERO_LEAF_SALT
): Uint8Array {
  const root = computeWalletLeafHash(algorithm, rawPublicKey, leafSalt);
  if (isZeroMerkleRoot(root)) {
    throw new Error('Derived invalid zero Merkle root');
  }
  return root;
}

export function deriveSingleKeyMerkleAddress(
  algorithm: SupportedKeyAlgorithm,
  rawPublicKey: Uint8Array,
  options: { readonly leafSalt?: Uint8Array; readonly walletHash?: WalletHash } = {}
): Uint8Array {
  const leafSalt = options.leafSalt ?? ZERO_LEAF_SALT;
  const walletHash = options.walletHash ?? WALLET_HASH.BLAKE3_256;
  return deriveMerkleWalletAddress(
    deriveSingleKeyMerkleRoot(algorithm, rawPublicKey, leafSalt),
    walletHash
  );
}

export function computeDirectKeyBindingDigest(params: DirectKeyBindingParams): Uint8Array {
  const { chainId, walletAddress, baseNonce, algorithm, rawPublicKey, bindingNonce } = params;
  if (!(chainId instanceof Uint8Array) || chainId.length === 0) {
    throw new Error('chainId must be a non-empty Uint8Array');
  }
  if (!(walletAddress instanceof Uint8Array) || walletAddress.length === 0) {
    throw new Error('walletAddress must be a non-empty Uint8Array');
  }
  const nonceBytes = encodeU64Be(baseNonce);
  if (!isSupportedKeyAlgorithm(algorithm)) {
    throw new Error(`Unsupported KeyAlgorithm: ${String(algorithm)}`);
  }
  if (!isCanonicalPqcPublicKey(algorithm, rawPublicKey)) {
    throw new Error('Non-canonical public key for DirectKeyBinding');
  }
  if (!(bindingNonce instanceof Uint8Array) || bindingNonce.length !== DIRECT_KEY_BINDING_NONCE_BYTES) {
    throw new Error(`bindingNonce must be exactly ${DIRECT_KEY_BINDING_NONCE_BYTES} bytes`);
  }

  return sha3_256(
    concatBytes(
      DIRECT_KEY_BIND_DOMAIN,
      chainId,
      walletAddress,
      nonceBytes,
      encodeU16Be(algorithm),
      rawPublicKey,
      bindingNonce
    )
  );
}

export function signDirectKeyBinding(params: DirectKeyBindingParams, secretKey: Uint8Array): Uint8Array {
  const derivedPk = getPqcPublicKey(params.algorithm, secretKey);
  if (!constantTimeEqual(derivedPk, params.rawPublicKey)) {
    throw new Error('Secret key does not match DirectKeyBinding rawPublicKey');
  }
  const digest = computeDirectKeyBindingDigest(params);
  return signPqc(params.algorithm, digest, secretKey);
}

export function verifyDirectKeyBinding(
  params: DirectKeyBindingParams,
  ownershipSignature: Uint8Array
): boolean {
  try {
    const digest = computeDirectKeyBindingDigest(params);
    return verifyPqcSignature(params.algorithm, params.rawPublicKey, digest, ownershipSignature);
  } catch {
    return false;
  }
}
