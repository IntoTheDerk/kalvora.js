import { readFileSync } from 'node:fs';

import { create, toBinary } from '@bufbuild/protobuf';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import { APIService, TokenFeeInfoSchema } from '../../../proto/generated/kal_api_pb.js';
import { CoinTXNSchema, type CoinTXN } from '../../../proto/generated/txn_pb.js';
import { KEY_ALGORITHM } from '../../shared/crypto/pqc-algorithms.js';
import { ZERO_LEAF_SALT } from '../../shared/crypto/wallet-merkle.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { KALVORA_NATIVE_TOKEN } from '../../shared/network/constants.js';
import { PqcKey } from '../../wallet-creation/pqc.js';
import { createMultisigWallet, type MultisigClassPolicy } from '../../wallet-registration/multisig.js';
import { assembleMultisigTransfer, assertMultisigTransferCurrent, prepareMultisigTransfer, quoteMultisigTransfer,
  signMultisigTransfer, verifyMultisigTransferWitness, type MultisigTransferTerms } from '../multisig.js';
import { createCoinTXN } from '../transaction.js';

vi.unmock('@connectrpc/connect');
vi.unmock('@connectrpc/connect-web');
const network = { networkName: 'kal_proto' as const, genesisHash: 'ab'.repeat(32) };
const networkChainId = deriveChainId(network.networkName, network.genesisHash);
const vector = JSON.parse(readFileSync(new URL('./fixtures/policy-transfer.json', import.meta.url), 'utf8')) as {
  chainId: string; terms: Omit<MultisigTransferTerms, 'chainId'> & {walletAddress: string}; memberAddresses: string[];
  policy: MultisigClassPolicy; unsigned: string; witnesses: {slot: number; publicKey: string; signature: string}[]; signed: string; transactionHash: string;
};
const wallet = { address: vector.terms.walletAddress, threshold: 1, memberAddresses: vector.memberAddresses, classPolicy: vector.policy };
const terms = { ...vector.terms, chainId: vector.chainId };
const witnesses = vector.witnesses.map(w => ({ ...w, signature: Buffer.from(w.signature, 'base64') }));
const encoded = (coin: CoinTXN) => Buffer.from(toBinary(CoinTXNSchema, coin)).toString('base64');

