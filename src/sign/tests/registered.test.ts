import { readFileSync } from 'node:fs';

import { clone, create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { createRouterTransport } from '@connectrpc/connect';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import { APIService, TokenFeeInfoSchema } from '../../../proto/generated/kal_api_pb.js';
import {
  CoinTXNSchema,
  GovernanceProposalSchema,
  InstrumentContractSchema,
  MintTXNSchema,
  MultisigPolicySchema,
  MultisigSignatureSchema,
  MultisigWalletRegistrationSchema,
  TXNService
} from '../../../proto/generated/txn_pb.js';
import { buildCoinTXN } from '../../coin-txn/transaction.js';
import { submitTransaction } from '../../grpc/transaction/transaction-client.js';
import {
  compareBytesUnsigned,
  deriveMultisigAddressV2,
  encodeCanonicalMultisigPolicy
} from '../../shared/crypto/multisig-policy.js';
import { KEY_ALGORITHM, pqcSignatureSize, verifyPqcSignature } from '../../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress } from '../../shared/crypto/wallet-address.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { KALVORA_NATIVE_TOKEN } from '../../shared/network/constants.js';
import { fromSmallestUnits, toSmallestUnits } from '../../shared/utils/unified-amount-conversion.js';
import { PqcKey } from '../../wallet-creation/pqc.js';
import {
  buildMultisigWalletRegistration,
  createMultisigPolicy,
  fromProtoMultisigPolicy
} from '../../wallet-registration/index.js';
import {
  countersignTransaction,
  finalizeTransactionHash,
  getSponsorSigningBytes,
  getTransactionSigningBytes,
  signAndFinalize,
  signCoinTXN
} from '../finalize.js';
import {
  assertAuthenticationBudget,
  assertRegisteredSubmission,
  MAX_VERIFICATIONS
} from '../resources.js';

vi.unmock('@connectrpc/connect');
vi.unmock('@connectrpc/connect-web');

const vectors = JSON.parse(readFileSync(new URL('../../shared/crypto/tests/fixtures/falcon_wallet_vectors.json', import.meta.url), 'utf8')) as {
  signed_multisig_registration: string;
  canonical_multisig_policy: string;
  single_wallets: {
    algorithm: string;
    raw_public_key: string;
    addresses: Record<string, string>;
  }[];
};

const network = { networkName: 'kal_main' as const, genesisHash: '47'.repeat(32) };

describe('registered 0x05 transaction proofs', () => {
  it('builds Coin with exact parts and catches a one-part imbalance above 50 significant digits', async () => {
    const token = create(TokenFeeInfoSchema, { contractId: KALVORA_NATIVE_TOKEN, denomination: '7' });
    const address = bs58.encode(new Uint8Array(32).fill(6));
    const amount = 10n ** 60n + 1n;
    const build = (output: string, to = address) => buildCoinTXN([{ publicKey: address, amount, nonce: 1n }],
      [{ to, amount: output }], token.contractId, { baseFeeParts: '1' }, '',
      { transactionContext: { chainId: new Uint8Array(32) } }, { tokenInfoMap: new Map([[token.contractId, token]]) });
    const coin = await build(amount.toString());
    expect(coin.inputTransfers[0]?.amount).toBe((amount * 7n).toString());
    await expect(build(`${amount}.2`)).rejects.toThrow('Amount mismatch');
    await expect(build(amount.toString(), '11111')).rejects.toThrow('wallet address');
    const burn = await build(amount.toString(), 'W5jE3KNH');
    expect(burn.outputTransfers[0]?.walletAddress).toEqual(new TextEncoder().encode(':fire:'));
    expect(toSmallestUnits('0.285714', token.contractId, { denomination: '7' })).toBe('1');
    expect(fromSmallestUnits((amount * 7n).toString(), token.contractId, { denomination: '7' })).toBe(amount.toString());
  });

  it('checks embedded action identities, restricted key exceptions, and detached proof sizes', () => {
    const address = new Uint8Array(32);
    const child = create(MintTXNSchema, { base: { publicKey: { walletAddress: address }, signature: new Uint8Array(64) } });
    const parent = create(GovernanceProposalSchema, {
      governanceTxn: [{ txnType: 2, serializedTxn: toBinary(MintTXNSchema, child) }]
    });
    expect(() => assertAuthenticationBudget(parent)).toThrow('detached PQC proof');
    const grant = create(InstrumentContractSchema, { restrictedKeys: [{ publicKey: { parentContract: KALVORA_NATIVE_TOKEN } }] });
    expect(() => assertAuthenticationBudget(grant)).not.toThrow();
    grant.restrictedKeys[0]!.publicKey!.walletAddress = address;
    expect(() => assertAuthenticationBudget(grant)).toThrow('registered wallet addresses');
  });

  it('rejects unknown fields on 0x05 MultisigPolicy and invalid multisig signatures', () => {
    const unknown = Uint8Array.of(0xf8, 0x07, 0x01);
    const reg = fromBinary(MultisigWalletRegistrationSchema, Buffer.from(vectors.signed_multisig_registration, 'hex'));
    if (!reg.policy) throw new Error('Expected multisig registration vector policy');
    const wire = toBinary(MultisigPolicySchema, reg.policy);
    expect(() => fromProtoMultisigPolicy(fromBinary(MultisigPolicySchema, new Uint8Array([...wire, ...unknown])))).toThrow('Unknown multisig policy fields');
    const badReg = clone(MultisigWalletRegistrationSchema, reg);
    badReg.base!.publicKey!.multisigSignatures[0]!.signature = new Uint8Array(10);
    expect(() => assertAuthenticationBudget(badReg)).toThrow(/multisig/i);
  });

  it('reproduces the validator 0x05 canonical policy, registration hash and sorted multisig preimages', () => {
    const wire = Buffer.from(vectors.signed_multisig_registration, 'hex');
    const reg = fromBinary(MultisigWalletRegistrationSchema, new Uint8Array(wire));
    if (!reg.policy || !reg.base?.publicKey) throw new Error('Expected multisig registration vector');
    const context = { chainId: reg.base.chainId };
    const policyInput = fromProtoMultisigPolicy(reg.policy);
    expect(Buffer.from(encodeCanonicalMultisigPolicy(policyInput)).toString('hex')).toBe(vectors.canonical_multisig_policy);
    expect(deriveMultisigAddressV2(policyInput, reg.salt, reg.walletHash)).toEqual(reg.base.publicKey.walletAddress);
    expect(reg.base.signatureAlgorithm).toBe(KEY_ALGORITHM.UNSPECIFIED);

    const bytes = getTransactionSigningBytes(reg, context);
    const byAddr = new Map(vectors.single_wallets.flatMap(entry => {
      const value = { raw: Buffer.from(entry.raw_public_key, 'hex'), algo: entry.algorithm === 'FN_DSA_512' ? KEY_ALGORITHM.FN_DSA_512 : KEY_ALGORITHM.FN_DSA_1024 };
      return Object.values(entry.addresses).map(addrHex => [addrHex, value] as const);
    }));
    for (const sig of reg.base.publicKey.multisigSignatures) {
      const entry = byAddr.get(Buffer.from(sig.walletAddress).toString('hex'));
      expect(entry).toBeDefined();
      expect(sig.signatureAlgorithm).toBe(entry!.algo);
      expect(verifyPqcSignature(entry!.algo, entry!.raw, bytes, sig.signature)).toBe(true);
    }
    expect(() => assertRegisteredSubmission(reg)).not.toThrow();
    const reversed = clone(MultisigWalletRegistrationSchema, reg);
    reversed.base!.publicKey!.multisigSignatures.reverse();
    expect(() => finalizeTransactionHash(reversed, context)).toThrow(/sorted ascending/);
  });

  it('enforces MAX_VERIFICATIONS = 128 and signature-stripped MAX_VERIFICATION_BYTES', async () => {
    const sigSize = pqcSignatureSize(KEY_ALGORITHM.FN_DSA_512);
    const makeSig = (index: number) => {
      const walletAddress = new Uint8Array(32);
      walletAddress[31] = index & 0xff;
      walletAddress[30] = (index >>> 8) & 0xff;
      return create(MultisigSignatureSchema, {
        walletAddress,
        signatureAlgorithm: KEY_ALGORITHM.FN_DSA_512,
        signature: new Uint8Array([0x39, ...new Uint8Array(sigSize - 1)])
      });
    };
    const chainId = deriveChainId(network.networkName, network.genesisHash);
    const walletAddress = new Uint8Array(32).fill(7);
    const coinOk = create(CoinTXNSchema, {
      base: {
        chainId,
        signatureDomain: new TextEncoder().encode('KAL_USER_TXN_V1'),
        intendedType: 1,
        timestamp: { seconds: 100n, nanos: 0 },
        publicKey: { walletAddress },
        feeAmount: '1',
        feeId: KALVORA_NATIVE_TOKEN,
        nonce: 1n
      },
      contractId: KALVORA_NATIVE_TOKEN,
      auth: {
        publicKey: [{
          walletAddress,
          multisigSignatures: Array.from({ length: MAX_VERIFICATIONS }, (_, i) => makeSig(i + 1))
        }],
        nonce: [1n]
      },
      inputTransfers: [{ amount: '1', feePercent: 100000000, contractFeePercent: 100000000 }]
    });
    expect(() => assertAuthenticationBudget(coinOk)).not.toThrow();

    const coinTooMany = clone(CoinTXNSchema, coinOk);
    coinTooMany.auth!.publicKey[0]!.multisigSignatures.push(makeSig(MAX_VERIFICATIONS + 1));
    expect(() => assertAuthenticationBudget(coinTooMany)).toThrow(/exceeds|max_verifications/i);
  });

  it('signs a mixed-algorithm 0x05 multisig registration, sponsored cap and first Coin payment', async () => {
    const chainId = deriveChainId(network.networkName, network.genesisHash);
    const alice = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 }), { chainId });
    const bob = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65, walletHash: 7 }), { chainId });
    const sponsor = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 }), { chainId });

    const policy = createMultisigPolicy({
      tiers: [
        { tierId: 1, members: [alice.walletAddress] },
        { tierId: 2, members: [bob.walletAddress] }
      ],
      combinations: [[{ tierId: 1, required: 1 }, { tierId: 2, required: 1 }]]
    });
    const salt = new Uint8Array(32).fill(0x21);
    const walletAddress = deriveMultisigAddressV2(policy, salt, 1);
    const owner = { policy, salt, walletHash: 1, members: [alice, bob] };

    const token = create(TokenFeeInfoSchema, { contractId: KALVORA_NATIVE_TOKEN, authorized: true, denomination: '1000000000', rate: '1000000000000000000' });
    const transport = createRouterTransport(({ service }) => service(APIService, {
      getTokenFeeInfo: () => ({ tokens: [token] }),
      baseFee: request => {
        expect(request.additionalSigner?.walletAddress).toEqual(decodeWalletAddress(sponsor.walletAddress));
        expect(request.publicKey?.multisigSignatures.map(s => s.signature.length).sort((a, b) => a - b)).toEqual([
          pqcSignatureSize(KEY_ALGORITHM.FN_DSA_1024),
          pqcSignatureSize(KEY_ALGORITHM.ML_DSA_65)
        ]);
        return { byteFee: '1000000000', keyFee: '1' };
      }
    }));

    const grpcConfig = { transactionContext: { chainId }, transport };
    const registration = await buildMultisigWalletRegistration({ policy, salt, walletHash: 1 }, {
      grpcConfig,
      overestimatePercent: 0,
      proofLayout: {
        owner: [
          { walletAddress: alice.walletAddress, algorithm: KEY_ALGORITHM.FN_DSA_1024 },
          { walletAddress: bob.walletAddress, algorithm: KEY_ALGORITHM.ML_DSA_65 }
        ],
        sponsor: { address: sponsor.walletAddress, algorithm: KEY_ALGORITHM.FN_DSA_512, nonce: 5n }
      }
    });

    await expect(signAndFinalize(registration, { ...owner, members: [alice] })).rejects.toThrow('satisfy');
    await signAndFinalize(registration, owner);
    await countersignTransaction(registration, sponsor, 5n);
    expect(registration.base?.signature).toBeUndefined();
    expect(registration.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.UNSPECIFIED);
    expect(registration.base?.feeAmount).toBe(String(toBinary(MultisigWalletRegistrationSchema, registration).length + 1));

    const sigs = registration.base!.publicKey!.multisigSignatures;
    expect(compareBytesUnsigned(sigs[0]!.walletAddress, sigs[1]!.walletAddress)).toBeLessThan(0);
    const ownerBytes = getTransactionSigningBytes(registration, grpcConfig.transactionContext);
    const sponsorBytes = getSponsorSigningBytes(registration, grpcConfig.transactionContext);
    expect(verifyPqcSignature(KEY_ALGORITHM.FN_DSA_512, sponsor.rawPublicKey, sponsorBytes, registration.base!.feePayer!.signature)).toBe(true);
    const bobEntry = sigs.find(s => bs58.encode(s.walletAddress) === bob.walletAddress)!;
    expect(verifyPqcSignature(KEY_ALGORITHM.ML_DSA_65, bob.rawPublicKey, ownerBytes, bobEntry.signature)).toBe(true);

    const address = bs58.encode(walletAddress);
    const coin = await buildCoinTXN([
      { publicKey: address, amount: '0.000000007', feePercent: '0', contractFeePercent: '100', nonce: 2 },
      { publicKey: sponsor.walletAddress, amount: 0, feePercent: '100', contractFeePercent: '0', nonce: 6, signatureAlgorithm: KEY_ALGORITHM.FN_DSA_512 }
    ], [{ to: alice.walletAddress, amount: '0.000000007' }], token.contractId, { baseFeeParts: '500' }, '', grpcConfig,
    { safeSend: false, tokenInfoMap: new Map([[token.contractId, token]]) });
    await signCoinTXN(coin, [owner, sponsor]);
    expect(coin.base?.safeSend).toBe(false);
    expect(coin.auth?.signature.map(s => s.length)).toEqual([0, pqcSignatureSize(KEY_ALGORITHM.FN_DSA_512)]);
    expect(coin.auth?.signatureAlgorithm).toEqual([KEY_ALGORITHM.UNSPECIFIED, KEY_ALGORITHM.FN_DSA_512]);
    expect(coin.inputTransfers.map(input => [input.amount, input.feePercent, input.contractFeePercent])).toEqual([
      ['7', 0, 100000000], ['0', 100000000, 0]
    ]);
    const coinBytes = getTransactionSigningBytes(coin, grpcConfig.transactionContext);
    const bobCoinSig = coin.auth!.publicKey[0]!.multisigSignatures.find(s => bs58.encode(s.walletAddress) === bob.walletAddress)!;
    expect(verifyPqcSignature(KEY_ALGORITHM.ML_DSA_65, bob.rawPublicKey, coinBytes, bobCoinSig.signature)).toBe(true);
    expect(verifyPqcSignature(KEY_ALGORITHM.FN_DSA_512, sponsor.rawPublicKey, coinBytes, coin.auth!.signature[1]!)).toBe(true);

    const submitConfig = {
      transactionContext: grpcConfig.transactionContext,
      transport: createRouterTransport(({ service }) => { service(TXNService, { coin: () => ({}) }); })
    };
    expect(await submitTransaction(coin, submitConfig)).toBe(Buffer.from(coin.base!.hash!).toString('hex'));

    const wrongKey = {
      publicKey: sponsor.publicKey,
      walletAddress: sponsor.walletAddress,
      walletHash: sponsor.walletHash,
      algorithm: sponsor.algorithm,
      merkleRoot: sponsor.merkleRoot,
      rawPublicKey: sponsor.rawPublicKey,
      sign: (bytes: Uint8Array) => alice.sign(bytes)
    };
    await expect(signCoinTXN(coin, [owner, wrongKey], grpcConfig.transactionContext)).rejects.toThrow(/signature/);
    const wrongFee = clone(CoinTXNSchema, coin);
    wrongFee.base!.feeAmount = '100';
    await expect(submitTransaction(wrongFee, submitConfig)).rejects.toThrow('hash does not match');
    const tampered = clone(CoinTXNSchema, coin);
    tampered.base!.chainId[0] ^= 1;
    await expect(signCoinTXN(tampered, [owner, sponsor])).rejects.toThrow(/chainId/);
  });
});
