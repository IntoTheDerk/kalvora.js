/**
 * KalvoraClient + network preset tests.
 *
 * `vitest.setup.ts` globally mocks `@connectrpc/connect`; this file opts out
 * so the real clients run against an in-memory router transport serving both
 * `APIService` (blocks) and `TXNService` (submission).
 */
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, createRouterTransport, type ServiceImpl } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';

import { APIService, type BlockRequest } from '../../../proto/generated/kal_api_pb.js';
import {
  type KeyAlgorithm,
  TXNService,
  TXN_STATUS,
  type ActivateWalletKeyTXN,
  type MintTXN,
  type MultisigWalletRegistration,
  type UpdateMultisigTXN,
  type UpdateWalletKeysTXN,
  type WalletRegistration
} from '../../../proto/generated/txn_pb.js';
import { BlockSchema, type Block } from '../../../proto/generated/validator_pb.js';
import { deserializeTransaction, serializeTransaction } from '../../adapter/serialization.js';
import { createMintTXN, buildMintTXN, type MintTXNInput } from '../../mint/index.js';
import { GuardianQueryClient } from '../../query/guardian-client.js';
import { KEY_ALGORITHM, keygenPqc } from '../../shared/crypto/pqc-algorithms.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { KALVORA_NATIVE_TOKEN, KALVORA_PROTONET_NETWORK } from '../../shared/network/constants.js';
import { bytesToHex } from '../../shared/utils/byte-utils.js';
import { PROTONET_GRPC_CONFIG } from '../../shared/utils/testing-defaults/index.js';
import { signAndFinalize } from '../../sign/finalize.js';
import { ED25519_TEST_KEYS } from '../../test-utils/keys.test.js';
import { PqcKey, PqcWallet } from '../../wallet-creation/pqc.js';
import { buildWalletRegistration, createMultisigWallet } from '../../wallet-registration/index.js';
import { KalvoraClient, createKalvoraClient } from '../kalvora-client.js';
import { KALVORA_NETWORKS, resolveNetwork, type KalvoraNetwork, type KalvoraNetworkName } from '../networks.js';

vi.unmock('@connectrpc/connect');
vi.unmock('@connectrpc/connect-web');

const { alice, bob } = ED25519_TEST_KEYS;
const OFFLINE = { nonce: 3, feeAmountParts: '100', timestamp: new Date('2026-07-25T09:22:00.000Z') };
const MINT_INPUT: MintTXNInput = {
  contractId: KALVORA_NATIVE_TOKEN,
  amount: '5',
  recipientAddress: bob.address,
  publicKey: alice.publicKey
};

function requestedHeight(req: BlockRequest): bigint {
  if (req.payload.case !== 'blockHeight') throw new ConnectError('expected height', Code.InvalidArgument);
  return req.payload.value;
}

function emptyBlock(height: bigint): Block {
  return create(BlockSchema, { blockHeader: { blockHeight: height } });
}

function blockWith(height: bigint, txnHash: Uint8Array, status: TXN_STATUS): Block {
  return create(BlockSchema, {
    blockHeader: { blockHeight: height },
    transactions: {
      txnFeesAndStatus: [{ txnHash, status, baseFees: '100', baseContractId: KALVORA_NATIVE_TOKEN }]
    }
  });
}

/**
 * Simulated chain: blocks 0..tip exist. When `mint` is submitted, block
 * tip+1 is produced containing the submitted transaction with `status`.
 */
function simulatedChain(tip: bigint, options: { status?: TXN_STATUS; include?: boolean } = {}) {
  const blockCalls: bigint[] = [];
  const submitted: MintTXN[] = [];
  let currentTip = tip;
  let included: Block | undefined;

  const api: Partial<ServiceImpl<typeof APIService>> = {
    block: req => {
      const height = requestedHeight(req);
      blockCalls.push(height);
      if (height > currentTip) throw new ConnectError('Block not found', Code.NotFound);
      if (included && height === currentTip) return { block: included };
      return { block: emptyBlock(height) };
    }
  };
  const txn: Partial<ServiceImpl<typeof TXNService>> = {
    mint: req => {
      submitted.push(req);
      if (options.include !== false) {
        currentTip += 1n;
        included = blockWith(currentTip, req.base!.hash!, options.status ?? TXN_STATUS.OK);
      }
      return {};
    }
  };
  const transport = createRouterTransport(({ service }) => {
    service(APIService, api);
    service(TXNService, txn);
  });
  return { transport, blockCalls, submitted };
}

