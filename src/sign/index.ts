/**
 * Kalvora Transaction Signing Module
 *
 * @module sign
 *
 * @example
 * ```typescript
 * import { KeyPairSigner, signAndFinalize, signWithKey } from 'kalvora.js';
 *
 * // External signer
 * const signed = await signAndFinalize(txn, new KeyPairSigner(pub, priv));
 *
 * // Private key
 * signWithKey(txn, privateKey, publicKeyId);
 * ```
 */

// Signer interface and implementations
export {
  type KalvoraSigner,
  KeyPairSigner
} from './signer.js';

// Signing workflows
export {
  signAndFinalize,
  signUpdateWalletKeys,
  signWithKey,
  signCoinTXN,
  signCoinTXNWithKeys,
  getTransactionSigningBytes,
  getSponsorSigningBytes,
  finalizeTransactionHash,
  countersignTransaction,
  sponsorTransaction,
  resolveSignerAlgorithm,
  type TransactionSigner,
  type MultisigSigner,
  type CoinTXNKeyPair
} from './finalize.js';

export { assertAuthenticationBudget, assertRegisteredSubmission, allowsFeePayer, MAX_TYPED_WIRE_FIELDS } from './resources.js';
export { createSigningDraft, importSigningDraft, type SigningDraft, type SigningDraftSnapshot,
  type DraftPolicy, type DraftProofTarget, type DetachedTransactionProof } from './draft.js';

export { configureTransactionContext, assertTransactionContext, transactionContextFields, type TransactionContext } from './context.js';
