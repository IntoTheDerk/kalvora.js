import { create } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import { WalletPolicySchema, WalletRegistrationSchema } from '../../proto/generated/txn_pb.js';
import { decodePqcPublicKey } from '../adapter/signing-account.js';
import { KEY_ALGORITHM } from '../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress, WALLET_HASH } from '../shared/crypto/wallet-address.js';
import { deriveSingleKeyMerkleAddress } from '../shared/crypto/wallet-merkle.js';
import { buildStandardBaseTXN } from '../shared/tx/base.js';
import { assertTransactionTimeWindow, multisigTransactionTimes, type MultisigTimeTerms } from '../shared/tx/expiry.js';
import { parseUint256 } from '../shared/tx/standard.js';
import type { TransactionContext } from '../sign/context.js';
import { getTransactionSigningBytes, signAndFinalize, singleProof } from '../sign/finalize.js';
import type { KalvoraSigner } from '../sign/signer.js';

import { selectMultisigWitnessSlots, singletonPolicyClasses, validateClassPolicy, type MultisigClassPolicy } from './class-policy.js';
import { derivePolicyAddress } from './policy.js';

export { selectMultisigWitnessSlots, multisigFeeProofSlots, type MultisigClassPolicy } from './class-policy.js';
type RoomPolicy = number | MultisigClassPolicy;

const walletHash = WALLET_HASH.BLAKE3_256;
function roomPolicy(items: readonly string[], threshold: RoomPolicy): MultisigClassPolicy {
  if (!Array.isArray(items) || items.length < (typeof threshold === 'number' ? 2 : 1) || items.length > 64) {
    throw new Error('Invalid number of multisig members');
  }
  if (typeof threshold === 'number') {
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > items.length) throw new Error('Invalid multisig threshold');
    return { classIds: items.map(() => 0), patterns: [[{ classId: 0, required: threshold }]] };
  }
  if (!Array.isArray(threshold?.classIds) || threshold.classIds.length !== items.length) throw new Error('Supply one class ID per member');
  validateClassPolicy(threshold);
  return threshold;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (const [i, byte] of a.entries()) {
    const other = b[i];
    if (other === undefined) return 1;
    if (byte !== other) return byte - other;
  }
  return a.length - b.length;
}

function memberClass(rules: MultisigClassPolicy, slot: number): number {
  const id = rules.classIds[slot];
  if (id === undefined) throw new Error('Missing member class');
  return id;
}

function sortedMembers(publicKeys: readonly string[], rules: MultisigClassPolicy) {
  return publicKeys.map((publicKey, slot) => {
    const rawPublicKey = decodePqcPublicKey(publicKey, KEY_ALGORITHM.FN_DSA_1024).rawPublicKey;
    return {
      publicKey,
      rawPublicKey,
      address: deriveSingleKeyMerkleAddress(KEY_ALGORITHM.FN_DSA_1024, rawPublicKey, { walletHash }),
      classId: memberClass(rules, slot)
    };
  }).sort((a, b) => compareBytes(a.address, b.address));
}

function walletFromSlots(slots: { address: Uint8Array; classId: number }[], patterns: MultisigClassPolicy['patterns']) {
  const policy = create(WalletPolicySchema, {
    members: slots.map(({ address, classId }) => ({ classId, walletAddress: address })),
    patterns: patterns.map(thresholds => ({ thresholds }))
  });
  const address = bs58.encode(derivePolicyAddress(policy, walletHash));
  // For mixed classes this is just a lower bound for display. Authorize against the actual policy.
  const threshold = Math.min(...patterns.map(pattern => pattern.reduce((sum, t) => sum + t.required, 0)));
  return { address, memberAddresses: slots.map(s => bs58.encode(s.address)), threshold, policy };
}

/** Derive a room member's default receiving address from their complete Base58 FN-DSA-1024 public key. */
export function getMultisigMemberAddress(publicKey: string): string {
  const rawPublicKey = decodePqcPublicKey(publicKey, KEY_ALGORITHM.FN_DSA_1024).rawPublicKey;
  return bs58.encode(deriveSingleKeyMerkleAddress(KEY_ALGORITHM.FN_DSA_1024, rawPublicKey, { walletHash }));
}

export function createMultisigWallet(publicKeys: readonly string[], threshold: RoomPolicy) {
  const rules = roomPolicy(publicKeys, threshold);
  return walletFromSlots(sortedMembers(publicKeys, rules), rules.patterns);
}

