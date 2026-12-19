import { fromBinary, isMessage, toBinary, type Message } from '@bufbuild/protobuf';

import {
  CoinTXNSchema,
  GovernanceProposalSchema,
  MultisigWalletRegistrationSchema,
  WalletRegistrationSchema,
  type BaseTXN,
  type GovernanceTXN
} from '../../../proto/generated/txn_pb.js';
import { assertTransactionContext, supportsMultisigExpiry, type TransactionContext } from '../../sign/context.js';
import { governanceCoinAuthority } from '../../sign/finalize.js';
import { assertCoinSubmissionProofs, governanceChildSchema } from '../../sign/resources.js';
import { fromProtoMultisigPolicy } from '../../wallet-registration/multisig.js';
import { deriveMultisigAddressV2, evaluateMultisigPolicy } from '../crypto/multisig-policy.js';
import { createTransactionHash } from '../crypto/signature-utils.js';
import { bytesEqual, bytesToHex } from '../utils/byte-utils.js';

import { assertTransactionTimeBounds, assertTransactionTimeWindow, type TransactionTimestamp } from './expiry.js';

type Transaction = Message & { base?: BaseTXN };

function assertExpiryProofs(txn: Transaction): void {
  if (isMessage(txn, WalletRegistrationSchema)) {
    throw new Error('Explicit expiry is not permitted on 0x04 WalletRegistration');
  }
  if (isMessage(txn, MultisigWalletRegistrationSchema)) {
    const key = txn.base?.publicKey;
    if (!key?.walletAddress || !txn.policy) {
      throw new Error('Explicit expiry requires qualifying multisigSignatures for MultisigWalletRegistration');
    }
    const policy = fromProtoMultisigPolicy(txn.policy);
    if (!bytesEqual(deriveMultisigAddressV2(policy, txn.salt, txn.walletHash), key.walletAddress) ||
        !evaluateMultisigPolicy(policy, key.multisigSignatures.map(s => s.walletAddress)).qualifiesForExpiry) {
      throw new Error('Explicit expiry requires qualifying multisigSignatures for the proposed multisig policy');
    }
    return;
  }
  const authorizers = isMessage(txn, CoinTXNSchema) ? txn.auth?.publicKey : [txn.base?.publicKey];
  if (!authorizers?.some(key => key?.walletAddress && key.multisigSignatures.length >= 2)) {
    throw new Error('Explicit expiry requires a multisig debit authorization');
  }
}

/** Check signed wallet consent when a child first enters a proposal. Approved execution may happen later. */
function assertGovernanceChildTime(child: Transaction, context?: TransactionContext, reference?: TransactionTimestamp): void {
  const base = child.base;
  if (base?.expiresAt) {
    assertTransactionTimeBounds(base, context);
    if (!isMessage(child, CoinTXNSchema) || !child.auth?.publicKey.some(key => key.walletAddress)) {
      throw new Error('An explicit governance child expiry requires a wallet co-signed Coin');
    }
    assertExpiryProofs(child);
  }
  if (supportsMultisigExpiry(context) && isMessage(child, CoinTXNSchema) && child.auth?.publicKey.some(key => key.governanceAuth === undefined)) {
    assertTransactionContext(child, context);
    if (!base) throw new Error('Missing governance Coin base');
    const authority = governanceCoinAuthority(child);
    if (!authority) throw new Error('A wallet co-signed governance Coin requires a governance input');
    assertCoinSubmissionProofs(child, authority);
    if (reference === undefined) assertTransactionTimeBounds(base, context);
    else assertTransactionTimeWindow(base, reference, context);
  }
}

/** Validate the typed actions and hashes in a direct or option branch. Legacy raw submission only checks signed deadlines. */
export function validateGovernanceActionBranch(actions: readonly GovernanceTXN[], authority: Uint8Array | undefined,
  context?: TransactionContext, reference?: TransactionTimestamp): void {
  const hashes = new Set<string>();
  for (const action of actions) {
    const schema = governanceChildSchema(action.txnType);
    const message = fromBinary(schema, action.serializedTxn) as Transaction;
    assertGovernanceChildTime(message, context, reference);
    if (!authority) continue;
    const base = message.base;
    if (!base?.publicKey?.governanceAuth || !bytesEqual(base.publicKey.governanceAuth, authority)) {
      throw new Error('Governance action must use the proposal contract authority');
    }
    if (base.feePayer || base.interfaceFee !== undefined || base.interfaceFeeId !== undefined || base.interfaceAddress !== undefined) {
      throw new Error('Governance actions cannot contain a sponsor or interface fees');
    }
    if (!base.hash || !bytesEqual(base.hash, action.txnHash)) throw new Error('Governance action hash mismatch');
    delete base.hash;
    if (!bytesEqual(createTransactionHash(toBinary(schema, message)), action.txnHash)) throw new Error('Governance action hash mismatch');
    const hash = bytesToHex(action.txnHash);
    if (hashes.has(hash)) throw new Error('Duplicate governance action within a branch');
    hashes.add(hash);
  }
}

/** Local admission preflight. Consensus checks the actual block clock and registered policy at first inclusion. */
export function assertSubmissionTime(txn: Transaction, context?: TransactionContext, reference: TransactionTimestamp = new Date()): void {
  if (txn.base?.expiresAt || supportsMultisigExpiry(context)) {
    assertTransactionContext(txn, context);
    if (!txn.base) throw new Error('Missing transaction base');
    assertTransactionTimeWindow(txn.base, reference, context);
    if (txn.base.expiresAt) assertExpiryProofs(txn);
  }
  if (isMessage(txn, GovernanceProposalSchema)) {
    const authority = supportsMultisigExpiry(context) ? new TextEncoder().encode(`gov_${txn.contractId}`) : undefined;
    validateGovernanceActionBranch(txn.governanceTxn, authority, context, reference);
    for (const option of txn.governanceOptionTxns) validateGovernanceActionBranch(option.governanceTxn, authority, context, reference);
  }
}
