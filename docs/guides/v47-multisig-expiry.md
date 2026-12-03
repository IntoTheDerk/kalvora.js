# V47 multisig deadlines and resumable signing

A treasury can prepare a payment, collect signatures over several days and submit the exact transaction each member approved. The signed `BaseTXN.expiresAt` is the last instant at which the transaction can first enter a block. Without it the ordinary ten-minute window and existing wire bytes apply.

## Prepare and resume a shared payment

Use the trusted chain ID for the newly signed genesis and its validator header version. V47 protonet uses `200044`. The validator source also enables the feature for the `200045` comparison build. A previous genesis, an absent version, or an older deployment cannot authorize this option. The existing indexer-resolved chain ID remains usable. If you have a trusted genesis hash instead, `pinNetwork('protonet', 'kal_proto', genesisHash, 200044)` derives the context for that launch.

The example assumes a registered 2-of-2 shared wallet, a recipient, its two signers ordered by permanent policy slot, and the deployment configuration. Store the exported snapshot after each verified proof. On each device, review `draft.transaction()` against the intended chain, recipient, amount, nonce, fee and deadline before approving.

```ts
import {
  createSigningDraft, importSigningDraft, prepareMultisigTransfer,
  quoteMultisigTransfer, submitTransaction, WALLET_HASH
} from 'kalvora.js';

const context = { chainId: trustedWireChainId, validatorVersion: 200044 };
const timestamp = { seconds: BigInt(Math.floor(Date.now() / 1000)), nanos: 123 };
const expiresAt = { seconds: timestamp.seconds + 2n * 86400n, nanos: 123 };
const terms = await quoteMultisigTransfer(sharedWallet, recipient, '7',
  { endpoint: apiEndpoint, transactionContext: context }, { timestamp, expiresAt });
const { transaction, wallet } = prepareMultisigTransfer(sharedWallet, terms);
const draft = createSigningDraft(transaction, {
  context, policies: [{ policy: wallet.policy, walletHash: WALLET_HASH.BLAKE3_256 }]
});
draft.attach(await draft.sign({ inputSlot: 0, memberSlot: 0 }, firstSigner));
const saved = JSON.stringify(draft.export());

// In a later session, obtain the trusted context independently of the file.
const resumed = importSigningDraft(JSON.parse(saved), { context });
resumed.attach(await resumed.sign({ inputSlot: 0, memberSlot: 1 }, secondSigner));
const signed = resumed.finalize();
const hash = await submitTransaction(signed, { endpoint: txnEndpoint, transactionContext: context });
```

The snapshot contains the typed protobuf bytes, policy descriptors and collected public proofs. Import rechecks the chain and signatures. Remote devices can return individual proof objects for `attach`. Changing the payload, deadline, timestamp, fee cap or debit nonces invalidates prior approvals. For supported ordinary transactions with a sponsor, quote its proof in advance and call `finalizeSponsored(sponsor, nonce)` after collecting the owner proofs. A Coin fee sponsor is a separate input.

For a policy with more members than the threshold, `quoteMultisigTransfer` budgets for a sufficient witness set. The shared-transfer assembler selects such a set from the responses. A general signing draft includes every proof you attach. Attach the budgeted set, or quote the larger witness layout before requesting signatures.

## Which transactions qualify

| Transaction | Rule for an explicit deadline |
| --- | --- |
| Policy owner or policy registration | Evaluate the slots that actually signed. At least one pattern must pass and **every satisfied pattern must require at least two members**. Registration uses the proposed descriptor. A 1-of-3 policy with two signatures still fails. |
| Coin | At least one actual input must qualify. Two separate single-key inputs, the identity in the base envelope alone, and a separate fee payer cannot qualify a payment. Proofs go in their authorizer’s permanent slots. Policy inputs retain an empty outer signature entry. |
| Governance proposal with a treasury Coin | Finish and hash the co-signed child first. The governance input has an empty signature entry and the qualifying wallet input supplies its witnesses. Both the proposal and the child must be within their respective windows at first proposal inclusion. Voting and approved execution can finish later. A governance-only child cannot use a multisig deadline. |

The signed creation time and deadline preserve protobuf nanoseconds. Equality at the deadline passes. One nanosecond later fails. The creation time may be at most ten minutes ahead of the reference clock. `assertTransactionTimeBounds` checks canonical signed bounds and the protocol capability, and `assertTransactionTimeWindow` checks a supplied reference time. The receiving validator checks its admission clock and the signed block time at first inclusion. After a lost acknowledgement, reconcile the original hash and committed nonces before retrying identical bytes inside the window.

## Dev-client changes

