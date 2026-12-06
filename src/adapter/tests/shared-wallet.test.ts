/* global MessageEvent, Storage */
import bs58 from 'bs58';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  KALVORA_ADAPTER_BROADCAST,
  KALVORA_ADAPTER_STORAGE_KEYS,
  KALVORA_DEEP_LINK_PARAMS as P,
  KALVORA_INJECTED_PROVIDER_KEY,
  KALVORA_PROVIDER_FLAG
} from '../constants.js';
import { SharedWalletApprovalRequiredError } from '../shared-wallet.js';
import { KalvoraWalletAdapter } from '../wallet-adapter.js';
import { DeepLinkSigner, WalletSigner, type KalvoraProvider } from '../wallet-signer.js';
import { WalletConnectSharedWallet, WalletConnectSigner } from '../walletconnect.js';

const SHARED = bs58.encode(new Uint8Array(32).fill(5));
const OTHER_SHARED = bs58.encode(new Uint8Array(32).fill(6));
const PROPOSAL = 'ab'.repeat(32);
const TX_HASH = 'cd'.repeat(32);
const KEY = 'A_AKpo7NMd3JhGAonxXJXuG8XgDXA8jZGikK6UaHDYxksU';
const SIGNATURE = Buffer.from(new Uint8Array(64).fill(7)).toString('base64');
const DATA = Uint8Array.of(1, 2, 3);
const CONNECT_PENDING = KALVORA_ADAPTER_STORAGE_KEYS.pendingConnect;
const SIGN_PENDING = KALVORA_ADAPTER_STORAGE_KEYS.pendingSign;

const proposed = { status: 'proposed', proposalId: PROPOSAL, walletAddress: SHARED };
const submitted = { status: 'submitted', proposalId: PROPOSAL, transactionHash: TX_HASH, walletAddress: SHARED };

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(key); }
  setItem(key: string, value: string): void { this.values.set(key, String(value)); }
}

