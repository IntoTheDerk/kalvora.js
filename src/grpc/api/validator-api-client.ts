import { create } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import bs58 from 'bs58';

import type {
  BalanceResponse,
  BaseFeeRequest,
  BaseFeeResponse,
  NonceResponse,
  ProposalDetailRequest,
  ProposalDetailResponse,
  SigningWalletResponse,
  TokenFeeInfoResponse
} from '../../../proto/generated/kal_api_pb.js';
import {
  APIService,
  BalanceRequestSchema,
  BaseFeeRequestSchema,
  NonceRequestSchema,
  RetiredAlgorithmsRequestSchema,
  TokenFeeInfoRequestSchema,
  WalletByPublicKeyRequestSchema
} from '../../../proto/generated/kal_api_pb.js';
import type { KeyAlgorithm, PublicKey } from '../../../proto/generated/txn_pb.js';
import { PublicKeySchema, TRANSACTION_TYPE } from '../../../proto/generated/txn_pb.js';
import { decodeBalanceNonceAddress } from '../../query/keys.js';
import { decodeWalletAddress, isWalletAddressBytes } from '../../shared/crypto/falcon-address.js';
import {
  isCanonicalPqcPublicKey,
  isSupportedKeyAlgorithm,
  type SupportedKeyAlgorithm
} from '../../shared/crypto/pqc-algorithms.js';
import type { GRPCConfig } from '../../types/index.js';
import { createClient } from '../client-factory.js';

/** Optional Milestone 1 fields for single-wallet `BaseFeeRequest` quoting. */
export interface BaseFeeRequestOptions {
  readonly keyAlgorithm?: KeyAlgorithm;
  readonly additionalSignerAlgorithm?: KeyAlgorithm;
  readonly addKeyCount?: number;
  readonly rotateKeyCount?: number;
  readonly directBindingAlgorithms?: readonly KeyAlgorithm[];
}

export interface WalletByPublicKeyInfo {
  readonly found: boolean;
  readonly active: boolean;
  readonly walletAddress?: Uint8Array;
  readonly walletAddressBase58?: string;
}

export interface RetiredAlgorithmsInfo {
  readonly retired: SupportedKeyAlgorithm[];
  readonly policyContractId: string;
}

/**
 * Validator API client interface
 */
export function additionalFeeSigner(identity: string | PublicKey): PublicKey {
  if (typeof identity === 'string') return create(PublicKeySchema, { walletAddress: decodeWalletAddress(identity) });
  if (!identity.walletAddress || !isWalletAddressBytes(identity.walletAddress) || identity.witnesses.length ||
      identity.single.length || identity.multi || identity.smartContractAuth !== undefined ||
      identity.governanceAuth !== undefined || identity.parentContract !== undefined) {
    throw new Error('Additional fee signer must contain only a registered wallet address');
  }
  return identity;
}

/** Build and validate a single-wallet `BaseFeeRequest`. */
export function buildBaseFeeRequest(
  txnType: TRANSACTION_TYPE,
  publicKey?: PublicKey,
  additionalSigner?: string | PublicKey,
  feeOptions: BaseFeeRequestOptions = {}
): BaseFeeRequest {
  const {
    keyAlgorithm,
    additionalSignerAlgorithm,
    addKeyCount,
    rotateKeyCount,
    directBindingAlgorithms
  } = feeOptions;

  const resolvedAdditionalSigner = additionalSigner !== undefined ? additionalFeeSigner(additionalSigner) : undefined;

  if (keyAlgorithm !== undefined && !isSupportedKeyAlgorithm(keyAlgorithm)) {
    throw new Error(`Unsupported keyAlgorithm for BaseFeeRequest: ${String(keyAlgorithm)}`);
  }
  if (additionalSignerAlgorithm !== undefined) {
    if (!resolvedAdditionalSigner) {
      throw new Error('additionalSignerAlgorithm requires additionalSigner');
    }
    if (!isSupportedKeyAlgorithm(additionalSignerAlgorithm)) {
      throw new Error(`Unsupported additionalSignerAlgorithm for BaseFeeRequest: ${String(additionalSignerAlgorithm)}`);
    }
  }
  if (resolvedAdditionalSigner && !publicKey) {
    throw new Error('additionalSigner requires publicKey');
  }

  const validateCount = (count: number | undefined, field: string): number | undefined => {
    if (count === undefined) return undefined;
    if (!Number.isInteger(count) || count < 0 || count > 64) {
      throw new RangeError(`${field} must be an integer between 0 and 64`);
    }
    return count;
  };
  const validAddCount = validateCount(addKeyCount, 'addKeyCount');
  const validRotateCount = validateCount(rotateKeyCount, 'rotateKeyCount');
  if ((validAddCount ?? 0) + (validRotateCount ?? 0) > 64) {
    throw new RangeError('addKeyCount + rotateKeyCount cannot exceed 64');
  }

  let validDirectBindings: KeyAlgorithm[] | undefined;
  if (directBindingAlgorithms !== undefined) {
    if (directBindingAlgorithms.length > 64) {
      throw new RangeError('directBindingAlgorithms cannot exceed 64 entries');
    }
    for (const algo of directBindingAlgorithms) {
      if (!isSupportedKeyAlgorithm(algo)) {
        throw new Error(`Unsupported directBindingAlgorithms entry: ${String(algo)}`);
      }
    }
    if (directBindingAlgorithms.length > 0 &&
        (validAddCount !== undefined || validRotateCount !== undefined) &&
        (validAddCount ?? 0) + (validRotateCount ?? 0) !== directBindingAlgorithms.length) {
      throw new Error('directBindingAlgorithms length must match addKeyCount + rotateKeyCount');
    }
    validDirectBindings = [...directBindingAlgorithms] as KeyAlgorithm[];
  }

  return create(BaseFeeRequestSchema, {
    txnType,
    ...(publicKey ? { publicKey } : {}),
    ...(resolvedAdditionalSigner ? { additionalSigner: resolvedAdditionalSigner } : {}),
    ...(keyAlgorithm !== undefined ? { keyAlgorithm: keyAlgorithm as KeyAlgorithm } : {}),
    ...(additionalSignerAlgorithm !== undefined
      ? { additionalSignerAlgorithm: additionalSignerAlgorithm as KeyAlgorithm }
      : {}),
    ...(validAddCount !== undefined ? { addKeyCount: validAddCount } : {}),
    ...(validRotateCount !== undefined ? { rotateKeyCount: validRotateCount } : {}),
    ...(validDirectBindings && validDirectBindings.length > 0 ? { directBindingAlgorithms: validDirectBindings } : {})
  });
}

