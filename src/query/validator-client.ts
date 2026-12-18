/**
 * Validator Query Client — read-only subset of `kal_validator.ValidatorService`.
 *
 * `ValidatorService` is primarily a node-to-node protocol (block sync,
 * gossip, attestation streams). This client wraps only the operations that are
 * useful to applications and node operators:
 *
 * | Method                 | RPC                 | Auth                    |
 * |------------------------|---------------------|-------------------------|
 * | {@link getNonce}       | `Nonce`             | none                    |
 * | {@link getBalance}     | `Balance`           | none                    |
 * | {@link getCheckpointInfo} | `GetCheckpointInfo` | disabled at clean genesis |
 * | {@link syncValidatorList} | `SyncValidatorList` | signed request       |
 *
 * ## Signed requests
 * Authenticated requests carry the caller's `public_key` and a `signature`
 * over the protobuf encoding of the request **with `signature` unset**
 * (verified against a live node). The node also rejects timestamps that are
 * too far from its clock, so build requests right before sending them.
 *
 * Streaming and block-production RPCs are intentionally not exposed; use the
 * raw client (`.raw`) if you operate a validator.
 *
 * @module query/validator-client
 */

import { create, toBinary } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';

import { TimestampSchema } from '../../proto/generated/google/protobuf/timestamp_pb.js';
import { type KeyAlgorithm, type PublicKey, type Validator } from '../../proto/generated/txn_pb.js';
import {
  BalanceRequestSchema,
  CheckpointInfoRequestSchema,
  NonceRequestSchema,
  ValidatorService,
  ValidatorSyncRequestSchema
} from '../../proto/generated/validator_pb.js';
import { createClient } from '../grpc/client-factory.js';
import { isSupportedKeyAlgorithm } from '../shared/crypto/pqc-algorithms.js';
import { signerPublicKey } from '../shared/tx/base.js';
import { requireContractId, toTimestampInit } from '../shared/tx/standard.js';
import { bytesToHex } from '../shared/utils/byte-utils.js';
import type { KalvoraSigner } from '../sign/signer.js';
import type { GRPCConfig } from '../types/index.js';

import { parseUintString } from './decoders.js';
import { decodeBalanceNonceAddress } from './keys.js';

/** Latest validator state checkpoint advertised by a node. */
export interface CheckpointInfo {
  /** Checkpoint version identifier, e.g. `v100002`. */
  version: string;
  /** Block height captured by the checkpoint. */
  blockHeight: bigint;
  /** Lower-case hex hash of the checkpoint block. */
  blockHash: string;
  /** Size of the checkpoint archive (tar.gz) in bytes. */
  totalSize: bigint;
  /** Creation time. */
  createdAt: Date | undefined;
  /** Lower-case hex SHA3-256 hash of the checkpoint archive (`''` from older nodes). */
  fileHash: string;
  /** Original public key of the validator that created and signed the checkpoint. */
  publicKey: PublicKey | undefined;
  /**
   * Signature by `publicKey` over the `CheckpointInfo` message with the
   * signature field excluded. Returned as received; the SDK does not verify it.
   */
  signature: Uint8Array;
}

/**
 * Typed client for the read-only subset of `kal_validator.ValidatorService`.
 * Construct with {@link createValidatorQueryClient}.
 */
export class ValidatorQueryClient {
  /** Raw generated ConnectRPC client (errors normalised to `KalvoraRpcError`). */
  readonly raw: Client<typeof ValidatorService>;

  /** @param config - Endpoint / transport configuration */
  constructor(config: GRPCConfig = {}) {
    this.raw = createClient(ValidatorService, config);
  }

  /**
   * Current nonce of a wallet as seen by the validator.
   *
   * Unlike `APIService.Nonce`, validators report unknown wallets as an error
   * (`CANCELED: Wallet address does not exist.`).
   */
  async getNonce(address: string): Promise<bigint> {
    const response = await this.raw.nonce(create(NonceRequestSchema, {
      walletAddress: decodeBalanceNonceAddress(address)
    }));
    return response.nonce;
  }

  /** Balance (smallest units) of one token in a wallet, as seen by the validator. */
  async getBalance(address: string, contractId: string): Promise<bigint> {
    const response = await this.raw.balance(create(BalanceRequestSchema, {
      walletAddress: decodeBalanceNonceAddress(address),
      contractId: requireContractId(contractId),
      encoded: false
    }));
    return parseUintString(response.balance, 'balance');
  }

  /**
   * Legacy checkpoint metadata request. Clean-genesis validators reject this
   * RPC with `PERMISSION_DENIED`: public checkpoint downloads are disabled.
   * Recovery uses verified local snapshots and controlled operator access.
   *
   * @deprecated Public checkpoint metadata/downloads are disabled at clean genesis.
   *
   * @param signer - Request signer for older deployments
   * @param now - Request timestamp (default: current time)
   * @throws KalvoraRpcError `PERMISSION_DENIED` on clean-genesis validators
   */
  async getCheckpointInfo(signer: KalvoraSigner, now: Date = new Date()): Promise<CheckpointInfo> {
    const algo = (signer as { algorithm?: number; variant?: number }).algorithm
      ?? (signer as { variant?: number }).variant;
    const request = create(CheckpointInfoRequestSchema, {
      publicKey: signerPublicKey(signer.walletAddress ?? signer.publicKey),
      timestamp: create(TimestampSchema, toTimestampInit(now, 'now')),
      ...(isSupportedKeyAlgorithm(algo) ? { signatureAlgorithm: algo as unknown as KeyAlgorithm } : {})
    });
    request.signature = await signer.sign(toBinary(CheckpointInfoRequestSchema, request));
    const response = await this.raw.getCheckpointInfo(request);
    const created = response.createdAt;
    return {
      version: response.version,
      blockHeight: response.blockHeight,
      blockHash: bytesToHex(response.blockHash),
      totalSize: response.totalSize,
      createdAt: created ? new Date(Number(created.seconds) * 1000 + Math.floor(created.nanos / 1_000_000)) : undefined,
      fileHash: bytesToHex(response.fileHash),
      publicKey: response.publicKey,
      signature: response.signature
    };
  }

  /**
   * Current validator set (signed request).
   *
   * Note: public gateways commonly do not route this RPC and answer
   * `UNIMPLEMENTED`; call a validator directly.
   */
  async syncValidatorList(signer: KalvoraSigner): Promise<Validator[]> {
    const algo = (signer as { algorithm?: number; variant?: number }).algorithm
      ?? (signer as { variant?: number }).variant;
    const request = create(ValidatorSyncRequestSchema, {
      publicKey: signerPublicKey(signer.walletAddress ?? signer.publicKey),
      ...(isSupportedKeyAlgorithm(algo) ? { signatureAlgorithm: algo as unknown as KeyAlgorithm } : {})
    });
    request.signature = await signer.sign(toBinary(ValidatorSyncRequestSchema, request));
    const response = await this.raw.syncValidatorList(request);
    return response.validators;
  }
}

/**
 * Create a {@link ValidatorQueryClient}.
 *
 * @param config - Endpoint / transport configuration
 */
export function createValidatorQueryClient(config: GRPCConfig = {}): ValidatorQueryClient {
  return new ValidatorQueryClient(config);
}