class FakeBroadcastChannel {
  static instances: FakeBroadcastChannel[] = [];
  readonly messages: unknown[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(readonly name: string) { FakeBroadcastChannel.instances.push(this); }
  close(): void { /* no-op */ }
  postMessage(message: unknown): void { this.messages.push(message); }
  emit(message: unknown): void { this.onmessage?.({ data: message } as MessageEvent); }
}

let browserWindow: {
  location: { href: string; assign: ReturnType<typeof vi.fn> };
  history: { replaceState: (_state: unknown, _title: string, url: string) => void };
  close: ReturnType<typeof vi.fn>;
};

function setCallback(params: Record<string, string>): void {
  const url = new URL('https://dapp.example/callback');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  browserWindow.location.href = url.toString();
}

function injectProvider(request: ReturnType<typeof vi.fn>): KalvoraProvider {
  const provider = { [KALVORA_PROVIDER_FLAG]: true, isConnected: true, publicKey: null, request } as KalvoraProvider;
  Object.assign(browserWindow, { [KALVORA_INJECTED_PROVIDER_KEY]: provider });
  return provider;
}

/** Connect a shared wallet through a correlated deep-link callback. */
function connectSharedDeepLink(): KalvoraWalletAdapter {
  sessionStorage.setItem(CONNECT_PENDING, JSON.stringify({ type: 'connect', requestId: 'zr_c', timestamp: Date.now() }));
  setCallback({ [P.accountKind]: 'shared', [P.address]: SHARED, [P.requestId]: 'zr_c' });
  return new KalvoraWalletAdapter();
}

/** Start a shared deep-link transaction request; returns its request id and the requesting adapter. */
function startSharedRequest(): { requestId: string; owner: KalvoraWalletAdapter } {
  const owner = connectSharedDeepLink();
  void owner.requestTransaction(DATA);
  return { requestId: (JSON.parse(sessionStorage.getItem(SIGN_PENDING)!) as { requestId: string }).requestId, owner };
}

beforeEach(() => {
  FakeBroadcastChannel.instances = [];
  browserWindow = {
    location: { href: 'https://dapp.example/', assign: vi.fn() },
    history: { replaceState: (_state, _title, url) => { browserWindow.location.href = String(url); } },
    close: vi.fn()
  };
  vi.stubGlobal('window', browserWindow);
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('sessionStorage', new MemoryStorage());
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('shared wallet via injected provider', () => {
  it('connects a shared account without a key or signer and returns proposed and submitted results', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ accounts: [{ kind: 'shared', address: SHARED }] })
      .mockResolvedValueOnce(proposed)
      .mockResolvedValueOnce(submitted);
    injectProvider(request);
    const adapter = new KalvoraWalletAdapter();
    const onConnect = vi.fn();
    adapter.on('connect', onConnect);

    expect(await adapter.connect()).toBe(SHARED);
    expect(adapter.accountKind).toBe('shared');
    expect(adapter.publicKey).toBeNull();
    expect(adapter.signer).toBeNull();
    expect(adapter.address).toBe(SHARED);
    expect(onConnect).toHaveBeenCalledWith({ publicKey: null, address: SHARED, mode: 'embedded', accountKind: 'shared' });

    expect(await adapter.requestTransaction(DATA)).toEqual({ kind: 'proposed', proposalId: PROPOSAL, walletAddress: SHARED });
    expect(request.mock.calls[1]).toEqual(['zera_signTransaction', { transaction: Buffer.from(DATA).toString('base64'), walletAddress: SHARED }]);
    expect(await adapter.requestTransaction(DATA)).toEqual({
      kind: 'submitted', proposalId: PROPOSAL, transactionHash: TX_HASH, walletAddress: SHARED
    });
  });

  it('restores a persisted shared connection', async () => {
    injectProvider(vi.fn().mockResolvedValue([{ kind: 'shared', address: SHARED }]));
    await new KalvoraWalletAdapter().connect();
    const restored = new KalvoraWalletAdapter();
    expect(restored.accountKind).toBe('shared');
    expect(restored.address).toBe(SHARED);
    expect(restored.connectionMode).toBe('embedded');
  });

  it.each([
    ['a shared account with a public key', { kind: 'shared', address: SHARED, publicKey: KEY }, 'no public key'],
    ['a shared account with a malformed address', { kind: 'shared', address: 'not-base58-0OIl' }, 'invalid shared wallet address'],
    ['a shared account with a 31-byte address', { kind: 'shared', address: bs58.encode(new Uint8Array(31).fill(5)) }, 'invalid shared wallet address'],
    ['an unknown account kind', { kind: 'vault', address: SHARED }, 'unknown account kind']
  ])('rejects %s', async (_name, account, message) => {
    injectProvider(vi.fn().mockResolvedValue({ accounts: [account] }));
    const adapter = new KalvoraWalletAdapter();
    await expect(adapter.connect()).rejects.toThrow(message);
    expect(adapter.connected).toBe(false);
  });

  it.each([
    ['an uppercase proposal id', { ...proposed, proposalId: PROPOSAL.toUpperCase() }, 'invalid proposal id'],
    ['a short proposal id', { ...proposed, proposalId: 'ab' }, 'invalid proposal id'],
    ['a submitted result without a hash', { ...submitted, transactionHash: undefined }, 'invalid transaction hash'],
    ['a malformed transaction hash', { ...submitted, transactionHash: `0x${TX_HASH.slice(2)}` }, 'invalid transaction hash'],
    ['a proposal carrying a hash', { ...proposed, transactionHash: TX_HASH }, 'not submitted'],
    ['an unknown status', { ...proposed, status: 'pending' }, 'unknown transaction status'],
    ['a different wallet address', { ...proposed, walletAddress: OTHER_SHARED }, 'different wallet address'],
    ['an invalid wallet address', { ...proposed, walletAddress: 'x' }, 'invalid wallet address'],
    ['a signature', SIGNATURE, 'unknown transaction status']
  ])('rejects %s', async (_name, response, message) => {
    injectProvider(vi.fn().mockResolvedValueOnce([{ kind: 'shared', address: SHARED }]).mockResolvedValueOnce(response));
    const adapter = new KalvoraWalletAdapter();
    await adapter.connect();
    await expect(adapter.requestTransaction(DATA)).rejects.toThrow(message);
  });

  it('switches between key and shared accounts on accountsChanged', async () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    const provider = injectProvider(vi.fn().mockResolvedValue([{ publicKey: KEY }]));
    Object.assign(provider, { on: (event: string, fn: (payload: unknown) => void) => listeners.set(event, fn) });
    const adapter = new KalvoraWalletAdapter();
    await adapter.connect();
    expect(adapter.accountKind).toBe('key');
    listeners.get('accountsChanged')!([{ kind: 'shared', address: SHARED }]);
    expect(adapter.accountKind).toBe('shared');
    expect(adapter.signer).toBeNull();
    listeners.get('accountsChanged')!([{ kind: 'shared', address: 'bad' }]);
    expect(adapter.connected).toBe(false);
  });
});

