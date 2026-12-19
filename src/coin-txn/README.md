# Coin transactions

`buildCoinTXN` builds an unsigned protobuf. Supply each signer's selected Base58 wallet address in `inputs[].publicKey` and authorize the result with `signCoinTXN(transaction, signers)`. `createCoinTXN` also accepts a registered signer directly in `inputs[].signer`. A `0x05` multisig wallet uses its own address, nonce, and sorted `multisigSignatures`. [Registration and signing](../sign/README.md)

## Transfer with a fee sponsor

Input and output amounts use whole-token decimal strings. Each input has independent `feePercent` and `contractFeePercent` shares between 0 and 100, with up to six decimal places. Each column must add up to 100. A contract-fee share defaults to that input's base-fee share.

```typescript
import { createCoinTXN, KALVORA_NATIVE_TOKEN, submitTransaction } from 'kalvora.js';

const transactionContext = client.grpcConfig.transactionContext; // resolved from the authenticated indexer for this operation
const coin = await createCoinTXN(
  [
    { signer: owner, amount: '3', feePercent: '0', contractFeePercent: '100' },
    { signer: sponsor, amount: '0', feePercent: '100', contractFeePercent: '0' }
  ],
  [{ to: recipientAddress, amount: '3' }], KALVORA_NATIVE_TOKEN, {}, '',
  { endpoint: apiEndpoint, transactionContext },
  { safeSend: true }
);
const hash = await submitTransaction(coin, { endpoint: txnEndpoint, transactionContext });
```

Opt into `safeSend` when every output must already have a signing-wallet registration in the finalized parent. Ordinary transfers may fund a wallet before registration. A new asset balance row can incur a separate fee.

## Allowance debits

Place one signing spender first, followed by one or more inputs with `allowanceAddress`, an amount, fee shares and an optional source nonce. The spender signs the common transaction with its own authorization nonce. The source addresses and their nonces use the separate allowance arrays, indexed in transfer order.

## Fee caps and offline building

Automatic quotes price each authorization (using `BaseFeeRequest.inputSigners` for multi-input / `0x05` Coin transactions) and serialize a copy containing the selected proofs, all `multisigSignatures`, a 32-byte hash, and the decimal cap. Set `proofLayout.coin` to one algorithm or an array of `MultisigProofEntry` items per authorization when quoting `0x05` multisig inputs. A single-key algorithm can be resolved from the registry. Use the active `nonNativeMultiplier` for a non-native fee instrument. The legacy schedule default is 10.

An explicit `baseFeeParts` or `contractFeeParts` sets the corresponding cap in smallest units. Supply each next nonce and a preloaded `tokenInfoMap` in the final build options for offline construction. Base fee quotes include distinct first-time asset balance rows. `needsInitialization` can override the balance lookup if the caller knows the destination state.

For settlement, match the returned hash to a receipt with a present successful status in a trusted finalized block. Keep the original signed bytes when retrying submission.

## Shared wallet payments

Use `quoteMultisigTransfer(wallet, recipient, amountParts, config)` with the `0x05` multisig wallet descriptor (`address`, `policy`, optional `salt` and `walletHash`) and the current validator RPC origin supplied by the authenticated indexer. Derive the wire chain ID from the network name and the indexer's finalized block-zero hash and pass it in `config.transactionContext`. The quote checks the registered `multisigPolicy` via `GetSigningWallet`, active non-retired member keys, next multisig nonce, native balance, and eligible PQC signature sizes. The payment has one native KALV input and one recipient, and the multisig wallet pays the full fee. Amounts and fee caps are positive integer strings in smallest units.

Persist the intent (`MultisigTimeTerms`), `policy`, and optional `salt`/`walletHash`. Rebuild the unsigned protobuf on each device with `prepareMultisigTransfer(wallet, terms)`. Its `signingBytes` can be compared byte-for-byte with the proposed bytes. Review the source, current nonce, recipient, amount, and fee with the user before calling `signMultisigTransfer(wallet, terms, signer)`. Collect detached member signatures and validate each with `verifyMultisigTransferSignature`. Once `evaluateMultisigPolicy` confirms a satisfied combination, `assembleMultisigTransfer` sorts `multisigSignatures` ascending by raw `walletAddress` and returns the signed `CoinTXN` with the transaction hash in `base.hash`.

Verify archived proposals and signatures using the chain ID in their original signed or unsigned bytes. Before approving or submitting, require that ID to match the current indexer-derived chain ID. Recheck the ledger nonce, balance, and fee quote, then call `assertMultisigTransferCurrent(terms)`. The default window is ten minutes. When collecting `>= 2` valid member signers that satisfy a combination with total required signatures `>= 2` (`M6b`), `base.expiresAt` can set a longer signed deadline before the first proof. [Multisig signing drafts](../../docs/guides/v47-multisig-expiry.md) Any change to the signed terms requires fresh approvals. Retain the exact assembled transaction for retries. Submission acknowledges queuing; a committed result requires the exact hash and a present successful receipt in a trusted finalized block.
