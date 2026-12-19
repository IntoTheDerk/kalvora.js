/**
 * KalvoraClient — one object for talking to a Kalvora network.
 *
 * Bundles the typed query clients and transaction submission behind a single
 * endpoint configuration, and adds the "submit and wait for inclusion"
 * workflow that otherwise requires juggling several calls.
 *
 * Transaction *construction* stays in the standalone, tree-shakeable builder
 * functions (`buildCoinTXN`, `buildMintTXN`, …); pass
 * {@link KalvoraClient.grpcConfig} to them so every call targets the same
 * endpoint.
 *
 * @example
 * ```typescript
 * import { KalvoraClient, createCoinTXN, KALVORA_NATIVE_TOKEN } from 'kalvora.js';
 *
 * const kalvora = new KalvoraClient();               // protonet over HTTPS
 * const balance = await kalvora.query.getBalance(address, KALVORA_NATIVE_TOKEN);
 *
 * const txn = await createCoinTXN(inputs, outputs, KALVORA_NATIVE_TOKEN, {}, '', kalvora.grpcConfig);
 * const result = await kalvora.submitAndWait(txn);   // resolves once included in a block
 * console.log(result.blockHeight, result.statusName);
 * ```
 *
 * @module client/kalvora-client
 */

import { isMessage } from '@bufbuild/protobuf';

import {
  ActivateWalletKeyTXNSchema,
  MultisigWalletRegistrationSchema,
  UpdateMultisigTXNSchema,
  UpdateWalletKeysTXNSchema,
  type ActivateWalletKeyTXN,
  type MultisigWalletRegistration,
  type UpdateMultisigTXN,
  type UpdateWalletKeysTXN
} from '../../proto/generated/txn_pb.js';
import type {
  MultisigsByMemberList,
  MultisigsByMemberOptions,
  MultisigsByMemberPage,
  RetiredAlgorithmsInfo,
  WalletByPublicKeyInfo
} from '../grpc/api/validator-api-client.js';
import { submitTransaction, type AnyKalvoraTransaction } from '../grpc/transaction/transaction-client.js';
import {
  KalvoraQueryClient,
  type WaitForTransactionOptions,
  type ConfirmedTransaction
} from '../query/api-client.js';
import { GuardianQueryClient } from '../query/guardian-client.js';
import { ValidatorQueryClient } from '../query/validator-client.js';
import type { SupportedKeyAlgorithm } from '../shared/crypto/pqc-algorithms.js';
import type { ActivateWalletKeyInput } from '../shared/crypto/wallet-merkle.js';
import type { StandardTXNOptions } from '../shared/tx/standard.js';
import { signAndFinalize, signUpdateWalletKeys, type MultisigSigner } from '../sign/finalize.js';
import type { KalvoraSigner } from '../sign/signer.js';
import type { GRPCConfig } from '../types/index.js';
import { buildActivateWalletKey } from '../wallet-registration/activate-key.js';
import { buildMultisigWalletRegistration, type MultisigWalletRegistrationInput } from '../wallet-registration/register-multisig.js';
import {
  buildUpdateWalletKeys,
  type DirectKeyBindingCredential,
  type UpdateWalletKeysInput
} from '../wallet-registration/update-keys.js';
import { buildUpdateMultisig, type UpdateMultisigInput } from '../wallet-registration/update-multisig.js';

import { resolveNetwork, type KalvoraNetwork, type KalvoraNetworkName } from './networks.js';

/** Options for {@link KalvoraClient}. */
export interface KalvoraClientOptions {
  /**
   * Network preset name or a custom network definition.
   * Defaults to `'protonet'`.
   */
  network?: KalvoraNetworkName | KalvoraNetwork;
  /**
   * Endpoint overrides merged on top of the network's gRPC config
   * (e.g. a custom `endpoint`, `fetch`, or in-memory `transport`).
   */
  grpc?: GRPCConfig;
  /**
   * Guardian service endpoint. Guardians run separately from validators, so
   * {@link KalvoraClient.guardian} is only available when this is set.
   */
  guardian?: GRPCConfig;
}