export interface ValidatorAPIClient {
  /**
   * Get nonce for an address
   */
  getNonce(address: string): Promise<NonceResponse>;

  /**
   * Get comprehensive token fee information
   */
  getTokenFeeInfo(request: { contractIds: string[] }): Promise<TokenFeeInfoResponse>;

  /**
   * Get balance for an address and contract ID
   */
  getBalance(address: string, contractId: string): Promise<BalanceResponse>;

  /**
   * Get base fee info for a transaction type and public key
   */
  getBaseFee(
    publicKey: PublicKey | undefined,
    txnType: TRANSACTION_TYPE,
    additionalSigner?: PublicKey,
    feeOptions?: BaseFeeRequestOptions
  ): Promise<BaseFeeResponse>;
  getSigningWallet(address: string): Promise<SigningWalletResponse>;
  getWalletByPublicKey(algorithm: SupportedKeyAlgorithm, rawPublicKey: Uint8Array): Promise<WalletByPublicKeyInfo>;
  getRetiredAlgorithms(): Promise<RetiredAlgorithmsInfo>;
  proposalDetail(request: ProposalDetailRequest): Promise<ProposalDetailResponse>;
}

/**
 * Validator API Client Class
 */
class ValidatorAPIClientImpl implements ValidatorAPIClient {
  private client: Client<typeof APIService>;

  constructor(options: GRPCConfig = {}) {
    const config = { ...options };
    this.client = createClient(APIService, config);
  }

  /**
   * Get nonce for an address
   */
  async getNonce(address: string): Promise<NonceResponse> {
    const request = create(NonceRequestSchema, {
      walletAddress: decodeBalanceNonceAddress(address),
      encoded: false
    });
    return this.client.nonce(request);
  }

  /**
   * Get comprehensive token fee information
   */
  async getTokenFeeInfo(request: { contractIds: string[] }): Promise<TokenFeeInfoResponse> {
    const protoRequest = create(TokenFeeInfoRequestSchema, {
      contractIds: request.contractIds
    });
    return this.client.getTokenFeeInfo(protoRequest);
  }

  /**
   * Get balance for an address and contract ID
   */
  async getBalance(address: string, contractId: string): Promise<BalanceResponse> {
    const request = create(BalanceRequestSchema, {
      walletAddress: decodeBalanceNonceAddress(address),
      contractId: contractId,
      encoded: false
    });
    return this.client.balance(request);
  }

  /**
   * Get base fee info for a transaction type and public key
   */
  async getBaseFee(
    publicKey: PublicKey | undefined,
    txnType: TRANSACTION_TYPE,
    additionalSigner?: PublicKey,
    feeOptions?: BaseFeeRequestOptions
  ): Promise<BaseFeeResponse> {
    const request = buildBaseFeeRequest(txnType, publicKey, additionalSigner, feeOptions);
    return this.client.baseFee(request);
  }

  getSigningWallet(address: string): Promise<SigningWalletResponse> {
    return this.client.getSigningWallet({ walletAddress: decodeWalletAddress(address) });
  }

  async getWalletByPublicKey(algorithm: SupportedKeyAlgorithm, rawPublicKey: Uint8Array): Promise<WalletByPublicKeyInfo> {
    if (!isSupportedKeyAlgorithm(algorithm)) {
      throw new Error(`Unsupported KeyAlgorithm: ${String(algorithm)}`);
    }
    if (!isCanonicalPqcPublicKey(algorithm, rawPublicKey)) {
      throw new Error('Invalid or non-canonical PQC public key');
    }
    const response = await this.client.getWalletByPublicKey(create(WalletByPublicKeyRequestSchema, {
      algorithm: algorithm as unknown as KeyAlgorithm,
      rawPublicKey
    }));
    if (response.found && response.walletAddress.length > 0) {
      return {
        found: true,
        active: response.active,
        walletAddress: response.walletAddress,
        walletAddressBase58: bs58.encode(response.walletAddress)
      };
    }
    return {
      found: response.found,
      active: response.active
    };
  }

  async getRetiredAlgorithms(): Promise<RetiredAlgorithmsInfo> {
    const response = await this.client.getRetiredAlgorithms(create(RetiredAlgorithmsRequestSchema, {}));
    return {
      retired: response.retired.filter((algo): algo is SupportedKeyAlgorithm => isSupportedKeyAlgorithm(algo)),
      policyContractId: response.policyContractId
    };
  }

  proposalDetail(request: ProposalDetailRequest): Promise<ProposalDetailResponse> {
    return this.client.proposalDetail(request);
  }
}

/**
 * Create a pre-configured validator API client
 */
export function createValidatorAPIClient(options: GRPCConfig = {}): ValidatorAPIClient {
  return new ValidatorAPIClientImpl(options);
}
