import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';

import type { WalletHash } from '../../../proto/generated/txn_pb.js';

import {
  hashWalletIdentity,
  isValidWalletHash,
  isWalletAddressBytes,
  WALLET_HASH
} from './wallet-address.js';

export const MULTISIG_DOMAIN_V2 = 'KAL_MULTISIG_V2';
export const MULTISIG_DERIVATION_VERSION = 2;
export const MULTISIG_SALT_BYTES = 32;
export const MAX_MULTISIG_TIERS = 128;
export const MAX_MULTISIG_MEMBERS = 128;
export const MAX_MULTISIG_COMBINATIONS = 128;
export const MAX_MULTISIG_TOTAL_REQUIREMENTS = 1024;
export const MAX_MULTISIG_POLICY_BYTES = 131_072;

export interface MultisigTierInput {
  readonly tierId: number;
  readonly memberAddresses: readonly Uint8Array[];
}

export interface MultisigTierRequirementInput {
  readonly tierId: number;
  readonly required: number;
}

export interface MultisigCombinationInput {
  readonly requirements: readonly MultisigTierRequirementInput[];
}

export interface MultisigPolicyInput {
  readonly tiers: readonly MultisigTierInput[];
  readonly combinations: readonly MultisigCombinationInput[];
}

export interface MultisigSignatureLike {
  readonly walletAddress: Uint8Array;
  readonly signatureAlgorithm?: number;
  readonly signature?: Uint8Array;
}

export interface MultisigPolicyEvaluation {
  readonly satisfied: boolean;
  readonly signerCount: number;
  readonly satisfiedCombinations: readonly number[];
  readonly qualifiesForExpiry: boolean;
}

const MULTISIG_DOMAIN_BYTES = utf8ToBytes(MULTISIG_DOMAIN_V2);

function encodeU32Be(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`Expected unsigned 32-bit integer, got ${String(value)}`);
  }
  return Uint8Array.of(
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff
  );
}

/** Lexicographical unsigned byte comparison returning -1, 0, or 1. */
export function compareBytesUnsigned(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const av = a[i] as number;
    const bv = b[i] as number;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  if (a.length < b.length) return -1;
  if (a.length > b.length) return 1;
  return 0;
}

/**
 * Validate and encode a `MultisigPolicy` into the canonical `KAL_MULTISIG_V2` byte layout
 * (`M2a` unique member across all tiers, `M8a` caps, deterministic sorting, duplicate rejections).
 */
