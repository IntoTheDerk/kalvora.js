/**
 * kalvora.js — TypeScript SDK for the Kalvora network.
 *
 * Sections (in export order):
 *
 * 1. Client & networks      — `KalvoraClient`, network presets
 * 2. Queries                — typed API / validator / guardian clients, decoders
 * 3. Errors                 — `KalvoraRpcError`, SDK and wallet errors
 * 4. Wallets & keys         — HD wallets, mnemonics, addresses
 * 5. Signing                — signers and signing workflows
 * 6. Transactions           — build / create / send for every transaction type
 * 7. Submission & encoding  — universal submit, serialization
 * 8. Wallet adapters        — injected wallets, deep links, WalletConnect
 * 9. Use cases              — staking, DEX, bootstrapping, bridge, smart swap
 * 10. Protocol              — enums, message types, raw generated bindings
 * 11. Network constants & utilities
 *
 * Narrow ESM entries are available as `kalvora.js/wallet` and
 * `kalvora.js/native`; the latter also exposes `UniversalFeeCalculator`.
 * Deep `dist/*` imports are not needed and not supported.
 *
 * @packageDocumentation
 */

// ============================================================================
// 1. CLIENT & NETWORKS
// ============================================================================

export {
  KalvoraClient,
  createKalvoraClient,
  KALVORA_NETWORKS,
  resolveNetwork,
  type KalvoraClientOptions,
  type KalvoraNetwork,
  type KalvoraNetworkName,
  type SubmitAndWaitOptions
} from './src/client/index.js';

// ============================================================================
// 2. QUERIES
// ============================================================================

export * from './src/query/index.js';

// ============================================================================
// 3. ERRORS
// ============================================================================

export {
  KalvoraRpcError,
  isKalvoraRpcError,
  RpcCode
} from './src/grpc/errors.js';

export {
  KalvoraError,
  ValidationError,
  NetworkError,
  CryptoError,
  TransactionError
} from './src/types/index.js';

export {
  WalletCreationError,
  InvalidKeyTypeError,
  InvalidHashTypeError,
  InvalidMnemonicLengthError,
  InvalidMnemonicError,
  InvalidDerivationPathError,
  InvalidHDParameterError,
  MissingParameterError,
  CryptographicError
} from './src/wallet-creation/errors.js';

// ============================================================================
// 4. WALLETS & KEYS
// ============================================================================

export {
  WalletFactory,
  createWallet,
  deriveMultipleWallets,
  createBaseWallet,
  createHDWallet,
  deriveMultipleAddresses,
  getHDWalletInfo,
  generateMnemonicPhrase,
  validateMnemonicPhrase,
  generateSeed,
  buildDerivationPath,
  generateKalvoraAddress,
  generateKalvoraPublicKeyIdentifier,
  generateAddressFromPublicKey,
  CryptoUtils,
  KEY_TYPE,
  HASH_TYPE,
  VALID_KEY_TYPES,
  VALID_HASH_TYPES,
  KEY_TYPE_PREFIXES,
  HASH_TYPE_PREFIXES,
  isValidKeyType,
  isValidHashType,
  KALVORA_TYPE,
  KALVORA_TYPE_HEX,
  KALVORA_SYMBOL,
  KALVORA_NAME,
  SLIP0010_DERIVATION_PATH,
  MNEMONIC_LENGTHS,
  deriveHDPrivateKey,
  type WalletOptions,
  type Wallet,
  type HDOptions,
  type MultipleWalletOptions,
  type KeyType,
  type HashType,
  type MnemonicLength
} from './src/wallet-creation/index.js';

// ============================================================================
// 5. SIGNING
// ============================================================================

export {
  KeyPairSigner,
  createSigningDraft,
  importSigningDraft,
  type SigningDraft,
  type SigningDraftSnapshot,
  type DraftPolicy,
  type DraftProofTarget,
  type DetachedTransactionProof,
  signAndFinalize,
  signUpdateWalletKeys,
  signWithKey,
  signCoinTXN,
  signCoinTXNWithKeys,
  getTransactionSigningBytes,
  getSponsorSigningBytes,
  countersignTransaction,
  sponsorTransaction,
  resolveSignerAlgorithm,
  type TransactionSigner,
  type MultisigSigner,
  finalizeTransactionHash,
  type KalvoraSigner,
  type CoinTXNKeyPair
} from './src/sign/index.js';
export {
  signedFeeTemplate,
  type ProofLayout,
  type SignerProofLayout,
  type MultisigProofEntry
} from './src/shared/fee-calculators/proof-layout.js';

