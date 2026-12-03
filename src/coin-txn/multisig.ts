import { create, toBinary } from '@bufbuild/protobuf';

import { CoinTXNSchema, WalletPolicySchema, type WalletPolicy } from '../../proto/generated/txn_pb.js';
import { decodeFalconPublicKey, selectedWalletHash } from '../adapter/signing-account.js';
import { isKalvoraRpcError } from '../grpc/errors.js';
import { createQueryClient } from '../query/api-client.js';
import { decodeWalletAddress, falconVariantFromKey, WALLET_HASH } from '../shared/crypto/falcon-address.js';
import { UniversalFeeCalculator } from '../shared/fee-calculators/universal-fee-calculator.js';
import { KALVORA_NATIVE_TOKEN } from '../shared/network/constants.js';
import { parseUint256, parseUint64, toTimestampInit } from '../shared/tx/standard.js';
import { bytesEqual } from '../shared/utils/byte-utils.js';
import { transactionContextFields, type TransactionContext } from '../sign/context.js';
import { getTransactionSigningBytes, signCoinTXN, singleProof } from '../sign/finalize.js';
import type { KalvoraSigner } from '../sign/signer.js';
import type { GRPCConfig } from '../types/index.js';
import { verifyFalconSignature } from '../wallet-creation/falcon.js';
import { importMultisigWallet, multisigFeeProofSlots, selectMultisigWitnessSlots, type MultisigClassPolicy } from '../wallet-registration/multisig.js';
import { validatePolicyMemberKeys } from '../wallet-registration/policy.js';

export interface MultisigTransferWallet {
  address: string;
  memberAddresses: readonly string[];
  threshold: number;
  classPolicy?: MultisigClassPolicy;
}

export interface MultisigTransferTerms extends TransactionContext {
  /** When supplied by a relay, the proposed source must match the locally selected wallet. */
  walletAddress?: string;
  recipient: string;
  /** Native KAL transfer amount and authorized base fee, both in smallest units. */
  amountParts: string;
  feeAmountParts: string;
  /** The registered policy wallet's next ledger nonce, as a canonical decimal uint64. */
  nonce: string;
  timestampMs: number;
  /**
   * Optional signed deadline (BaseTXN.expires_at), inclusive. It replaces the ten-minute age limit, and is
   * only honored when every way of satisfying the wallet's policy needs at least two members.
   */
  expiresAtMs?: number;
}

export interface MultisigTransferWitness {
  slot: number;
  /** Canonical Base58 raw Falcon public key for independent offline verification. */
  publicKey: string;
  signature: Uint8Array;
}

function reviewedWallet(wallet: MultisigTransferWallet) {
  return importMultisigWallet(wallet.memberAddresses, wallet.classPolicy ?? wallet.threshold, wallet.address);
}

function slotRules(policy: WalletPolicy): MultisigClassPolicy {
  return { classIds: policy.members.map(m => m.classId), patterns: policy.patterns.map(p => p.thresholds) };
}

function positiveDecimal(value: unknown, field: string) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,77}$/u.test(value)) throw new Error(`Expected canonical positive ${field}`);
  return parseUint256(value, field, false);
}

/** Call immediately before broadcasting a previously assembled payment. */
export function assertMultisigTransferCurrent({ timestampMs, expiresAtMs }: { timestampMs: number; expiresAtMs?: number | undefined }): void {
  const now = Date.now();
  if (expiresAtMs === undefined) {
    if (!Number.isSafeInteger(timestampMs) || Math.abs(now - timestampMs) >= 600_000) {
      throw new Error('Transfer timestamp is outside the ten-minute signing window');
    }
    return;
  }
  // A signed deadline replaces the age limit; the creation time keeps its ten minutes of future clock skew.
  if (!Number.isSafeInteger(timestampMs) || !Number.isSafeInteger(expiresAtMs) || expiresAtMs < timestampMs || timestampMs - now >= 600_000) {
    throw new Error('Invalid transfer deadline');
  }
  if (now > expiresAtMs) throw new Error('Transfer deadline has passed');
}

/** A signed deadline is honored only when no single member can satisfy the policy alone. */
export function multisigTransferAllowsDeadline(wallet: MultisigTransferWallet): boolean {
  const { policy } = reviewedWallet(wallet);
  return policy.patterns.length > 0 && policy.patterns.every(pattern => pattern.thresholds.reduce((sum, threshold) => sum + threshold.required, 0) >= 2);
}

