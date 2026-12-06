import bs58 from 'bs58';

import { WalletHash, WalletRegistrationSchema, type FalconVariant, type WalletPolicy } from '../../proto/generated/txn_pb.js';
import { deriveFalconAddress, falconVariantFromKey } from '../shared/crypto/falcon-address.js';
import { buildStandardTransaction, type StandardTXNOptions } from '../shared/tx/standard.js';

import { selectMultisigWitnessSlots } from './class-policy.js';
import { derivePolicyAddress, validatePolicyMemberKeys, type PolicyMemberKey } from './policy.js';

export { derivePolicyAddress, encodePolicyDescriptor, policyAllowsExpiry, validatePolicyMemberKeys, type PolicyMemberKey } from './policy.js';

export * from './multisig.js';

export type WalletRegistrationInput = { walletHash?: WalletHash } & (
  | { variant: FalconVariant; rawPublicKey: Uint8Array }
  | { policy: WalletPolicy; memberKeys: readonly PolicyMemberKey[] }
);

/** Build an unsigned registration. A fresh address signs with nonce one. */
export async function buildWalletRegistration(input: WalletRegistrationInput, options: StandardTXNOptions = {}) {
  const walletHash = input.walletHash ?? WalletHash.BLAKE3_256;
  const isPolicy = 'policy' in input;
  if (options.expiresAt !== undefined && (!isPolicy || !selectMultisigWitnessSlots({
    classIds: input.policy.members.map(m => m.classId), patterns: input.policy.patterns.map(p => p.thresholds)
  }, input.policy.members.map((_, i) => i), true))) throw new Error('Registration expiresAt requires a qualifying multisig policy');
  const address = isPolicy ? derivePolicyAddress(input.policy, walletHash) : deriveFalconAddress(input.rawPublicKey, walletHash);
  if (isPolicy) validatePolicyMemberKeys(input.policy, input.memberKeys);
  else if (input.variant !== 2 || falconVariantFromKey(input.rawPublicKey) !== 2) {
    throw new Error('Falcon-1024 (variant 2) is required and must match the raw public key');
  }
  return buildStandardTransaction({
    operation: 'buildWalletRegistration',
    schema: WalletRegistrationSchema,
    publicKeyId: bs58.encode(address),
    fields: {
      walletHash,
      identity: isPolicy ? { case: 'policy', value: input.policy } :
        { case: 'falcon', value: { rawPublicKey: input.rawPublicKey, variant: input.variant } }
    },
    options
  });
}
