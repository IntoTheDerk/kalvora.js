/**
 * Transaction Client
 * 
 * Pre-configured gRPC client for the Kalvora transaction service.
 * 
 * Provides a universal `submitTransaction()` that auto-detects the protobuf
 * message type via `$typeName` and routes to the correct TXNService RPC method.
 */

import type { Message } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';

import { TXNService } from '../../../proto/generated/txn_pb.js';
import type { 
  BaseTXN,
  CoinTXN, 
  GovernanceVote, 
  SmartContractExecuteTXN, 
  InstrumentContract, 
  ContractUpdateTXN,
  ItemizedMintTXN,
  NFTTXN,
  BurnSBTTXN,
  ProposalCancelTXN
} from '../../../proto/generated/txn_pb.js';
import { assertSubmissionTime } from '../../shared/tx/admission.js';
import { assertTransactionContext, type TransactionContext } from '../../sign/context.js';
import { assertRegisteredSubmission } from '../../sign/resources.js';
import type { GRPCConfig } from '../../types/index.js';
import { createClient } from '../client-factory.js';

// ============================================================================
// TYPES
// ============================================================================

/**
 * Any Kalvora transaction protobuf message that can be submitted.
 * All protobuf-es messages satisfy this — CoinTXN, GovernanceVote, etc.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyKalvoraTransaction = Message<any>;

/**
 * Transaction client interface
 */
export interface TransactionClient {
  /**
   * Universal transaction submission.
   * Auto-detects the transaction type from `$typeName` and routes to the
   * correct TXNService RPC method.
   *
   * @param txn - Any Kalvora transaction protobuf (CoinTXN, GovernanceVote, etc.)
   * @returns `{ success: true }` with optional `hash` if available
   * @throws Error if the transaction type is unknown
   *
   * @example
   * ```typescript
   * const client = createTransactionClient();
   * await client.submitTransaction(coinTxn);      // routes to TXNService.Coin
   * await client.submitTransaction(voteTxn);       // routes to TXNService.GovernVote
   * await client.submitTransaction(scExecuteTxn);  // routes to TXNService.SmartContractExecute
   * ```
   */
  submitTransaction(txn: AnyKalvoraTransaction): Promise<{ success: boolean; hash?: string }>;

  // Legacy specific methods (backward compatible)
  submitCoinTransaction(coinTxn: CoinTXN): Promise<{ success: boolean; hash?: string }>;
  submitGovernanceVote(vote: GovernanceVote): Promise<{ success: boolean }>;
  submitSmartContractExecute(txn: SmartContractExecuteTXN): Promise<{ success: boolean }>;
  submitContract(contract: InstrumentContract): Promise<{ success: boolean }>;
  submitContractUpdate(update: ContractUpdateTXN): Promise<{ success: boolean }>;
  submitItemizedMint(txn: ItemizedMintTXN): Promise<{ success: boolean }>;
  submitNFT(txn: NFTTXN): Promise<{ success: boolean }>;
  submitBurnSBT(txn: BurnSBTTXN): Promise<{ success: boolean }>;
  submitProposalCancel(txn: ProposalCancelTXN): Promise<{ success: boolean; hash?: string }>;
}

// ============================================================================
// INTERNAL
// ============================================================================

/**
 * Maps protobuf `$typeName` → TXNService RPC method name.
 * 
 * Public TXNService methods:
 *   Coin, Mint, ItemMint, Contract, GovernProposal, GovernVote,
 *   SmartContract, SmartContractExecute, SmartContractInstantiate,
 *   ExpenseRatio, NFT, ContractUpdate, DelegatedVoting,
 *   Revoke, Compliance, BurnSBT, Allowance, ProposalCancel, RegisterWallet
 */
const TXN_TYPE_TO_RPC: Record<string, keyof Client<typeof TXNService>> = {
  'kal_txn.CoinTXN':                      'coin',
  'kal_txn.MintTXN':                      'mint',
  'kal_txn.ItemizedMintTXN':              'itemMint',
  'kal_txn.InstrumentContract':            'contract',
  'kal_txn.GovernanceProposal':            'governProposal',
  'kal_txn.GovernanceVote':                'governVote',
  'kal_txn.SmartContractTXN':              'smartContract',
  'kal_txn.SmartContractExecuteTXN':       'smartContractExecute',
  'kal_txn.SmartContractInstantiateTXN':   'smartContractInstantiate',
  'kal_txn.ExpenseRatioTXN':              'expenseRatio',
  'kal_txn.NFTTXN':                        'nFT',
  'kal_txn.ContractUpdateTXN':             'contractUpdate',
  'kal_txn.DelegatedTXN':                  'delegatedVoting',
  'kal_txn.RevokeTXN':                     'revoke',
  'kal_txn.ComplianceTXN':                 'compliance',
  'kal_txn.BurnSBTTXN':                    'burnSBT',
  'kal_txn.AllowanceTXN':                  'allowance',
  'kal_txn.ProposalCancelTXN':             'proposalCancel',
  'kal_txn.WalletRegistration':            'registerWallet',
  'kal_txn.ActivateWalletKeyTXN':          'activateWalletKey',
  'kal_txn.UpdateWalletKeysTXN':           'updateWalletKeys',
  'kal_txn.MultisigWalletRegistration':    'registerMultisig',
  'kal_txn.UpdateMultisigTXN':             'updateMultisig'
};

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// ============================================================================
// IMPLEMENTATION
// ============================================================================

