import { create } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import { CoinTXNSchema, type CoinTXN } from '../../proto/generated/txn_pb.js';
import { decodePqcPublicKey } from '../adapter/signing-account.js';
import { isKalvoraRpcError } from '../grpc/errors.js';
import { createQueryClient } from '../query/api-client.js';
import {
  deriveMultisigAddressV2,
  encodeCanonicalMultisigPolicy,
  evaluateMultisigPolicy,
  policyAllowsMultisigExpiry,
  sortMultisigSignatures,
  type MultisigPolicyInput
} from '../shared/crypto/multisig-policy.js';
import {
  isCanonicalPqcPublicKey,
  isSupportedKeyAlgorithm,
  pqcCpuWeight,
  pqcSignatureSize,
  type SupportedKeyAlgorithm,
  verifyPqcSignature
} from '../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress, isValidWalletHash, isWalletAddressBytes } from '../shared/crypto/wallet-address.js';
import type { MultisigProofEntry } from '../shared/fee-calculators/proof-layout.js';
import { UniversalFeeCalculator } from '../shared/fee-calculators/universal-fee-calculator.js';
import { KALVORA_NATIVE_TOKEN } from '../shared/network/constants.js';
import {
  assertTransactionTimeWindow,
  multisigTransactionTimes,
  timestampMilliseconds,
  transactionTimestamp,
  type MultisigTimeTerms,
  type TransactionTimeOptions
} from '../shared/tx/expiry.js';
import { parseUint256, parseUint64 } from '../shared/tx/standard.js';
import { bytesEqual } from '../shared/utils/byte-utils.js';
import { transactionContextFields, type TransactionContext } from '../sign/context.js';
import { getTransactionSigningBytes, resolveSignerAlgorithm, signCoinTXN, singleProof } from '../sign/finalize.js';
import type { KalvoraSigner } from '../sign/signer.js';
import type { GRPCConfig } from '../types/index.js';
import { fromProtoMultisigPolicy } from '../wallet-registration/multisig.js';

export interface MultisigTransferWallet {
  readonly address: string;
  readonly policy: MultisigPolicyInput;
  readonly salt?: Uint8Array;
  readonly walletHash?: number;
}

export interface MultisigTransferTerms extends TransactionContext, MultisigTimeTerms {
  /** When supplied by a relay, the proposed source must match the locally selected wallet. */
  walletAddress?: string;
  recipient: string;
  /** Native KAL transfer amount and authorized base fee, both in smallest units. */
  amountParts: string;
  feeAmountParts: string;
  /** The registered 0x05 multisig wallet's next ledger nonce, as a canonical decimal uint64. */
  nonce: string;
}

export interface MultisigTransferSignature {
  /** Registered 0x04 member wallet address (Base58). */
  readonly walletAddress: string;
  /** Active non-retired KeyAlgorithm (1..9). */
  readonly signatureAlgorithm: SupportedKeyAlgorithm;
  /** Canonical Base58 raw PQC public key for independent offline verification. */
  readonly publicKey: string;
  readonly signature: Uint8Array;
}

function positiveDecimal(value: unknown, field: string) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,77}$/u.test(value)) throw new Error(`Expected canonical positive ${field}`);
  return parseUint256(value, field, false);
}

function validateReviewedWallet(wallet: MultisigTransferWallet): Uint8Array {
  const addressBytes = decodeWalletAddress(wallet.address);
  encodeCanonicalMultisigPolicy(wallet.policy);
  if (wallet.salt !== undefined) {
    const hash = wallet.walletHash ?? 1;
    if (!isValidWalletHash(hash)) throw new Error('Unknown multisig wallet hash');
    if (!bytesEqual(deriveMultisigAddressV2(wallet.policy, wallet.salt, hash), addressBytes)) {
      throw new Error('Multisig policy and salt do not derive the wallet address');
    }
  }
  return addressBytes;
}

function hasMember(policy: MultisigPolicyInput, memberAddress: Uint8Array): boolean {
  return policy.tiers.some(tier => tier.memberAddresses.some(addr => bytesEqual(addr, memberAddress)));
}

/** Call immediately before broadcasting a previously assembled payment. */
export function assertMultisigTransferCurrent(terms: MultisigTimeTerms & Partial<TransactionContext>): void {
  const context = terms.chainId === undefined
    ? undefined
    : { chainId: terms.chainId, ...(terms.validatorVersion !== undefined && { validatorVersion: terms.validatorVersion }) };
  assertTransactionTimeWindow(multisigTransactionTimes(terms, context), new Date(Date.now()), context);
}

