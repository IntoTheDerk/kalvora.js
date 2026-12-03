import { readFileSync } from 'node:fs';

import { create, toBinary } from '@bufbuild/protobuf';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import { APIService, TokenFeeInfoSchema } from '../../../proto/generated/kal_api_pb.js';
import { CoinTXNSchema, type CoinTXN } from '../../../proto/generated/txn_pb.js';
import { KALVORA_NATIVE_TOKEN } from '../../shared/network/constants.js';
import { FalconWallet } from '../../wallet-creation/falcon.js';
import { createMultisigWallet, type MultisigClassPolicy } from '../../wallet-registration/multisig.js';
import { assembleMultisigTransfer, assertMultisigTransferCurrent, multisigTransferAllowsDeadline, prepareMultisigTransfer, quoteMultisigTransfer,
  signMultisigTransfer, verifyMultisigTransferWitness, type MultisigTransferTerms } from '../multisig.js';

vi.unmock('@connectrpc/connect');
vi.unmock('@connectrpc/connect-web');
const network = { networkName: 'kal_proto' as const, genesisHash: 'ab'.repeat(32) };
const vector = JSON.parse(readFileSync(new URL('./fixtures/policy-transfer.json', import.meta.url), 'utf8')) as {
  chainId: string; terms: Omit<MultisigTransferTerms, 'chainId'> & {walletAddress: string}; memberAddresses: string[];
  policy: MultisigClassPolicy; unsigned: string; witnesses: {slot: number; publicKey: string; signature: string}[]; signed: string; transactionHash: string;
};
const wallet = { address: vector.terms.walletAddress, threshold: 1, memberAddresses: vector.memberAddresses, classPolicy: vector.policy };
const terms = { ...vector.terms, chainId: vector.chainId };
const witnesses = vector.witnesses.map(w => ({ ...w, signature: Buffer.from(w.signature, 'base64') }));
const encoded = (coin: CoinTXN) => Buffer.from(toBinary(CoinTXNSchema, coin)).toString('base64');

