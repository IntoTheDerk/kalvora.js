import { create } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import bs58 from 'bs58';

import type {
  BalanceResponse,
  BaseFeeRequest,
  BaseFeeResponse,
  InputSignerAlgorithms,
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
  InputSignerAlgorithmsSchema,
  MultisigsByMemberRequestSchema,
  NonceRequestSchema,
  RetiredAlgorithmsRequestSchema,
  TokenFeeInfoRequestSchema,
  WalletByPublicKeyRequestSchema
} from '../../../proto/generated/kal_api_pb.js';
import type { KeyAlgorithm, PublicKey } from '../../../proto/generated/txn_pb.js';
import { PublicKeySchema, TRANSACTION_TYPE } from '../../../proto/generated/txn_pb.js';
import { decodeBalanceNonceAddress } from '../../query/keys.js';
import {
  isCanonicalPqcPublicKey,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  pqcCpuWeight,
  type SupportedKeyAlgorithm
} from '../../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress, isWalletAddressBytes } from '../../shared/crypto/wallet-address.js';
import { bytesToHex } from '../../shared/utils/byte-utils.js';
import type { GRPCConfig } from '../../types/index.js';
import { createClient } from '../client-factory.js';

export const MAX_BASE_FEE_AUTH_CHECKS = 128;
export const MAX_BASE_FEE_CPU_WEIGHT = 128;
export const MAX_BASE_FEE_INPUTS = 64;
export const MAX_MULTISIGS_BY_MEMBER_PAGE_SIZE = 1000;

/** Optional single-wallet and multisig fields for `BaseFeeRequest` quoting. */
export interface BaseFeeRequestOptions {
  readonly keyAlgorithm?: KeyAlgorithm;
  readonly additionalSignerAlgorithm?: KeyAlgorithm;
  readonly addKeyCount?: number;
  readonly rotateKeyCount?: number;
  readonly directBindingAlgorithms?: readonly KeyAlgorithm[];
  readonly witnessCount?: number;
  readonly witnessAlgorithms?: readonly KeyAlgorithm[];
  readonly inputSigners?: readonly (readonly KeyAlgorithm[])[];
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

export interface MultisigsByMemberOptions {
  readonly pageSize?: number;
  readonly pageCursor?: Uint8Array;
}

export interface MultisigsByMemberPage {
  readonly multisigAddresses: readonly Uint8Array[];
  readonly multisigAddressesBase58: readonly string[];
  readonly nextPageCursor: Uint8Array;
  readonly hasMore: boolean;
}

export interface MultisigsByMemberList {
  readonly multisigAddresses: readonly Uint8Array[];
  readonly multisigAddressesBase58: readonly string[];
}

/** Resolve a Base58 or raw wallet address for `GetMultisigsByMember`. */
export function normalizeMemberWalletAddress(memberAddress: string | Uint8Array): Uint8Array {
  if (typeof memberAddress === 'string') return decodeWalletAddress(memberAddress);
  if (!(memberAddress instanceof Uint8Array) || !isWalletAddressBytes(memberAddress)) {
    throw new Error('Member address must be a valid wallet address');
  }
  return memberAddress;
}

/**
 * Validator API client interface
 */
export function additionalFeeSigner(identity: string | PublicKey): PublicKey {
  if (typeof identity === 'string') return create(PublicKeySchema, { walletAddress: decodeWalletAddress(identity) });
  if (!identity.walletAddress || !isWalletAddressBytes(identity.walletAddress) || identity.multisigSignatures.length ||
      identity.single.length || identity.multi || identity.smartContractAuth !== undefined ||
      identity.governanceAuth !== undefined || identity.parentContract !== undefined) {
    throw new Error('Additional fee signer must contain only a registered wallet address');
  }
  return identity;
}

/** Build and validate a `BaseFeeRequest` (single-wallet, single-sender multisig, or multi-input `CoinTXN`). */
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
    directBindingAlgorithms,
    witnessCount,
    witnessAlgorithms,
    inputSigners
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