/** Options for {@link KalvoraClient.submitAndWait}. */
export interface SubmitAndWaitOptions {
  verifyFinalizedBlock?: WaitForTransactionOptions['verifyFinalizedBlock'];
  /** Give up waiting after this many milliseconds (default 120 000). */
  timeoutMs?: number;
  /** Delay between block polls (default 2 000). */
  pollIntervalMs?: number;
  /** Abort signal to cancel waiting (the transaction stays submitted). */
  signal?: AbortSignal;
}

/**
 * High-level entry point bound to one Kalvora network.
 *
 * Instances are cheap and stateless apart from a cached block-height hint
 * used to make {@link getLatestBlockHeight} fast on repeated calls.
 */
export class KalvoraClient {
  /** The resolved network definition. */
  readonly network: KalvoraNetwork;
  /** Effective gRPC configuration; pass it to builder / `send*` functions. */
  readonly grpcConfig: GRPCConfig;
  /** Typed `APIService` client (balances, nonces, contracts, blocks, …). */
  readonly query: KalvoraQueryClient;
  /** Read-only `ValidatorService` client. */
  readonly validator: ValidatorQueryClient;

  private readonly guardianClient: GuardianQueryClient | undefined;
  private heightHint = 0n;

  /** @param options - Network selection and endpoint overrides */
  constructor(options: KalvoraClientOptions = {}) {
    this.network = resolveNetwork(options.network ?? 'protonet');
    this.grpcConfig = { ...this.network.grpc, ...options.grpc,
      ...(this.network.transactionContext ? { transactionContext: this.network.transactionContext } : {}) };
    this.query = new KalvoraQueryClient(this.grpcConfig);
    this.validator = new ValidatorQueryClient(this.grpcConfig);
    this.guardianClient = options.guardian ? new GuardianQueryClient(options.guardian) : undefined;
  }

  /** Native token mint ID of the configured network. */
  get nativeToken(): string {
    return this.network.nativeToken;
  }

  /**
   * Guardian (bridge) query client.
   *
   * @throws Error when no `guardian` endpoint was configured
   */
  get guardian(): GuardianQueryClient {
    if (!this.guardianClient) {
      throw new Error('No guardian endpoint configured; pass `guardian` to the KalvoraClient constructor');
    }
    return this.guardianClient;
  }

  /**
   * Latest block height, using (and refreshing) an internal hint so repeated
   * calls cost only a few requests.
   */
  async getLatestBlockHeight(): Promise<bigint> {
    this.heightHint = await this.query.getLatestBlockHeight(this.heightHint);
    return this.heightHint;
  }

  /**
   * Submit a signed transaction of any type.
   *
   * @param txn - Signed protobuf transaction (from any `create*` builder)
   * @returns Hex transaction hash
   */
  async submit(txn: AnyKalvoraTransaction): Promise<string> {
    return submitTransaction(txn, this.grpcConfig);
  }

  /**
   * Submit a signed transaction and wait until it is included in a block.
   *
   * The latest height is captured *before* submission so the search window
   * cannot miss the including block.
   *
   * @returns The transaction's processing result and block height. Check
   *   `result.success` — inclusion does not imply the transaction succeeded.
   * @throws Error on timeout/abort (the transaction may still be included later)
   */
  async submitAndWait(txn: AnyKalvoraTransaction, options: SubmitAndWaitOptions = {}): Promise<ConfirmedTransaction> {
    const fromHeight = await this.getLatestBlockHeight();
    const hash = await this.submit(txn);
    const result = await this.query.waitForTransaction(hash, {
      fromHeight,
      ...(options.verifyFinalizedBlock ? { verifyFinalizedBlock: options.verifyFinalizedBlock } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {})
    });
    if (result.blockHeight > this.heightHint) this.heightHint = result.blockHeight;
    return result;
  }

  /**
   * Look up wallet ownership and status (`active` vs permanently retired) by algorithm and raw public key.
   */
  async getWalletByPublicKey(algorithm: SupportedKeyAlgorithm, rawPublicKey: Uint8Array): Promise<WalletByPublicKeyInfo> {
    return this.query.getWalletByPublicKey(algorithm, rawPublicKey);
  }

  /**
   * Query currently retired PQC algorithms from committed `H-1` `ALGOPOLICY` / `retired_algos_proxy` state.
   */
  async getRetiredAlgorithms(): Promise<RetiredAlgorithmsInfo> {
    return this.query.getRetiredAlgorithms();
  }

