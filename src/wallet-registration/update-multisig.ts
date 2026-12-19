import bs58 from 'bs58';

import { UpdateMultisigTXNSchema, type UpdateMultisigTXN } from '../../proto/generated/txn_pb.js';
import {
  encodeCanonicalMultisigPolicy,
  policyAllowsMultisigExpiry,
  type MultisigPolicyInput
} from '../shared/crypto/multisig-policy.js';
import { KEY_ALGORITHM } from '../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress, isWalletAddressBytes } from '../shared/crypto/wallet-address.js';
import { buildStandardTransaction, type StandardTXNOptions } from '../shared/tx/standard.js';

import { toProtoMultisigPolicy } from './multisig.js';

export interface UpdateMultisigInput {
  readonly walletAddress: string | Uint8Array;
  readonly policy: MultisigPolicyInput;
  readonly currentPolicy?: MultisigPolicyInput;
}

function normalizeWalletAddress(address: string | Uint8Array): string {
  if (typeof address === 'string') {
    decodeWalletAddress(address);
    return address;
  }
  if (address instanceof Uint8Array && isWalletAddressBytes(address)) {
    return bs58.encode(address);
  }
  throw new Error('UpdateMultisigTXN requires a valid registered walletAddress');
}

/** Build an unsigned `UpdateMultisigTXN` (`UPDATE_MULTISIG_TYPE = 29`) to replace a `0x05` policy at H+1. */
export async function buildUpdateMultisig(
  input: UpdateMultisigInput,
  options: StandardTXNOptions = {}
): Promise<UpdateMultisigTXN> {
  if (!input || typeof input !== 'object') {
    throw new Error('buildUpdateMultisig: input object is required');
  }
  if (
    options.signatureAlgorithm !== undefined &&
    (options.signatureAlgorithm as number) !== KEY_ALGORITHM.UNSPECIFIED
  ) {
    throw new Error('UpdateMultisigTXN must leave base.signatureAlgorithm unspecified (0)');
  }
  const walletAddress = normalizeWalletAddress(input.walletAddress);
  encodeCanonicalMultisigPolicy(input.policy);
  if (options.expiresAt !== undefined && input.currentPolicy !== undefined) {
    encodeCanonicalMultisigPolicy(input.currentPolicy);
    if (!policyAllowsMultisigExpiry(input.currentPolicy)) {
      throw new Error('UpdateMultisigTXN expiresAt requires a >= 2-signer combination on currentPolicy');
    }
  }
  const protoPolicy = toProtoMultisigPolicy(input.policy);

  return buildStandardTransaction({
    operation: 'buildUpdateMultisig',
    schema: UpdateMultisigTXNSchema,
    publicKeyId: walletAddress,
    fields: {
      policy: protoPolicy
    },
    options
  });
}