// ----------------------------------------------------------------------------
// networks
// ----------------------------------------------------------------------------

describe('resolveNetwork', () => {
  it('resolves the protonet preset by name', () => {
    const network = resolveNetwork('protonet');
    expect(network).toEqual(KALVORA_NETWORKS.protonet);
    expect(network.id).toBe(KALVORA_PROTONET_NETWORK);
    expect(network.nativeToken).toBe(KALVORA_NATIVE_TOKEN);
    expect(network.grpc).toEqual(PROTONET_GRPC_CONFIG);
  });

  it('returns a copy: mutating the result does not affect KALVORA_NETWORKS', () => {
    const network = resolveNetwork('protonet');
    expect(network).not.toBe(KALVORA_NETWORKS.protonet);
    expect(network.grpc).not.toBe(KALVORA_NETWORKS.protonet.grpc);
    network.name = 'mutated';
    network.grpc.host = 'evil.example.com';
    network.grpc.port = 1;
    expect(KALVORA_NETWORKS.protonet.name).toBe('Kalvora Protonet');
    expect(KALVORA_NETWORKS.protonet.grpc.host).toBe(PROTONET_GRPC_CONFIG.host);
    expect(resolveNetwork('protonet').grpc.host).toBe(PROTONET_GRPC_CONFIG.host);
    expect(resolveNetwork('protonet').grpc.port).toBe(443);
  });

  it('passes a custom network object through unchanged', () => {
    const custom: KalvoraNetwork = {
      id: 'kalvora:local',
      name: 'Local',
      grpc: { host: 'localhost', port: 50053, protocol: 'http' },
      nativeToken: 'LOCAL0001',
      nativeDecimals: 6,
      nativeSymbol: 'LOC'
    };
    expect(resolveNetwork(custom)).toBe(custom);
  });

  it('throws for an unknown name and lists the known presets', () => {
    expect(() => resolveNetwork('mainnet' as KalvoraNetworkName))
      .toThrow('Unknown Kalvora network "mainnet". Known: protonet');
  });
});

// ----------------------------------------------------------------------------
// constructor & accessors
// ----------------------------------------------------------------------------

describe('KalvoraClient construction', () => {
  it('defaults to protonet', () => {
    const client = new KalvoraClient();
    expect(client.network.id).toBe(KALVORA_PROTONET_NETWORK);
    expect(client.grpcConfig).toEqual(PROTONET_GRPC_CONFIG);
    expect(client.nativeToken).toBe(KALVORA_NATIVE_TOKEN);
  });

  it('merges grpc overrides over the preset without mutating it', () => {
    const client = new KalvoraClient({ network: 'protonet', grpc: { host: 'node.example.com', port: 8443 } });
    expect(client.grpcConfig).toEqual({ ...PROTONET_GRPC_CONFIG, host: 'node.example.com', port: 8443 });
    expect(client.grpcConfig.protocol).toBe('https');
    expect(KALVORA_NETWORKS.protonet.grpc.host).toBe(PROTONET_GRPC_CONFIG.host);
    expect(client.network.grpc.host).toBe(PROTONET_GRPC_CONFIG.host);
  });

  it('uses a custom network definition and its native token', () => {
    const custom: KalvoraNetwork = {
      id: 'kalvora:dev',
      name: 'Dev',
      grpc: { host: 'localhost', port: 1234, protocol: 'http' },
      nativeToken: 'DEV0001',
      nativeDecimals: 9,
      nativeSymbol: 'DEV'
    };
    const client = createKalvoraClient({ network: custom, grpc: { port: 5678 } });
    expect(client).toBeInstanceOf(KalvoraClient);
    expect(client.network).toBe(custom);
    expect(client.nativeToken).toBe('DEV0001');
    expect(client.grpcConfig).toEqual({ host: 'localhost', port: 5678, protocol: 'http' });
  });

  it('throws on an unknown network name', () => {
    expect(() => new KalvoraClient({ network: 'nope' as KalvoraNetworkName })).toThrow(/Unknown Kalvora network "nope"/);
  });

  it('guardian getter throws without a guardian endpoint', () => {
    const client = new KalvoraClient();
    expect(() => client.guardian).toThrow('No guardian endpoint configured');
  });

  it('guardian getter returns a stable GuardianQueryClient when configured', () => {
    const client = new KalvoraClient({ guardian: { host: 'guardian.example.com', port: 443 } });
    expect(client.guardian).toBeInstanceOf(GuardianQueryClient);
    expect(client.guardian).toBe(client.guardian);
  });
});