  /**
   * Query a paginated list of `0x05` multisig wallet addresses that include `memberAddress`.
   */
  async getMultisigsByMember(
    memberAddress: string | Uint8Array,
    options?: MultisigsByMemberOptions
  ): Promise<MultisigsByMemberPage> {
    return this.query.getMultisigsByMember(memberAddress, options);
  }

  /**
   * Fetch all `0x05` multisig wallet addresses that include `memberAddress`.
   */
  async listAllMultisigsByMember(
    memberAddress: string | Uint8Array,
    pageSize?: number
  ): Promise<MultisigsByMemberList> {
    return this.query.listAllMultisigsByMember(memberAddress, pageSize);
  }

  /**
   * Submit a signed `ActivateWalletKeyTXN` and wait for inclusion, or build, sign, and submit one from input.
   */
  async activateWalletKey(txn: ActivateWalletKeyTXN, waitOptions?: SubmitAndWaitOptions): Promise<ConfirmedTransaction>;
  async activateWalletKey(
    input: ActivateWalletKeyInput,
    signer: KalvoraSigner,
    options?: StandardTXNOptions & { wait?: SubmitAndWaitOptions }
  ): Promise<ConfirmedTransaction>;
  async activateWalletKey(
    txnOrInput: ActivateWalletKeyTXN | ActivateWalletKeyInput,
    signerOrWait?: KalvoraSigner | SubmitAndWaitOptions,
    options: StandardTXNOptions & { wait?: SubmitAndWaitOptions } = {}
  ): Promise<ConfirmedTransaction> {
    if (isMessage(txnOrInput, ActivateWalletKeyTXNSchema)) {
      return this.submitAndWait(txnOrInput, signerOrWait as SubmitAndWaitOptions | undefined);
    }
    if (!signerOrWait || typeof (signerOrWait as KalvoraSigner).sign !== 'function') {
      throw new Error('activateWalletKey requires a KalvoraSigner when building from input');
    }
    const signer = signerOrWait as KalvoraSigner;
    const { wait, grpcConfig, ...txnOptions } = options;
    const effectiveGrpc: GRPCConfig = { ...this.grpcConfig, ...grpcConfig };
    const txn = await buildActivateWalletKey(txnOrInput, { ...txnOptions, grpcConfig: effectiveGrpc });
    await signAndFinalize(txn, signer, effectiveGrpc.transactionContext);
    return this.submitAndWait(txn, wait);
  }

  /**
   * Submit a signed `UpdateWalletKeysTXN` and wait for inclusion, or build, sign, and submit one from input.
   */
  async updateWalletKeys(txn: UpdateWalletKeysTXN, waitOptions?: SubmitAndWaitOptions): Promise<ConfirmedTransaction>;
  async updateWalletKeys(
    input: UpdateWalletKeysInput,
    signer: KalvoraSigner,
    options?: StandardTXNOptions & {
      bindingCredentials?: {
        readonly addKeys?: readonly DirectKeyBindingCredential[];
        readonly rotateKeys?: readonly DirectKeyBindingCredential[];
      };
      wait?: SubmitAndWaitOptions;
    }
  ): Promise<ConfirmedTransaction>;
  async updateWalletKeys(
    txnOrInput: UpdateWalletKeysTXN | UpdateWalletKeysInput,
    signerOrWait?: KalvoraSigner | SubmitAndWaitOptions,
    options: StandardTXNOptions & {
      bindingCredentials?: {
        readonly addKeys?: readonly DirectKeyBindingCredential[];
        readonly rotateKeys?: readonly DirectKeyBindingCredential[];
      };
      wait?: SubmitAndWaitOptions;
    } = {}
  ): Promise<ConfirmedTransaction> {
    if (isMessage(txnOrInput, UpdateWalletKeysTXNSchema)) {
      return this.submitAndWait(txnOrInput, signerOrWait as SubmitAndWaitOptions | undefined);
    }
    if (!signerOrWait || typeof (signerOrWait as KalvoraSigner).sign !== 'function') {
      throw new Error('updateWalletKeys requires a KalvoraSigner when building from input');
    }
    const signer = signerOrWait as KalvoraSigner;
    const { wait, bindingCredentials, grpcConfig, ...txnOptions } = options;
    const effectiveGrpc: GRPCConfig = { ...this.grpcConfig, ...grpcConfig };
    const txn = await buildUpdateWalletKeys(txnOrInput, { ...txnOptions, grpcConfig: effectiveGrpc });
    await signUpdateWalletKeys(txn, signer, bindingCredentials, effectiveGrpc.transactionContext);
    return this.submitAndWait(txn, wait);
  }

