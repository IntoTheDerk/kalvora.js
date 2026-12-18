import { toBinary } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import { WalletHash, WalletPolicySchema, type WalletPolicy } from '../../proto/generated/txn_pb.js';
import { KEY_ALGORITHM, type SupportedKeyAlgorithm } from '../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress, hashWalletIdentity } from '../shared/crypto/wallet-address.js';
import { deriveMerkleWalletAddress, deriveSingleKeyMerkleAddress } from '../shared/crypto/wallet-merkle.js';

import { selectMultisigWitnessSlots, validateClassPolicy } from './class-policy.js';

/** Classify the actual witnesses. A satisfied one-member alternative takes precedence. */
export function policyAuthorization(policy: WalletPolicy, slots: readonly number[]): 'single' | 'multisig' | undefined {
  if (slots.some((slot, i) => !Number.isInteger(slot) || !policy.members[slot] || slot <= (slots[i - 1] ?? -1))) {
    throw new Error('Policy slots must be distinct and strictly increasing');
  }
  const selected = selectMultisigWitnessSlots({
    classIds: policy.members.map(m => m.classId), patterns: policy.patterns.map(p => p.thresholds)
  }, slots);
  return selected === null ? undefined : selected.length === 1 ? 'single' : 'multisig';
}

export function policyAllowsExpiry(policy: WalletPolicy, slots: readonly number[]): boolean {
  return policyAuthorization(policy, slots) === 'multisig';
}

/** Encode the permanent, ordered membership and thresholds independently of protobuf. */
export function encodePolicyDescriptor(policy: WalletPolicy, walletHash: WalletHash = WalletHash.BLAKE3_256): Uint8Array {
  if (walletHash < 1 || walletHash > 11 || !Number.isInteger(walletHash)) throw new Error('Unknown wallet hash');
  if (policy.members.length > 64 || policy.patterns.length > 64) throw new Error('A policy requires 1 to 64 members and 1 to 64 patterns');
  validateClassPolicy({ classIds: policy.members.map(m => m.classId), patterns: policy.patterns.map(p => p.thresholds) });
  const limit = 128 * 1024;
  const size = toBinary(WalletPolicySchema, policy).length;
  if (size > limit) throw new Error('Policy exceeds 128 KiB');
  if (size !== toBinary(WalletPolicySchema, policy, { writeUnknownFields: false }).length) throw new Error('Unknown wallet policy fields');
  const bytes = [...new TextEncoder().encode('KAL_WALLET_MULTISIG_V1')];
  const u32 = (n: number) => {
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error('Expected an unsigned 32-bit policy integer');
    bytes.push(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  };
  u32(1);
  u32(walletHash);
  u32(policy.members.length);
  const addresses = new Set<string>();
  for (const { classId, walletAddress } of policy.members) {
    const address = bs58.encode(walletAddress);
    decodeWalletAddress(address);
    if (addresses.has(address)) throw new Error('Duplicate policy member address');
    addresses.add(address);
    u32(classId);
    u32(walletAddress.length);
    bytes.push(...walletAddress);
  }
  u32(policy.patterns.length);
  for (const { thresholds } of policy.patterns) {
    u32(thresholds.length);
    for (const { classId, required } of thresholds) {
      u32(classId);
      u32(required);
    }
  }
  if (bytes.length > limit) throw new Error('Policy descriptor exceeds 128 KiB');
  return Uint8Array.from(bytes);
}

export function derivePolicyAddress(policy: WalletPolicy, walletHash = WalletHash.BLAKE3_256): Uint8Array {
  return hashWalletIdentity(encodePolicyDescriptor(policy, walletHash), walletHash);
}

export interface PolicyMemberKey {
  rawPublicKey: Uint8Array;
  walletHash: WalletHash;
  algorithm?: SupportedKeyAlgorithm;
  merkleRoot?: Uint8Array;
}

/** Check all registered member records in slot order, including aliases with different hashes. */
export function validatePolicyMemberKeys(policy: WalletPolicy, keys: readonly PolicyMemberKey[]): void {
  if (keys.length !== policy.members.length) throw new Error('Supply one registered single-key identity per policy member');
  const seen = new Set<string>();
  keys.forEach(({ rawPublicKey, walletHash, algorithm, merkleRoot }, slot) => {
    const key = bs58.encode(rawPublicKey);
    if (seen.has(key)) throw new Error('Policy members must control distinct keys');
    seen.add(key);
    const member = policy.members[slot];
    const derived = merkleRoot
      ? deriveMerkleWalletAddress(merkleRoot, walletHash)
      : deriveSingleKeyMerkleAddress(algorithm ?? KEY_ALGORITHM.FN_DSA_1024, rawPublicKey, { walletHash });
    if (!member || bs58.encode(derived) !== bs58.encode(member.walletAddress)) {
      throw new Error(`Key does not derive the address at policy slot ${slot}`);
    }
  });
}
