import { create, toBinary } from '@bufbuild/protobuf';
import { Code, ConnectError, createRouterTransport } from '@connectrpc/connect';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import { APIService, ContractResponseSchema, SmartContractEventsResponseSchema, SmartContractEventsSearchRequestSchema, SmartContractEventsSearchResponseSchema } from '../../../proto/generated/kal_api_pb.js';
import { GovernanceChildDisposition, type KeyAlgorithm, TXNService, TRANSACTION_TYPE, TXN_STATUS } from '../../../proto/generated/txn_pb.js';
import { BlockSchema, ValidatorService } from '../../../proto/generated/validator_pb.js';
import { createValidatorAPIClient } from '../../grpc/api/validator-api-client.js';
import { submitTransaction } from '../../grpc/transaction/transaction-client.js';
import { KEY_ALGORITHM } from '../../shared/crypto/pqc-algorithms.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { KALVORA_NATIVE_TOKEN } from '../../shared/network/constants.js';
import { bytesToHex } from '../../shared/utils/byte-utils.js';
import { signAndFinalize } from '../../sign/finalize.js';
import { PqcKey, PqcWallet } from '../../wallet-creation/pqc.js';
import { buildWalletRegistration } from '../../wallet-registration/index.js';
import { createQueryClient } from '../api-client.js';
import { listBlockTransactions, listGovernanceChildOutcomes } from '../decoders.js';
import { acceptSmartContractEvent, eventSearchRequestDigest } from '../events.js';
import { createValidatorQueryClient } from '../validator-client.js';

vi.unmock('@connectrpc/connect');
vi.unmock('@connectrpc/connect-web');

const hash = new Uint8Array(32).fill(3);
const hex = '03'.repeat(32);