/** Construct the single-input, single-output native payment reviewed by each participant. No RPCs. */
export function prepareMultisigTransfer(wallet: MultisigTransferWallet, terms: MultisigTransferTerms) {
  const reviewed = reviewedWallet(wallet);
  if (terms.walletAddress !== undefined && terms.walletAddress !== reviewed.address) throw new Error('Transfer source differs from the reviewed wallet');
  const context = transactionContextFields(CoinTXNSchema.typeName, { chainId: terms.chainId });
  if (!Number.isSafeInteger(terms.timestampMs) || terms.timestampMs <= 0) throw new Error('Invalid transfer timestamp');
  const amount = positiveDecimal(terms.amountParts, 'transfer amount');
  const feeAmount = positiveDecimal(terms.feeAmountParts, 'fee cap');
  const nonce = parseUint64(positiveDecimal(terms.nonce, 'nonce'), 'nonce');
  const walletAddress = decodeWalletAddress(reviewed.address);
  const { expiresAtMs } = terms;
  if (expiresAtMs !== undefined) {
    if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < terms.timestampMs) throw new Error('Invalid transfer deadline');
    if (!multisigTransferAllowsDeadline(wallet)) throw new Error('A transfer deadline needs a policy of at least two members');
  }
  const transaction = create(CoinTXNSchema, {
    base: { ...context, publicKey: { walletAddress }, timestamp: toTimestampInit(new Date(terms.timestampMs)),
      ...(expiresAtMs === undefined ? {} : { expiresAt: toTimestampInit(new Date(expiresAtMs)) }),
      feeId: KALVORA_NATIVE_TOKEN, feeAmount },
    contractId: KALVORA_NATIVE_TOKEN,
    auth: { publicKey: [{ walletAddress }], nonce: [nonce] },
    inputTransfers: [{ amount, feePercent: 100000000, contractFeePercent: 100000000 }],
    outputTransfers: [{ walletAddress: decodeWalletAddress(terms.recipient), amount }]
  });
  return { transaction, signingBytes: getTransactionSigningBytes(transaction, context), wallet: reviewed };
}

function witnessIdentity(memberAddresses: readonly string[], witness: Pick<MultisigTransferWitness, 'slot' | 'publicKey'>) {
  const walletAddress = memberAddresses[witness.slot];
  if (!Number.isInteger(witness.slot) || !walletAddress) throw new Error('Invalid policy witness slot');
  const rawPublicKey = decodeFalconPublicKey(witness.publicKey);
  return { publicKey: witness.publicKey, rawPublicKey, walletAddress, walletHash: selectedWalletHash(rawPublicKey, walletAddress) };
}

/** Reconstruct the trusted wallet, chain, destination, cap and nonce before requesting a signature. */
export async function signMultisigTransfer(wallet: MultisigTransferWallet, terms: MultisigTransferTerms, signer: KalvoraSigner): Promise<MultisigTransferWitness> {
  const { transaction, signingBytes, wallet: reviewed } = prepareMultisigTransfer(wallet, terms);
  const { timestampMs, expiresAtMs } = terms;
  assertMultisigTransferCurrent({ timestampMs, expiresAtMs });
  const publicKey = signer.publicKey;
  const slot = signer.walletAddress ? reviewed.memberAddresses.indexOf(signer.walletAddress) : -1;
  const identity = witnessIdentity(reviewed.memberAddresses, { slot, publicKey });
  const base = transaction.base;
  if (!base) throw new Error('Missing Coin base');
  const signature = await singleProof({ ...identity, ...(signer.chainId ? { chainId: signer.chainId } : {}), sign: bytes => signer.sign(bytes) },
    decodeWalletAddress(identity.walletAddress), signingBytes, base.chainId);
  assertMultisigTransferCurrent({ timestampMs, expiresAtMs });
  return { slot, publicKey, signature };
}

/** A detached proof must verify at its permanent policy slot against these exact reviewed terms. */
export function verifyMultisigTransferWitness(wallet: MultisigTransferWallet, terms: MultisigTransferTerms, witness: MultisigTransferWitness): boolean {
  try {
    const { signingBytes, wallet: reviewed } = prepareMultisigTransfer(wallet, terms);
    const { rawPublicKey } = witnessIdentity(reviewed.memberAddresses, witness);
    return verifyFalconSignature(rawPublicKey, signingBytes, witness.signature);
  } catch {
    return false;
  }
}

/** Verify all submitted responses and sign the Coin authorization with a sufficient, fee-quoted subset. */
export async function assembleMultisigTransfer(wallet: MultisigTransferWallet, terms: MultisigTransferTerms, witnesses: readonly MultisigTransferWitness[]) {
  const { transaction, signingBytes, wallet: reviewed } = prepareMultisigTransfer(wallet, terms);
  if (!Array.isArray(witnesses) || witnesses.length > reviewed.memberAddresses.length) throw new Error('Invalid policy witness count');
  const bySlot = new Map<number, KalvoraSigner>();
  const publicKeys = new Set<string>();
  for (const witness of witnesses) {
    if (!(witness.signature instanceof Uint8Array)) throw new Error('Invalid transfer witness signature');
    if (bySlot.has(witness.slot) || publicKeys.has(witness.publicKey)) throw new Error('Duplicate policy witness slot or key');
    publicKeys.add(witness.publicKey);
    const identity = witnessIdentity(reviewed.memberAddresses, witness);
    const signature = new Uint8Array(witness.signature);
    if (!verifyFalconSignature(identity.rawPublicKey, signingBytes, signature)) throw new Error('Invalid transfer witness signature');
    bySlot.set(witness.slot, { ...identity, sign: async () => signature });
  }
  const selected = selectMultisigWitnessSlots(slotRules(reviewed.policy), [...bySlot.keys()]);
  if (!selected) throw new Error('Transfer witnesses do not satisfy a policy pattern');
  const members = [...bySlot].filter(([slot]) => selected.includes(slot)).sort(([a], [b]) => a - b).map(([slot, signer]) => ({ slot, signer }));
  return signCoinTXN(transaction, [{ policy: reviewed.policy, walletHash: WALLET_HASH.BLAKE3_256, members }], { chainId: terms.chainId });
}

