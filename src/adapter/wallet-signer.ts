/* global URLSearchParams */
/**
 * Wallet Signers
 *
 * Three implementations of the `KalvoraSigner` interface:
 *
 * 1. **WalletSigner** — delegates `sign()` to the injected wallet provider
 *    (`window[KALVORA_INJECTED_PROVIDER_KEY]`, PostMessage bridge).
 *    Used when running inside a wallet's dApp browser (embedded mode).
 *
 * 2. **DeepLinkSigner** — delegates `sign()` via a `<deepLinkUrl>sign` deep link
 *    (default base: `KALVORA_DEFAULT_DEEP_LINK`).
 *    Used when running in an external browser (Brave, Safari, Chrome).
 *    The signing flow causes a full page redirect; the result is read from
 *    URL params on the next page load.
 *
 *
 * @module adapter/wallet-signer
 */

import {
  pqcAlgorithmName,
  pqcSignatureSize,
  type SupportedKeyAlgorithm,
  verifyPqcSignature
} from '../shared/crypto/pqc-algorithms.js';
import type { KalvoraSigner } from '../sign/signer.js';

import {
  KALVORA_ADAPTER_STORAGE_KEYS,
  KALVORA_DEEP_LINK_PARAMS,
  KALVORA_DEEP_LINK_SCHEME,
  KALVORA_DEFAULT_DEEP_LINK,
  KALVORA_PROVIDER_FLAG,
  KALVORA_PROVIDER_METHODS
} from './constants.js';
import {
  isSharedTransactionResponse,
  isSharedWalletAddress,
  parseSharedTransactionResponse,
  SharedWalletApprovalRequiredError,
  type SharedWalletTransactionResult
} from './shared-wallet.js';
import { decodePqcPublicKey, WalletSigningAccount, type ExternalSigningAccount } from './signing-account.js';


// ============================================================================
// TYPES
// ============================================================================

/**
 * Minimal interface for a Kalvora wallet provider.
 * Matches the object compatible wallet apps inject at
 * `window[KALVORA_INJECTED_PROVIDER_KEY]`.
 */
export interface KalvoraProvider {
  /** `true` for a Kalvora wallet provider (property name: `KALVORA_PROVIDER_FLAG`). */
  readonly [KALVORA_PROVIDER_FLAG]: boolean;
  readonly isConnected: boolean;
  readonly publicKey: string | null;
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on?(event: string, handler: (...args: unknown[]) => void): void;
  off?(event: string, handler: (...args: unknown[]) => void): void;
}

/** Metadata emitted only after an exact, live, one-use deep-link correlation. */
export interface CorrelatedSignResult {
  signature: Uint8Array;
  requestId: string;
  operation: 'sign' | 'sign-message';
  publicKey: string | null;
  walletAddress?: string;
}

/** A shared-wallet answer from an exact, live, one-use deep-link correlation. */
export type CorrelatedSharedTransactionResult = SharedWalletTransactionResult & { requestId: string; operation: 'sign' };

/** Any correlated deep-link transaction result: a signature or a shared-wallet answer. */
export type CorrelatedTransactionResult = CorrelatedSignResult | CorrelatedSharedTransactionResult;

/** Shared-wallet values from a deep-link callback (`KALVORA_DEEP_LINK_PARAMS` status, proposalId, transactionHash). */
export interface SharedCallbackFields {
  status: string;
  proposalId?: unknown;
  transactionHash?: unknown;
}

// ============================================================================
// BASE64 HELPERS (isomorphic)
// ============================================================================

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  return btoa(binary);
}

