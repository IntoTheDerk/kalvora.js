import { create, toBinary } from '@bufbuild/protobuf';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import { APIService, TokenFeeInfoSchema } from '../../../proto/generated/kal_api_pb.js';
import { CoinTXNSchema, type CoinTXN } from '../../../proto/generated/txn_pb.js';
import { compareBytesUnsigned } from '../../shared/crypto/multisig-policy.js';
import { KEY_ALGORITHM, pqcSignatureSize } from '../../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress } from '../../shared/crypto/wallet-address.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { KALVORA_NATIVE_TOKEN } from '../../shared/network/constants.js';
import { PqcKey } from '../../wallet-creation/pqc.js';
import { createMultisigWallet, toProtoMultisigPolicy } from '../../wallet-registration/multisig.js';
import {
  assembleMultisigTransfer,
  assertMultisigTransferCurrent,
  prepareMultisigTransfer,
  quoteMultisigTransfer,
  signMultisigTransfer,
  verifyMultisigTransferSignature,
  type MultisigTransferTerms
} from '../multisig.js';
import { createCoinTXN } from '../transaction.js';

vi.unmock('@connectrpc/connect');
vi.unmock('@connectrpc/connect-web');

const network = { networkName: 'kal_proto' as const, genesisHash: 'ab'.repeat(32) };
const networkChainId = deriveChainId(network.networkName, network.genesisHash);
const encoded = (coin: CoinTXN) => Buffer.from(toBinary(CoinTXNSchema, coin)).toString('base64');