export {
  configureTransactionContext,
  assertTransactionContext,
  transactionContextFields,
  supportsMultisigExpiry,
  type TransactionContext
} from './src/sign/context.js';
export { assertTransactionTimeBounds, assertTransactionTimeWindow, type TransactionTimeOptions, type TransactionTimestamp } from './src/shared/tx/expiry.js';
export { deriveChainId, type ChainName } from './src/shared/network/chain-id.js';
export type { SigningKey } from './src/sign/builder.js';
export {
  assertAuthenticationBudget,
  assertRegisteredSubmission,
  allowsFeePayer,
  MAX_AUTH_BYTES,
  MAX_CPU_VERIFICATION_WEIGHT,
  MAX_VERIFICATIONS,
  MAX_VERIFICATION_BYTES,
  MAX_COIN_SLOTS,
  MAX_TYPED_WIRE_FIELDS
} from './src/sign/resources.js';
export { pinNetwork } from './src/client/networks.js';
export * from './src/shared/crypto/multisig-policy.js';
export * from './src/shared/crypto/pqc-algorithms.js';
export * from './src/shared/crypto/wallet-address.js';
export * from './src/shared/crypto/wallet-merkle.js';
export * from './src/wallet-creation/pqc.js';
export * from './src/wallet-registration/index.js';

// ============================================================================
// 6. TRANSACTIONS
// ============================================================================

// Shared options and helpers for BaseTXN-based builders
export {
  buildStandardTransaction,
  submitStandardTransaction,
  requireContractId,
  parseAddress,
  parseHash32,
  parsePartsAmount,
  parseUint256,
  parseUint64,
  toTimestampInit,
  type StandardTXNOptions,
  type BuildStandardTransactionParams
} from './src/shared/tx/standard.js';

// Coin transfers (CoinTXN)
export * from './src/coin-txn/multisig.js';
export {
  buildCoinTXN,
  buildCoinTransfer,
  createCoinTXN,
  sendCoinTXN,
  type CoinTXNInput,
  type CoinTXNOutput,
  type CoinTXNBuildInput,
  type CoinTXNBuildOptions,
  type GRPCConfig
} from './src/coin-txn/index.js';

// Token minting (MintTXN)
export * from './src/mint/index.js';

// Contracts (InstrumentContract, ContractUpdateTXN)
export {
  buildContractTXN,
  buildContractTXN as buildInstrumentContract,
  createContractTXN,
  sendContractTXN,
  buildContractUpdateTXN,
  createContractUpdateTXN,
  sendContractUpdateTXN,
  type BuildContractOptions,
  type BuildContractUpdateOptions,
  type CreateContractOptions,
  type UpdateContractOptions
} from './src/contract/index.js';

// Contract administration (RevokeTXN, ComplianceTXN, ExpenseRatioTXN)
export * from './src/revoke/index.js';
export * from './src/compliance/index.js';
export * from './src/expense-ratio/index.js';

// Wallet permissions (AllowanceTXN, DelegatedTXN)
export * from './src/allowance/index.js';
export * from './src/delegated-voting/index.js';

// Items: NFTs and soul-bound tokens (ItemizedMintTXN, NFTTXN, BurnSBTTXN)
export {
  buildItemizedMintTXN,
  buildItemMint,
  itemFeeParts,
  createItemizedMintTXN,
  sendItemizedMintTXN,
  buildNFTTXN,
  buildNftTransfer,
  createNFTTXN,
  sendNFTTXN,
  buildBurnSBTTXN,
  buildSbtBurn,
  createBurnSBTTXN,
  sendBurnSBTTXN,
  type BuildItemizedMintOptions,
  type CreateItemizedMintOptions,
  type BuildNFTTXNOptions,
  type CreateNFTTXNOptions,
  type BuildBurnSBTTXNOptions,
  type CreateBurnSBTTXNOptions,
  type ItemizedMintParameterInput,
  type ItemContractFeesInput,
  type StandardItemTXNOptions
} from './src/items/index.js';