1. Carry the verified `validatorVersion` and chain ID together. Use `supportsMultisigExpiry(context)` for the deployment and `policyAllowsExpiry(policy, sortedMemberSlots)` for the selected signers. Display creation time and deadline in UTC before the first signature.
2. Use the fee quote and final nonce for the exact payload that will be signed. Pass `expiresAt` through Coin and ordinary builder options. Keep existing millisecond-only records readable. Persist new multi-session work as `SigningDraftSnapshot`, which retains nanoseconds and needs no private keys.
3. On reopen, resolve the currently selected deployment independently, import the snapshot, and show which input/member slots still need proofs. Keep wallet prompt timeouts and proposal construction-context expiry separate from the signed transaction deadline.
4. Before submit, recheck nonce, funds and first-inclusion time. Keep the signed bytes for receipt recovery. A submission acknowledgement is followed by verification of the original hash and a successful receipt in a trusted finalized block.

The previous registered-wallet migration and its deployment checklist remain available in the [dev-client migration guide](../dev-client-migration-alpha.3.md). See also [shared-wallet transfers](../../src/coin-txn/README.md) and [canonical signing](../../src/sign/README.md).

## Try this build in the dev-client

The public npm package first included v47 signing in `0.0.1-alpha.4`. The earlier [GitHub release with the same version](https://github.com/IntoTheDerk/kalvora.js/releases/tag/v0.0.1-alpha.4) contains an older build. The release histories were reconciled for `0.0.2-alpha.0`. To test this checkout locally, build and pack it in the SDK root.

```sh
npm run build
npm pack
```

From a sibling dev-client checkout, install the local archive for a temporary test.

```sh
npm install --no-save --package-lock=false ../kalvora.js/kalvora.js-0.0.2-alpha.1.tgz "@solana/web3.js@^1.98.4" "@solana/spl-token@^0.4.14"
```

After npm publication, install the exact registry version and both Solana peers for the root ESM import used in this guide. Check the version and signing API, then run the client’s checks.

```sh
npm install --save-exact kalvora.js@0.0.2-alpha.1 "@solana/web3.js@^1.98.4" "@solana/spl-token@^0.4.14"
node --input-type=module -e "import { VERSION, importSigningDraft } from 'kalvora.js'; if (VERSION !== '0.0.2-alpha.1' || typeof importSigningDraft !== 'function') throw Error('Unexpected SDK build')"
npm run check
```

## Reproduce the native interoperability check

From the SDK root, generate temporary public fixtures. The exporter reloads the partial registration and Coin in a fresh Node process, compares the canonical signing bytes and attaches the second proof. On Linux, point the SDK-owned CTest at the matching v47 validator source and compiled core. Use a fresh fixture directory for each run.

```sh
npx --no-install tsx scripts/export-multisig-expiry-interop.ts /tmp/kal-sdk-fixture
cmake -S scripts/native-multisig -B /tmp/kal-sdk-native \
  -DKAL_SOURCE_DIR=/path/to/kal-network \
  -DKAL_NODE_BUILD_DIR=/path/to/v47/build \
  -DKAL_SDK_FIXTURE_DIR=/tmp/kal-sdk-fixture
cmake --build /tmp/kal-sdk-native --target sdk-multisig-interop
ctest --test-dir /tmp/kal-sdk-native -R '^sdk-multisig-expiry-interop$' --output-on-failure
```

## Verification and release status

| Check | Result on the v47 update |
| --- | --- |
| SDK validation and build | Type checking and zero-warning lint passed. 1,284 tests and all 16 bundle checks passed. Six opt-in live tests were skipped. |
| Cross-session signing | A fresh Node process loaded the first approval and added the second for both a policy registration and a payment. The signing bytes and nanosecond timestamps survived the round trip. |
| Native block verification | The v47 validator verified both SDK fixtures at the exact deadline and rejected both one nanosecond later. The historical validator version rejected explicit expiry. Rehashing a payment after changing or removing its deadline invalidated its witnesses. |
| Validator regression tests | `falcon-wallet`, `falcon-wallet-settlement`, `multisig-expiry-retention` and `required-version-policy` passed. A separate run settled and replayed the existing JS single-key registration and payment with field 19 omitted. |
| Packaged client | A fresh npm client installed the archive and loaded the public v47 APIs through both CommonJS and ESM. |
| Live rehearsal | Pending on a deployment with a verified v47 genesis and validator version. Register the wallet, collect and resume a payment in the dev-client, then verify the receipt, balance and nonce in a finalized block. |
| Original npm release | The published `kalvora.js@0.0.1-alpha.4` archive contains the v47 signing APIs and transaction deadline field. |
