/**
 * Wire-constant pins.
 *
 * These constants carry exact strings and numbers that wallet apps, the
 * bridge guardian network and deployed contracts match byte-for-byte. The SDK
 * gives them Kalvora names, but their values must never change. Every value is
 * spelled out here on purpose; a failure means a protocol-breaking change.
 */
import { describe, expect, it } from 'vitest';

import * as sdk from '../../index.js';
import { NETWORK_TYPE } from '../../proto/generated/guardian_pb.js';
import { KALVORA_ADAPTER_BROADCAST, KALVORA_ADAPTER_STORAGE_KEYS } from '../adapter/constants.js';
import { BRIDGE_CONTRACT_NAME, BRIDGE_FUNCTIONS } from '../smart-contracts/use-cases/bridge/kalvora/utils.js';
import { CORE_PROGRAM_ID } from '../smart-contracts/use-cases/bridge/solana/constants.js';

describe('wallet protocol constants', () => {
  it('pins the injected provider global and identity flag', () => {
    expect(sdk.KALVORA_INJECTED_PROVIDER_KEY).toBe('zera');
    expect(sdk.KALVORA_PROVIDER_FLAG).toBe('isZeraWallet');
  });

  it('pins the provider request methods', () => {
    expect(sdk.KALVORA_PROVIDER_METHODS).toEqual({
      requestAccounts: 'zera_requestAccounts',
      signTransaction: 'zera_signTransaction',
      disconnect: 'zera_disconnect'
    });
  });

  it('pins the deep-link scheme and default base URL', () => {
    expect(sdk.KALVORA_DEEP_LINK_SCHEME).toBe('zera-wallet');
    expect(sdk.KALVORA_DEFAULT_DEEP_LINK).toBe('zera-wallet://');
  });

  it('pins the deep-link callback parameters', () => {
    expect(sdk.KALVORA_DEEP_LINK_PARAMS).toEqual({
      result: 'zera_result',
      error: 'zera_error',
      address: 'zera_address',
      requestId: 'zera_request_id',
      accountKind: 'zera_account_kind',
      status: 'zera_status',
      proposalId: 'zera_proposal_id',
      transactionHash: 'zera_tx_hash'
    });
  });

  it('pins the shared-wallet account kinds and transaction result statuses', () => {
    expect(sdk.KALVORA_ACCOUNT_KINDS).toEqual({ key: 'key', shared: 'shared' });
    expect(sdk.KALVORA_TRANSACTION_RESULT_STATUS).toEqual({ proposed: 'proposed', submitted: 'submitted' });
  });

  it('pins the adapter storage keys and cross-tab channel', () => {
    expect(KALVORA_ADAPTER_STORAGE_KEYS).toEqual({
      connection: 'zera-wallet-adapter',
      pendingConnect: 'zera-wallet-pending',
      pendingSign: 'zera-wallet-sign-pending'
    });
    expect(KALVORA_ADAPTER_BROADCAST).toEqual({
      channel: 'zera-wallet-bridge',
      connectResult: 'zera-connect-result',
      connectError: 'zera-connect-error',
      signResult: 'zera-sign-result',
      signError: 'zera-sign-error'
    });
  });

  it('pins the WalletConnect namespace and methods', () => {
    expect(sdk.KALVORA_WC_NAMESPACE).toBe('zera');
    expect(sdk.KALVORA_WC_METHODS).toEqual(['zera_getAccounts', 'zera_signTransaction', 'zera_signMessage']);
    expect(Object.keys(sdk.KALVORA_WC_REQUIRED_NAMESPACES)).toEqual(['zera']);
  });

  it('pins the legacy transaction type prefix', () => {
    expect(sdk.LEGACY_TXN_TYPE_PREFIX).toBe('zera_txn.');
  });
});

describe('guardian protocol constants', () => {
  it('pins the Kalvora network type and payload case', () => {
    expect(sdk.NETWORK_TYPE_KALVORA).toBe(0);
    expect(sdk.NETWORK_TYPE_KALVORA).toBe(NETWORK_TYPE.KALVORA);
    expect(sdk.GUARDIAN_KALVORA_PAYLOAD_CASE).toBe('kalPayload');
  });

  it('pins the guardian NETWORK_TYPE values', () => {
    expect(NETWORK_TYPE.KALVORA).toBe(0);
    expect(NETWORK_TYPE.SOLANA).toBe(1);
    expect(NETWORK_TYPE.ETHEREUM).toBe(2);
    expect(NETWORK_TYPE.ZERA).toBe(3);
  });
});

