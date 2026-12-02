import { create } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import { WalletPolicySchema, WalletRegistrationSchema } from '../../proto/generated/txn_pb.js';
import { decodeFalconPublicKey } from '../adapter/signing-account.js';
import { deriveFalconAddress, WALLET_HASH } from '../shared/crypto/falcon-address.js';
import { buildStandardBaseTXN } from '../shared/tx/base.js';
import { parseUint256 } from '../shared/tx/standard.js';
import type { TransactionContext } from '../sign/context.js';
import { getTransactionSigningBytes, signAndFinalize, singleProof } from '../sign/finalize.js';
import type { KalvoraSigner } from '../sign/signer.js';

import { derivePolicyAddress } from './policy.js';

const walletHash = WALLET_HASH.BLAKE3_256;
const classId = 0;

function checkThreshold(items: readonly string[], threshold: number): void {
  if (!Array.isArray(items) || items.length < 2 || items.length > 64) throw new Error('A multisig wallet needs 2 to 64 members');
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > items.length) throw new Error('Invalid multisig threshold');
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (const [i, byte] of a.entries()) {
    const other = b[i];
    if (other === undefined) return 1;
    if (byte !== other) return byte - other;
  }
  return a.length - b.length;
}

function sortedMembers(publicKeys: readonly string[], threshold: number) {
  checkThreshold(publicKeys, threshold);
  return publicKeys.map(publicKey => {
    const rawPublicKey = decodeFalconPublicKey(publicKey);
    return { publicKey, rawPublicKey, address: deriveFalconAddress(rawPublicKey, walletHash) };
  }).sort((a, b) => compareBytes(a.address, b.address));
}

/** Single-class M-of-N with BLAKE3-256 and permanent slots sorted by raw address. */
function walletFromAddresses(addresses: Uint8Array[], threshold: number) {
  const policy = create(WalletPolicySchema, {
    members: addresses.map(walletAddress => ({ classId, walletAddress })),
    patterns: [{ thresholds: [{ classId, required: threshold }] }]
  });
  return {
    address: bs58.encode(derivePolicyAddress(policy, walletHash)), memberAddresses: addresses.map(a => bs58.encode(a)),
    threshold, policy
  };
}

/** Derive a room member's default receiving address from their complete Base58 Falcon public key. */
export function getMultisigMemberAddress(publicKey: string): string {
  return bs58.encode(deriveFalconAddress(decodeFalconPublicKey(publicKey), walletHash));
}

export function createMultisigWallet(publicKeys: readonly string[], threshold: number) {
  return walletFromAddresses(sortedMembers(publicKeys, threshold).map(member => member.address), threshold);
}

/** Recreate a compact public backup and verify that the ordered policy derives the expected wallet. */
export function importMultisigWallet(memberAddresses: readonly string[], threshold: number, expectedAddress: string) {
  checkThreshold(memberAddresses, threshold);
  const addresses = memberAddresses.map(address => {
    if (typeof address !== 'string' || address.length < 32 || address.length > 44) throw new Error('Invalid multisig member address');
    const raw = bs58.decode(address);
    if (raw.length !== 32) throw new Error('Expected a 32-byte multisig member address');
    return raw;
  });
  if (addresses.some((address, i) => {
    const previous = addresses[i - 1];
    return previous !== undefined && compareBytes(previous, address) >= 0;
  })) {
    throw new Error('Multisig member addresses must be distinct and in canonical slot order');
  }
  const wallet = walletFromAddresses(addresses, threshold);
  if (wallet.address !== expectedAddress) throw new Error('Multisig backup does not match the expected wallet address');
  return wallet;
}

export interface MultisigRegistrationTerms extends TransactionContext {
  /** Authorized maximum in the native KAL fee instrument's smallest units. */
  feeAmountParts: string;
  /** Millisecond Unix timestamp agreed by all signers. */
  timestampMs: number;
}

export interface MultisigRegistrationWitness {
  slot: number;
  signature: Uint8Array;
}

function prepareRegistration(members: ReturnType<typeof sortedMembers>, threshold: number, terms: MultisigRegistrationTerms) {
  if (typeof terms.feeAmountParts !== 'string' || !/^[1-9][0-9]{0,77}$/u.test(terms.feeAmountParts)) {
    throw new Error('A positive canonical fee cap in native KAL parts is required');
  }
  if (!Number.isSafeInteger(terms.timestampMs) || Math.abs(Date.now() - terms.timestampMs) >= 600_000) {
    throw new Error('Registration timestamp is outside the ten-minute signing window');
  }
  const wallet = walletFromAddresses(members.map(member => member.address), threshold);
  const base = buildStandardBaseTXN({
    publicKeyId: wallet.address, feeAmountParts: parseUint256(terms.feeAmountParts, 'fee cap', false),
    nonce: 1n, timestamp: new Date(terms.timestampMs), context: terms
  }, WalletRegistrationSchema.typeName);
  const transaction = create(WalletRegistrationSchema, { base, walletHash, identity: { case: 'policy', value: wallet.policy } });
  return { wallet, transaction, signingBytes: getTransactionSigningBytes(transaction, terms) };
}

/** Rebuild exactly the reviewed self-funded registration on every participant device.
 * Supply a locally trusted chain ID and show the caller the member list, address and fee cap before signing.
 */
export function prepareMultisigRegistration(publicKeys: readonly string[], threshold: number, terms: MultisigRegistrationTerms) {
  return prepareRegistration(sortedMembers(publicKeys, threshold), threshold, terms);
}

/** Produce one independently verifiable policy witness, keeping the Falcon secret inside the signer. */
export async function signMultisigRegistration(
  publicKeys: readonly string[], threshold: number, terms: MultisigRegistrationTerms, signer: KalvoraSigner
): Promise<MultisigRegistrationWitness> {
  const members = sortedMembers(publicKeys, threshold);
  const { transaction, signingBytes } = prepareRegistration(members, threshold, terms);
  const slot = members.findIndex(member => member.publicKey === signer.publicKey);
  const member = members[slot];
  if (!member) throw new Error('Signer is not a member of this policy');
  const base = transaction.base;
  if (!base) throw new Error('Missing registration base');
  const signature = await singleProof(signer, member.address, signingBytes, base.chainId);
  return { slot, signature };
}

/** Verify detached responses against the exact same registration and emit a transaction ready for submission. */
export async function assembleMultisigRegistration(
  publicKeys: readonly string[], threshold: number, terms: MultisigRegistrationTerms, witnesses: readonly MultisigRegistrationWitness[]
) {
  const members = sortedMembers(publicKeys, threshold);
  const { transaction, wallet } = prepareRegistration(members, threshold, terms);
  if (!Array.isArray(witnesses) || witnesses.length < threshold || witnesses.length > members.length) throw new Error('Invalid policy witness count');
  const signers = [...witnesses].sort((a, b) => a.slot - b.slot).map(({ slot, signature }) => {
    const member = members[slot];
    if (!Number.isInteger(slot) || !member || !(signature instanceof Uint8Array)) throw new Error('Invalid policy witness');
    return {
      slot, signer: {
        publicKey: member.publicKey, rawPublicKey: member.rawPublicKey, walletHash,
        walletAddress: bs58.encode(member.address), sign: async () => signature
      }
    };
  });
  return signAndFinalize(transaction, { policy: wallet.policy, walletHash, members: signers }, terms);
}