/** Construct the single-input, single-output native payment reviewed by each participant. No RPCs. */
export function prepareMultisigTransfer(wallet: MultisigTransferWallet, terms: MultisigTransferTerms) {
  const walletAddress = validateReviewedWallet(wallet);
  if (terms.walletAddress !== undefined && terms.walletAddress !== wallet.address) {
    throw new Error('Transfer source differs from the reviewed wallet');
  }
  const context = transactionContextFields(CoinTXNSchema.typeName, terms);
  const times = multisigTransactionTimes(terms, terms);
  if (times.expiresAt && !policyAllowsMultisigExpiry(wallet.policy)) {
    throw new Error('No multisig policy combination can authorize expiresAt');
  }
  const amount = positiveDecimal(terms.amountParts, 'transfer amount');
  const feeAmount = positiveDecimal(terms.feeAmountParts, 'fee cap');
  const nonce = parseUint64(positiveDecimal(terms.nonce, 'nonce'), 'nonce');
  const transaction = create(CoinTXNSchema, {
    base: {
      ...context,
      publicKey: { walletAddress },
      ...times,
      feeId: KALVORA_NATIVE_TOKEN,
      feeAmount
    },
    contractId: KALVORA_NATIVE_TOKEN,
    auth: { publicKey: [{ walletAddress }], nonce: [nonce] },
    inputTransfers: [{ amount, feePercent: 100000000, contractFeePercent: 100000000 }],
    outputTransfers: [{ walletAddress: decodeWalletAddress(terms.recipient), amount }]
  });
  return { transaction, signingBytes: getTransactionSigningBytes(transaction, terms), wallet };
}

/** Reconstruct the trusted wallet, chain, destination, cap and nonce before requesting a 0x04 member signature. */
export async function signMultisigTransfer(
  wallet: MultisigTransferWallet,
  terms: MultisigTransferTerms,
  signer: KalvoraSigner
): Promise<MultisigTransferSignature> {
  const { transaction, signingBytes } = prepareMultisigTransfer(wallet, terms);
  if (!signer.walletAddress) throw new Error('Multisig signer requires a registered 0x04 walletAddress');
  const memberAddress = decodeWalletAddress(signer.walletAddress);
  if (!hasMember(wallet.policy, memberAddress)) {
    throw new Error('Signer is not a member of this multisig policy');
  }
  const base = transaction.base;
  if (!base) throw new Error('Missing Coin base');
  const signatureAlgorithm = resolveSignerAlgorithm(signer);
  assertTransactionTimeWindow(base, new Date(Date.now()), terms);
  const signature = await singleProof(signer, memberAddress, signingBytes, base.chainId, true);
  assertTransactionTimeWindow(base, new Date(Date.now()), terms);
  return {
    walletAddress: signer.walletAddress,
    signatureAlgorithm,
    publicKey: signer.publicKey,
    signature
  };
}

/** Verify a detached 0x04 member proof against the exact reviewed 0x05 Coin terms. */
export function verifyMultisigTransferSignature(
  wallet: MultisigTransferWallet,
  terms: MultisigTransferTerms,
  proof: MultisigTransferSignature
): boolean {
  try {
    const { signingBytes } = prepareMultisigTransfer(wallet, terms);
    const memberAddress = decodeWalletAddress(proof.walletAddress);
    if (!hasMember(wallet.policy, memberAddress)) return false;
    if (!isSupportedKeyAlgorithm(proof.signatureAlgorithm)) return false;
    const rawPublicKey = decodePqcPublicKey(proof.publicKey, proof.signatureAlgorithm).rawPublicKey;
    return verifyPqcSignature(proof.signatureAlgorithm, rawPublicKey, signingBytes, proof.signature);
  } catch {
    return false;
  }
}

