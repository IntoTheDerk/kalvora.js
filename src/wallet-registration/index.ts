import { create } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import {
  MultiKeyRegistrationSchema,
  PublicKeyEntrySchema,
  WalletHash,
  WalletRegistrationSchema,
  type WalletPolicy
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

import { selectMultisigWitnessSlots } from './class-policy.js';
import { derivePolicyAddress, validatePolicyMemberKeys, type PolicyMemberKey } from './policy.js';

export { derivePolicyAddress, encodePolicyDescriptor, policyAllowsExpiry, validatePolicyMemberKeys, type PolicyMemberKey } from './policy.js';
export { buildActivateWalletKey, type ActivateWalletKeyInput } from './activate-key.js';
export {
  buildUpdateWalletKeys,
  createSignedDirectKeyBinding,
  type DirectKeyBindingCredential,
  type DirectKeyBindingInput,
  type DirectKeyBindingTarget,
  type UpdateWalletKeysInput
} from './update-keys.js';

export * from './multisig.js';

export type WalletRegistrationInput = { walletHash?: WalletHash } & (
  | { multiPqc: MultiKeyRegistrationInput }
  | { policy: WalletPolicy; memberKeys: readonly PolicyMemberKey[] }
);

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

/** Build an unsigned registration. A fresh address signs with nonce one. */
export async function buildWalletRegistration(input: WalletRegistrationInput, options: StandardTXNOptions = {}) {
  const walletHash = input.walletHash ?? WalletHash.BLAKE3_256;
  if (!isValidWalletHash(walletHash)) throw new Error('Unknown wallet hash');
  const isPolicy = 'policy' in input;
  if (options.expiresAt !== undefined && (!isPolicy || !selectMultisigWitnessSlots({
    classIds: input.policy.members.map(m => m.classId), patterns: input.policy.patterns.map(p => p.thresholds)
  }, input.policy.members.map((_, i) => i), true))) {
    throw new Error('Registration expiresAt requires a qualifying multisig policy');
  }

  if (isPolicy) {
    const address = derivePolicyAddress(input.policy, walletHash);
    validatePolicyMemberKeys(input.policy, input.memberKeys);
    return buildStandardTransaction({
      operation: 'buildWalletRegistration',
      schema: WalletRegistrationSchema,
      publicKeyId: bs58.encode(address),
      fields: {
        walletHash,
        identity: { case: 'policy', value: input.policy }
      },
      options
    });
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