// Governance (GovernanceProposal, GovernanceVote, ProposalCancelTXN)
export {
  buildTextGovernanceProposalTXN,
  buildGovernanceProposalTXN,
  buildGovernanceProposal,
  createTextGovernanceProposalTXN,
  sendGovernanceProposalTXN,
  applyProposalStageFee,
  proposalAdditionalStageDivisor,
  validateGovernanceSettings,
  regularVotingUnits,
  FORBIDDEN_OPTION_WORDS,
  TEXT_PROPOSAL_LIMITS,
  KALVORA_PROPOSAL_CONTEXT_SCHEMA,
  KALVORA_PROPOSAL_POLICY_VERSION,
  type BuildTextGovernanceProposalTXNOptions,
  type GovernanceFeeContext,
  type GovernanceOptionInput,
  type GovernanceProposalInput,
  type ProposalConstructionContext,
  type ProposalGovernanceType,
  type ProposerItemInput,
  type TextGovernanceProposalInput
} from './src/proposal/index.js';

export {
  buildVoteTXN,
  createVoteTXN,
  sendVoteTXN,
  type BuildVoteTXNOptions,
  type CreateVoteTXNOptions
} from './src/vote/index.js';

export {
  buildProposalCancelTXN,
  createProposalCancelTXN,
  sendProposalCancelTXN,
  type BuildProposalCancelTXNOptions,
  type CreateProposalCancelTXNOptions
} from './src/proposal-cancel/index.js';

// Smart contracts (SmartContractTXN, SmartContractInstantiateTXN, SmartContractExecuteTXN)
export {
  buildSmartContractTXN,
  createSmartContractTXN,
  sendSmartContractTXN,
  type SmartContractCodeInput,
  type BuildSmartContractTXNOptions,
  type CreateSmartContractTXNOptions
} from './src/smart-contracts/deploy/index.js';

export {
  buildSmartContractInstantiateTXN,
  createSmartContractInstantiateTXN,
  sendSmartContractInstantiateTXN,
  type InstantiateParameter,
  type SmartContractAllowanceInput,
  allowancesForDebits,
  type SmartContractDebit,
  type BuildSmartContractInstantiateTXNOptions,
  type CreateSmartContractInstantiateTXNOptions,
  type SmartContractParameter
} from './src/smart-contracts/instantiate/index.js';

export {
  buildSmartContractExecuteTXN,
  createSmartContractExecuteTXN,
  sendSmartContractExecuteTXN,
  ParamType,
  type ExecuteParameter,
  type ParameterType,
  type BuildSmartContractExecuteOptions,
  type CreateSmartContractExecuteOptions
} from './src/smart-contracts/execute/index.js';
export { calculateSmartContractFee } from './src/smart-contracts/shared/base.js';

// Validator operators (ValidatorRegistration, ValidatorHeartbeat)
export * from './src/validator-ops/index.js';

// ============================================================================
// 7. SUBMISSION & ENCODING
// ============================================================================

export {
  buildBaseFeeRequest,
  createTransactionClient,
  createValidatorAPIClient,
  submitTransaction,
  type AnyKalvoraTransaction,
  type BaseFeeRequestOptions,
  type RetiredAlgorithmsInfo,
  type TransactionClient,
  type ValidatorAPIClient,
  type WalletByPublicKeyInfo
} from './src/grpc/index.js';

export { createClient as createGrpcClient } from './src/grpc/client-factory.js';

export {
  serializeTransaction,
  deserializeTransaction,
  getRegisteredTypes,
  normalizeTransactionTypeName,
  LEGACY_TXN_TYPE_PREFIX,
  type SerializedTransaction
} from './src/adapter/serialization.js';

// ============================================================================
// 8. WALLET ADAPTERS
// ============================================================================