describe('on-chain names', () => {
  it('pins the DEX proxy contract name', () => {
    expect(sdk.dex.DEX_CONTRACT_NAME).toBe('zera_dex_proxy');
  });

  it('pins the bridge proxy contract and function names', () => {
    expect(BRIDGE_CONTRACT_NAME).toBe('zera_bridge_proxy');
    expect(BRIDGE_FUNCTIONS).toEqual({
      lockKalvora: 'lock_zera',
      releaseKalvora: 'release_zera',
      burnSol: 'burn_sol',
      mintSol: 'mint_sol',
      createSol: 'create_sol'
    });
  });

  it('pins the Solana core bridge program id', () => {
    expect(CORE_PROGRAM_ID).toBe('zera3giq7oM9QJaD6mY1ajGmakv9TZcax5Giky99HD8');
  });
});

describe('Multi-PQC Milestone 1 protocol constants', () => {
  it('pins KeyAlgorithm enum values and parameter bounds', () => {
    expect(sdk.KEY_ALGORITHM).toEqual({
      UNSPECIFIED: 0,
      FN_DSA_512: 1,
      FN_DSA_1024: 2,
      ML_DSA_44: 3,
      ML_DSA_65: 4,
      ML_DSA_87: 5,
      SLH_DSA_SHA2_128S: 6,
      SLH_DSA_SHA2_192S: 7,
      SLH_DSA_SHA2_128F: 8,
      SLH_DSA_SHA2_256S: 9
    });
    expect(sdk.MAX_PQC_PUBLIC_KEY_BYTES).toBe(2592);
    expect(sdk.MAX_PQC_SECRET_KEY_BYTES).toBe(4896);
    expect(sdk.MAX_PQC_SIGNATURE_BYTES).toBe(29792);
    expect(sdk.WALLET_MERKLE_MAX_DEPTH).toBe(8);
    expect(sdk.WALLET_MERKLE_MAX_LEAVES).toBe(256);
    expect(sdk.WALLET_MERKLE_HASH_BYTES).toBe(32);
    expect(sdk.WALLET_LEAF_SALT_BYTES).toBe(32);
    expect(sdk.DIRECT_KEY_BINDING_NONCE_BYTES).toBe(32);
  });

  it('pins transaction types and auth DoS resource limits', () => {
    expect(sdk.TRANSACTION_TYPE.REGISTER_WALLET_TYPE).toBe(25);
    expect(sdk.TRANSACTION_TYPE.ACTIVATE_WALLET_KEY_TYPE).toBe(26);
    expect(sdk.TRANSACTION_TYPE.UPDATE_WALLET_KEYS_TYPE).toBe(27);
    expect(sdk.TRANSACTION_TYPE.REGISTER_MULTISIG_TYPE).toBe(28);
    expect(sdk.TRANSACTION_TYPE.UPDATE_MULTISIG_TYPE).toBe(29);
    expect(sdk.MAX_AUTH_BYTES).toBe(512 * 1024);
    expect(sdk.MAX_CPU_VERIFICATION_WEIGHT).toBe(128);
    expect(sdk.MAX_VERIFICATIONS).toBe(128);
    expect(sdk.MAX_VERIFICATION_BYTES).toBe(8 * 1024 * 1024);
    expect(sdk.MAX_COIN_SLOTS).toBe(64);
    expect(sdk.MAX_TYPED_WIRE_FIELDS).toBe(4608);
    expect(sdk.MULTISIG_DOMAIN_V2).toBe('KAL_MULTISIG_V2');
    expect(sdk.MULTISIG_DERIVATION_VERSION).toBe(2);
    expect(sdk.MULTISIG_SALT_BYTES).toBe(32);
    expect(sdk.MAX_MULTISIG_TIERS).toBe(128);
    expect(sdk.MAX_MULTISIG_MEMBERS).toBe(128);
    expect(sdk.MAX_MULTISIG_COMBINATIONS).toBe(128);
    expect(sdk.MAX_MULTISIG_TOTAL_REQUIREMENTS).toBe(1024);
    expect(sdk.MAX_MULTISIG_POLICY_BYTES).toBe(131_072);
    expect(sdk.WALLET_HASH).toEqual({
      BLAKE3_256: 1, BLAKE3_512: 2, BLAKE3_1024: 3, BLAKE3_2048: 4, BLAKE3_4096: 5, BLAKE3_9001: 6,
      SHA3_256: 7, SHA3_512: 8, SHAKE256_1024: 9, SHAKE256_2048: 10, SHAKE256_4096: 11
    });
  });
});