/** Verify all submitted responses, sort canonically, check M6b expiry eligibility, and assemble the CoinTXN. */
export async function assembleMultisigTransfer(
  wallet: MultisigTransferWallet,
  terms: MultisigTransferTerms,
  signatures: readonly MultisigTransferSignature[]
): Promise<CoinTXN> {
  const { transaction, signingBytes } = prepareMultisigTransfer(wallet, terms);
  if (!Array.isArray(signatures) || signatures.length === 0) {
    throw new Error('At least one multisig signature is required');
  }
  const byAddress = new Map<string, KalvoraSigner>();
  const rawEntries: { walletAddress: Uint8Array; signatureAlgorithm: SupportedKeyAlgorithm; signature: Uint8Array }[] = [];

  for (const entry of signatures) {
    if (!(entry.signature instanceof Uint8Array)) throw new Error('Invalid transfer multisig signature');
    const addrBytes = decodeWalletAddress(entry.walletAddress);
    if (!hasMember(wallet.policy, addrBytes)) throw new Error('Multisig signer is not a policy member');
    if (byAddress.has(entry.walletAddress)) throw new Error('Duplicate multisig signer walletAddress');
    if (!isSupportedKeyAlgorithm(entry.signatureAlgorithm)) {
      throw new Error(`Unsupported multisig KeyAlgorithm: ${String(entry.signatureAlgorithm)}`);
    }
    const rawPublicKey = decodePqcPublicKey(entry.publicKey, entry.signatureAlgorithm).rawPublicKey;
    const signature = new Uint8Array(entry.signature);
    if (!verifyPqcSignature(entry.signatureAlgorithm, rawPublicKey, signingBytes, signature)) {
      throw new Error('Invalid transfer multisig signature');
    }
    rawEntries.push({ walletAddress: addrBytes, signatureAlgorithm: entry.signatureAlgorithm, signature });
    byAddress.set(entry.walletAddress, {
      publicKey: entry.publicKey,
      rawPublicKey,
      walletAddress: entry.walletAddress,
      algorithm: entry.signatureAlgorithm,
      sign: async () => signature
    });
  }

  const sorted = sortMultisigSignatures(rawEntries);
  const evaluation = evaluateMultisigPolicy(wallet.policy, sorted.map(e => e.walletAddress));
  if (!evaluation.satisfied) {
    throw new Error('Multisig signatures do not satisfy any policy combination');
  }
  if (transaction.base?.expiresAt && !evaluation.qualifiesForExpiry) {
    throw new Error('Explicit expiresAt requires >= 2 valid signers and a satisfied >= 2-signer combination');
  }

  const members = sorted.map(e => byAddress.get(bs58.encode(e.walletAddress)) as KalvoraSigner);
  return signCoinTXN(transaction, [{ policy: wallet.policy, members }], terms);
}

function selectFeeLayout(
  policy: MultisigPolicyInput,
  memberAlgos: Map<string, SupportedKeyAlgorithm>,
  requireExpiry: boolean
): MultisigProofEntry[] {
  const candidates: MultisigProofEntry[][] = [];
  const tierMembers = new Map<number, Uint8Array[]>(policy.tiers.map(t => [t.tierId, [...t.memberAddresses]]));

  for (const combo of policy.combinations) {
    const totalRequired = combo.requirements.reduce((sum, req) => sum + req.required, 0);
    if (requireExpiry && totalRequired < 2) continue;
    const chosen: MultisigProofEntry[] = [];
    let valid = true;
    for (const req of combo.requirements) {
      const members = tierMembers.get(req.tierId) ?? [];
      const available = members
        .map(addr => {
          const hex = bs58.encode(addr);
          const algo = memberAlgos.get(hex);
          return algo !== undefined ? { addr, hex, algo } : undefined;
        })
        .filter((entry): entry is { addr: Uint8Array; hex: string; algo: SupportedKeyAlgorithm } => entry !== undefined)
        .sort((a, b) => pqcSignatureSize(b.algo) - pqcSignatureSize(a.algo));
      if (available.length < req.required) {
        valid = false;
        break;
      }
      for (let i = 0; i < req.required; i++) {
        const picked = available[i];
        if (picked) chosen.push({ walletAddress: picked.addr, algorithm: picked.algo });
      }
    }
    if (valid && chosen.length <= 128 &&
        chosen.reduce((w, e) => w + pqcCpuWeight(e.algorithm as SupportedKeyAlgorithm), 0) <= 128) {
      candidates.push(chosen);
    }
  }
  const best = candidates.sort((a, b) =>
    b.reduce((s, e) => s + pqcSignatureSize(e.algorithm as SupportedKeyAlgorithm), 0) -
    a.reduce((s, e) => s + pqcSignatureSize(e.algorithm as SupportedKeyAlgorithm), 0)
  )[0];
  if (!best) {
    throw new Error(requireExpiry
      ? 'No eligible >= 2-signer combination with active member keys can satisfy expiresAt within budgets'
      : 'No eligible policy combination with active member keys can satisfy the transfer');
  }
  return best;
}