describe('detached native policy wallet Coin approvals', () => {
  it('reconstructs archived signing bytes, verifies mixed-variant witnesses and finalizes the cross-language fixture', async () => {
    const prepared = prepareMultisigTransfer(wallet, terms);
    expect(encoded(prepared.transaction)).toBe(vector.unsigned);
    expect(Buffer.from(prepared.signingBytes).toString('base64')).toBe(vector.unsigned);
    expect(witnesses.every(w => verifyMultisigTransferWitness(wallet, terms, w))).toBe(true);
    const signed = await assembleMultisigTransfer(wallet, terms, [...witnesses].reverse());
    expect(encoded(signed)).toBe(vector.signed);
    expect(Buffer.from(signed.base!.hash!).toString('hex')).toBe(vector.transactionHash);
    expect(signed.auth!.signature).toEqual([new Uint8Array()]);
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
    await expect(assembleMultisigTransfer(wallet, terms, [{ ...w,signature:new Uint8Array(666) }])).rejects.toThrow('Invalid');
  });

  it('signs on the selected member device and rejects expired terms, changed networks and late signing callbacks', async () => {
    const alice = FalconWallet.generate(network), bob = FalconWallet.generate(network);
    const created = createMultisigWallet([alice.publicKey,bob.publicKey], 2);
    const live = { ...terms, walletAddress:created.address, chainId:alice.chainId, timestampMs:Date.now() };
    const witness = await signMultisigTransfer(created, live, alice);
    expect(verifyMultisigTransferWitness(created, live, witness)).toBe(true);
    await expect(signMultisigTransfer(created, { ...live,chainId:'ee'.repeat(32) },alice)).rejects.toThrow('chainId');
    await expect(signMultisigTransfer(created, { ...live,timestampMs:terms.timestampMs },alice)).rejects.toThrow('ten-minute');
    const now = vi.spyOn(Date,'now').mockReturnValue(live.timestampMs);
    try {
      await expect(signMultisigTransfer(created,live,{ ...alice, sign:bytes => {
        now.mockReturnValue(live.timestampMs+600000); return alice.sign(bytes);
      } })).rejects.toThrow('ten-minute');
    } finally {now.mockRestore();}
  });

  it('signs an optional deadline that replaces the ten-minute limit, only for policies of at least two members', async () => {
    const alice = FalconWallet.generate(network), bob = FalconWallet.generate(network);
    const shared = createMultisigWallet([alice.publicKey,bob.publicKey], 2), single = createMultisigWallet([alice.publicKey,bob.publicKey], 1);
    const created = Date.now() - 86_400_000;
    const live = { ...terms, walletAddress:shared.address, chainId:alice.chainId, timestampMs:created, expiresAtMs:created + 2 * 86_400_000 };
    const { expiresAtMs:_, ...plain } = live;
    const withDeadline = prepareMultisigTransfer(shared, live), without = prepareMultisigTransfer(shared, plain);
    expect(withDeadline.transaction.base!.expiresAt!.seconds).toBe(BigInt(Math.floor(live.expiresAtMs / 1000)));
    expect(without.transaction.base!.expiresAt).toBeUndefined();
    expect(Buffer.from(withDeadline.signingBytes).equals(Buffer.from(without.signingBytes))).toBe(false);
    // A day-old request is still signable before its deadline, and its witness is bound to that deadline.
    const witness = await signMultisigTransfer(shared, live, alice);
    expect(verifyMultisigTransferWitness(shared, live, witness)).toBe(true);
    expect(verifyMultisigTransferWitness(shared, { ...live, expiresAtMs:live.expiresAtMs + 1000 }, witness)).toBe(false);
    expect(verifyMultisigTransferWitness(shared, plain, witness)).toBe(false);
    await expect(signMultisigTransfer(shared, plain, alice)).rejects.toThrow('ten-minute');
    const signed = await assembleMultisigTransfer(shared, live, [witness, await signMultisigTransfer(shared, live, bob)]);
    expect(signed.base!.expiresAt!.seconds).toBe(BigInt(Math.floor(live.expiresAtMs / 1000)));

    const now = vi.spyOn(Date,'now');
    try {
      now.mockReturnValue(live.expiresAtMs);
      expect(() => assertMultisigTransferCurrent(live)).not.toThrow();
      now.mockReturnValue(live.expiresAtMs + 1);
      expect(() => assertMultisigTransferCurrent(live)).toThrow('deadline has passed');
      await expect(signMultisigTransfer(shared, live, alice)).rejects.toThrow('deadline has passed');
      now.mockReturnValue(created - 600_000);
      expect(() => assertMultisigTransferCurrent(live)).toThrow('Invalid transfer deadline');
    } finally {now.mockRestore();}
    expect(() => prepareMultisigTransfer(shared, { ...live, expiresAtMs:created - 1 })).toThrow('Invalid transfer deadline');
    expect(() => prepareMultisigTransfer(shared, { ...live, expiresAtMs:1.5 })).toThrow('Invalid transfer deadline');

    expect(multisigTransferAllowsDeadline(shared)).toBe(true);
    expect(multisigTransferAllowsDeadline(single)).toBe(false);
    expect(() => prepareMultisigTransfer(single, { ...live, walletAddress:single.address })).toThrow('at least two members');
  });

  it('quotes only the finalized policy with its own next nonce, eligible fee witnesses and adequate balance', async () => {
    const a = FalconWallet.generate(network), b = FalconWallet.generate({ ...network,variant:2 });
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
        return { identity:{ case:'falcon',value:{ rawPublicKey:key.rawPublicKey,variant:key.variant } } };
      },
      nonce:({ walletAddress })=>{ expect(bs58.encode(walletAddress)).toBe(created.address); return { nonce:8n }; },
      getTokenFeeInfo: request => {
        expect(request.contractIds).toEqual([KALVORA_NATIVE_TOKEN]);
        return { tokens: [{ ...token, authorized }] };
      },
      baseFee:request=>{
        expect(request.publicKey!.witnesses.map(w=>w.signature.length).sort((a,b)=>a-b)).toEqual([666,1280]);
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
    const config = { transport,transactionContext:{ chainId:a.chainId } };
    const got = await quoteMultisigTransfer(created,terms.recipient,'11',config);
    expect(got.nonce).toBe('9');expect(got.walletAddress).toBe(created.address);
    expect(BigInt(got.feeAmountParts)).toBeGreaterThan(0n);
    expect(recipients).toEqual([terms.recipient]);
    recipientBalance = '0';
    const existingEmpty = await quoteMultisigTransfer(created, terms.recipient, '11', config, got.timestampMs);
    expect(existingEmpty.feeAmountParts).toBe(got.feeAmountParts);
    recipientBalance = Code.NotFound;
    const firstReceipt = await quoteMultisigTransfer(created, terms.recipient, '11', config, got.timestampMs);
    expect(recipients).toEqual(Array(3).fill(terms.recipient));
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
    const dated = await quoteMultisigTransfer(created, terms.recipient, '11', config, got.timestampMs, got.timestampMs + 86_400_000);
    expect(dated.expiresAtMs).toBe(got.timestampMs + 86_400_000);
    expect(got).not.toHaveProperty('expiresAtMs');
    balance='11';await expect(quoteMultisigTransfer(created,terms.recipient,'11',config)).rejects.toThrow('Insufficient');
    registered=false;await expect(quoteMultisigTransfer(created,terms.recipient,'11',config)).rejects.toThrow('finalized policy');
  });
});
