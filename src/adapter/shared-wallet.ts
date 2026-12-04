/**
 * Shared (multisig policy) wallet results
 *
 * A shared wallet has no single key. When a dApp asks it to sign a
 * transaction, the wallet app turns the request into a multisig proposal that
 * other members approve later, and answers with the proposal instead of a
 * signature. This module validates those answers.
 *
 * @module adapter/shared-wallet
 */

import bs58 from 'bs58';

import { KALVORA_ACCOUNT_KINDS, KALVORA_TRANSACTION_RESULT_STATUS } from './constants.js';

/** Kind of the connected account: a single Falcon key or a shared policy wallet. */
export type KalvoraAccountKind = typeof KALVORA_ACCOUNT_KINDS[keyof typeof KALVORA_ACCOUNT_KINDS];

/** Status a shared wallet returns instead of a signature. */
export type KalvoraTransactionResultStatus =
  typeof KALVORA_TRANSACTION_RESULT_STATUS[keyof typeof KALVORA_TRANSACTION_RESULT_STATUS];

/**
 * Wire shape a shared wallet returns from `zera_signTransaction` (injected
 * provider and WalletConnect). Hex values are 64 lowercase characters.
 */
export interface KalvoraSharedTransactionResponse {
  status: KalvoraTransactionResultStatus;
  proposalId: string;
  /** Present only when `status` is `submitted`. */
  transactionHash?: string;
  /** Base58 address of the shared wallet; must equal the connected one. */
  walletAddress: string;
}

/** Validated shared-wallet answer to a transaction request. */
export type SharedWalletTransactionResult =
  | { kind: 'proposed'; proposalId: string; walletAddress: string }
  | { kind: 'submitted'; proposalId: string; transactionHash: string; walletAddress: string };

/** Result of `requestTransaction`: a signature from a key account, or a shared-wallet answer. */
export type TransactionRequestResult = { kind: 'signature'; signature: Uint8Array } | SharedWalletTransactionResult;

/**
 * Thrown by the signing paths (`KalvoraSigner.sign`, `DeepLinkSigner.checkSignResult`)
 * when a shared wallet answers with a proposal instead of a signature, so code
 * written for key accounts fails loudly. Use `requestTransaction` to handle
 * both account kinds.
 */
export class SharedWalletApprovalRequiredError extends Error {
  readonly result: SharedWalletTransactionResult;

  constructor(result: SharedWalletTransactionResult) {
    super(result.kind === 'submitted'
      ? `The shared wallet submitted transaction ${result.transactionHash} instead of returning a signature`
      : `The shared wallet sent the transaction for approval (proposal ${result.proposalId}) instead of returning a signature`);
    this.name = 'SharedWalletApprovalRequiredError';
    this.result = result;
  }
}

const HEX_32 = /^[0-9a-f]{64}$/u;

/** True for a canonical Base58 encoding of a 32-byte address. */
export function isSharedWalletAddress(address: unknown): address is string {
  if (typeof address !== 'string') return false;
  try {
    const decoded = bs58.decode(address);
    return decoded.length === 32 && bs58.encode(decoded) === address;
  } catch {
    return false;
  }
}

/** True when a wallet response carries a shared-wallet `status` instead of a signature. */
export function isSharedTransactionResponse(value: unknown): boolean {
  return !!value && typeof value === 'object' && 'status' in value;
}

/**
 * Validate a shared wallet's answer. When `expectedWalletAddress` is given the
 * answer must be for that wallet.
 */
export function parseSharedTransactionResponse(value: unknown, expectedWalletAddress?: string): SharedWalletTransactionResult {
  const { status, proposalId, transactionHash, walletAddress } =
    (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  if (status !== KALVORA_TRANSACTION_RESULT_STATUS.proposed && status !== KALVORA_TRANSACTION_RESULT_STATUS.submitted) {
    throw new Error('Shared wallet returned an unknown transaction status');
  }
  if (typeof proposalId !== 'string' || !HEX_32.test(proposalId)) {
    throw new Error('Shared wallet returned an invalid proposal id');
  }
  if (!isSharedWalletAddress(walletAddress)) {
    throw new Error('Shared wallet returned an invalid wallet address');
  }
  if (expectedWalletAddress !== undefined && walletAddress !== expectedWalletAddress) {
    throw new Error('Shared wallet answered for a different wallet address');
  }
  if (status === KALVORA_TRANSACTION_RESULT_STATUS.proposed) {
    if (transactionHash !== undefined && transactionHash !== null && transactionHash !== '') {
      throw new Error('Shared wallet returned a transaction hash for a proposal that was not submitted');
    }
    return { kind: 'proposed', proposalId, walletAddress };
  }
  if (typeof transactionHash !== 'string' || !HEX_32.test(transactionHash)) {
    throw new Error('Shared wallet returned an invalid transaction hash');
  }
  return { kind: 'submitted', proposalId, transactionHash, walletAddress };
}