describe('detached 0x05 multisig Coin approvals', () => {
  it('binds amount, fee, source, destination, chain, time, nonce, policy, and sorts signatures ascending', async () => {
    const alice = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 }), { chainId: networkChainId });
    const bob = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 }), { chainId: networkChainId });
    const recipient = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 }).walletAddress;
    const created = createMultisigWallet({
      tiers: [{ tierId: 1, members: [alice.walletAddress, bob.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]]
    });
    const wallet = { address: created.address, policy: created.policy, salt: created.salt, walletHash: created.walletHash };
    const terms: MultisigTransferTerms = {
      chainId: networkChainId,
      validatorVersion: 200048,
      walletAddress: created.address,
      recipient,
      amountParts: '500',
      feeAmountParts: '100',
      nonce: '2',
      timestampMs: Date.now()
    };

    const prepared = prepareMultisigTransfer(wallet, terms);
    expect(Buffer.from(prepared.signingBytes).toString('base64')).toBe(encoded(prepared.transaction));
    const sigA = await signMultisigTransfer(wallet, terms, alice);
    const sigB = await signMultisigTransfer(wallet, terms, bob);
    expect(verifyMultisigTransferSignature(wallet, terms, sigA)).toBe(true);
    expect(verifyMultisigTransferSignature(wallet, terms, sigB)).toBe(true);

    for (const changed of [
      { recipient: created.address },
      { amountParts: '100' },
      { feeAmountParts: '1' },
      { nonce: '3' },
      { timestampMs: terms.timestampMs + 1 },
      { chainId: '11'.repeat(32) }
    ]) {
      expect(verifyMultisigTransferSignature(wallet, { ...terms, ...changed }, sigA)).toBe(false);
    }

    await expect(assembleMultisigTransfer(wallet, terms, [sigA])).rejects.toThrow('satisfy');
    await expect(assembleMultisigTransfer(wallet, terms, [sigA, sigA])).rejects.toThrow('Duplicate');
    await expect(assembleMultisigTransfer(wallet, terms, [
      { ...sigA, signature: new Uint8Array(pqcSignatureSize(KEY_ALGORITHM.FN_DSA_1024)) },
      sigB
    ])).rejects.toThrow('Invalid');

    const assembled = await assembleMultisigTransfer(wallet, terms, [sigB, sigA]);
    const wireSigs = assembled.auth!.publicKey[0]!.multisigSignatures;
    expect(wireSigs).toHaveLength(2);
    expect(compareBytesUnsigned(wireSigs[0]!.walletAddress, wireSigs[1]!.walletAddress)).toBeLessThan(0);
    expect(assembled.auth?.signatureAlgorithm ?? []).toEqual([]);
  });

  it('rejects expired terms, changed chainIds, late signing callbacks, and enforces M6b expiresAt rules', async () => {
    const alice = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 }), { chainId: networkChainId });
    const bob = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_44 }), { chainId: networkChainId });
    const recipient = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 }).walletAddress;
    const created = createMultisigWallet({
      tiers: [{ tierId: 1, members: [alice.walletAddress, bob.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]]
    });
    const wallet = { address: created.address, policy: created.policy };
    const timestamp = { seconds: BigInt(Math.floor(Date.now() / 1000)), nanos: 123000000 };
    const expiresAt = { seconds: timestamp.seconds + 3n * 86400n, nanos: 123000001 };
    const live: MultisigTransferTerms = {
      chainId: networkChainId,
      validatorVersion: 200048,
      walletAddress: created.address,
      recipient,
      amountParts: '500',
      feeAmountParts: '100',
      nonce: '2',
      timestamp,
      timestampMs: Number(timestamp.seconds) * 1000 + 123,
      expiresAt
    };

    const sig = await signMultisigTransfer(wallet, live, alice);
    expect(verifyMultisigTransferSignature(wallet, live, sig)).toBe(true);
    await expect(signMultisigTransfer(wallet, { ...live, chainId: 'ee'.repeat(32) }, alice)).rejects.toThrow('chainId');
    await expect(signMultisigTransfer(wallet, { ...live, timestampMs: live.timestampMs - 700_000, timestamp: undefined, expiresAt: undefined }, alice)).rejects.toThrow('ten-minute');
    expect(() => assertMultisigTransferCurrent({ ...live, timestampMs: live.timestampMs - 700_000, timestamp: undefined, expiresAt: undefined })).toThrow('ten-minute');

    const now = vi.spyOn(Date, 'now').mockReturnValue(live.timestampMs);
    try {
      await expect(signMultisigTransfer(wallet, { ...live, expiresAt: undefined }, {
        publicKey: alice.publicKey,
        algorithm: alice.algorithm,
        walletAddress: alice.walletAddress,
        chainId: networkChainId,
        sign: bytes => {
          now.mockReturnValue(live.timestampMs + 600_001);
          return alice.sign(bytes);
        }
      })).rejects.toThrow('ten-minute');
    } finally {
      now.mockRestore();
    }

    const singleton = createMultisigWallet({
      tiers: [{ tierId: 1, members: [alice.walletAddress, bob.walletAddress] }],
      combinations: [[{ tierId: 1, required: 1 }]]
    });
    expect(() => prepareMultisigTransfer({ address: singleton.address, policy: singleton.policy }, { ...live, walletAddress: singleton.address })).toThrow('combination');
  });

  it('builds and signs a mixed treasury Coin with an empty treasury slot and 0x05 multisigSignatures', async () => {
    const a = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 });
    const b = PqcKey.generate({ algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S });
    const wallet = createMultisigWallet({
      tiers: [{ tierId: 1, members: [a.walletAddress, b.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]]
    });
    const token = create(TokenFeeInfoSchema, { contractId: KALVORA_NATIVE_TOKEN, denomination: '1', rate: '1000000000000000000', authorized: true });
    const quotedProofs: number[][] = [];
    const transport = createRouterTransport(({ service }) => service(APIService, {
      baseFee: request => {
        quotedProofs.push(request.publicKey?.multisigSignatures.map(s => s.signature.length) ?? []);
        return { byteFee: '1000000000000000000', keyFee: '1', newWalletFee: '0' };
      }
    }));
    const treasury = `gov_${KALVORA_NATIVE_TOKEN}`;
    const timestamp = { seconds: 1000n, nanos: 26 };
    const expiresAt = { seconds: 174000n, nanos: 25 };
    const transaction = await createCoinTXN([
      { publicKey: treasury, amount: '7', feePercent: '100' },
      { signer: { policy: wallet.policy, salt: wallet.salt, walletHash: wallet.walletHash, members: [a, b] }, amount: '1', nonce: 4n, feePercent: '0' }
    ], [{ to: a.walletAddress, amount: '8' }], token.contractId, { needsInitialization: false }, '',
    { transport, transactionContext: { chainId: networkChainId, validatorVersion: 200048 } },
    { tokenInfoMap: new Map([[token.contractId, token]]), timestamp, expiresAt });

    expect(transaction.base?.publicKey?.governanceAuth).toEqual(new TextEncoder().encode(treasury));
    expect(transaction.base?.expiresAt).toMatchObject(expiresAt);
    expect(transaction.auth?.nonce).toEqual([0n, 4n]);
    expect(transaction.auth?.signature).toEqual([new Uint8Array(), new Uint8Array()]);
    expect(transaction.auth?.publicKey[1]?.multisigSignatures).toHaveLength(2);
    expect(quotedProofs[0]).toEqual([]);
    expect(quotedProofs[1]!.slice().sort((x, y) => x - y)).toEqual([
      pqcSignatureSize(KEY_ALGORITHM.FN_DSA_1024),
      pqcSignatureSize(KEY_ALGORITHM.SLH_DSA_SHA2_128S)
    ]);
  });

  it('quotes multi-input CoinTXN using BaseFeeRequest.inputSigners = 11', async () => {
    const a = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 });
    const b = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 });
    const multisig = createMultisigWallet({
      tiers: [{ tierId: 1, members: [a.walletAddress, b.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]]
    });
    const token = create(TokenFeeInfoSchema, { contractId: KALVORA_NATIVE_TOKEN, denomination: '1', rate: '1000000000000000000', authorized: true });
    let seenInputSigners: number[][] = [];
    const transport = createRouterTransport(({ service }) => service(APIService, {
      baseFee: request => {
        seenInputSigners = request.inputSigners.map(entry => [...entry.algorithms]);
        return { byteFee: '1000000000000000000', keyFee: '3', newWalletFee: '0' };
      }
    }));

    const signed = await createCoinTXN([
      { signer: { policy: multisig.policy, salt: multisig.salt, walletHash: multisig.walletHash, members: [a, b] }, amount: '5', nonce: 1n, feePercent: '50' },
      { signer: a, amount: '5', nonce: 2n, feePercent: '50' }
    ], [{ to: b.walletAddress, amount: '10' }], token.contractId, { needsInitialization: false }, '',
    { transport, transactionContext: { chainId: networkChainId, validatorVersion: 200048 } },
    { tokenInfoMap: new Map([[token.contractId, token]]) });

    expect(seenInputSigners).toHaveLength(2);
    expect(seenInputSigners[0]!.slice().sort((x, y) => x - y)).toEqual([KEY_ALGORITHM.FN_DSA_512, KEY_ALGORITHM.ML_DSA_65]);
    expect(seenInputSigners[1]).toEqual([KEY_ALGORITHM.FN_DSA_512]);
    expect(signed.auth?.signatureAlgorithm).toEqual([KEY_ALGORITHM.UNSPECIFIED, KEY_ALGORITHM.FN_DSA_512]);
    expect(signed.auth?.publicKey[0]?.multisigSignatures).toHaveLength(2);
    expect(signed.auth?.signature[1]).toHaveLength(pqcSignatureSize(KEY_ALGORITHM.FN_DSA_512));
  });

  it('quotes only the finalized 0x05 policy with its own next nonce, eligible members and adequate balance', async () => {
    const a = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 });
    const b = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_87 });
    const recipient = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 }).walletAddress;
    const created = createMultisigWallet({
      tiers: [{ tierId: 1, members: [a.walletAddress, b.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]]
    });
    const members = new Map([a, b].map(key => [key.walletAddress, key]));
    const token = create(TokenFeeInfoSchema, { contractId: KALVORA_NATIVE_TOKEN, authorized: true, denomination: '1000000000', rate: '1000000000000000000' });
    let registered = true;
    let balance = '10000000000000';
    let recipientBalance: string | Code = '1';
    let authorized = true;
    const recipients: string[] = [];
    const block = vi.fn(() => { throw new Error('unexpected block lookup'); });

    const transport = createRouterTransport(({ service }) => service(APIService, {
      block,
      getSigningWallet: ({ walletAddress }) => {
        const address = bs58.encode(walletAddress);
        if (address === created.address) {
          return registered
            ? { multisigHash: created.walletHash, multisigSalt: created.salt, multisigPolicy: toProtoMultisigPolicy(created.policy) }
            : {};
        }
        const key = members.get(address)!;
        return {
          merkleRoot: key.merkleRoot,
          keys: [{ algorithm: key.algorithm, rawPublicKey: key.rawPublicKey }]
        };
      },
      nonce: ({ walletAddress }) => {
        expect(bs58.encode(walletAddress)).toBe(created.address);
        return { nonce: 8n };
      },
      getTokenFeeInfo: request => {
        expect(request.contractIds).toEqual([KALVORA_NATIVE_TOKEN]);
        return { tokens: [{ ...token, authorized }] };
      },
      baseFee: request => {
        expect(request.publicKey!.multisigSignatures.map(s => s.signature.length).sort((x, y) => x - y)).toEqual([
          pqcSignatureSize(KEY_ALGORITHM.FN_DSA_1024),
          pqcSignatureSize(KEY_ALGORITHM.ML_DSA_87)
        ]);
        return { byteFee: '1000000000', keyFee: '1', newWalletFee: '100000000000' };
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

    const config = { transport, transactionContext: { chainId: networkChainId } };
    const wallet = { address: created.address, policy: created.policy };
    const got = await quoteMultisigTransfer(wallet, recipient, '11', config);
    expect(got.nonce).toBe('9');
    expect(got.walletAddress).toBe(created.address);
    expect(BigInt(got.feeAmountParts)).toBeGreaterThan(0n);
    expect(recipients).toEqual([recipient]);

    const expiresAt = { seconds: BigInt(Math.floor(got.timestampMs / 1000) + 172800), nanos: 1 };
    const longer = await quoteMultisigTransfer(wallet, recipient, '11',
      { ...config, transactionContext: { ...config.transactionContext, validatorVersion: 200048 } },
      { timestamp: new Date(got.timestampMs), expiresAt });
    expect(longer.expiresAt).toEqual(expiresAt);
    expect(BigInt(longer.feeAmountParts)).toBeGreaterThan(BigInt(got.feeAmountParts));

    recipientBalance = '0';
    const existingEmpty = await quoteMultisigTransfer(wallet, recipient, '11', config, got.timestampMs);
    expect(existingEmpty.feeAmountParts).toBe(got.feeAmountParts);

    recipientBalance = Code.NotFound;
    const firstReceipt = await quoteMultisigTransfer(wallet, recipient, '11', config, got.timestampMs);
    expect(recipients).toEqual(Array(4).fill(recipient));
    expect(BigInt(firstReceipt.feeAmountParts)).toBe(BigInt(got.feeAmountParts) + 105n);

    recipientBalance = Code.Unavailable;
    await expect(quoteMultisigTransfer(wallet, recipient, '11', config)).rejects.toThrow('balance lookup failed');

    recipientBalance = '0';
    authorized = false;
    await expect(quoteMultisigTransfer(wallet, recipient, '11', config)).rejects.toThrow('authorized native');

    authorized = true;
    await expect(quoteMultisigTransfer(wallet, recipient, '11', { transport })).rejects.toThrow('trusted transaction context');

    const newContext = { chainId: new Uint8Array(32).fill(0x21) };
    const updated = await quoteMultisigTransfer(wallet, recipient, '11', { transport, transactionContext: newContext });
    expect(updated.chainId).toEqual(newContext.chainId);
    expect(block).not.toHaveBeenCalled();

    balance = '11';
    await expect(quoteMultisigTransfer(wallet, recipient, '11', config)).rejects.toThrow('Insufficient');
    registered = false;
    await expect(quoteMultisigTransfer(wallet, recipient, '11', config)).rejects.toThrow('finalized 0x05 multisig');
    expect(decodeWalletAddress(recipient)).toHaveLength(32);
  });
});