/** Read the finalized 0x05 policy, nonce, member active keys and full native fee estimate via trusted RPC. */
export async function quoteMultisigTransfer(
  wallet: MultisigTransferWallet,
  recipient: string,
  amountParts: string,
  config: GRPCConfig,
  timing: number | TransactionTimeOptions = Date.now()
): Promise<MultisigTransferTerms> {
  if (!config.transactionContext) throw new Error('A trusted transaction context is required');
  const chainId = transactionContextFields(CoinTXNSchema.typeName, config.transactionContext).chainId;
  const stamp = transactionTimestamp(typeof timing === 'number' ? new Date(timing) : timing.timestamp ?? new Date(Date.now()));
  const initial: MultisigTransferTerms = {
    ...config.transactionContext,
    chainId,
    recipient,
    amountParts,
    nonce: '1',
    feeAmountParts: '1',
    ...(typeof timing !== 'number' && { timestamp: stamp }),
    timestampMs: typeof timing === 'number' ? timing : timestampMilliseconds(stamp),
    ...(typeof timing !== 'number' && timing.expiresAt !== undefined && {
      expiresAt: transactionTimestamp(timing.expiresAt, 'expiresAt')
    })
  };
  assertMultisigTransferCurrent(initial);
  const { transaction } = prepareMultisigTransfer(wallet, initial);
  const query = createQueryClient(config);
  const record = await query.getSigningWallet(wallet.address);
  if (!record?.multisigPolicy || !isValidWalletHash(record.multisigHash) || record.multisigSalt.length !== 32) {
    throw new Error('Expected a finalized 0x05 multisig wallet');
  }
  const onChainPolicy = fromProtoMultisigPolicy(record.multisigPolicy);
  if (!bytesEqual(encodeCanonicalMultisigPolicy(onChainPolicy), encodeCanonicalMultisigPolicy(wallet.policy)) ||
      !bytesEqual(deriveMultisigAddressV2(onChainPolicy, record.multisigSalt, record.multisigHash), decodeWalletAddress(wallet.address))) {
    throw new Error('The finalized 0x05 multisig policy must match the reviewed wallet');
  }

  const memberAlgos = new Map<string, SupportedKeyAlgorithm>();
  const allMembers = onChainPolicy.tiers.flatMap(t => t.memberAddresses);
  await Promise.all(allMembers.map(async addrBytes => {
    if (!isWalletAddressBytes(addrBytes)) throw new Error('Invalid member address');
    const addr = bs58.encode(addrBytes);
    const member = await query.getSigningWallet(addr);
    const validKey = member?.keys
      .filter(k => isSupportedKeyAlgorithm(k.algorithm) && isCanonicalPqcPublicKey(k.algorithm, k.rawPublicKey))
      .sort((a, b) => pqcSignatureSize(b.algorithm as SupportedKeyAlgorithm) - pqcSignatureSize(a.algorithm as SupportedKeyAlgorithm))[0];
    if (member?.merkleRoot.length === 32 && validKey) {
      memberAlgos.set(addr, validKey.algorithm as SupportedKeyAlgorithm);
    }
  }));

  const layout = selectFeeLayout(onChainPolicy, memberAlgos, initial.expiresAt !== undefined);
  const nonce = await query.getNextNonce(wallet.address);
  if (!transaction.auth) throw new Error('Missing Coin authorization');
  transaction.auth.nonce = [parseUint64(nonce, 'ledger nonce')];

  const tokens = await query.raw.getTokenFeeInfo({ contractIds: [KALVORA_NATIVE_TOKEN] });
  const token = tokens.tokens.find(entry => entry.contractId === KALVORA_NATIVE_TOKEN);
  if (!token?.authorized || BigInt(token.rate) <= 0n || BigInt(token.denomination) <= 0n) {
    throw new Error('Missing authorized native fee instrument');
  }

  let needsInitialization = false;
  try {
    await query.getBalance(recipient, KALVORA_NATIVE_TOKEN);
  } catch (error) {
    if (!isKalvoraRpcError(error) || !error.isNotFound) throw error;
    needsInitialization = true;
  }

  const quoted = await UniversalFeeCalculator.calculateFee({
    grpcConfig: config,
    protoObject: transaction,
    needsInitialization,
    tokenInfoMap: new Map([[token.contractId, token]]),
    proofLayout: { coin: [layout] }
  });
  if (quoted.contractFeeAmount !== undefined || quoted.contractFeeId !== undefined) {
    throw new Error('Separate contract fees are unsupported for this native transfer');
  }
  const feeAmountParts = positiveDecimal(quoted.base?.feeAmount, 'quoted fee');
  const balance = await query.getBalanceOrZero(wallet.address, KALVORA_NATIVE_TOKEN);
  if (balance.balance < BigInt(amountParts) + BigInt(feeAmountParts)) {
    throw new Error('Insufficient native balance for amount and fees');
  }
  assertMultisigTransferCurrent(initial);
  return { ...initial, walletAddress: wallet.address, feeAmountParts, nonce: nonce.toString() };
}