export {
  KalvoraWalletAdapter,
  WalletSigner,
  DeepLinkSigner,
  WalletConnectSigner,
  WalletConnectSharedWallet,
  SharedWalletApprovalRequiredError,
  KALVORA_WC_NAMESPACE,
  KALVORA_WC_CHAINS,
  KALVORA_WC_METHODS,
  KALVORA_WC_EVENTS,
  KALVORA_WC_REQUIRED_NAMESPACES,
  SOLANA_WC_NAMESPACE,
  SOLANA_WC_CHAINS,
  SOLANA_WC_METHODS,
  SOLANA_WC_EVENTS,
  SOLANA_WC_REQUIRED_NAMESPACES,
  ALL_WC_REQUIRED_NAMESPACES,
  KALVORA_INJECTED_PROVIDER_KEY,
  KALVORA_PROVIDER_FLAG,
  KALVORA_PROVIDER_METHODS,
  KALVORA_DEEP_LINK_SCHEME,
  KALVORA_DEFAULT_DEEP_LINK,
  KALVORA_DEEP_LINK_PARAMS,
  KALVORA_ACCOUNT_KINDS,
  KALVORA_TRANSACTION_RESULT_STATUS,
  type KalvoraAccountKind,
  type KalvoraTransactionResultStatus,
  type KalvoraSharedTransactionResponse,
  type SharedWalletTransactionResult,
  type TransactionRequestResult,
  type CorrelatedSharedTransactionResult,
  type CorrelatedTransactionResult,
  type SharedCallbackFields,
  type WalletAdapterConfig,
  type WalletAdapterEvent,
  type WalletAdapterState,
  type WalletConnectionMode,
  type ExternalSigningAccount,
  type CorrelatedSignResult,
  type KalvoraProvider,
  type WCSignClient,
  type WCSession,
  type KalvoraWCSignTransactionResult,
  type KalvoraWCSignMessageResult,
  type KalvoraWCGetAccountsResult,
  type KalvoraWCSharedAccount
} from './src/adapter/index.js';

// ============================================================================
// 9. USE CASES
// ============================================================================

/** Staking smart-contract operations. */
export * as staking from './src/smart-contracts/use-cases/staking/index.js';
/** Validator bootstrapping smart-contract operations. */
export * as bootstrapping from './src/smart-contracts/use-cases/bootstrapping/index.js';
/** DEX (liquidity pools and swaps) via the DEX proxy smart contract. */
export * as dex from './src/smart-contracts/use-cases/dex/index.js';
/** Solana-side bridge instruction builders. */
export * as solanaBridge from './src/smart-contracts/use-cases/bridge/solana/index.js';
/** Guardian VAA helpers and bridge administration. */
export * as guardianBridge from './src/smart-contracts/use-cases/bridge/guardian/index.js';

// Kalvora-side bridge transactions (lock / release / wrapped SOL)
export {
  lockKalvora,
  lockKalvoraAndSend,
  releaseKalvora,
  releaseKalvoraAndSend,
  burnSol,
  burnSolAndSend,
  mintSol,
  mintSolAndSend,
  createSol,
  createSolAndSend,
  bridgeKalvoraToSol,
  bridgeKalvoraToSolAndSend,
  type BridgeKalvoraOptions,
  type BurnSolOptions,
  type ReleaseKalvoraOptions,
  type MintSolOptions,
  type CreateSolOptions
} from './src/smart-contracts/use-cases/bridge/kalvora/index.js';

export type {
  PayloadResponse,
  SearchPayloadResponse,
  SolanaPayload
} from './src/smart-contracts/use-cases/bridge/guardian/index.js';

// Kalvora names for guardian protocol identifiers (NETWORK_TYPE_KALVORA is
// exported with the query clients above).
export {
  GUARDIAN_KALVORA_PAYLOAD_CASE,
  type KalvoraGuardianPayload,
  type KalvoraGuardianContractPayload,
  type KalvoraGuardianMintPayload,
  type KalvoraGuardianReleasePayload,
  type KalvoraGuardianRefundPayload
} from './src/protocol/guardian-names.js';

export type {
  LockSplOptions,
  LockToken2022Options,
  ReleaseSplOptions,
  ReleaseToken2022Options
} from './src/smart-contracts/use-cases/bridge/solana/index.js';

/** Indexer-powered swap facade (inject a kal-indexer-ts client or its `v1.dex`). */
export * as smartSwap from './src/smart-contracts/use-cases/third-party/vision-dynamics/smart-swap/index.js';
export {
  createSmartSwap,
  SmartSwapClient,
  SMART_SWAP_MAX_TRANSACTION_BYTES,
  SMART_SWAP_TRANSACTION_TYPE,
  resolveIndexerClient,
  SMART_SWAP_CLIENT_ERROR,
  type QuoteParams as SmartSwapQuoteParams,
  type SwapParams as SmartSwapParams,
  type SwapFromStagesParams as SmartSwapFromStagesParams,
  type SmartSwapBuildResponse,
  type SmartSwapClientInput,
  type SmartSwapDexClient,
  type SmartSwapIndexerClient,
  type SmartSwapIndexerRequest,
  type SmartSwapResponse,
  type SmartSwapSerializedTransaction,
  type SmartSwapValidatedTransaction,
  type SmartSwapStage
} from './src/smart-contracts/use-cases/third-party/vision-dynamics/smart-swap/index.js';