class TransactionClientImpl implements TransactionClient {
  private client: Client<typeof TXNService>;
  private readonly transactionContext: TransactionContext | undefined;

  constructor(options: GRPCConfig = {}) {
    this.client = createClient(TXNService, { ...options });
    this.transactionContext = options.transactionContext;
  }

  /**
   * Universal transaction submission — auto-routes by $typeName.
   */
  async submitTransaction(txn: AnyKalvoraTransaction): Promise<{ success: boolean; hash?: string }> {
    const typeName = (txn as { $typeName: string }).$typeName;
    const rpcMethod = TXN_TYPE_TO_RPC[typeName];

    if (!rpcMethod) {
      const supported = Object.keys(TXN_TYPE_TO_RPC).join(', ');
      throw new Error(
        `Unknown transaction type: "${typeName}". ` +
        `Supported types: ${supported}`
      );
    }

    // Reject unsigned transactions before they reach the network: every
    // Kalvora transaction carries its signed hash in `base.hash`.
    const base = (txn as { base?: BaseTXN }).base;
    if (!(base?.hash instanceof Uint8Array) || base.hash.length === 0) {
      throw new Error(`Cannot submit unsigned ${typeName}: base.hash is missing (sign the transaction first)`);
    }
    const hash = toHex(base.hash);
    if (this.transactionContext) assertTransactionContext(txn, this.transactionContext);
    if (this.transactionContext || base.publicKey?.walletAddress ||
        typeName === 'kal_txn.WalletRegistration' ||
        typeName === 'kal_txn.ActivateWalletKeyTXN' ||
        typeName === 'kal_txn.UpdateWalletKeysTXN' ||
        typeName === 'kal_txn.MultisigWalletRegistration' ||
        typeName === 'kal_txn.UpdateMultisigTXN') {
      assertRegisteredSubmission(txn);
    }
    assertSubmissionTime(txn, this.transactionContext);

    // All TXNService methods are unary with the same signature: (input) => Empty
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (this.client as any)[rpcMethod](txn);

    return { success: true, hash };
  }

  // Legacy methods — delegate to submitTransaction for consistency
  async submitCoinTransaction(coinTxn: CoinTXN): Promise<{ success: boolean; hash?: string }> {
    return this.submitTransaction(coinTxn);
  }

  async submitGovernanceVote(vote: GovernanceVote): Promise<{ success: boolean }> {
    return this.submitTransaction(vote);
  }

  async submitSmartContractExecute(txn: SmartContractExecuteTXN): Promise<{ success: boolean }> {
    return this.submitTransaction(txn);
  }

  async submitContract(contract: InstrumentContract): Promise<{ success: boolean }> {
    return this.submitTransaction(contract);
  }

  async submitContractUpdate(update: ContractUpdateTXN): Promise<{ success: boolean }> {
    return this.submitTransaction(update);
  }

  async submitItemizedMint(txn: ItemizedMintTXN): Promise<{ success: boolean }> {
    return this.submitTransaction(txn);
  }

  async submitNFT(txn: NFTTXN): Promise<{ success: boolean }> {
    return this.submitTransaction(txn);
  }

  async submitBurnSBT(txn: BurnSBTTXN): Promise<{ success: boolean }> {
    return this.submitTransaction(txn);
  }

  async submitProposalCancel(txn: ProposalCancelTXN): Promise<{ success: boolean; hash?: string }> {
    return this.submitTransaction(txn);
  }
}

// ============================================================================
// PUBLIC API
// ============================================================================

/**
 * Create a pre-configured transaction client.
 */
export function createTransactionClient(options: GRPCConfig = {}): TransactionClient {
  return new TransactionClientImpl(options);
}

/**
 * Universal transaction submission — standalone function.
 *
 * Creates a one-shot client and submits the transaction.
 * For repeated submissions, prefer `createTransactionClient()` and reuse it.
 *
 * @param txn - Any Kalvora transaction protobuf message (CoinTXN, GovernanceVote, etc.)
 * @param grpcConfig - Optional gRPC configuration
 * @returns Hex transaction hash (`base.hash`)
 * @throws Error if the transaction is unsigned or of an unknown type
 *
 * @example
 * ```typescript
 * import { submitTransaction } from 'kalvora.js';
 *
 * const hash = await submitTransaction(coinTxn);
 * const hash2 = await submitTransaction(voteTxn);
 * const hash3 = await submitTransaction(scExecuteTxn);
 * ```
 */
export async function submitTransaction(
  txn: AnyKalvoraTransaction,
  grpcConfig: GRPCConfig = {}
): Promise<string> {
  const client = createTransactionClient(grpcConfig);
  const result = await client.submitTransaction(txn);
  return result.hash as string;
}