/** Recreate a compact public backup and verify that the ordered policy derives the expected wallet. */
export function importMultisigWallet(memberAddresses: readonly string[], threshold: RoomPolicy, expectedAddress: string) {
  const rules = roomPolicy(memberAddresses, threshold);
  const addresses = memberAddresses.map(address => {
    if (typeof threshold !== 'number') return decodeWalletAddress(address);
    if (typeof address !== 'string' || address.length < 32 || address.length > 44) throw new Error('Invalid multisig member address');
    const raw = bs58.decode(address);
    if (raw.length !== 32) throw new Error('Expected a 32-byte multisig member address');
    return raw;
  });
  if (typeof threshold === 'number' && addresses.some((address, i) => {
    const previous = addresses[i - 1];
    return previous !== undefined && compareBytes(previous, address) >= 0;
  })) {
    throw new Error('Multisig member addresses must be distinct and in canonical slot order');
  }
  const wallet = walletFromSlots(addresses.map((address, i) => ({ address, classId: memberClass(rules, i) })), rules.patterns);
  if (wallet.address !== expectedAddress) throw new Error('Multisig backup does not match the expected wallet address');
  return wallet;
}

export interface MultisigRegistrationTerms extends TransactionContext, MultisigTimeTerms {
  /** Authorized maximum in the native KAL fee instrument's smallest units. */
  feeAmountParts: string;
}

export interface MultisigRegistrationWitness {
  slot: number;
  signature: Uint8Array;
}

function prepareRegistration(members: ReturnType<typeof sortedMembers>, patterns: MultisigClassPolicy['patterns'], terms: MultisigRegistrationTerms) {
  if (typeof terms.feeAmountParts !== 'string' || !/^[1-9][0-9]{0,77}$/u.test(terms.feeAmountParts)) {
    throw new Error('A positive canonical fee cap in native KAL parts is required');
  }
  const times = multisigTransactionTimes(terms, terms);
  assertTransactionTimeWindow(times, new Date(Date.now()), terms);
  if (times.expiresAt && !selectMultisigWitnessSlots({ classIds: members.map(m => m.classId), patterns }, members.map((_, i) => i), true)) {
    throw new Error('No proposed multisig policy pattern can authorize expiresAt');
  }
  const wallet = walletFromSlots(members, patterns);
  const base = buildStandardBaseTXN({
    publicKeyId: wallet.address, feeAmountParts: parseUint256(terms.feeAmountParts, 'fee cap', false),
    nonce: 1n, ...times, context: terms
  }, WalletRegistrationSchema.typeName);
  const transaction = create(WalletRegistrationSchema, { base, walletHash, identity: { case: 'policy', value: wallet.policy } });
  return { wallet, transaction, signingBytes: getTransactionSigningBytes(transaction, terms) };
}

/** Rebuild exactly the reviewed self-funded registration on every participant device.
 * Supply a locally trusted chain ID and show the caller the member list, address and fee cap before signing.
 */
export function prepareMultisigRegistration(publicKeys: readonly string[], threshold: RoomPolicy, terms: MultisigRegistrationTerms) {
  const rules = roomPolicy(publicKeys, threshold);
  return prepareRegistration(sortedMembers(publicKeys, rules), rules.patterns, terms);
}

/** Produce one independently verifiable policy witness, keeping the Falcon secret inside the signer. */
export async function signMultisigRegistration(
  publicKeys: readonly string[], threshold: RoomPolicy, terms: MultisigRegistrationTerms, signer: KalvoraSigner
): Promise<MultisigRegistrationWitness> {
  const rules = roomPolicy(publicKeys, threshold);
  const members = sortedMembers(publicKeys, rules);
  const { transaction, signingBytes } = prepareRegistration(members, rules.patterns, terms);
  const slot = members.findIndex(member => member.publicKey === signer.publicKey);
  const member = members[slot];
  if (!member) throw new Error('Signer is not a member of this policy');
  const base = transaction.base;
  if (!base) throw new Error('Missing registration base');
  if (base.expiresAt && singletonPolicyClasses(rules).has(member.classId)) throw new Error('A singleton policy proof cannot authorize expiresAt');
  const signature = await singleProof(signer, member.address, signingBytes, base.chainId);
  assertTransactionTimeWindow(base, new Date(Date.now()), terms);
  return { slot, signature };
}

/** Verify detached responses against the exact same registration and emit a transaction ready for submission. */
export async function assembleMultisigRegistration(
  publicKeys: readonly string[], threshold: RoomPolicy, terms: MultisigRegistrationTerms, witnesses: readonly MultisigRegistrationWitness[]
) {
  const rules = roomPolicy(publicKeys, threshold);
  const members = sortedMembers(publicKeys, rules);
  const { transaction, wallet } = prepareRegistration(members, rules.patterns, terms);
  if (!Array.isArray(witnesses) || witnesses.length < wallet.threshold || witnesses.length > members.length) throw new Error('Invalid policy witness count');
  const signers = [...witnesses].sort((a, b) => a.slot - b.slot).map(({ slot, signature }) => {
    const member = members[slot];
    if (!Number.isInteger(slot) || !member || !(signature instanceof Uint8Array)) throw new Error('Invalid policy witness');
    return {
      slot, signer: {
        publicKey: member.publicKey, rawPublicKey: member.rawPublicKey, walletHash,
        algorithm: KEY_ALGORITHM.FN_DSA_1024,
        walletAddress: bs58.encode(member.address), sign: async () => signature
      }
    };
  });
  return signAndFinalize(transaction, { policy: wallet.policy, walletHash, members: signers }, terms);
}