/** Read the finalized policy, policy nonce, member key variants and full native fee estimate via the caller's trusted RPC. */
export async function quoteMultisigTransfer(wallet: MultisigTransferWallet, recipient: string, amountParts: string,
  config: GRPCConfig, timestampMs = Date.now(), expiresAtMs?: number): Promise<MultisigTransferTerms> {
  assertMultisigTransferCurrent({ timestampMs, expiresAtMs });
  if (!config.transactionContext) throw new Error('A trusted transaction context is required');
  const chainId = transactionContextFields(CoinTXNSchema.typeName, config.transactionContext).chainId;
  const deadline = expiresAtMs === undefined ? {} : { expiresAtMs };
  const initial = { chainId, recipient, amountParts, nonce: '1', feeAmountParts: '1', timestampMs, ...deadline };
  const { transaction, wallet: reviewed } = prepareMultisigTransfer(wallet, initial);
  const query = createQueryClient(config);
  const record = await query.getSigningWallet(reviewed.address);
  if (record?.identity.case !== 'policy' || record.policyHash !== WALLET_HASH.BLAKE3_256 ||
      !bytesEqual(toBinary(WalletPolicySchema, reviewed.policy), toBinary(WalletPolicySchema, record.identity.value))) throw new Error('The finalized policy must match the reviewed shared wallet');
  const keys = await Promise.all(reviewed.memberAddresses.map(async address => {
    const member = await query.getSigningWallet(address);
    if (member?.identity.case !== 'falcon') throw new Error('Expected a finalized Falcon member');
    const { variant, rawPublicKey } = member.identity.value;
    const walletHash = selectedWalletHash(rawPublicKey, address);
    if (variant !== falconVariantFromKey(rawPublicKey)) throw new Error('Unexpected registered Falcon variant');
    return { rawPublicKey, walletHash, variant };
  }));
  validatePolicyMemberKeys(reviewed.policy, keys);
  const variants = keys.map(key => {
    if (key.variant !== 1 && key.variant !== 2) throw new Error('Invalid Falcon variant');
    return key.variant;
  });
  const layout = multisigFeeProofSlots(slotRules(reviewed.policy), variants).map(slot => {
    const variant = variants[slot];
    if (variant === undefined) throw new Error('Missing fee proof slot');
    return { slot, variant };
  });
  const nonce = await query.getNextNonce(reviewed.address);
  if (!transaction.auth) throw new Error('Missing Coin authorization');
  transaction.auth.nonce = [parseUint64(nonce, 'ledger nonce')];
  const tokens = await query.raw.getTokenFeeInfo({ contractIds: [KALVORA_NATIVE_TOKEN] });
  const token = tokens.tokens.find(entry => entry.contractId === KALVORA_NATIVE_TOKEN);
  if (!token?.authorized || BigInt(token.rate) <= 0n || BigInt(token.denomination) <= 0n) throw new Error('Missing authorized native fee instrument');
  // The validator charges for a missing balance row. An existing row with zero parts is already initialized.
  let needsInitialization = false;
  try {
    await query.getBalance(recipient, KALVORA_NATIVE_TOKEN);
  } catch (error) {
    if (!isKalvoraRpcError(error) || !error.isNotFound) throw error;
    needsInitialization = true;
  }
  const quoted = await UniversalFeeCalculator.calculateFee({ grpcConfig: config, protoObject: transaction, needsInitialization,
    tokenInfoMap: new Map([[token.contractId, token]]), proofLayout: { coin: [layout] } });
  if (quoted.contractFeeAmount !== undefined || quoted.contractFeeId !== undefined) {
    throw new Error('Separate contract fees are unsupported for this native transfer');
  }
  const feeAmountParts = positiveDecimal(quoted.base?.feeAmount, 'quoted fee');
  const balance = await query.getBalanceOrZero(reviewed.address, KALVORA_NATIVE_TOKEN);
  if (balance.balance < BigInt(amountParts) + BigInt(feeAmountParts)) throw new Error('Insufficient native balance for amount and fees');
  assertMultisigTransferCurrent({ timestampMs, expiresAtMs });
  return { walletAddress: reviewed.address, chainId, recipient, amountParts, feeAmountParts, nonce: nonce.toString(), timestampMs, ...deadline };
}