// ----------------------------------------------------------------------------
// block height hint
// ----------------------------------------------------------------------------

describe('KalvoraClient.getLatestBlockHeight', () => {
  it('caches the height as a hint so the second call costs few requests', async () => {
    const { transport, blockCalls } = simulatedChain(100n);
    const client = new KalvoraClient({ grpc: { transport } });

    expect(await client.getLatestBlockHeight()).toBe(100n);
    const firstCallCount = blockCalls.length;
    expect(firstCallCount).toBeGreaterThan(5);

    blockCalls.length = 0;
    expect(await client.getLatestBlockHeight()).toBe(100n);
    expect(blockCalls).toEqual([100n, 101n]);
  });
});

// ----------------------------------------------------------------------------
// submission
// ----------------------------------------------------------------------------

describe('KalvoraClient.submit', () => {
  it('routes a signed MintTXN to TXNService.Mint and returns the hex hash', async () => {
    const { transport, submitted, blockCalls } = simulatedChain(5n, { include: false });
    const client = new KalvoraClient({ grpc: { transport } });
    const txn = await createMintTXN(MINT_INPUT, alice.privateKey, OFFLINE);

    const hash = await client.submit(txn);
    expect(hash).toBe(bytesToHex(txn.base!.hash!));
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.base!.hash).toEqual(txn.base!.hash);
    expect(blockCalls).toHaveLength(0);
  });

  it('rejects an unsigned transaction without any network call', async () => {
    const { transport, submitted, blockCalls } = simulatedChain(5n);
    const client = new KalvoraClient({ grpc: { transport } });
    const unsigned = await buildMintTXN(MINT_INPUT, OFFLINE);

    await expect(client.submit(unsigned)).rejects.toThrow(/Cannot submit unsigned kal_txn\.MintTXN/);
    expect(submitted).toHaveLength(0);
    expect(blockCalls).toHaveLength(0);
  });
});

