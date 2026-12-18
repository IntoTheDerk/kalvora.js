import { create } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import { ActivateWalletKeyTXNSchema, PublicKeyEntrySchema, type ActivateWalletKeyTXN } from '../../proto/generated/txn_pb.js';
import { isCanonicalPqcPublicKey, isSupportedKeyAlgorithm } from '../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress, isWalletAddressBytes } from '../shared/crypto/wallet-address.js';
import {
  isZeroMerkleRoot,
  verifyWalletMerkleProof,
  WALLET_LEAF_SALT_BYTES,
  WALLET_MERKLE_HASH_BYTES,
  WALLET_MERKLE_MAX_DEPTH,
  type ActivateWalletKeyInput
} from '../shared/crypto/wallet-merkle.js';
import { buildStandardTransaction, type StandardTXNOptions } from '../shared/tx/standard.js';

export type { ActivateWalletKeyInput } from '../shared/crypto/wallet-merkle.js';

function normalizeWalletAddress(address: string | Uint8Array): string {
  if (typeof address === 'string') {
    decodeWalletAddress(address);
    return address;
  }
  if (address instanceof Uint8Array && isWalletAddressBytes(address)) {
    return bs58.encode(address);
  }
  throw new Error('walletAddress must be a valid Base58 wallet address or canonical raw address bytes');
}

/** Build an unsigned `ActivateWalletKeyTXN` (`ACTIVATE_WALLET_KEY_TYPE = 26`). */
export async function buildActivateWalletKey(
  input: ActivateWalletKeyInput,
  options: StandardTXNOptions = {}
): Promise<ActivateWalletKeyTXN> {
  if (!input || typeof input !== 'object') {
    throw new Error('buildActivateWalletKey: input object is required');
  }
  if (options.expiresAt !== undefined) {
    throw new Error('ActivateWalletKeyTXN cannot carry expiresAt');
  }
  const walletAddress = normalizeWalletAddress(input.walletAddress);
  const { key, leafSalt, leafIndex, merkleProof, expectedMerkleRoot } = input;
  if (!key || !isSupportedKeyAlgorithm(key.algorithm)) {
    throw new Error('ActivateWalletKeyTXN requires a supported KeyAlgorithm (1..9)');
  }
  if (!isCanonicalPqcPublicKey(key.algorithm, key.rawPublicKey)) {
    throw new Error('ActivateWalletKeyTXN key.rawPublicKey is not canonical for its KeyAlgorithm');
  }
  if (!(leafSalt instanceof Uint8Array) || leafSalt.length !== WALLET_LEAF_SALT_BYTES) {
    throw new Error(`leafSalt must be exactly ${WALLET_LEAF_SALT_BYTES} bytes`);
  }
  if (!Array.isArray(merkleProof) || merkleProof.length > WALLET_MERKLE_MAX_DEPTH) {
    throw new Error(`merkleProof depth must not exceed ${WALLET_MERKLE_MAX_DEPTH}`);
  }
  for (const [i, sibling] of merkleProof.entries()) {
    if (!(sibling instanceof Uint8Array) || sibling.length !== WALLET_MERKLE_HASH_BYTES) {
      throw new Error(`merkleProof[${i}] must be exactly ${WALLET_MERKLE_HASH_BYTES} bytes`);
    }
  }
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= (1 << merkleProof.length)) {
    throw new Error('leafIndex is out of range for the provided Merkle proof depth');
  }
  if (expectedMerkleRoot !== undefined) {
    if (
      !(expectedMerkleRoot instanceof Uint8Array) ||
      expectedMerkleRoot.length !== WALLET_MERKLE_HASH_BYTES ||
      isZeroMerkleRoot(expectedMerkleRoot)
    ) {
      throw new Error('expectedMerkleRoot must be 32 non-zero bytes');
    }
    if (!verifyWalletMerkleProof({
      algorithm: key.algorithm,
      rawPublicKey: key.rawPublicKey,
      leafSalt,
      leafIndex,
      merkleProof,
      expectedRoot: expectedMerkleRoot
    })) {
      throw new Error('ActivateWalletKeyTXN Merkle proof does not verify against expectedMerkleRoot');
    }
  }

  return buildStandardTransaction({
    operation: 'buildActivateWalletKey',
    schema: ActivateWalletKeyTXNSchema,
    publicKeyId: walletAddress,
    signatureAlgorithm: key.algorithm,
    fields: {
      key: create(PublicKeyEntrySchema, {
        algorithm: key.algorithm,
        rawPublicKey: key.rawPublicKey.slice()
      }),
      leafSalt: leafSalt.slice(),
      leafIndex,
      merkleProof: merkleProof.map(sibling => sibling.slice())
    },
    options
  });
}
