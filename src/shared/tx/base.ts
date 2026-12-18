/**
 * Shared utilities for standard (non-CoinTXN) transactions
 */

import { protoInt64, create } from '@bufbuild/protobuf';

import { BaseTXNSchema, PublicKeySchema } from '../../../proto/generated/txn_pb.js';
import type { BaseTXN, KeyAlgorithm } from '../../../proto/generated/txn_pb.js';
import { getNonce as fetchNonce } from '../../api/handler/nonce/service.js';
import { generateAddressFromPublicKey, getPublicKeyBytes } from '../../shared/crypto/address-utils.js';
import { KALVORA_NATIVE_TOKEN } from '../../shared/network/constants.js';
import { transactionContextFields, type TransactionContext } from '../../sign/context.js';
import type { GRPCConfig } from '../../types/index.js';
import { isSupportedKeyAlgorithm, KEY_ALGORITHM } from '../crypto/pqc-algorithms.js';
import { decodeWalletAddress } from '../crypto/wallet-address.js';

import { buildTransactionTimes, type TransactionTimeOptions } from './expiry.js';

/** Registered wallets use their selected address. Prefixed keys decode historical envelopes. */
export function signerPublicKey(identity: string) {
  if (identity.startsWith('sc_')) return create(PublicKeySchema, { smartContractAuth: new TextEncoder().encode(identity) });
  if (identity.startsWith('gov_')) return create(PublicKeySchema, { governanceAuth: new TextEncoder().encode(identity) });
  return create(PublicKeySchema, identity.includes('_')
    ? { single: getPublicKeyBytes(identity) }
    : { walletAddress: decodeWalletAddress(identity) });
}

/**
 * Build a standard BaseTXN (includes public key and nonce)
 */
export function buildStandardBaseTXN(
  params: TransactionTimeOptions & {
    publicKeyId: string;
    feeId?: string;
    feeAmountParts?: string;
    nonce: bigint;
    memo?: string;
    signatureAlgorithm?: KeyAlgorithm;
    context?: TransactionContext;
  },
  transactionTypeName: string
): BaseTXN {
  const { publicKeyId, nonce, memo, signatureAlgorithm } = params;
  const finalFeeId = params.feeId || KALVORA_NATIVE_TOKEN;
  const finalFeeAmount = params.feeAmountParts || '1';
  if (!finalFeeAmount || finalFeeAmount === '0') {
    throw new Error('Base fee must be provided and cannot be 0');
  }
  if (
    signatureAlgorithm !== undefined &&
    signatureAlgorithm !== KEY_ALGORITHM.UNSPECIFIED &&
    !isSupportedKeyAlgorithm(signatureAlgorithm)
  ) {
    throw new Error(`Unsupported signatureAlgorithm: ${String(signatureAlgorithm)}`);
  }

  const publicKey = signerPublicKey(publicKeyId);
  if (publicKey.walletAddress && nonce <= 0n) throw new Error('A registered wallet needs a positive next nonce');
  if (params.expiresAt !== undefined && !publicKey.walletAddress) throw new Error('expiresAt requires a registered multisig signer');

  const base: Record<string, unknown> = {
    ...transactionContextFields(transactionTypeName, params.context),
    publicKey,
    ...buildTransactionTimes(params, params.context),
    feeAmount: String(finalFeeAmount),
    feeId: finalFeeId,
    nonce
  };
  if (signatureAlgorithm !== undefined && signatureAlgorithm !== KEY_ALGORITHM.UNSPECIFIED) {
    base.signatureAlgorithm = signatureAlgorithm;
  }
  if (memo && memo.trim() !== '') base.memo = memo;

  return create(BaseTXNSchema, base);
}

/**
 * Derive address from public key identifier and fetch its nonce
 */
export async function getAddressAndNonce(
  publicKeyId: string,
  grpcConfig: GRPCConfig = {}
): Promise<{ address: string; nonce: bigint }> {
  const address = publicKeyId.includes('_') ? generateAddressFromPublicKey(publicKeyId) : publicKeyId;
  const nonceDecimal = await fetchNonce(address, grpcConfig);
  const nonce = protoInt64.uParse(nonceDecimal.toString());
  return { address, nonce };
}