  const validateCount = (count: number | undefined, field: string, max: number): number | undefined => {
    if (count === undefined) return undefined;
    if (!Number.isInteger(count) || count < 0 || count > max) {
      throw new RangeError(`${field} must be an integer between 0 and ${max}`);
    }
    return count;
  };
  const validAddCount = validateCount(addKeyCount, 'addKeyCount', 64);
  const validRotateCount = validateCount(rotateKeyCount, 'rotateKeyCount', 64);
  if ((validAddCount ?? 0) + (validRotateCount ?? 0) > 64) {
    throw new RangeError('addKeyCount + rotateKeyCount cannot exceed 64');
  }

  const validWitnessCount = validateCount(witnessCount, 'witnessCount', MAX_BASE_FEE_AUTH_CHECKS);

  let validWitnessAlgorithms: KeyAlgorithm[] | undefined;
  if (witnessAlgorithms !== undefined) {
    if (witnessAlgorithms.length > MAX_BASE_FEE_AUTH_CHECKS) {
      throw new RangeError(`witnessAlgorithms cannot exceed ${MAX_BASE_FEE_AUTH_CHECKS} entries`);
    }
    let witnessCpu = 0;
    for (const algo of witnessAlgorithms) {
      if (!isSupportedKeyAlgorithm(algo)) {
        throw new Error(`Unsupported witnessAlgorithms entry: ${String(algo)}`);
      }
      witnessCpu += pqcCpuWeight(algo);
    }
    if (witnessCpu > MAX_BASE_FEE_CPU_WEIGHT) {
      throw new RangeError(`witnessAlgorithms CPU weight (${witnessCpu}) exceeds ${MAX_BASE_FEE_CPU_WEIGHT}`);
    }
    if (validWitnessCount !== undefined && witnessAlgorithms.length > 0 && validWitnessCount !== witnessAlgorithms.length) {
      throw new Error('witnessCount must match witnessAlgorithms length when both are provided');
    }
    validWitnessAlgorithms = [...witnessAlgorithms] as KeyAlgorithm[];
  } else if (validWitnessCount !== undefined && validWitnessCount > 0) {
    const countAlgo = keyAlgorithm ?? KEY_ALGORITHM.FN_DSA_512;
    const countCpu = validWitnessCount * pqcCpuWeight(countAlgo);
    if (countCpu > MAX_BASE_FEE_CPU_WEIGHT) {
      throw new RangeError(`witnessCount CPU weight (${countCpu}) exceeds ${MAX_BASE_FEE_CPU_WEIGHT}`);
    }
  }