  /**
   * Submit a signed `MultisigWalletRegistration` and wait for inclusion, or build, sign, and submit one from input.
   */
  async registerMultisig(txn: MultisigWalletRegistration, waitOptions?: SubmitAndWaitOptions): Promise<ConfirmedTransaction>;
  async registerMultisig(
    input: MultisigWalletRegistrationInput,
    signer: MultisigSigner,
    options?: StandardTXNOptions & { wait?: SubmitAndWaitOptions }
  ): Promise<ConfirmedTransaction>;
  async registerMultisig(
    txnOrInput: MultisigWalletRegistration | MultisigWalletRegistrationInput,
    signerOrWait?: MultisigSigner | SubmitAndWaitOptions,
    options: StandardTXNOptions & { wait?: SubmitAndWaitOptions } = {}
  ): Promise<ConfirmedTransaction> {
    if (isMessage(txnOrInput, MultisigWalletRegistrationSchema)) {
      return this.submitAndWait(txnOrInput, signerOrWait as SubmitAndWaitOptions | undefined);
    }
    if (!signerOrWait || !('policy' in signerOrWait) || !('members' in signerOrWait)) {
      throw new Error('registerMultisig requires a MultisigSigner when building from input');
    }
    const signer = signerOrWait as MultisigSigner;
    const { wait, grpcConfig, ...txnOptions } = options;
    const effectiveGrpc: GRPCConfig = { ...this.grpcConfig, ...grpcConfig };
    const txn = await buildMultisigWalletRegistration(txnOrInput, { ...txnOptions, grpcConfig: effectiveGrpc });
    await signAndFinalize(txn, signer, effectiveGrpc.transactionContext);
    return this.submitAndWait(txn, wait);
  }

  /**
   * Submit a signed `UpdateMultisigTXN` and wait for inclusion, or build, sign, and submit one from input.
   */
  async updateMultisig(txn: UpdateMultisigTXN, waitOptions?: SubmitAndWaitOptions): Promise<ConfirmedTransaction>;
  async updateMultisig(
    input: UpdateMultisigInput,
    signer: MultisigSigner,
    options?: StandardTXNOptions & { wait?: SubmitAndWaitOptions }
  ): Promise<ConfirmedTransaction>;
  async updateMultisig(
    txnOrInput: UpdateMultisigTXN | UpdateMultisigInput,
    signerOrWait?: MultisigSigner | SubmitAndWaitOptions,
    options: StandardTXNOptions & { wait?: SubmitAndWaitOptions } = {}
  ): Promise<ConfirmedTransaction> {
    if (isMessage(txnOrInput, UpdateMultisigTXNSchema)) {
      return this.submitAndWait(txnOrInput, signerOrWait as SubmitAndWaitOptions | undefined);
    }
    if (!signerOrWait || !('policy' in signerOrWait) || !('members' in signerOrWait)) {
      throw new Error('updateMultisig requires a MultisigSigner when building from input');
    }
    const signer = signerOrWait as MultisigSigner;
    const { wait, grpcConfig, ...txnOptions } = options;
    const effectiveGrpc: GRPCConfig = { ...this.grpcConfig, ...grpcConfig };
    const txn = await buildUpdateMultisig(txnOrInput, { ...txnOptions, grpcConfig: effectiveGrpc });
    await signAndFinalize(txn, signer, effectiveGrpc.transactionContext);
    return this.submitAndWait(txn, wait);
  }
}

/**
 * Create a {@link KalvoraClient}.
 *
 * @param options - Network selection and endpoint overrides
 */
export function createKalvoraClient(options: KalvoraClientOptions = {}): KalvoraClient {
  return new KalvoraClient(options);
}