export function encodeCanonicalMultisigPolicy(policy: MultisigPolicyInput): Uint8Array {
  if (!policy || typeof policy !== 'object') {
    throw new Error('Multisig policy must be an object');
  }
  if (!Array.isArray(policy.tiers) || policy.tiers.length === 0 || policy.tiers.length > MAX_MULTISIG_TIERS) {
    throw new Error(`Multisig policy requires 1..${MAX_MULTISIG_TIERS} tiers`);
  }
  if (
    !Array.isArray(policy.combinations) ||
    policy.combinations.length === 0 ||
    policy.combinations.length > MAX_MULTISIG_COMBINATIONS
  ) {
    throw new Error(`Multisig policy requires 1..${MAX_MULTISIG_COMBINATIONS} combinations`);
  }

  const allMembers = new Set<string>();
  const tierSizes = new Map<number, number>();
  const canonicalTiers: Array<{ tierId: number; members: Uint8Array[] }> = [];

  for (const tier of policy.tiers) {
    if (!Number.isInteger(tier.tierId) || tier.tierId < 0 || tier.tierId > 0xffffffff) {
      throw new Error(`Invalid multisig tierId: ${String(tier.tierId)}`);
    }
    if (tierSizes.has(tier.tierId)) {
      throw new Error(`Duplicate multisig tierId: ${tier.tierId}`);
    }
    if (
      !Array.isArray(tier.memberAddresses) ||
      tier.memberAddresses.length === 0 ||
      tier.memberAddresses.length > MAX_MULTISIG_MEMBERS
    ) {
      throw new Error(`Multisig tier ${tier.tierId} requires 1..${MAX_MULTISIG_MEMBERS} members`);
    }

    const members: Uint8Array[] = [];
    for (const addr of tier.memberAddresses) {
      if (!(addr instanceof Uint8Array) || !isWalletAddressBytes(addr)) {
        throw new Error(`Invalid member wallet address in tier ${tier.tierId}`);
      }
      const hex = bytesToHex(addr);
      if (allMembers.has(hex)) {
        throw new Error('Duplicate member wallet address across or within multisig tiers');
      }
      allMembers.add(hex);
      if (allMembers.size > MAX_MULTISIG_MEMBERS) {
        throw new Error(`Multisig policy exceeds ${MAX_MULTISIG_MEMBERS} total members`);
      }
      members.push(addr.slice());
    }

    members.sort(compareBytesUnsigned);
    tierSizes.set(tier.tierId, members.length);
    canonicalTiers.push({ tierId: tier.tierId, members });
  }

  canonicalTiers.sort((a, b) => a.tierId - b.tierId);

  const encodedCombos: Uint8Array[] = [];
  let totalRequired = 0;

  for (const combo of policy.combinations) {
    if (
      !Array.isArray(combo.requirements) ||
      combo.requirements.length === 0 ||
      combo.requirements.length > MAX_MULTISIG_TIERS
    ) {
      throw new Error(`Multisig combination requires 1..${MAX_MULTISIG_TIERS} tier requirements`);
    }

    const seenTiers = new Set<number>();
    const reqs: Array<{ tierId: number; required: number }> = [];
    for (const req of combo.requirements) {
      if (!Number.isInteger(req.tierId) || req.tierId < 0 || req.tierId > 0xffffffff) {
        throw new Error(`Invalid requirement tierId: ${String(req.tierId)}`);
      }
      const tierSize = tierSizes.get(req.tierId);
      if (tierSize === undefined) {
        throw new Error(`Combination references unknown tierId ${req.tierId}`);
      }
      if (seenTiers.has(req.tierId)) {
        throw new Error(`Duplicate tierId ${req.tierId} within combination`);
      }
      seenTiers.add(req.tierId);

      if (!Number.isInteger(req.required) || req.required < 1 || req.required > tierSize) {
        throw new Error(
          `Combination requirement for tier ${req.tierId} must be in [1, ${tierSize}]`
        );
      }
      totalRequired += req.required;
      if (totalRequired > MAX_MULTISIG_TOTAL_REQUIREMENTS) {
        throw new Error(
          `Multisig policy exceeds ${MAX_MULTISIG_TOTAL_REQUIREMENTS} total tier requirements`
        );
      }
      reqs.push({ tierId: req.tierId, required: req.required });
    }

    reqs.sort((a, b) => a.tierId - b.tierId);
    const parts: Uint8Array[] = [encodeU32Be(reqs.length)];
    for (const req of reqs) {
      parts.push(encodeU32Be(req.tierId), encodeU32Be(req.required));
    }
    encodedCombos.push(concatBytes(...parts));
  }

  encodedCombos.sort(compareBytesUnsigned);
  for (let i = 1; i < encodedCombos.length; i++) {
    const prev = encodedCombos[i - 1];
    const curr = encodedCombos[i];
    if (prev && curr && compareBytesUnsigned(prev, curr) === 0) {
      throw new Error('Duplicate multisig combination in policy');
    }
  }

  const chunks: Uint8Array[] = [encodeU32Be(canonicalTiers.length)];
  let totalBytes = 4;

  for (const tier of canonicalTiers) {
    chunks.push(encodeU32Be(tier.tierId), encodeU32Be(tier.members.length));
    totalBytes += 8;
    if (totalBytes > MAX_MULTISIG_POLICY_BYTES) {
      throw new Error(`Encoded multisig policy exceeds ${MAX_MULTISIG_POLICY_BYTES} bytes`);
    }
    for (const addr of tier.members) {
      totalBytes += 4 + addr.length;
      if (totalBytes > MAX_MULTISIG_POLICY_BYTES) {
        throw new Error(`Encoded multisig policy exceeds ${MAX_MULTISIG_POLICY_BYTES} bytes`);
      }
      chunks.push(encodeU32Be(addr.length), addr);
    }
  }

  totalBytes += 4;
  if (totalBytes > MAX_MULTISIG_POLICY_BYTES) {
    throw new Error(`Encoded multisig policy exceeds ${MAX_MULTISIG_POLICY_BYTES} bytes`);
  }
  chunks.push(encodeU32Be(encodedCombos.length));

  for (const comboBytes of encodedCombos) {
    totalBytes += comboBytes.length;
    if (totalBytes > MAX_MULTISIG_POLICY_BYTES) {
      throw new Error(`Encoded multisig policy exceeds ${MAX_MULTISIG_POLICY_BYTES} bytes`);
    }
    chunks.push(comboBytes);
  }

  return concatBytes(...chunks);
}