  let validInputSigners: InputSignerAlgorithms[] | undefined;
  if (inputSigners !== undefined) {
    if (validWitnessCount !== undefined || (validWitnessAlgorithms && validWitnessAlgorithms.length > 0) ||
        (publicKey?.multisigSignatures.length ?? 0) > 0) {
      throw new Error('inputSigners is mutually exclusive with witnessCount, witnessAlgorithms, and publicKey.multisigSignatures');
    }
    if (inputSigners.length === 0 || inputSigners.length > MAX_BASE_FEE_INPUTS) {
      throw new RangeError(`inputSigners must contain between 1 and ${MAX_BASE_FEE_INPUTS} inputs`);
    }
    let totalChecks = 0;
    let totalCpu = 0;
    validInputSigners = inputSigners.map((algorithms, idx) => {
      if (!algorithms.length) {
        throw new Error(`inputSigners[${idx}] must contain at least one KeyAlgorithm`);
      }
      for (const algo of algorithms) {
        if (!isSupportedKeyAlgorithm(algo)) {
          throw new Error(`Unsupported inputSigners[${idx}] entry: ${String(algo)}`);
        }
        totalChecks += 1;
        totalCpu += pqcCpuWeight(algo);
      }
      return create(InputSignerAlgorithmsSchema, { algorithms: [...algorithms] as KeyAlgorithm[] });
    });
    if (totalChecks > MAX_BASE_FEE_AUTH_CHECKS) {
      throw new RangeError(`inputSigners total check count (${totalChecks}) exceeds ${MAX_BASE_FEE_AUTH_CHECKS}`);
    }
    if (totalCpu > MAX_BASE_FEE_CPU_WEIGHT) {
      throw new RangeError(`inputSigners total CPU weight (${totalCpu}) exceeds ${MAX_BASE_FEE_CPU_WEIGHT}`);
    }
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
    ...(validDirectBindings && validDirectBindings.length > 0 ? { directBindingAlgorithms: validDirectBindings } : {}),
    ...(validWitnessCount !== undefined ? { witnessCount: validWitnessCount } : {}),
    ...(validWitnessAlgorithms && validWitnessAlgorithms.length > 0 ? { witnessAlgorithms: validWitnessAlgorithms } : {}),
    ...(validInputSigners && validInputSigners.length > 0 ? { inputSigners: validInputSigners } : {})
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
  getMultisigsByMember(memberAddress: string | Uint8Array, options?: MultisigsByMemberOptions): Promise<MultisigsByMemberPage>;
  listAllMultisigsByMember(memberAddress: string | Uint8Array, pageSize?: number): Promise<MultisigsByMemberList>;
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

  async getMultisigsByMember(
    memberAddress: string | Uint8Array,
    options: MultisigsByMemberOptions = {}
  ): Promise<MultisigsByMemberPage> {
    const rawMemberAddress = normalizeMemberWalletAddress(memberAddress);
    const pageSize = options.pageSize ?? 0;
    if (!Number.isInteger(pageSize) || pageSize < 0 || pageSize > MAX_MULTISIGS_BY_MEMBER_PAGE_SIZE) {
      throw new RangeError(`pageSize must be an integer between 0 and ${MAX_MULTISIGS_BY_MEMBER_PAGE_SIZE}`);
    }
    const pageCursor = options.pageCursor ?? new Uint8Array();
    const response = await this.client.getMultisigsByMember(create(MultisigsByMemberRequestSchema, {
      memberAddress: rawMemberAddress,
      pageSize,
      pageCursor
    }));
    const multisigAddresses = response.multisigAddresses.map(addr => addr.slice());
    return {
      multisigAddresses,
      multisigAddressesBase58: multisigAddresses.map(addr => bs58.encode(addr)),
      nextPageCursor: response.nextPageCursor,
      hasMore: response.hasMore
    };
  }

  async listAllMultisigsByMember(
    memberAddress: string | Uint8Array,
    pageSize = 100
  ): Promise<MultisigsByMemberList> {
    const rawMemberAddress = normalizeMemberWalletAddress(memberAddress);
    const seen = new Set<string>();
    const multisigAddresses: Uint8Array[] = [];
    const multisigAddressesBase58: string[] = [];
    let cursor: Uint8Array | undefined;
    let lastCursorHex: string | undefined;

    for (;;) {
      const page = await this.getMultisigsByMember(rawMemberAddress, {
        pageSize,
        ...(cursor ? { pageCursor: cursor } : {})
      });
      for (let i = 0; i < page.multisigAddresses.length; i++) {
        const raw = page.multisigAddresses[i];
        const b58 = page.multisigAddressesBase58[i];
        if (!raw || b58 === undefined) continue;
        const hex = bytesToHex(raw);
        if (!seen.has(hex)) {
          seen.add(hex);
          multisigAddresses.push(raw);
          multisigAddressesBase58.push(b58);
        }
      }
      if (!page.hasMore) break;
      if (page.nextPageCursor.length === 0) {
        throw new Error('GetMultisigsByMember returned hasMore=true with an empty nextPageCursor');
      }
      const nextHex = bytesToHex(page.nextPageCursor);
      if (lastCursorHex !== undefined && nextHex === lastCursorHex) {
        throw new Error('GetMultisigsByMember pagination cursor did not advance');
      }
      lastCursorHex = nextHex;
      cursor = page.nextPageCursor;
    }

    return { multisigAddresses, multisigAddressesBase58 };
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
