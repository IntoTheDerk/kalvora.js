import { create } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import {
  MultiKeyRegistrationSchema,
  PublicKeyEntrySchema,
  WalletHash,
  WalletRegistrationSchema
} from '../../proto/generated/txn_pb.js';
import { isCanonicalPqcPublicKey, isSupportedKeyAlgorithm } from '../shared/crypto/pqc-algorithms.js';
import { isValidWalletHash } from '../shared/crypto/wallet-address.js';
import {
  deriveMerkleWalletAddress,
  isZeroMerkleRoot,
  verifyWalletMerkleProof,
  WALLET_LEAF_SALT_BYTES,
  WALLET_MERKLE_HASH_BYTES,
  WALLET_MERKLE_MAX_DEPTH,
  type MultiKeyRegistrationInput
} from '../shared/crypto/wallet-merkle.js';
import { buildStandardTransaction, type StandardTXNOptions } from '../shared/tx/standard.js';

export { buildActivateWalletKey, type ActivateWalletKeyInput } from './activate-key.js';
export { buildMultisigWalletRegistration, type MultisigWalletRegistrationInput } from './register-multisig.js';
export { buildUpdateMultisig, type UpdateMultisigInput } from './update-multisig.js';
export {
  buildUpdateWalletKeys,
  createSignedDirectKeyBinding,
  type DirectKeyBindingCredential,
  type DirectKeyBindingInput,
  type DirectKeyBindingTarget,
  type UpdateWalletKeysInput
} from './update-keys.js';

export * from './multisig.js';

export type WalletRegistrationInput = {
  walletHash?: WalletHash;
  multiPqc: MultiKeyRegistrationInput;
};

function validateMultiPqcRegistration(multiPqc: MultiKeyRegistrationInput): void {
  if (!multiPqc || typeof multiPqc !== 'object') {
    throw new Error('multiPqc registration input is required');
  }
  const { merkleRoot, initialKey, leafSalt, leafIndex, merkleProof } = multiPqc;
  if (!(merkleRoot instanceof Uint8Array) || merkleRoot.length !== WALLET_MERKLE_HASH_BYTES || isZeroMerkleRoot(merkleRoot)) {
    throw new Error('multiPqc.merkleRoot must be 32 non-zero bytes');
  }
  if (!initialKey || !isSupportedKeyAlgorithm(initialKey.algorithm)) {
    throw new Error('multiPqc.initialKey requires a supported KeyAlgorithm (1..9)');
  }
  if (!isCanonicalPqcPublicKey(initialKey.algorithm, initialKey.rawPublicKey)) {
    throw new Error('multiPqc.initialKey.rawPublicKey is not canonical for its KeyAlgorithm');
  }
  if (!(leafSalt instanceof Uint8Array) || leafSalt.length !== WALLET_LEAF_SALT_BYTES) {
    throw new Error(`multiPqc.leafSalt must be exactly ${WALLET_LEAF_SALT_BYTES} bytes`);
  }
  if (!Array.isArray(merkleProof) || merkleProof.length > WALLET_MERKLE_MAX_DEPTH) {
    throw new Error(`multiPqc.merkleProof depth must not exceed ${WALLET_MERKLE_MAX_DEPTH}`);
  }
  if (!verifyWalletMerkleProof({
    algorithm: initialKey.algorithm,
    rawPublicKey: initialKey.rawPublicKey,
    leafSalt,
    leafIndex,
    merkleProof,
    expectedRoot: merkleRoot
  })) {
    throw new Error('Invalid MultiKeyRegistration Merkle proof');
  }
}

/** Build an unsigned `0x04` personal `WalletRegistration`. A fresh address signs with nonce one. */
export async function buildWalletRegistration(input: WalletRegistrationInput, options: StandardTXNOptions = {}) {
  const walletHash = input.walletHash ?? WalletHash.BLAKE3_256;
  if (!isValidWalletHash(walletHash)) throw new Error('Unknown wallet hash');
  if (options.expiresAt !== undefined) {
    throw new Error('WalletRegistration (0x04 multiPqc) cannot carry base.expiresAt');
  }

  validateMultiPqcRegistration(input.multiPqc);
  const { merkleRoot, initialKey, leafSalt, leafIndex, merkleProof } = input.multiPqc;
  const address = deriveMerkleWalletAddress(merkleRoot, walletHash);
  return buildStandardTransaction({
    operation: 'buildWalletRegistration',
    schema: WalletRegistrationSchema,
    publicKeyId: bs58.encode(address),
    signatureAlgorithm: initialKey.algorithm,
    fields: {
      walletHash,
      identity: {
        case: 'multiPqc',
        value: create(MultiKeyRegistrationSchema, {
          merkleRoot: merkleRoot.slice(),
          initialKey: create(PublicKeyEntrySchema, {
            algorithm: initialKey.algorithm,
            rawPublicKey: initialKey.rawPublicKey.slice()
          }),
          leafSalt: leafSalt.slice(),
          leafIndex,
          merkleProof: merkleProof.map(sibling => sibling.slice())
        })
      }
    },
    options
  });
}