/** Derive a `0x05` multisig wallet address (`KAL_MULTISIG_V2`, version 2, 32-byte salt). */
export function deriveMultisigAddressV2(
  policy: MultisigPolicyInput,
  salt: Uint8Array,
  walletHash: WalletHash = WALLET_HASH.BLAKE3_256
): Uint8Array {
  if (!isValidWalletHash(walletHash)) {
    throw new Error(`Unknown wallet hash: ${String(walletHash)}`);
  }
  if (!(salt instanceof Uint8Array) || salt.length !== MULTISIG_SALT_BYTES) {
    throw new Error(`Multisig salt must be exactly ${MULTISIG_SALT_BYTES} bytes`);
  }
  const canonical = encodeCanonicalMultisigPolicy(policy);
  const preimage = concatBytes(
    MULTISIG_DOMAIN_BYTES,
    encodeU32Be(MULTISIG_DERIVATION_VERSION),
    encodeU32Be(walletHash),
    salt,
    canonical
  );
  return hashWalletIdentity(preimage, walletHash);
}

/**
 * Evaluate which combinations of `policy` are satisfied by `signerAddresses` and whether
 * the signing set qualifies for `BaseTXN.expires_at` (`M6b`: `signerCount >= 2` AND at least
 * one satisfied combination with `sum(required) >= 2`).
 */
export function evaluateMultisigPolicy(
  policy: MultisigPolicyInput,
  signerAddresses: readonly Uint8Array[]
): MultisigPolicyEvaluation {
  encodeCanonicalMultisigPolicy(policy);

  const memberToTier = new Map<string, number>();
  for (const tier of policy.tiers) {
    for (const addr of tier.memberAddresses) {
      memberToTier.set(bytesToHex(addr), tier.tierId);
    }
  }

  if (!Array.isArray(signerAddresses)) {
    throw new Error('signerAddresses must be an array');
  }

  const seenSigners = new Set<string>();
  const votes = new Map<number, number>();
  for (const addr of signerAddresses) {
    if (!(addr instanceof Uint8Array) || !isWalletAddressBytes(addr)) {
      throw new Error('Invalid multisig signer wallet address');
    }
    const hex = bytesToHex(addr);
    if (seenSigners.has(hex)) {
      throw new Error('Duplicate multisig signer wallet address');
    }
    const tierId = memberToTier.get(hex);
    if (tierId === undefined) {
      throw new Error('Signer address is not a member of the multisig policy');
    }
    seenSigners.add(hex);
    votes.set(tierId, (votes.get(tierId) ?? 0) + 1);
  }

  const satisfiedCombinations: number[] = [];
  let anyMultiSatisfied = false;

  for (let i = 0; i < policy.combinations.length; i++) {
    const combo = policy.combinations[i];
    if (!combo) continue;
    let passed = true;
    let requiredSum = 0;
    for (const req of combo.requirements) {
      const got = votes.get(req.tierId) ?? 0;
      if (got < req.required) {
        passed = false;
        break;
      }
      requiredSum += req.required;
    }
    if (passed) {
      satisfiedCombinations.push(i);
      if (requiredSum >= 2) {
        anyMultiSatisfied = true;
      }
    }
  }

  const signerCount = seenSigners.size;
  const satisfied = satisfiedCombinations.length > 0;
  return {
    satisfied,
    signerCount,
    satisfiedCombinations,
    qualifiesForExpiry: satisfied && signerCount >= 2 && anyMultiSatisfied
  };
}

/** Return true when `policy` contains at least one combination requiring `>= 2` signatures (`M6b`). */
export function policyAllowsMultisigExpiry(policy: MultisigPolicyInput): boolean {
  encodeCanonicalMultisigPolicy(policy);
  return policy.combinations.some(
    combo => combo.requirements.reduce((sum, req) => sum + req.required, 0) >= 2
  );
}

/** Sort multisig signatures strictly ascending by raw `walletAddress` and reject duplicates. */
export function sortMultisigSignatures<T extends MultisigSignatureLike>(signatures: readonly T[]): T[] {
  if (!Array.isArray(signatures)) {
    throw new Error('signatures must be an array');
  }
  for (const sig of signatures) {
    if (!sig || !(sig.walletAddress instanceof Uint8Array) || !isWalletAddressBytes(sig.walletAddress)) {
      throw new Error('Invalid multisig signature walletAddress');
    }
  }
  const sorted = [...signatures].sort((a, b) => compareBytesUnsigned(a.walletAddress, b.walletAddress));
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (prev && curr && compareBytesUnsigned(prev.walletAddress, curr.walletAddress) === 0) {
      throw new Error('Duplicate multisig signature walletAddress');
    }
  }
  return sorted;
}