describe('registered wallet RPCs', () => {
  it('preserves wide wallet bytes and limits proposal escrow and burn selectors to account reads', async () => {
    const received: Uint8Array[] = [];
    const seen = (req: { walletAddress: Uint8Array }) => { received.push(req.walletAddress); return {}; };
    const transport = createRouterTransport(({ service }) => {
      service(APIService, { nonce: seen, balance: seen, totalBalance: seen, items: seen, getSigningWallet: seen });
      service(ValidatorService, { nonce: seen, balance: seen });
    });
    const query = createQueryClient({ transport });
    const validator = createValidatorQueryClient({ transport });
    const api = createValidatorAPIClient({ transport });
    const wide = new Uint8Array(1126).fill(0x80);
    const escrow = Uint8Array.of(0x70, 0x5f, ...hash);
    const burn = new TextEncoder().encode(':fire:');
    for (const bytes of [wide, escrow, burn]) {
      const address = bs58.encode(bytes);
      received.length = 0;
      await Promise.all([query.getBalance(address, KALVORA_NATIVE_TOKEN), query.getNonce(address), query.getAllBalances(address),
        validator.getBalance(address, KALVORA_NATIVE_TOKEN), validator.getNonce(address),
        api.getBalance(address, KALVORA_NATIVE_TOKEN), api.getNonce(address)]);
      expect(received).toHaveLength(7);
      for (const raw of received) expect(raw).toEqual(bytes);
      if (bytes === wide) {
        await query.getItems(address);
        await query.getSigningWallet(address);
        expect(received.slice(-2)).toEqual([wide, wide]);
      } else {
        await expect(query.getItems(address)).rejects.toThrow(/address/i);
        await expect(query.getSigningWallet(address)).rejects.toThrow(/address/i);
        expect(received).toHaveLength(7);
      }
    }
    for (const invalid of [new Uint8Array(34), new Uint8Array(1126).fill(1)]) {
      await expect(api.getNonce(bs58.encode(invalid))).rejects.toThrow(/address/u);
      await expect(query.getBalance(bs58.encode(invalid), KALVORA_NATIVE_TOKEN)).rejects.toThrow(/address/u);
    }
  });

  it('matches an independently framed search digest including negative seconds, nanos and the exact cursor', () => {
    const request = create(SmartContractEventsSearchRequestSchema, {
      smartContractId: 'dex', searchStart: { seconds: -1n, nanos: 250000000 }, pageSize: 7, pageCursor: Uint8Array.of(0, 254)
    });
    expect(bytesToHex(eventSearchRequestDigest(request))).toBe('4ee8816725e741fb12be00409ad574ade87707145d04f9ca33a8a75b8721d5eb');
  });

  it('binds a returned contract and pushed event to the expected multi-PQC operator', async () => {
    const wallet = PqcWallet.generate({
      algorithms: [KEY_ALGORITHM.FN_DSA_512, KEY_ALGORITHM.ML_DSA_65],
      networkName: 'kal_main',
      genesisHash: hex
    });
    const mlKey = wallet.getKey(KEY_ALGORITHM.ML_DSA_65);
    const keys = wallet.keys.map(k => ({ algorithm: k.algorithm as KeyAlgorithm, rawPublicKey: k.rawPublicKey }));
    const publicKey = { walletAddress: bs58.decode(wallet.walletAddress) };
    const transport = createRouterTransport(({ service }) => {
      service(APIService, {
        getSigningWallet: () => ({ merkleRoot: wallet.merkleRoot, keys }),
        contract: async req => {
          const response = create(ContractResponseSchema, {
            contract: { contractId: req.contractId },
            publicKey,
            signatureAlgorithm: mlKey.algorithm as KeyAlgorithm
          });
          response.signature = await mlKey.sign(toBinary(ContractResponseSchema, response));
          return response;
        }
      });
    });
    const transactionContext = { chainId: deriveChainId('kal_main', hex) };
    await expect(createQueryClient({ transport, transactionContext }).getContract(KALVORA_NATIVE_TOKEN)).rejects.toThrow(/trusted operator/);
    const query = createQueryClient({ transport, transactionContext, trustedOperatorAddress: wallet.walletAddress });
    expect((await query.getContract(KALVORA_NATIVE_TOKEN)).operatorVerified).toBe(true);
    const event = create(SmartContractEventsResponseSchema, {
      publicKey,
      eventData: ['test'],
      signatureAlgorithm: mlKey.algorithm as KeyAlgorithm
    });
    event.signature = await mlKey.sign(toBinary(SmartContractEventsResponseSchema, event));
    const operator = await query.resolveOperator(wallet.walletAddress);
    expect(acceptSmartContractEvent(event, operator).eventData).toEqual(['test']);
    expect(() => acceptSmartContractEvent(event, { ...operator, address: bs58.encode(hash) })).toThrow(/signature/);
    // Wrong signatureAlgorithm fails verification even when another key exists on the wallet
    const wrongAlgo = create(SmartContractEventsResponseSchema, {
      publicKey,
      eventData: ['test'],
      signatureAlgorithm: KEY_ALGORITHM.FN_DSA_512 as KeyAlgorithm,
      signature: event.signature
    });
    expect(() => acceptSmartContractEvent(wrongAlgo, operator)).toThrow(/signature/);
  });
  it('routes registration and distinguishes an empty registry response from an RPC error', async () => {
    const wide = new Uint8Array(1126).fill(0x80);
    let submitted = false;
    const transport = createRouterTransport(({ service }) => {
      service(TXNService, { registerWallet: () => { submitted = true; return {}; } });
      service(APIService, { getSigningWallet: req => {
        if (req.walletAddress.length === 32) throw new ConnectError('storage unavailable', Code.Unavailable);
        expect(req.walletAddress).toEqual(wide);
        return {};
      } });
    });
    const signer = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, networkName: 'kal_main' });
    const transactionContext = { chainId: deriveChainId('kal_main', hex) };
    const grpcConfig = { transport, transactionContext };
    const reg = await buildWalletRegistration(signer.toRegistrationInput(), { grpcConfig, nonce: 1, feeAmountParts: '500' });
    await signAndFinalize(reg, signer, transactionContext);
    expect(await submitTransaction(reg, grpcConfig)).toBe(bytesToHex(reg.base!.hash!));
    expect(submitted).toBe(true);
    const query = createQueryClient({ transport });
    expect(await query.getSigningWallet(bs58.encode(wide))).toBeUndefined();
    await expect(query.getSigningWallet(bs58.encode(hash))).rejects.toMatchObject({ code: Code.Unavailable });
  });

  it('discards old voters and restarts with an empty digest after ABORTED', async () => {
    let version = 1;
    const offsets: number[] = [];
    const transport = createRouterTransport(({ service }) => {
      service(APIService, { proposalDetail: req => {
        offsets.push(req.voterOffset);
        expect(req.proposalId).toEqual(hash);
        expect(req.expectedStateDigest).toEqual(req.voterOffset ? new Uint8Array(32).fill(version) : new Uint8Array());
        if (version === 1 && req.voterOffset === 1) {
          version++;
          throw new ConnectError('changed', Code.Aborted);
        }
        return { proposalId: hash, stateDigest: new Uint8Array(32).fill(version), voterOffset: req.voterOffset,
          voters: [{ wallet: new Uint8Array(64).fill(version + req.voterOffset) }], preGovernanceStage: 0,
          hasMore: req.voterOffset === 0, nextVoterOffset: req.voterOffset + 1 };
      } });
    });
    const detail = await createQueryClient({ transport }).getProposalDetail(hex, 1);
    expect(offsets).toEqual([0, 1, 0, 1]);
    expect(detail?.voters.map(v => v.wallet[0])).toEqual([2, 3]);
    expect(detail?.firstPage.preGovernanceStage).toBe(0);
  });

  it('rejects a completed granular snapshot with missing whitelist rows', async () => {
    const transport = createRouterTransport(({ service }) => service(APIService, { proposalDetail: () => ({
      proposalId: hash, stateDigest: hash, granular: { whitelistSize: 2 }, voters: [{ wallet: hash }]
    }) }));
    await expect(createQueryClient({ transport }).getProposalDetail(hex, 1)).rejects.toThrow(/whitelist size/u);
  });

  it('verifies the signed search around stored events, the request digest, and each opaque cursor', async () => {
    const signer = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_44, networkName: 'kal_main' });
    const keys = [{ algorithm: signer.algorithm as KeyAlgorithm, rawPublicKey: signer.rawPublicKey }];
    let corruptDigest = false;
    let tamperEvent = false;
    const transport = createRouterTransport(({ service }) => {
      service(APIService, {
        getSigningWallet: () => ({ merkleRoot: signer.merkleRoot, keys }),
        smartContractEventsSearch: async req => {
          const page = req.pageCursor.length ? 2 : 1;
          expect(req.pageCursor).toEqual(page === 2 ? Uint8Array.of(9, 8) : new Uint8Array());
          const response = create(SmartContractEventsSearchResponseSchema, {
            publicKey: { walletAddress: bs58.decode(signer.walletAddress) },
            signatureAlgorithm: signer.algorithm as KeyAlgorithm,
            events: [{ smartContract: req.smartContractId, eventData: [String(page)] }],
            requestDigest: corruptDigest ? hash : eventSearchRequestDigest(req),
            nextPageCursor: page === 1 ? Uint8Array.of(9, 8) : new Uint8Array()
          });
          response.signature = await signer.sign(toBinary(SmartContractEventsSearchResponseSchema, response));
          if (tamperEvent) response.events[0]!.eventData.push('changed');
          return response;
        }
      });
    });
    const query = createQueryClient({ transport });
    const options = { operator: await query.resolveOperator(signer.walletAddress), pageSize: 1 };
    expect((await query.searchSmartContractEvents('dex', undefined, options)).map(e => e.eventData)).toEqual([['1'], ['2']]);
    corruptDigest = true;
    await expect(query.searchSmartContractEvents('dex', undefined, options)).rejects.toThrow(/digest/);
    tamperEvent = true;
    await expect(query.searchSmartContractEvents('dex', undefined, options)).rejects.toThrow(/signature/);
  });

  it('decodes registrations, receipt zero, and the single marker for a whole oversized child group', async () => {
    const block = create(BlockSchema, { transactions: {
      walletRegistrations: [{ base: { hash } }],
      txnFeesAndStatus: [{ txnHash: hash, status: TXN_STATUS.SMART_CONTRACT_OUTPUT_TOO_LARGE, gas: 52n }],
      governanceChildOutcomes: [
        { receiptIndex: 0, childHash: hash, disposition: GovernanceChildDisposition.GOVERNANCE_CHILD_RECEIPT_FAILURE },
        { terminalGroupChildCount: 4, terminalGroupSha256: hash, disposition: GovernanceChildDisposition.GOVERNANCE_CHILD_GROUP_OUTPUT_TOO_LARGE }
      ]
    } });
    expect(listBlockTransactions(block)[0]?.type).toBe(TRANSACTION_TYPE.REGISTER_WALLET_TYPE);
    const outcomes = listGovernanceChildOutcomes(block);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]?.receipt).toMatchObject({ status: 45, gas: 52n, success: false });
    expect(outcomes[1]?.receipt).toBeUndefined();
    const transport = createRouterTransport(({ service }) => service(APIService, { block: () => ({ block }) }));
    expect(await createQueryClient({ transport }).getTransactionResult(hex, 1)).toMatchObject({
      status: 45, statusName: 'SMART_CONTRACT_OUTPUT_TOO_LARGE', success: false, gas: 52n
    });
  });

  it('rejects terminal group fields on ordinary outcomes, including an explicit count of zero', () => {
    for (const extra of [{ terminalGroupChildCount: 0 }, { terminalGroupSha256: hash }]) {
      const block = create(BlockSchema, { transactions: { governanceChildOutcomes: [{
        ...extra, disposition: GovernanceChildDisposition.GOVERNANCE_CHILD_SPENT_NONCE
      }] } });
      expect(() => listGovernanceChildOutcomes(block)).toThrow(/terminal count or digest/u);
    }
  });
});