// ============================================================================
// 10. PROTOCOL
// ============================================================================

/** Raw generated protobuf bindings: `proto.txn`, `proto.api`, `proto.validator`, `proto.guardian`. */
export * as proto from './src/protocol/index.js';

export {
  TRANSACTION_TYPE,
  TXN_STATUS,
  CONTRACT_TYPE,
  CONTRACT_FEE_TYPE,
  GOVERNANCE_TYPE,
  LANGUAGE,
  PROPOSAL_PERIOD,
  ProposalType,
  VARIABLE_TYPE,
  KeyAlgorithm,
  KeyAlgorithmSchema,
  WalletHash,
  WalletHashSchema,
  PublicKeyEntrySchema,
  DirectKeyBindingSchema,
  MultiKeyRegistrationSchema,
  MultisigSignatureSchema,
  MultisigTierSchema,
  MultisigTierRequirementSchema,
  MultisigCombinationSchema,
  MultisigPolicySchema,
  WalletRegistrationSchema,
  ActivateWalletKeyTXNSchema,
  UpdateWalletKeysTXNSchema,
  MultisigWalletRegistrationSchema,
  UpdateMultisigTXNSchema
} from './proto/generated/txn_pb.js';

export type {
  BaseTXN,
  PublicKey,
  PublicKeyEntry,
  DirectKeyBinding,
  MultiKeyRegistration,
  MultisigSignature,
  MultisigTier,
  MultisigTierRequirement,
  MultisigCombination,
  MultisigPolicy,
  WalletRegistration,
  ActivateWalletKeyTXN,
  UpdateWalletKeysTXN,
  MultisigWalletRegistration,
  UpdateMultisigTXN,
  CoinTXN,
  MintTXN,
  ItemizedMintTXN,
  NFTTXN,
  BurnSBTTXN,
  InstrumentContract,
  ContractUpdateTXN,
  GovernanceProposal,
  GovernanceVote,
  ProposalCancelTXN,
  SmartContractTXN,
  SmartContractInstantiateTXN,
  SmartContractExecuteTXN,
  ExpenseRatioTXN,
  DelegatedTXN,
  RevokeTXN,
  ComplianceTXN,
  AllowanceTXN,
  ValidatorRegistration,
  ValidatorHeartbeat,
  TXNStatusFees
} from './proto/generated/txn_pb.js';

export type { Block, BlockHeader } from './proto/generated/validator_pb.js';

// ============================================================================
// 11. NETWORK CONSTANTS & UTILITIES
// ============================================================================

export {
  KALVORA_NATIVE_TOKEN,
  KALVORA_PROTONET_NETWORK,
  KALVORA_MINT_ID_MAX_BYTES,
  KALVORA_MINT_ID_ERROR,
  isKalvoraMintId
} from './src/shared/network/constants.js';

export {
  CREATOR_AUTHORIZATION,
  CREATOR_KEY_ALGORITHM,
  GENESIS_CONTRACT_IDS,
  GENESIS_CONTRACT_NONCES,
  canonicalDecimal,
  contractIdChecksum,
  decodeContractId,
  deriveContractDataHash,
  deriveGenesisContractId,
  deriveOrdinaryContractId,
  encodeContractId,
  isCanonicalContractId,
  type ContractDataInput,
  type OrdinaryContractIdInput
} from './src/protocol/contract-id.js';

export {
  PROTONET_GRPC_CONFIG,
  KALVORA_PROTONET_ENDPOINT
} from './src/shared/utils/testing-defaults/index.js';

export {
  toSmallestUnits,
  fromSmallestUnits
} from './src/shared/utils/unified-amount-conversion.js';

export {
  isValidContractId,
  isValidAddress,
  validateAmount,
  validateBase58Address
} from './src/shared/utils/validation.js';

export { bytesToHex, hexToBytes } from './src/shared/utils/byte-utils.js';

/** SDK version. */
export { VERSION } from './src/version.js';

/** SDK description. */
export const DESCRIPTION = 'Kalvora JavaScript SDK' as const;