describe('key accounts', () => {
  it('requestTransaction returns the signature', async () => {
    injectProvider(vi.fn().mockResolvedValueOnce([{ publicKey: KEY }]).mockResolvedValueOnce({ signature: SIGNATURE }));
    const adapter = new KalvoraWalletAdapter();
    expect(await adapter.connect()).toBe(KEY);
    expect(adapter.accountKind).toBe('key');
    const result = await adapter.requestTransaction(DATA);
    expect(result.kind).toBe('signature');
    expect(result.kind === 'signature' && result.signature).toHaveLength(64);
  });

  it('signer paths throw SharedWalletApprovalRequiredError when a shared wallet answers', async () => {
    const signer = new WalletSigner(KEY, injectProvider(vi.fn().mockResolvedValue(submitted)));
    const error = await signer.sign(DATA).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SharedWalletApprovalRequiredError);
    expect((error as SharedWalletApprovalRequiredError).result).toEqual({
      kind: 'submitted', proposalId: PROPOSAL, transactionHash: TX_HASH, walletAddress: SHARED
    });

    const wc = new WalletConnectSigner({ request: vi.fn().mockResolvedValue(proposed) }, { topic: 't' }, KEY);
    await expect(wc.sign(DATA)).rejects.toBeInstanceOf(SharedWalletApprovalRequiredError);
    // A malformed proposal is still rejected rather than treated as a signature.
    const bad = new WalletConnectSigner({ request: vi.fn().mockResolvedValue({ ...proposed, proposalId: 'x' }) }, { topic: 't' }, KEY);
    await expect(bad.sign(DATA)).rejects.toThrow('invalid proposal id');
  });

  it('a key deep-link request answered with a shared status throws the typed error', () => {
    sessionStorage.setItem(SIGN_PENDING, JSON.stringify({
      type: 'sign', requestId: 'zr_sign_k', timestamp: Date.now(), publicKey: KEY, walletAddress: SHARED
    }));
    setCallback({ [P.status]: 'proposed', [P.proposalId]: PROPOSAL, [P.requestId]: 'zr_sign_k' });
    expect(() => DeepLinkSigner.checkSignResult()).toThrow(SharedWalletApprovalRequiredError);
    expect(sessionStorage.getItem(SIGN_PENDING)).toBeNull();
  });
});