describe('KalvoraClient.submitAndWait', () => {
  it('recovers a committed registration by its saved hash after a lost acknowledgement', async () => {
    const owner = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65, networkName: 'kal_proto' });
    const transactionContext = { chainId: deriveChainId('kal_proto', '47'.repeat(32)) };
    const registration = await buildWalletRegistration(owner.toRegistrationInput(), {
      nonce: 1n, feeAmountParts: '2000', grpcConfig: { transactionContext }
    });
    const signed = await signAndFinalize(registration, owner, transactionContext);
    const saved = serializeTransaction(signed);
    const hash = bytesToHex(signed.base!.hash!);
    let finalized: Block | undefined;
    const submit = vi.fn((received: WalletRegistration) => {
      expect(serializeTransaction(received)).toEqual(saved);
      finalized = blockWith(1n, received.base!.hash!, TXN_STATUS.OK);
      throw new ConnectError('Acknowledgement lost after commit', Code.DeadlineExceeded);
    });
    const transport = createRouterTransport(({ service }) => {
      service(TXNService, { registerWallet: submit });
      service(APIService, {
        block: req => {
          const height = requestedHeight(req);
          if (height === 0n) return { block: emptyBlock(0n) };
          if (height === 1n && finalized) return { block: finalized };
          throw new ConnectError('Unknown height', Code.NotFound);
        },
        nonce: () => ({ nonce: finalized ? 1n : 0n }),
        getSigningWallet: () => finalized
          ? { merkleRoot: owner.merkleRoot, keys: [{ algorithm: owner.algorithm as KeyAlgorithm, rawPublicKey: owner.rawPublicKey }] }
          : {}
      });
    });
    const client = new KalvoraClient({ grpc: { transactionContext, transport } });
    const fromHeight = await client.getLatestBlockHeight();
    await expect(client.submit(deserializeTransaction(saved))).rejects.toMatchObject({ code: Code.DeadlineExceeded });
    const receipt = await client.query.waitForTransaction(hash, {
      fromHeight, verifyFinalizedBlock: block => block.blockHeader?.blockHeight === 0n || block.blockHeader?.blockHeight === finalized?.blockHeader?.blockHeight
    });
    expect(receipt).toMatchObject({ hash, blockHeight: 1n, success: true });
    expect(await client.query.getNonce(owner.walletAddress)).toBe(1n);
    const signingWallet = await client.query.getMultiPqcSigningWallet(owner.walletAddress);
    expect(signingWallet?.merkleRoot).toEqual(owner.merkleRoot);
    expect(signingWallet?.keys[0]?.algorithm).toBe(KEY_ALGORITHM.ML_DSA_65);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('wires getWalletByPublicKey, getRetiredAlgorithms, activateWalletKey, and updateWalletKeys', async () => {
    const wallet = PqcWallet.generate({
      algorithms: [KEY_ALGORITHM.FN_DSA_512, KEY_ALGORITHM.ML_DSA_44],
      networkName: 'kal_proto'
    });
    const initialKey = wallet.getKey(KEY_ALGORITHM.FN_DSA_512);
    const secondKey = wallet.getKey(KEY_ALGORITHM.ML_DSA_44);
    const newMl65 = keygenPqc(KEY_ALGORITHM.ML_DSA_65);
    const transactionContext = { chainId: deriveChainId('kal_proto', '47'.repeat(32)) };

    let currentTip = 1n;
    const blocks = new Map<bigint, Block>([
      [0n, emptyBlock(0n)],
      [1n, emptyBlock(1n)]
    ]);
    const activated: ActivateWalletKeyTXN[] = [];
    const updated: UpdateWalletKeysTXN[] = [];

    const transport = createRouterTransport(({ service }) => {
      service(TXNService, {
        activateWalletKey: req => {
          activated.push(req);
          currentTip += 1n;
          blocks.set(currentTip, blockWith(currentTip, req.base!.hash!, TXN_STATUS.OK));
          return {};
        },
        updateWalletKeys: req => {
          updated.push(req);
          currentTip += 1n;
          blocks.set(currentTip, blockWith(currentTip, req.base!.hash!, TXN_STATUS.OK));
          return {};
        }
      });
      service(APIService, {
        block: req => {
          const height = requestedHeight(req);
          const block = blocks.get(height);
          if (!block) throw new ConnectError('Block not found', Code.NotFound);
          return { block };
        },
        getWalletByPublicKey: () => ({
          found: true,
          active: true,
          walletAddress: initialKey.rawPublicKey.slice(0, 32)
        }),
        getRetiredAlgorithms: () => ({
          retired: [KEY_ALGORITHM.SLH_DSA_SHA2_128F],
          policyContractId: 'ALGR9Dsp8xJD9vfkbZ4TNBA2SYAWGH2Zg99v9tv8XS3JynfYs'
        })
      });
    });

    const client = new KalvoraClient({ grpc: { transactionContext, transport } });
    const lookup = await client.getWalletByPublicKey(KEY_ALGORITHM.FN_DSA_512, initialKey.rawPublicKey);
    expect(lookup.found).toBe(true);
    expect(lookup.active).toBe(true);
    expect(lookup.walletAddressBase58).toBeTypeOf('string');

    expect(await client.getRetiredAlgorithms()).toEqual({
      retired: [KEY_ALGORITHM.SLH_DSA_SHA2_128F],
      policyContractId: 'ALGR9Dsp8xJD9vfkbZ4TNBA2SYAWGH2Zg99v9tv8XS3JynfYs'
    });

    const actReceipt = await client.activateWalletKey(
      secondKey.toActivateKeyInput(),
      secondKey,
      { nonce: 2n, feeAmountParts: '1000', wait: { pollIntervalMs: 1, timeoutMs: 2000 } }
    );
    expect(actReceipt.success).toBe(true);
    expect(activated).toHaveLength(1);
    expect(activated[0]?.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.ML_DSA_44);

    const updReceipt = await client.updateWalletKeys(
      {
        walletAddress: wallet.walletAddress,
        signingAlgorithm: KEY_ALGORITHM.FN_DSA_512,
        addKeys: [{
          key: { algorithm: KEY_ALGORITHM.ML_DSA_65, rawPublicKey: newMl65.publicKey },
          bindingNonce: new Uint8Array(32).fill(9),
          ownershipSignature: new Uint8Array()
        }]
      },
      initialKey,
      {
        nonce: 3n,
        feeAmountParts: '1000',
        bindingCredentials: { addKeys: [newMl65.secretKey] },
        wait: { pollIntervalMs: 1, timeoutMs: 2000 }
      }
    );
    expect(updReceipt.success).toBe(true);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.addKeys[0]?.ownershipSignature.length).toBeGreaterThan(0);
  });

  it('wires registerMultisig, updateMultisig, getMultisigsByMember, and listAllMultisigsByMember', async () => {
    const memberA = PqcWallet.generate({ algorithms: [KEY_ALGORITHM.FN_DSA_512], networkName: 'kal_proto' }).getKey(KEY_ALGORITHM.FN_DSA_512);
    const memberB = PqcWallet.generate({ algorithms: [KEY_ALGORITHM.ML_DSA_44], networkName: 'kal_proto' }).getKey(KEY_ALGORITHM.ML_DSA_44);
    const memberC = PqcWallet.generate({ algorithms: [KEY_ALGORITHM.ML_DSA_65], networkName: 'kal_proto' }).getKey(KEY_ALGORITHM.ML_DSA_65);
    const wallet = createMultisigWallet({
      tiers: [{ tierId: 1, members: [memberA.walletAddress, memberB.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]],
      salt: new Uint8Array(32).fill(0x5a)
    });
    const nextPolicy = createMultisigWallet({
      tiers: [{ tierId: 1, members: [memberA.walletAddress, memberB.walletAddress, memberC.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]]
    }).policy;
    const transactionContext = { chainId: deriveChainId('kal_proto', '47'.repeat(32)) };

    let currentTip = 1n;
    const blocks = new Map<bigint, Block>([
      [0n, emptyBlock(0n)],
      [1n, emptyBlock(1n)]
    ]);
    const registered: MultisigWalletRegistration[] = [];
    const updated: UpdateMultisigTXN[] = [];
    const extraMultisig = new Uint8Array(32).fill(0x88);

    const transport = createRouterTransport(({ service }) => {
      service(TXNService, {
        registerMultisig: req => {
          registered.push(req);
          currentTip += 1n;
          blocks.set(currentTip, blockWith(currentTip, req.base!.hash!, TXN_STATUS.OK));
          return {};
        },
        updateMultisig: req => {
          updated.push(req);
          currentTip += 1n;
          blocks.set(currentTip, blockWith(currentTip, req.base!.hash!, TXN_STATUS.OK));
          return {};
        }
      });
      service(APIService, {
        block: req => {
          const height = requestedHeight(req);
          const block = blocks.get(height);
          if (!block) throw new ConnectError('Block not found', Code.NotFound);
          return { block };
        },
        getMultisigsByMember: req => req.pageCursor.length === 0
          ? { multisigAddresses: [wallet.addressBytes], nextPageCursor: Uint8Array.of(1), hasMore: true }
          : { multisigAddresses: [extraMultisig], nextPageCursor: new Uint8Array(), hasMore: false }
      });
    });

    const client = new KalvoraClient({ grpc: { transactionContext, transport } });
    const regReceipt = await client.registerMultisig(
      { policy: wallet.policy, salt: wallet.salt, walletHash: wallet.walletHash },
      { policy: wallet.policy, members: [memberA, memberB], salt: wallet.salt, walletHash: wallet.walletHash },
      { nonce: 1n, feeAmountParts: '1000', wait: { pollIntervalMs: 1, timeoutMs: 2000 } }
    );
    expect(regReceipt.success).toBe(true);
    expect(registered).toHaveLength(1);
    expect(registered[0]?.base?.publicKey?.multisigSignatures).toHaveLength(2);

    const updReceipt = await client.updateMultisig(
      { walletAddress: wallet.address, policy: nextPolicy, currentPolicy: wallet.policy },
      { policy: wallet.policy, members: [memberA, memberB] },
      { nonce: 2n, feeAmountParts: '1000', wait: { pollIntervalMs: 1, timeoutMs: 2000 } }
    );
    expect(updReceipt.success).toBe(true);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.policy?.tiers[0]?.memberAddresses).toHaveLength(3);

    const page1 = await client.getMultisigsByMember(memberA.walletAddress, { pageSize: 1 });
    expect(page1.hasMore).toBe(true);
    expect(page1.multisigAddressesBase58).toEqual([wallet.address]);

    const all = await client.listAllMultisigsByMember(memberA.walletAddress, 1);
    expect(all.multisigAddresses).toEqual([wallet.addressBytes, extraMultisig]);
  });

  it('returns the confirmation from the block produced after submission (OK)', async () => {
    const { transport, submitted } = simulatedChain(40n, { status: TXN_STATUS.OK });
    const client = new KalvoraClient({ grpc: { transport } });
    const txn = await createMintTXN(MINT_INPUT, alice.privateKey, OFFLINE);

    const result = await client.submitAndWait(txn, { pollIntervalMs: 1, timeoutMs: 2000 });
    expect(submitted).toHaveLength(1);
    expect(result.blockHeight).toBe(41n);
    expect(result.hash).toBe(bytesToHex(txn.base!.hash!));
    expect(result.success).toBe(true);
    expect(result.statusName).toBe('OK');

    // the hint advanced to the confirmation height
    expect(await client.getLatestBlockHeight()).toBe(41n);
  });

  it('reports a failed (but included) transaction', async () => {
    const { transport } = simulatedChain(7n, { status: TXN_STATUS.INSUFFICIENT_AMOUNT });
    const client = new KalvoraClient({ grpc: { transport } });
    const txn = await createMintTXN(MINT_INPUT, alice.privateKey, OFFLINE);

    const result = await client.submitAndWait(txn, { pollIntervalMs: 1, timeoutMs: 2000 });
    expect(result.blockHeight).toBe(8n);
    expect(result.success).toBe(false);
    expect(result.status).toBe(TXN_STATUS.INSUFFICIENT_AMOUNT);
    expect(result.statusName).toBe('INSUFFICIENT_AMOUNT');
  });

  it('times out when the transaction is never included', async () => {
    const { transport, submitted } = simulatedChain(3n, { include: false });
    const client = new KalvoraClient({ grpc: { transport } });
    const txn = await createMintTXN(MINT_INPUT, alice.privateKey, OFFLINE);
    const hash = bytesToHex(txn.base!.hash!);

    const started = Date.now();
    await expect(client.submitAndWait(txn, { pollIntervalMs: 5, timeoutMs: 40 }))
      .rejects.toThrow(`Timed out after 40 ms waiting for transaction ${hash}`);
    expect(submitted).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('honours an already-aborted signal after submitting', async () => {
    const { transport, submitted } = simulatedChain(3n);
    const client = new KalvoraClient({ grpc: { transport } });
    const txn = await createMintTXN(MINT_INPUT, alice.privateKey, OFFLINE);
    const controller = new AbortController();
    controller.abort();

    await expect(client.submitAndWait(txn, { signal: controller.signal })).rejects.toThrow('Aborted');
    expect(submitted).toHaveLength(1);
  });

  it('does not submit an unsigned transaction', async () => {
    const { transport, submitted } = simulatedChain(3n);
    const client = new KalvoraClient({ grpc: { transport } });
    const unsigned = await buildMintTXN(MINT_INPUT, OFFLINE);

    await expect(client.submitAndWait(unsigned, { pollIntervalMs: 1, timeoutMs: 100 })).rejects.toThrow(/unsigned/);
    expect(submitted).toHaveLength(0);
  });
});