describe('detached native policy wallet Coin approvals', () => {
  it('reconstructs archived signing bytes, verifies Falcon-1024 witnesses, and rejects Falcon-512 witnesses', async () => {
    const prepared = prepareMultisigTransfer(wallet, terms);
    expect(encoded(prepared.transaction)).toBe(vector.unsigned);
    expect(Buffer.from(prepared.signingBytes).toString('base64')).toBe(vector.unsigned);
    expect(verifyMultisigTransferWitness(wallet, terms, witnesses[0]!)).toBe(true);
    expect(verifyMultisigTransferWitness(wallet, terms, witnesses[1]!)).toBe(false);
    await expect(assembleMultisigTransfer(wallet, terms, [...witnesses].reverse())).rejects.toThrow(/PQC public key/);
    expect(() => assertMultisigTransferCurrent(terms)).toThrow('ten-minute');
  });

  it('binds amount, fee, source, destination, chain, time, nonce, policy and permanent slot', async () => {
    const w = witnesses[0]!;
    for (const changed of [{ recipient:wallet.address },{ amountParts:'100' },{ feeAmountParts:'1' },{ nonce:'3' },
      { timestampMs:terms.timestampMs + 1 },{ chainId:'11'.repeat(32) },{ walletAddress:terms.recipient }]) {
      expect(verifyMultisigTransferWitness(wallet, { ...terms, ...changed }, w)).toBe(false);
    }
    for (const invalid of [{ amountParts:'0' },{ feeAmountParts:'01' },{ amountParts:(1n<<256n).toString() },
      { nonce:'18446744073709551616' }, { recipient:'W5jE3KNH' }]) {
      expect(() => prepareMultisigTransfer(wallet, { ...terms,...invalid })).toThrow();
    }
    expect(verifyMultisigTransferWitness({ ...wallet, memberAddresses:[...wallet.memberAddresses].reverse() }, terms, w)).toBe(false);
    expect(verifyMultisigTransferWitness(wallet, terms, { ...w,slot:-1 })).toBe(false);
    expect(verifyMultisigTransferWitness(wallet, terms, { ...w,publicKey:witnesses[1]!.publicKey })).toBe(false);
    await expect(assembleMultisigTransfer(wallet, terms, [w])).rejects.toThrow('policy pattern');
    await expect(assembleMultisigTransfer(wallet, terms, [w,w])).rejects.toThrow('Duplicate');
    await expect(assembleMultisigTransfer(wallet, terms, [{ ...w,signature:new Uint8Array(1280) }])).rejects.toThrow('Invalid');
  });

  it('signs on the selected member device and rejects expired terms, changed networks and late signing callbacks', async () => {
    const alice = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT }), { chainId: networkChainId });
    const bob = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const created = createMultisigWallet([alice.publicKey,bob.publicKey], 2);
    const live = { ...terms, walletAddress:created.address, chainId:networkChainId, timestampMs:Date.now() };
    const witness = await signMultisigTransfer(created, live, alice);
    expect(verifyMultisigTransferWitness(created, live, witness)).toBe(true);
    await expect(signMultisigTransfer(created, { ...live,chainId:'ee'.repeat(32) },alice)).rejects.toThrow('chainId');
    await expect(signMultisigTransfer(created, { ...live,timestampMs:terms.timestampMs },alice)).rejects.toThrow('ten-minute');
    const now = vi.spyOn(Date,'now').mockReturnValue(live.timestampMs);
    try {
      await expect(signMultisigTransfer(created,live,{
        publicKey: alice.publicKey, walletAddress: alice.walletAddress, chainId: networkChainId,
        sign: bytes => {
          now.mockReturnValue(live.timestampMs+600001); return alice.sign(bytes);
        }
      })).rejects.toThrow('ten-minute');
    } finally {now.mockRestore();}
  });

  it('uses the same exact terms across two days and rejects a changed deadline', async () => {
    const alice = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const bob = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const treasury = createMultisigWallet([alice.publicKey, bob.publicKey], 2);
    const timestamp = { seconds: 1728000000n, nanos: 123456789 };
    const expiresAt = { seconds: timestamp.seconds + 3n * 86400n, nanos: 123456788 };
    const draft = { ...terms, chainId: networkChainId, validatorVersion: 200044, walletAddress: treasury.address,
      timestampMs: Number(timestamp.seconds) * 1000 + 123, timestamp, expiresAt };
    const now = vi.spyOn(Date, 'now').mockReturnValue(draft.timestampMs);
    try {
      const before = prepareMultisigTransfer(treasury, draft);
      const first = await signMultisigTransfer(treasury, draft, alice);
      now.mockReturnValue(draft.timestampMs + 2 * 86400000);
      const second = await signMultisigTransfer(treasury, draft, bob);
      expect(prepareMultisigTransfer(treasury, draft).signingBytes).toEqual(before.signingBytes);
      const signed = await assembleMultisigTransfer(treasury, draft, [second, first]);
      expect(signed.base?.expiresAt).toMatchObject(expiresAt);
      expect(signed.base?.timestamp).toMatchObject(timestamp);
      expect(verifyMultisigTransferWitness(treasury, { ...draft, expiresAt: { ...expiresAt, nanos: 123456789 } }, first)).toBe(false);
      expect(() => prepareMultisigTransfer(treasury, { ...draft, timestampMs: draft.timestampMs + 1 })).toThrow('disagree');
      const singleton = createMultisigWallet([alice.publicKey, bob.publicKey], 1);
      expect(() => prepareMultisigTransfer(singleton, { ...draft, walletAddress: singleton.address })).toThrow('pattern');
    } finally { now.mockRestore(); }
  });

  it('builds and signs a mixed treasury Coin with an empty treasury slot and the wallet nonce', async () => {
    const a = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const b = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const wallet = createMultisigWallet([a.publicKey, b.publicKey], 2);
    const members = wallet.memberAddresses.map((address, slot) => ({ slot, signer: address === a.address ? a : b }));
    const token = create(TokenFeeInfoSchema, { contractId: KALVORA_NATIVE_TOKEN, denomination: '1', rate: '1000000000000000000', authorized: true });
    const quotedProofs: number[][] = [];
    const transport = createRouterTransport(({ service }) => service(APIService, {
      baseFee: request => {
        quotedProofs.push(request.publicKey?.witnesses.map(w => w.signature.length) ?? []);
        return { byteFee: '1000000000000000000', keyFee: '1', newWalletFee: '0' };
      }
    }));
    const treasury = `gov_${KALVORA_NATIVE_TOKEN}`;
    const timestamp = { seconds: 1000n, nanos: 26 };
    const expiresAt = { seconds: 174000n, nanos: 25 };
    const transaction = await createCoinTXN([
      { publicKey: treasury, amount: '7', feePercent: '100' },
      { signer: { policy: wallet.policy, walletHash: 1, members }, amount: '1', nonce: 4n, feePercent: '0' }
    ], [{ to: a.address, amount: '8' }], token.contractId, { needsInitialization: false }, '',
    { transport, transactionContext: { chainId: networkChainId, validatorVersion: 200044 } },
    { tokenInfoMap: new Map([[token.contractId, token]]), timestamp, expiresAt });
    expect(transaction.base?.publicKey?.governanceAuth).toEqual(new TextEncoder().encode(treasury));
    expect(transaction.base?.expiresAt).toMatchObject(expiresAt);
    expect(transaction.auth?.nonce).toEqual([0n, 4n]);
    expect(transaction.auth?.signature).toEqual([new Uint8Array(), new Uint8Array()]);
    expect(transaction.auth?.publicKey[1]?.witnesses.map(w => w.slot)).toEqual([0, 1]);
    expect(quotedProofs).toEqual([[], [1280, 1280]]);
  });

  it('quotes only the finalized policy with its own next nonce, eligible fee witnesses and adequate balance', async () => {
    const a = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const b = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const created = createMultisigWallet([a.publicKey,b.publicKey],2);
    const members = new Map([a,b].map(key=>[key.walletAddress,key]));
    const token = create(TokenFeeInfoSchema,{ contractId:KALVORA_NATIVE_TOKEN,authorized:true,denomination:'1000000000',rate:'1000000000000000000' });
    let registered = true, balance = '10000000000000';
    let recipientBalance: string | Code = '1';
    let authorized = true;
    const recipients: string[] = [];
    const block = vi.fn(() => { throw new Error('unexpected block lookup'); });
    const transport = createRouterTransport(({ service })=>service(APIService,{
      block,
      getSigningWallet: ({ walletAddress }) => {
        const address = bs58.encode(walletAddress);
        if(address===created.address) return registered ? { policyHash:1,identity:{ case:'policy',value:created.policy } } : {};
        const key = members.get(address)!;
        return {
          merkleRoot: key.merkleRoot,
          keys: [{ algorithm: key.algorithm, rawPublicKey: key.rawPublicKey }]
        };
      },
      nonce:({ walletAddress })=>{ expect(bs58.encode(walletAddress)).toBe(created.address); return { nonce:8n }; },
      getTokenFeeInfo: request => {
        expect(request.contractIds).toEqual([KALVORA_NATIVE_TOKEN]);
        return { tokens: [{ ...token, authorized }] };
      },
      baseFee:request=>{
        expect(request.publicKey!.witnesses.map(w=>w.signature.length).sort((a,b)=>a-b)).toEqual([1280,1280]);
        return { byteFee:'1000000000',keyFee:'1',newWalletFee:'100000000000' };
      },
      balance: request => {
        const address = bs58.encode(request.walletAddress);
        expect(request.contractId).toBe(KALVORA_NATIVE_TOKEN);
        expect(request.encoded).toBe(false);
        if (address === created.address) return { balance, denomination: token.denomination, rate: token.rate };
        recipients.push(address);
        if (typeof recipientBalance !== 'string') throw new ConnectError('balance lookup failed', recipientBalance);
        return { balance: recipientBalance, denomination: token.denomination, rate: token.rate };
      }
    }));
    const config = { transport,transactionContext:{ chainId:networkChainId } };
    const got = await quoteMultisigTransfer(created,terms.recipient,'11',config);
    expect(got.nonce).toBe('9');expect(got.walletAddress).toBe(created.address);
    expect(BigInt(got.feeAmountParts)).toBeGreaterThan(0n);
    expect(recipients).toEqual([terms.recipient]);
    const expiresAt = { seconds: BigInt(Math.floor(got.timestampMs / 1000) + 172800), nanos: 1 };
    const longer = await quoteMultisigTransfer(created, terms.recipient, '11',
      { ...config, transactionContext: { ...config.transactionContext, validatorVersion: 200044 } },
      { timestamp: new Date(got.timestampMs), expiresAt });
    expect(longer.expiresAt).toEqual(expiresAt);
    expect(BigInt(longer.feeAmountParts)).toBeGreaterThan(BigInt(got.feeAmountParts));
    recipientBalance = '0';
    const existingEmpty = await quoteMultisigTransfer(created, terms.recipient, '11', config, got.timestampMs);
    expect(existingEmpty.feeAmountParts).toBe(got.feeAmountParts);
    recipientBalance = Code.NotFound;
    const firstReceipt = await quoteMultisigTransfer(created, terms.recipient, '11', config, got.timestampMs);
    expect(recipients).toEqual(Array(4).fill(terms.recipient));
    // The scheduled 100-part initialization fee receives the same 5% buffer as the base fee.
    expect(BigInt(firstReceipt.feeAmountParts)).toBe(BigInt(got.feeAmountParts) + 105n);
    recipientBalance = Code.Unavailable;
    await expect(quoteMultisigTransfer(created, terms.recipient, '11', config)).rejects.toThrow('balance lookup failed');
    recipientBalance = '0';
    authorized = false;
    await expect(quoteMultisigTransfer(created, terms.recipient, '11', config)).rejects.toThrow('authorized native');
    authorized = true;
    await expect(quoteMultisigTransfer(created,terms.recipient,'11',{ transport })).rejects.toThrow('trusted transaction context');
    const newContext = { chainId: new Uint8Array(32).fill(0x21) };
    const updated = await quoteMultisigTransfer(created, terms.recipient, '11', { transport, transactionContext: newContext });
    expect(updated.chainId).toEqual(newContext.chainId);
    expect(block).not.toHaveBeenCalled();
    balance='11';await expect(quoteMultisigTransfer(created,terms.recipient,'11',config)).rejects.toThrow('Insufficient');
    registered=false;await expect(quoteMultisigTransfer(created,terms.recipient,'11',config)).rejects.toThrow('finalized policy');
  });
});