describe('shared wallet via deep link', () => {
  it('connects from zera_account_kind=shared with zera_address and no result', async () => {
    const adapter = connectSharedDeepLink();
    const onConnect = vi.fn();
    adapter.on('connect', onConnect);
    expect(adapter.accountKind).toBe('shared');
    expect(adapter.address).toBe(SHARED);
    expect(adapter.publicKey).toBeNull();
    expect(adapter.connectionMode).toBe('deeplink');
    expect(new URL(browserWindow.location.href).searchParams.has(P.accountKind)).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onConnect).toHaveBeenCalledWith({ publicKey: null, address: SHARED, mode: 'deeplink', accountKind: 'shared' });
    expect(new KalvoraWalletAdapter().accountKind).toBe('shared');
  });

  it.each([
    ['an invalid address', { [P.address]: 'bad' }],
    ['a public key result', { [P.address]: SHARED, [P.result]: KEY }],
    ['an unknown kind', { [P.address]: SHARED, [P.accountKind]: 'vault' }]
  ])('rejects a shared connect callback with %s', (_name, extra) => {
    sessionStorage.setItem(CONNECT_PENDING, JSON.stringify({ type: 'connect', requestId: 'zr_c', timestamp: Date.now() }));
    setCallback({ [P.accountKind]: 'shared', [P.requestId]: 'zr_c', ...extra });
    const adapter = new KalvoraWalletAdapter();
    expect(adapter.connected).toBe(false);
    expect(sessionStorage.getItem(CONNECT_PENDING)).toBeNull();
  });

  it('sends a sign deep link with the wallet address and no public key', () => {
    const { requestId } = startSharedRequest();
    const link = new URL(browserWindow.location.assign.mock.calls[0]![0] as string);
    expect(link.protocol).toBe('zera-wallet:');
    expect(link.searchParams.get('walletAddress')).toBe(SHARED);
    expect(link.searchParams.get('requestId')).toBe(requestId);
    expect(link.searchParams.has('publicKey')).toBe(false);
  });

  it.each([
    ['proposed', { [P.status]: 'proposed', [P.proposalId]: PROPOSAL }, { kind: 'proposed', proposalId: PROPOSAL, walletAddress: SHARED }],
    ['submitted', { [P.status]: 'submitted', [P.proposalId]: PROPOSAL, [P.transactionHash]: TX_HASH },
      { kind: 'submitted', proposalId: PROPOSAL, transactionHash: TX_HASH, walletAddress: SHARED }]
  ])('delivers a %s result as transactionResult once', async (_name, params, expected) => {
    const { requestId } = startSharedRequest();
    setCallback({ ...params, [P.requestId]: requestId });
    const adapter = new KalvoraWalletAdapter();
    const onResult = vi.fn();
    adapter.on('transactionResult', onResult);
    expect(adapter.consumePendingSignResult()).toBeNull();
    expect(adapter.consumePendingTransactionResult()).toEqual({ ...expected, requestId, operation: 'sign' });
    expect(adapter.consumePendingTransactionResult()).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onResult).toHaveBeenCalledWith({ ...expected, requestId, operation: 'sign' });
    expect(new URL(browserWindow.location.href).searchParams.has(P.status)).toBe(false);
    expect(sessionStorage.getItem(SIGN_PENDING)).toBeNull();
  });

  it.each([
    ['a malformed proposal id', { [P.status]: 'proposed', [P.proposalId]: 'zz'.repeat(32) }, 'invalid proposal id'],
    ['a malformed hash', { [P.status]: 'submitted', [P.proposalId]: PROPOSAL, [P.transactionHash]: 'cd' }, 'invalid transaction hash'],
    ['a signature', { [P.result]: SIGNATURE }, 'signature instead of a proposal'],
    ['both a signature and a status', { [P.result]: SIGNATURE, [P.status]: 'proposed', [P.proposalId]: PROPOSAL }, 'both']
  ])('rejects a shared result with %s', async (_name, params, message) => {
    const { requestId } = startSharedRequest();
    setCallback({ ...params, [P.requestId]: requestId });
    const adapter = new KalvoraWalletAdapter();
    const onError = vi.fn();
    adapter.on('signError', onError);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain(message);
    expect(adapter.consumePendingTransactionResult()).toBeNull();
    expect(sessionStorage.getItem(SIGN_PENDING)).toBeNull();
  });

  it('checkSignResult throws the typed error for a shared result', () => {
    const { requestId } = startSharedRequest();
    setCallback({ [P.status]: 'proposed', [P.proposalId]: PROPOSAL, [P.requestId]: requestId });
    expect(() => DeepLinkSigner.checkSignResult()).toThrow(SharedWalletApprovalRequiredError);
  });

  it('forwards a shared result from a new tab to the tab that owns the request', () => {
    const { requestId, owner } = startSharedRequest();
    const pending = sessionStorage.getItem(SIGN_PENDING)!;

    // The callback tab has no pending record, so it forwards the raw values.
    sessionStorage.removeItem(SIGN_PENDING);
    setCallback({ [P.status]: 'submitted', [P.proposalId]: PROPOSAL, [P.transactionHash]: TX_HASH, [P.requestId]: requestId });
    new KalvoraWalletAdapter();
    const forwarded = FakeBroadcastChannel.instances.flatMap(c => c.messages)[0];
    expect(forwarded).toEqual({
      type: KALVORA_ADAPTER_BROADCAST.signResult, status: 'submitted', proposalId: PROPOSAL, transactionHash: TX_HASH, requestId
    });

    sessionStorage.setItem(SIGN_PENDING, pending);
    const channel = FakeBroadcastChannel.instances.find(c => c.onmessage)!;
    const onResult = vi.fn();
    owner.on('transactionResult', onResult);
    channel.emit(forwarded);
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ kind: 'submitted', transactionHash: TX_HASH, walletAddress: SHARED }));
    channel.emit(forwarded);
    expect(onResult).toHaveBeenCalledOnce();
  });

  it('forwards a shared connect from a new tab', () => {
    sessionStorage.setItem(CONNECT_PENDING, JSON.stringify({ type: 'connect', requestId: 'zr_c', timestamp: Date.now() }));
    const owner = new KalvoraWalletAdapter();
    const pending = sessionStorage.getItem(CONNECT_PENDING)!;
    sessionStorage.removeItem(CONNECT_PENDING);
    setCallback({ [P.accountKind]: 'shared', [P.address]: SHARED, [P.requestId]: 'zr_c' });
    new KalvoraWalletAdapter();
    const forwarded = FakeBroadcastChannel.instances.flatMap(c => c.messages)[0];
    expect(forwarded).toEqual({ type: KALVORA_ADAPTER_BROADCAST.connectResult, accountKind: 'shared', address: SHARED, requestId: 'zr_c' });
    sessionStorage.setItem(CONNECT_PENDING, pending);
    FakeBroadcastChannel.instances.find(c => c.onmessage)!.emit(forwarded);
    expect(owner.accountKind).toBe('shared');
    expect(owner.address).toBe(SHARED);
  });
});