function fromBase64(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// ============================================================================
// WALLET SIGNER (embedded mode — injected provider)
// ============================================================================

/**
 * A `KalvoraSigner` implementation that delegates signing to an in-page
 * wallet provider (`window[KALVORA_INJECTED_PROVIDER_KEY]`). Used when embedded in a wallet's
 * dApp browser — no page redirects needed.
 */
export class WalletSigner extends WalletSigningAccount implements KalvoraSigner {
  private readonly provider: KalvoraProvider;

  constructor(publicKey: string, provider: KalvoraProvider, account?: ExternalSigningAccount) {
    super(publicKey, account);
    if (!provider) throw new Error('provider is required');
    this.provider = provider;
  }

  /**
   * Sign transaction bytes by delegating to the external wallet provider.
   *
   * @param data - Serialized transaction bytes
   * @returns Raw detached signature bytes for the connected account.
   */
  async sign(data: Uint8Array): Promise<Uint8Array> {
    const encoded = toBase64(data);

    const result = await this.provider.request(KALVORA_PROVIDER_METHODS.signTransaction, {
      transaction: encoded,
      ...(this.walletAddress && { walletAddress: this.walletAddress })
    }) as { signedTransaction?: string; signature?: string } | string;

    // A shared wallet answers with a proposal; never treat that as a signature.
    if (isSharedTransactionResponse(result)) {
      throw new SharedWalletApprovalRequiredError(parseSharedTransactionResponse(result));
    }

    // The provider may return the signature directly or in an object
    let sigBase64: string;
    if (typeof result === 'string') {
      sigBase64 = result;
    } else if (result && typeof result === 'object') {
      sigBase64 = (result as { signedTransaction?: string; signature?: string }).signature
        ?? (result as { signedTransaction?: string; signature?: string }).signedTransaction
        ?? '';
    } else {
      throw new Error('Unexpected signing response from wallet provider');
    }

    if (!sigBase64) {
      throw new Error('Wallet provider returned empty signature');
    }

    return decodeAndValidateSignature(sigBase64, this.publicKey, data, this.algorithm);
  }
}

// ============================================================================
// DEEP LINK SIGNER (external browser mode)
// ============================================================================

const SIGN_PENDING_KEY = KALVORA_ADAPTER_STORAGE_KEYS.pendingSign;
const DEFAULT_SIGN_REQUEST_TTL_MS = 5 * 60 * 1000;
const MAX_SIGN_REQUEST_TTL_MS = 10 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 60 * 1000;

interface PendingSignRequest {
  type: 'sign' | 'sign-message';
  requestId: string;
  timestamp: number;
  publicKey?: string;
  algorithm?: SupportedKeyAlgorithm;
  walletAddress?: string;
  message?: string;
  transaction?: string;
  /** Set for a `requestSharedTransaction` request, which expects a shared-wallet answer. */
  accountKind?: 'shared';
}

function formatDeepLink(deepLinkUrl: string, action: string, params: URLSearchParams): string {
  const isAndroid = typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

  if (isAndroid && deepLinkUrl.startsWith(KALVORA_DEFAULT_DEEP_LINK)) {
    // Adding sdk_redirect_caller_package helps VisionHub bounce back to the same browser on Android
    // Note: In Chrome, we can't reliably read the own package name without native code,
    // but passing "com.android.chrome" as a best-effort default covers 90% of Android users.
    if (!params.has('sdk_redirect_caller_package')) {
      params.append('sdk_redirect_caller_package', 'com.android.chrome');
    }
    return `intent://${action}?${params.toString()}#Intent;scheme=${KALVORA_DEEP_LINK_SCHEME};package=com.visiondynamics.visionhub;end`;
  }

  return `${deepLinkUrl}${action}?${params.toString()}`;
}

function expectedSignatureLength(publicKey?: string, explicitAlgorithm?: SupportedKeyAlgorithm): number | null {
  const unrestrictedKey = publicKey?.startsWith('r_') ? publicKey.slice(2) : publicKey;
  if (unrestrictedKey?.startsWith('A_')) return 64;
  if (unrestrictedKey?.startsWith('B_')) return 114;
  if (publicKey && !publicKey.includes('_')) {
    return pqcSignatureSize(decodePqcPublicKey(publicKey, explicitAlgorithm).algorithm);
  }
  return null;
}

export function decodeAndValidateSignature(
  encodedSignature: string,
  publicKey?: string,
  message?: Uint8Array,
  explicitAlgorithm?: SupportedKeyAlgorithm
): Uint8Array {
  let normalized: string;
  try {
    normalized = decodeURIComponent(encodedSignature);
  } catch {
    throw new Error('Wallet returned an invalid signature encoding');
  }

  if (!normalized || normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(normalized)) {
    throw new Error('Wallet returned an invalid base64 signature');
  }

  const signature = fromBase64(normalized);
  const expectedLength = expectedSignatureLength(publicKey, explicitAlgorithm);
  const validLength = expectedLength === null
    ? signature.length === 64 || signature.length === 114
    : signature.length === expectedLength;

  if (!validLength) {
    const expected = expectedLength === null ? '64 or 114' : String(expectedLength);
    throw new Error(`Wallet returned an invalid signature length: expected ${expected} bytes`);
  }

  if (publicKey && !publicKey.includes('_')) {
    const { rawPublicKey, algorithm } = decodePqcPublicKey(publicKey, explicitAlgorithm);
    if (!message || !verifyPqcSignature(algorithm, rawPublicKey, message, signature)) {
      throw new Error(`Wallet returned an invalid ${pqcAlgorithmName(algorithm)} signature`);
    }
  }

  return signature;
}

/**
 * A `KalvoraSigner` implementation for external browsers (Brave, Safari, Chrome).
 *
 * When `sign()` is called, it:
 * 1. Saves the pending sign request to `sessionStorage`
 * 2. Navigates to `<deepLinkUrl>sign?txn=...&callback=...`
 * 3. The wallet app signs and redirects back with the signature in the
 *    `KALVORA_DEEP_LINK_PARAMS.result` query parameter
 * 4. The adapter reads the URL param and resolves the pending promise
 *
 * **Important:** This causes a full page redirect. The calling code must
 * handle the fact that `sign()` will not return during this page load.
 * The result is picked up on the next page load by the adapter.
 */
export class DeepLinkSigner extends WalletSigningAccount implements KalvoraSigner {
  private readonly deepLinkUrl: string;
  private readonly callbackUrl: string;

  constructor(publicKey: string, deepLinkUrl: string, callbackUrl: string, account?: ExternalSigningAccount) {
    super(publicKey, account);
    this.deepLinkUrl = deepLinkUrl;
    this.callbackUrl = callbackUrl;
  }

  /**
   * Helper to format deep links. On Android Chrome, `window.location.href='scheme://'`
   * is often blocked. We must use the `intent://` fallback syntax for reliable routing.
   */
  private _formatDeepLink(action: string, params: URLSearchParams): string {
    return formatDeepLink(this.deepLinkUrl, action, params);
  }

  /**
   * Ask a shared (multisig policy) wallet to propose a transaction via a
   * deep-link redirect. Shared wallets have no key, so this is not a signer
   * method. The page navigates away; after the redirect back the adapter
   * emits `transactionResult` with the proposal.
   */
  static async requestSharedTransaction(
    data: Uint8Array,
    walletAddress: string,
    deepLinkUrl: string,
    callbackUrl: string
  ): Promise<never> {
    if (typeof window === 'undefined') {
      throw new Error('Deep-link signing requires a browser environment');
    }
    if (!isSharedWalletAddress(walletAddress)) throw new Error('Invalid shared wallet address');

    const encoded = toBase64(data);
    const requestId = `zr_sign_${crypto.randomUUID().replace(/-/g, '')}`;
    try {
      sessionStorage.setItem(SIGN_PENDING_KEY, JSON.stringify({
        type: 'sign',
        requestId,
        transaction: encoded,
        timestamp: Date.now(),
        walletAddress,
        accountKind: 'shared'
      } satisfies PendingSignRequest));
    } catch {
      throw new Error('Deep-link signing requires sessionStorage to correlate the wallet callback');
    }

    const params = new URLSearchParams({ txn: encoded, callback: callbackUrl, requestId, walletAddress });
    window.location.assign(formatDeepLink(deepLinkUrl, 'sign', params));
    return new Promise(() => {});
  }

  /**
   * Sign transaction bytes via deep-link redirect to a compatible wallet app.
   *
   * This triggers a page navigation. The signature is delivered
   * via URL params when the wallet app redirects back.
   */
  async sign(data: Uint8Array): Promise<Uint8Array> {
    if (typeof window === 'undefined') {
      throw new Error('Deep-link signing requires a browser environment');
    }

    const encoded = toBase64(data);
    const requestId = `zr_sign_${crypto.randomUUID().replace(/-/g, '')}`;

    // sessionStorage survives a same-tab wallet redirect/reload while keeping
    // the request scoped to the tab that initiated it.
    try {
      sessionStorage.setItem(SIGN_PENDING_KEY, JSON.stringify({
        type: 'sign',
        requestId,
        transaction: encoded,
        timestamp: Date.now(),
        publicKey: this.publicKey,
        ...(this.algorithm !== undefined && { algorithm: this.algorithm }),
        walletAddress: this.walletAddress
      }));
    } catch {
      throw new Error('Deep-link signing requires sessionStorage to correlate the wallet callback');
    }

    // Redirect to wallet app
    const params = new URLSearchParams({
      txn: encoded,
      callback: this.callbackUrl,
      requestId,
      publicKey: this.publicKey,
      ...(this.walletAddress && { walletAddress: this.walletAddress })
    });
    const deepLink = this._formatDeepLink('sign', params);
    window.location.assign(deepLink);

    // This promise never resolves — the page navigates away.
    // The SDK adapter handles the result on the next page load.
    return new Promise(() => {});
  }

  /**
   * Sign an arbitrary message via deep-link redirect to a compatible wallet app.
   *
   * This triggers a page navigation. The signature is delivered
   * via URL params when the wallet app redirects back.
   */
  async signMessage(message: Uint8Array): Promise<Uint8Array> {
    if (typeof window === 'undefined') {
      throw new Error('Deep-link signing requires a browser environment');
    }

    const encoded = toBase64(message);
    const requestId = `zr_msg_${crypto.randomUUID().replace(/-/g, '')}`;

    // sessionStorage survives a same-tab wallet redirect/reload while keeping
    // the request scoped to the tab that initiated it.
    try {
      sessionStorage.setItem(SIGN_PENDING_KEY, JSON.stringify({
        type: 'sign-message',
        requestId,
        message: encoded,
        timestamp: Date.now(),
        publicKey: this.publicKey,
        ...(this.algorithm !== undefined && { algorithm: this.algorithm }),
        walletAddress: this.walletAddress
      }));
    } catch {
      throw new Error('Deep-link signing requires sessionStorage to correlate the wallet callback');
    }

    // Redirect to wallet app
    const params = new URLSearchParams({
      message: encoded,
      callback: this.callbackUrl,
      requestId,
      publicKey: this.publicKey,
      ...(this.walletAddress && { walletAddress: this.walletAddress })
    });
    const deepLink = this._formatDeepLink('sign-message', params);
    window.location.assign(deepLink);

    // This promise never resolves — the page navigates away.
    return new Promise(() => {});
  }

  /**
   * Check URL params for a signing result from a deep-link redirect.
   * Called by the adapter on page load.
   *
   * @returns The signature bytes, or null if no pending sign result
   */
  static checkSignResult(maxAgeMs = DEFAULT_SIGN_REQUEST_TTL_MS): CorrelatedSignResult | null {
    return requireSignature(this.checkTransactionResult(maxAgeMs));
  }

  /**
   * Like `checkSignResult`, but also returns a shared wallet's proposal answer
   * (`KALVORA_DEEP_LINK_PARAMS.status`, `proposalId`, `transactionHash`) for a
   * request made with `requestSharedTransaction`.
   */
  static checkTransactionResult(maxAgeMs = DEFAULT_SIGN_REQUEST_TTL_MS): CorrelatedTransactionResult | null {
    if (typeof window === 'undefined') return null;

    const url = new URL(window.location.href);
    const sigBase64 = url.searchParams.get(KALVORA_DEEP_LINK_PARAMS.result);
    const status = url.searchParams.get(KALVORA_DEEP_LINK_PARAMS.status);
    const requestId = url.searchParams.get(KALVORA_DEEP_LINK_PARAMS.requestId);
    const error = url.searchParams.get(KALVORA_DEEP_LINK_PARAMS.error);

    if (!sigBase64 && !status && !error) return null;
    // Read before the URL is cleaned below.
    const shared: SharedCallbackFields | null = status ? {
      status,
      proposalId: url.searchParams.get(KALVORA_DEEP_LINK_PARAMS.proposalId),
      transactionHash: url.searchParams.get(KALVORA_DEEP_LINK_PARAMS.transactionHash)
    } : null;

    const pending = this._getPendingRequest(requestId, maxAgeMs);
    if (!pending) {
      this._cleanCallbackUrl(url);
      return null;
    }

    // A correlated callback is single-use even if its payload is malformed.
    this._removePendingRequest();
    this._cleanCallbackUrl(url);

    if (error) {
      throw new Error(error);
    }
    if (sigBase64 && status) throw new Error('Wallet returned both a signature and a shared-wallet status');

    return this._correlatedResult(shared ?? sigBase64 as string, pending);
  }

  /**
   * Consume a signature forwarded by another tab. The receiving tab must own
   * the exact live request; otherwise the message is ignored.
   */
  static consumeBroadcastResult(
    encodedSignature: string,
    requestId: string,
    maxAgeMs = DEFAULT_SIGN_REQUEST_TTL_MS
  ): CorrelatedSignResult | null {
    return requireSignature(this.consumeBroadcastTransactionResult(encodedSignature, requestId, maxAgeMs));
  }

  /** Like `consumeBroadcastResult`, but also accepts a forwarded shared-wallet answer. */
  static consumeBroadcastTransactionResult(
    payload: string | SharedCallbackFields,
    requestId: string,
    maxAgeMs = DEFAULT_SIGN_REQUEST_TTL_MS
  ): CorrelatedTransactionResult | null {
    const pending = this._getPendingRequest(requestId, maxAgeMs);
    if (!pending) return null;

    // Claim the correlated response before parsing so even a malformed result
    // cannot be replayed against the same signing request.
    this._removePendingRequest();
    return this._correlatedResult(payload, pending);
  }

  private static _correlatedResult(payload: string | SharedCallbackFields, pending: PendingSignRequest): CorrelatedTransactionResult {
    if (typeof payload === 'string') {
      if (pending.accountKind === 'shared') throw new Error('Shared wallet returned a signature instead of a proposal result');
      return this._signatureResult(payload, pending);
    }
    // Deep-link callbacks carry no address; the answer belongs to the requesting wallet.
    const result = parseSharedTransactionResponse({ ...payload, walletAddress: pending.walletAddress });
    if (pending.accountKind !== 'shared') throw new SharedWalletApprovalRequiredError(result);
    return { ...result, requestId: pending.requestId, operation: 'sign' };
  }

  private static _signatureResult(encodedSignature: string, pending: PendingSignRequest): CorrelatedSignResult {
    const payload = pending.type === 'sign' ? pending.transaction : pending.message;
    const signature = decodeAndValidateSignature(
      encodedSignature,
      pending.publicKey,
      typeof payload === 'string' ? fromBase64(payload) : undefined,
      pending.algorithm
    );
    return {
      signature,
      requestId: pending.requestId,
      operation: pending.type,
      publicKey: pending.publicKey ?? null,
      ...(pending.walletAddress && { walletAddress: pending.walletAddress })
    };
  }

  /** Consume a correlated signing error forwarded by another tab. */
  static consumeBroadcastError(requestId: string, maxAgeMs = DEFAULT_SIGN_REQUEST_TTL_MS): boolean {
    const pending = this._getPendingRequest(requestId, maxAgeMs);
    if (!pending) return false;
    this._removePendingRequest();
    return true;
  }

  private static _getPendingRequest(requestId: string | null, maxAgeMs: number): PendingSignRequest | null {
    if (!requestId || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return null;

    try {
      const pendingJson = sessionStorage?.getItem(SIGN_PENDING_KEY);
      if (!pendingJson) return null;

      let pending: PendingSignRequest;
      try {
        pending = JSON.parse(pendingJson) as PendingSignRequest;
      } catch {
        this._removePendingRequest();
        return null;
      }

      const validShape = (pending.type === 'sign' || pending.type === 'sign-message')
        && typeof pending.requestId === 'string'
        && pending.requestId.length > 0
        && typeof pending.timestamp === 'number'
        && Number.isFinite(pending.timestamp);
      const requestMatchesType = pending.type === 'sign'
        ? pending.requestId.startsWith('zr_sign_')
        : pending.requestId.startsWith('zr_msg_');
      if (!validShape || !requestMatchesType) {
        this._removePendingRequest();
        return null;
      }

      const ageMs = Date.now() - pending.timestamp;
      const effectiveTtlMs = Math.min(maxAgeMs, MAX_SIGN_REQUEST_TTL_MS);
      if (ageMs > effectiveTtlMs || ageMs < -MAX_CLOCK_SKEW_MS) {
        this._removePendingRequest();
        return null;
      }

      return pending.requestId === requestId ? pending : null;
    } catch {
      return null;
    }
  }

  private static _removePendingRequest(): void {
    try { sessionStorage?.removeItem(SIGN_PENDING_KEY); } catch { /* ignore */ }
  }

  private static _cleanCallbackUrl(url: URL): void {
    url.searchParams.delete(KALVORA_DEEP_LINK_PARAMS.result);
    url.searchParams.delete(KALVORA_DEEP_LINK_PARAMS.requestId);
    url.searchParams.delete(KALVORA_DEEP_LINK_PARAMS.error);
    url.searchParams.delete(KALVORA_DEEP_LINK_PARAMS.status);
    url.searchParams.delete(KALVORA_DEEP_LINK_PARAMS.proposalId);
    url.searchParams.delete(KALVORA_DEEP_LINK_PARAMS.transactionHash);
    window.history.replaceState({}, '', url.toString());
  }
}

/** Old signature-only paths fail loudly on a shared-wallet answer. */
function requireSignature(result: CorrelatedTransactionResult | null): CorrelatedSignResult | null {
  if (result && !('signature' in result)) throw new SharedWalletApprovalRequiredError(result);
  return result;
}
