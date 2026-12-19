import { randomBytes } from '@noble/hashes/utils.js';
import bs58 from 'bs58';

import {
  MultisigWalletRegistrationSchema,
  WalletHash,
  type MultisigWalletRegistration
} from '../../proto/generated/txn_pb.js';
import {
  deriveMultisigAddressV2,
  encodeCanonicalMultisigPolicy,
  MULTISIG_SALT_BYTES,
  policyAllowsMultisigExpiry,
  type MultisigPolicyInput
} from '../shared/crypto/multisig-policy.js';
import { KEY_ALGORITHM } from '../shared/crypto/pqc-algorithms.js';
import { isValidWalletHash } from '../shared/crypto/wallet-address.js';
import { buildStandardTransaction, type StandardTXNOptions } from '../shared/tx/standard.js';

import { toProtoMultisigPolicy } from './multisig.js';

export interface MultisigWalletRegistrationInput {
  readonly policy: MultisigPolicyInput;
  readonly salt?: Uint8Array;
  readonly walletHash?: WalletHash;
}

/** Build an unsigned `MultisigWalletRegistration` (`REGISTER_MULTISIG_TYPE = 28`) for a `0x05` wallet. */
export async function buildMultisigWalletRegistration(
  input: MultisigWalletRegistrationInput,
  options: StandardTXNOptions = {}
): Promise<MultisigWalletRegistration> {
  if (!input || typeof input !== 'object') {
    throw new Error('buildMultisigWalletRegistration: input object is required');
  }
  if (
    options.signatureAlgorithm !== undefined &&
    (options.signatureAlgorithm as number) !== KEY_ALGORITHM.UNSPECIFIED
  ) {
    throw new Error('MultisigWalletRegistration must leave base.signatureAlgorithm unspecified (0)');
  }
  if (options.nonce !== undefined && BigInt(options.nonce) !== 1n) {
    throw new Error('MultisigWalletRegistration requires nonce 1');
  }
  const walletHash = input.walletHash ?? WalletHash.BLAKE3_256;
  if (!isValidWalletHash(walletHash)) {
    throw new Error('Unknown wallet hash');
  }
  const salt = input.salt === undefined ? randomBytes(MULTISIG_SALT_BYTES) : input.salt.slice();
  if (!(salt instanceof Uint8Array) || salt.length !== MULTISIG_SALT_BYTES) {
    throw new Error(`Multisig salt must be exactly ${MULTISIG_SALT_BYTES} bytes`);
  }
  encodeCanonicalMultisigPolicy(input.policy);
  if (options.expiresAt !== undefined && !policyAllowsMultisigExpiry(input.policy)) {
    throw new Error('MultisigWalletRegistration expiresAt requires a policy with a >= 2-signer combination');
  }

  const address = deriveMultisigAddressV2(input.policy, salt, walletHash);
  const protoPolicy = toProtoMultisigPolicy(input.policy);

  return buildStandardTransaction({
    operation: 'buildMultisigWalletRegistration',
    schema: MultisigWalletRegistrationSchema,
    publicKeyId: bs58.encode(address),
    fields: {
      walletHash,
      salt,
      policy: protoPolicy
    },
    options: {
      ...options,
      nonce: 1n
    }
  });
}
