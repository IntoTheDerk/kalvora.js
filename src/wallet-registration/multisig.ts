import { create, toBinary } from '@bufbuild/protobuf';
import { randomBytes } from '@noble/hashes/utils.js';
import bs58 from 'bs58';

import {
  MultisigCombinationSchema,
  MultisigPolicySchema,
  MultisigTierRequirementSchema,
  MultisigTierSchema,
  WalletHash,
  type MultisigPolicy
} from '../../proto/generated/txn_pb.js';
import {
  deriveMultisigAddressV2,
  encodeCanonicalMultisigPolicy,
  MULTISIG_SALT_BYTES,
  type MultisigPolicyInput
} from '../shared/crypto/multisig-policy.js';
import { decodeWalletAddress, isValidWalletHash, isWalletAddressBytes } from '../shared/crypto/wallet-address.js';
import type { KalvoraSigner } from '../sign/signer.js';

export type {
  MultisigCombinationInput,
  MultisigPolicyEvaluation,
  MultisigPolicyInput,
  MultisigSignatureLike,
  MultisigTierInput,
  MultisigTierRequirementInput
} from '../shared/crypto/multisig-policy.js';

export interface MultisigPolicyTierSpec {
  readonly tierId?: number;
  readonly members: readonly (string | Uint8Array)[];
}

export type MultisigPolicyCombinationSpec = readonly { readonly tierId: number; readonly required: number }[];

export interface CreateMultisigPolicyInput {
  readonly tiers: readonly MultisigPolicyTierSpec[];
  readonly combinations: readonly MultisigPolicyCombinationSpec[];
}

export interface CreateMultisigWalletInput {
  readonly policy?: MultisigPolicyInput;
  readonly tiers?: readonly MultisigPolicyTierSpec[];
  readonly combinations?: readonly MultisigPolicyCombinationSpec[];
  readonly salt?: Uint8Array;
  readonly walletHash?: WalletHash;
}

export interface CreatedMultisigWallet {
  readonly address: string;
  readonly addressBytes: Uint8Array;
  readonly salt: Uint8Array;
  readonly walletHash: WalletHash;
  readonly policy: MultisigPolicyInput;
  readonly protoPolicy: MultisigPolicy;
  readonly memberAddresses: readonly string[];
}

/** Multi-party 0x05 owner signer supplying the policy and the participating 0x04 member signers. */
export interface MultisigSigner {
  readonly policy: MultisigPolicyInput;
  readonly members: readonly KalvoraSigner[];
  readonly salt?: Uint8Array;
  readonly walletHash?: WalletHash;
}

function normalizeMemberAddress(address: string | Uint8Array): Uint8Array {
  if (typeof address === 'string') return decodeWalletAddress(address);
  if (address instanceof Uint8Array && isWalletAddressBytes(address)) return address.slice();
  throw new Error('Invalid 0x04 member wallet address');
}

/** Validate and convert a `MultisigPolicyInput` into a protobuf `MultisigPolicy`. */
export function toProtoMultisigPolicy(policy: MultisigPolicyInput): MultisigPolicy {
  encodeCanonicalMultisigPolicy(policy);
  return create(MultisigPolicySchema, {
    tiers: policy.tiers.map(tier => create(MultisigTierSchema, {
      tierId: tier.tierId,
      memberAddresses: tier.memberAddresses.map(addr => addr.slice())
    })),
    combinations: policy.combinations.map(combo => create(MultisigCombinationSchema, {
      requirements: combo.requirements.map(req => create(MultisigTierRequirementSchema, {
        tierId: req.tierId,
        required: req.required
      }))
    }))
  });
}

/** Validate a protobuf `MultisigPolicy` (rejecting unknown fields) and convert to `MultisigPolicyInput`. */
export function fromProtoMultisigPolicy(policy: MultisigPolicy): MultisigPolicyInput {
  if (
    toBinary(MultisigPolicySchema, policy).length !==
    toBinary(MultisigPolicySchema, policy, { writeUnknownFields: false }).length
  ) {
    throw new Error('Unknown multisig policy fields');
  }
  const input: MultisigPolicyInput = {
    tiers: policy.tiers.map(tier => ({
      tierId: tier.tierId,
      memberAddresses: tier.memberAddresses.map(addr => addr.slice())
    })),
    combinations: policy.combinations.map(combo => ({
      requirements: combo.requirements.map(req => ({
        tierId: req.tierId,
        required: req.required
      }))
    }))
  };
  encodeCanonicalMultisigPolicy(input);
  return input;
}

/** Build and canonically validate a 0x05 `MultisigPolicyInput` from Base58 or raw 0x04 member addresses. */
export function createMultisigPolicy(input: CreateMultisigPolicyInput | MultisigPolicyInput): MultisigPolicyInput {
  if (!input || typeof input !== 'object' || !Array.isArray(input.tiers) || !Array.isArray(input.combinations)) {
    throw new Error('Multisig policy requires tiers and combinations arrays');
  }
  const firstTier = input.tiers[0] as Record<string, unknown> | undefined;
  if (firstTier && 'memberAddresses' in firstTier) {
    const policy = input as MultisigPolicyInput;
    encodeCanonicalMultisigPolicy(policy);
    return {
      tiers: policy.tiers.map(tier => ({
        tierId: tier.tierId,
        memberAddresses: tier.memberAddresses.map(addr => addr.slice())
      })),
      combinations: policy.combinations.map(combo => ({
        requirements: combo.requirements.map(req => ({ tierId: req.tierId, required: req.required }))
      }))
    };
  }
  const spec = input as CreateMultisigPolicyInput;
  const policy: MultisigPolicyInput = {
    tiers: spec.tiers.map((tier, index) => ({
      tierId: tier.tierId ?? index,
      memberAddresses: tier.members.map(normalizeMemberAddress)
    })),
    combinations: spec.combinations.map(combo => ({
      requirements: combo.map(req => ({ tierId: req.tierId, required: req.required }))
    }))
  };
  encodeCanonicalMultisigPolicy(policy);
  return policy;
}

/** Derive a salted `0x05` `KAL_MULTISIG_V2` wallet address and canonical policy descriptor. */
export function createMultisigWallet(input: CreateMultisigWalletInput): CreatedMultisigWallet {
  if (!input || typeof input !== 'object') {
    throw new Error('createMultisigWallet input object is required');
  }
  const walletHash = input.walletHash ?? WalletHash.BLAKE3_256;
  if (!isValidWalletHash(walletHash)) {
    throw new Error('Unknown wallet hash');
  }
  const salt = input.salt === undefined ? randomBytes(MULTISIG_SALT_BYTES) : input.salt.slice();
  if (!(salt instanceof Uint8Array) || salt.length !== MULTISIG_SALT_BYTES) {
    throw new Error(`Multisig salt must be exactly ${MULTISIG_SALT_BYTES} bytes`);
  }
  const policy = input.policy
    ? createMultisigPolicy(input.policy)
    : createMultisigPolicy({ tiers: input.tiers ?? [], combinations: input.combinations ?? [] });
  const addressBytes = deriveMultisigAddressV2(policy, salt, walletHash);
  return {
    address: bs58.encode(addressBytes),
    addressBytes,
    salt,
    walletHash,
    policy,
    protoPolicy: toProtoMultisigPolicy(policy),
    memberAddresses: policy.tiers.flatMap(tier => tier.memberAddresses.map(addr => bs58.encode(addr)))
  };
}