describe('shared wallet via WalletConnect', () => {
  it('requests proposals and validates the answer', async () => {
    const request = vi.fn().mockResolvedValueOnce(proposed).mockResolvedValueOnce(submitted).mockResolvedValueOnce({ ...proposed, walletAddress: OTHER_SHARED });
    const account = { kind: 'shared' as const, address: SHARED };
    const wallet = new WalletConnectSharedWallet({ request }, { topic: 't' }, account.address, 'kalvora:protonet');
    expect(wallet.accountKind).toBe('shared');
    expect(await wallet.requestTransaction(DATA)).toEqual({ kind: 'proposed', proposalId: PROPOSAL, walletAddress: SHARED });
    expect(request.mock.calls[0]?.[0]).toEqual({
      topic: 't', chainId: 'kalvora:protonet',
      request: { method: 'zera_signTransaction', params: { transaction: Buffer.from(DATA).toString('base64'), walletAddress: SHARED } }
    });
    expect(await wallet.requestTransaction(DATA)).toMatchObject({ kind: 'submitted', transactionHash: TX_HASH });
    await expect(wallet.requestTransaction(DATA)).rejects.toThrow('different wallet address');
  });

  it('rejects an invalid shared address and never builds a signer without a key', () => {
    expect(() => new WalletConnectSharedWallet({ request: vi.fn() }, { topic: 't' }, 'bad')).toThrow('Invalid shared wallet address');
    expect(() => new WalletConnectSigner({ request: vi.fn() }, { topic: 't' }, '')).toThrow('publicKey is required');
  });

  it('WalletConnectSigner.requestTransaction returns the signature for key accounts', async () => {
    const wc = new WalletConnectSigner({ request: vi.fn().mockResolvedValue({ signature: SIGNATURE }) }, { topic: 't' }, KEY);
    expect(await wc.requestTransaction(DATA)).toMatchObject({ kind: 'signature' });
  });
});
