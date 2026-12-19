<p align="center">
  <strong>kalvora.js</strong>
</p>

<p align="center">
  The TypeScript SDK for the Kalvora network
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/kalvora.js"><img src="https://img.shields.io/npm/v/kalvora.js?style=flat-square&color=0a0a0a" alt="npm version"></a>
  <img src="https://img.shields.io/badge/status-alpha-red?style=flat-square" alt="status: alpha">
  <a href="https://github.com/intothederk/kalvora.js/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-0a0a0a?style=flat-square" alt="Apache-2.0 license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2020.19-0a0a0a?style=flat-square" alt="Node.js 20.19 or later">
  <img src="https://img.shields.io/badge/types-TypeScript-0a0a0a?style=flat-square" alt="TypeScript types included">
</p>

`kalvora.js` is a client SDK for the Kalvora network. It creates and restores
wallets, builds, signs and submits every protocol transaction type, and reads
chain state through typed gRPC-Web clients. Keys stay where you put them: sign in-process, or hand the
unsigned bytes to a browser wallet, a WalletConnect session, a hardware device
or any signer you write.

> **Alpha.** The version is `0.0.x`, and any release may change any API. Pin an
> exact release or reviewed commit, test on protonet
> before anything touches real funds, and please
> [report issues](https://github.com/IntoTheDerk/kalvora.js/issues).

## Contents

- [Features](#features)
- [Install](#install)
- [Quick start](#quick-start)
- [Wallets and keys](#wallets-and-keys)
- [Querying the network](#querying-the-network)
- [Building, signing and submitting transactions](#building-signing-and-submitting-transactions)
- [Wallet adapters and external signers](#wallet-adapters-and-external-signers)
- [Network facts](#network-facts)
- [Documentation](#documentation)
- [Entry points](#entry-points)
- [Stability](#stability)
- [Development](#development)
- [Security notes](#security-notes)
- [License](#license)

## Features

| | |
|---|---|
| **Wallets** | Multi-PQC (`0x04`) and tiered multisig (`0x05 KAL_MULTISIG_V2`) wallets across FN-DSA, ML-DSA, and SLH-DSA algorithms, independent address hash selection, and restorable key backups. Available on its own as `kalvora.js/wallet`, with no network code. |
| **Transactions** | Typed `build → sign → send` for every protocol transaction type: coin transfers, minting, contracts, items (NFT/SBT), governance proposals and votes, allowances, delegated voting, compliance, revoke, expense ratios, smart contracts and validator operations. |
| **Queries** | `KalvoraQueryClient` for every client-facing read RPC (balances, nonces, contracts, fees, supply, blocks, proposals, smart-contract events), plus validator and guardian clients. Amounts are `bigint`s; failures are structured `KalvoraRpcError`s. |
| **Workflows** | `KalvoraClient.submitAndWait`, offline and deterministic building, external signers, wallet adapters (injected provider, deep links, WalletConnect v2). |
| **Use cases** | Staking, validator bootstrapping, DEX pools and swaps, the Kalvora ↔ Solana bridge, and an indexer-backed smart swap. |
| **Runtime** | ConnectRPC gRPC-Web over `fetch`, HTTPS by default. ESM and CommonJS builds with bundled type declarations. |

## Install

```bash
npm install --save-exact kalvora.js@0.0.2-alpha.2
```

Use Node.js 20.19 or later for the SDK toolchain. Falcon signing requires a
cryptographically secure random source in the target runtime. The full ESM
root eagerly loads the Solana bridge. Its bridge dependencies are optional peers
and are **not installed automatically**. Use `kalvora.js/native` for native
queries and governance operations, or `kalvora.js/wallet` for keys only. Neither
entry requires the Solana packages.

Optional peers still impose package-wide version constraints when present. This
also applies to consumers importing only `/native` or `/wallet`: existing
`@solana/web3.js` must satisfy `^1.98.4`, and existing `@solana/spl-token` must
satisfy `^0.4.14`. Incompatible pinned versions can cause npm `ERESOLVE` before
any SDK code runs. This installation constraint is intentional on the alpha
development line; consumers without Solana packages need not add them.

Before using the full root ESM API or the bridge examples, install the peers:

```bash
npm install --save-exact kalvora.js@0.0.2-alpha.2 "@solana/web3.js@^1.98.4" "@solana/spl-token@^0.4.14"
```

Existing root ESM consumers upgrading from automatic optional dependencies must
add these two dependencies explicitly. The CommonJS bundle still contains bridge
code; use the narrow ESM entries to avoid loading it.

## Quick start

Generate a Multi-PQC key offline and protect its backup. For registration, obtain the current finalized block zero from your authenticated indexer and build the transaction with that context.

```typescript
import { PqcKey, KEY_ALGORITHM, KalvoraClient, deriveChainId, buildWalletRegistration, signAndFinalize } from 'kalvora.js';

const wallet = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, networkName: 'kal_proto' });
await saveToProtectedStorage(wallet.exportBackup());
console.log(wallet.walletAddress); // Receiving address for prefunding

// Supply your application's authenticated indexer transport.
const block = await readFinalizedBlockZeroFromIndexer();
const transactionContext = { chainId: deriveChainId('kal_proto', block.hash) };
const client = new KalvoraClient({ network: 'protonet', grpc: { endpoint: trustedEndpoint, trustedOperatorAddress, transactionContext } });
const registration = await buildWalletRegistration(wallet.toRegistrationInput(), { grpcConfig: client.grpcConfig });
await signAndFinalize(registration, wallet, transactionContext);
const receipt = await client.submitAndWait(registration, { verifyFinalizedBlock });
if (!receipt.success) throw new Error(receipt.statusName);
```

Supply `verifyFinalizedBlock` from your application's trusted finalized source. If registration finalizes at height H, the wallet can spend at H+1. After an ambiguous submission, reconcile the original hash, committed nonce and signing-wallet record before retrying identical signed bytes. A new signature can change the transaction hash.

See the [migration overview and remaining acceptance checks](./docs/protocol-migration-overview-2026-11-25.md).

## Wallets and keys

### Fresh-genesis wallets

The wallet-only entry point exports `PqcKey` and `PqcWallet` for offline Multi-PQC key generation, salted Merkle wallet derivation, and restoration across all 9 supported PQC `KeyAlgorithm` schemes and all eleven hash choices (`BLAKE3_256` default). A different hash or leaf salt for the same key creates a separate address, balance and nonce.

For mnemonic-based Multi-PQC accounts, `PqcKey.fromMnemonic(phrase)` / `PqcWallet.fromMnemonic(phrase)` restores account 0 and `{ accountIndex: 1 }` restores account 1 using `MULTI_PQC_HD_V1`, deriving the same key, leaf salt, and Merkle address across Kalvora networks. Supply the deployment’s trusted chain context when signing. [Multi-PQC HD account recovery](./docs/guides/multi-pqc-hd.md)

Historical Ed25519 and Ed448 backups use the [older HD derivation scheme](./docs/guides/hd-derivation.md). Generate and register a fresh Falcon address for the new genesis. See [wallet creation and backup](./src/wallet-creation/README.md).

### Native entry: `kalvora.js/native`

`kalvora.js/native` is ESM-only and exports the existing native client,
governance proposal/vote builders, proposal submission, stage-fee arithmetic,
serialization, address and contract validation, RPC errors, enums, and their
types and SDK `VERSION`. For transaction construction, pass the selected network’s current finalized block-zero hash from the authenticated indexer to `pinNetwork` and use `client.grpcConfig` for the builder.
It also exposes `UniversalFeeCalculator` for callers supplying explicit native
fee metadata.

```typescript
import { KalvoraClient, pinNetwork, buildVoteTXN, serializeTransaction } from 'kalvora.js/native';
import type { GRPCConfig, ProposalConstructionContext } from 'kalvora.js/native';
```

An ordinary consumer install supports this entry without Solana packages or
`--omit=optional`. Building the full SDK from source, including its Git `prepare`
step, installs the bridge packages as development dependencies for its build and
tests; they are not propagated to consumers. The root exports and CommonJS
bundle retain their bridge code. This packaging boundary does not remediate
advisories in bridge consumers or remove code from the full CommonJS bundle.

## Querying the network

`KalvoraClient` bundles the query clients behind one endpoint configuration:

```typescript
import { KalvoraClient, isKalvoraRpcError, RpcCode } from 'kalvora.js';

const kalvora = new KalvoraClient();                 // or { grpc: { endpoint: 'https://my-node.example' } }

await kalvora.query.getNextNonce(address);           // bigint
await kalvora.query.getBalance(address, contractId); // { balance, denomination, rate }
await kalvora.query.getContract(contractId);         // { contract, timestamp, validatorPublicKey }
await kalvora.query.getContractSupply(contractId);   // { maxSupply, currentSupply, circulation }
await kalvora.getLatestBlockHeight();                // bigint, cached height hint

try {
  await kalvora.query.getBalance(address, contractId);
} catch (error) {
  if (isKalvoraRpcError(error) && error.code === RpcCode.NotFound) {
    // the wallet never held this token (getBalanceOrZero returns 0n instead)
  }
}
```

Standalone clients are available too: `createQueryClient`,
`createValidatorQueryClient` and `createGuardianQueryClient`. Block and result
decoders (`summarizeBlock`, `listBlockTransactions`, `findTransactionResult`)
turn raw blocks into plain values. See the
[querying guide](./docs/guides/querying.md).

## Building, signing and submitting transactions

Every transaction type has three functions:

| Step | Function | Does |
|---|---|---|
| build | `build<Txn>(…)` | Validates input, resolves nonce and fees, returns the **unsigned** protobuf message |
| create | `create<Txn>(…)` | `build` plus signing with a private key |
| send | `send<Txn>(txn, grpcConfig)` | Submits a **signed** message and returns the hex hash |

Keep the key out of the builder by signing separately. Single-signer
transactions use `signAndFinalize`; multi-input coin transfers use
`signCoinTXN`:

```typescript
import { buildMintTXN, buildCoinTXN, signAndFinalize, signCoinTXN } from 'kalvora.js';

const signer = wallet; // Registered Falcon wallet from the quick start

// Mint: amounts in smallest units; nonce + feeAmountParts make it fully offline
const mint = await buildMintTXN(
  { contractId, amount: 5_000_000_000n, recipientAddress, publicKey: signer.walletAddress },
  { grpcConfig: client.grpcConfig }
);
await client.submit(await signAndFinalize(mint, signer));

// Coin transfer: whole-token amounts
const transfer = await buildCoinTXN(
  [{ publicKey: signer.walletAddress, amount: '2' }],
  [{ to: recipientAddress, amount: '2' }],
  KALVORA_NATIVE_TOKEN,
  { baseFeeId: KALVORA_NATIVE_TOKEN },
  '',
  client.grpcConfig
);
await client.submitAndWait(await signCoinTXN(transfer, [signer]));
```

`CoinTXN` amounts are whole tokens (`'1.5'`) that the SDK converts with the
token's denomination; the other builders take smallest units and never need a
denomination lookup (convert with `toSmallestUnits`). The
[transactions guide](./docs/guides/transactions.md) lists every type, the
permission its signer needs, and the shared options.

## Wallet adapters and external signers

An injected provider or deep link identifies the selected account by its registered address and Falcon public key. Pass the trusted wire chain ID when creating the adapter. Build transactions with the selected address and pass the adapter's signer to `signAndFinalize` or `signCoinTXN`.

For a wallet on another device, `WalletConnectSigner` signs through a
WalletConnect v2 session negotiated with `KALVORA_WC_REQUIRED_NAMESPACES`. The
strings shared with wallet apps are exported as constants
(`KALVORA_PROVIDER_METHODS`, `KALVORA_DEEP_LINK_PARAMS`,
`KALVORA_WC_NAMESPACE`, …), so you never hard-code them. See the
[wallet adapter guide](./docs/adapter-integration-guide.md).

## Network facts

| | |
|---|---|
| Native token | `KALVORA_NATIVE_TOKEN` = `KALXvxhUMJERCse4e6b2jeXFkcqqpiUByQQckvPZm4szmF3Ao` (KALV, 9 decimals) |
| Default endpoint | `https://kal-proto.visiondynamics.ch` (gRPC-Web over HTTPS, port 443; `KALVORA_PROTONET_ENDPOINT`) |
| Network preset | `KALVORA_NETWORKS.protonet` (the `KalvoraClient` default) |
| Historical Ed HD path | `m/44'/5258'/account'/change'/address'` (SLIP-44 coin type `5258`, every segment hardened). See the [derivation spec](./docs/guides/hd-derivation.md). |
| Protobuf packages | `kal_txn`, `kal_api`, `kal_validator` (official Kalvora protos); `kal_guardian` (bridge guardian service) |

## Documentation

| Guide | Covers |
|-------|--------|
| [Getting started](./docs/guides/getting-started.md) | Wallets, connecting, sending, external signers, errors |
| [Falcon HD account recovery](./docs/guides/falcon-hd.md) | Default v2 derivation, v1 preview recovery, public test vectors and account discovery |
| [Historical HD derivation](./docs/guides/hd-derivation.md) | Exact key derivation for Ed25519 (SLIP-0010) and Ed448, reference vectors |
| [Transactions](./docs/guides/transactions.md) | Every transaction type, required permissions, shared options |
| [Multisig deadlines](./docs/guides/v47-multisig-expiry.md) | Prepare a shared `0x05` multisig transaction once, collect member proofs across sessions, and reconcile the signed result |
| [Contract IDs](./docs/guides/contract-ids.md) | Checksummed Base58 ids, genesis ids, deriving an id while creating a contract |
| [Querying](./docs/guides/querying.md) | Query clients, blocks, results, events, guardian payloads, raw access |
| [Proposals](./src/proposal/README.md) | Text proposals and proposals that execute a coin transfer |
| [Architecture](./docs/guides/architecture.md) | Layers, transport, signing, protocol sync, tests |
| [Wallet adapters](./docs/adapter-integration-guide.md) | Injected wallets, deep links, WalletConnect, protocol constants |
| [CHANGELOG](./CHANGELOG.md) | Every release, with breaking changes marked |

Every module also has a `README.md` next to its source, and every public
function carries TSDoc. Generate the API reference with `npm run docs`
(output in `docs/api/`).

## Entry points

| Import | Contents | Formats |
|---|---|---|
| `kalvora.js` | The full SDK: client, queries, wallets, signing, every transaction builder, adapters, use cases, raw protobuf bindings (`proto`) | ESM, CommonJS, React Native, types |
| `kalvora.js/wallet` | Offline Falcon HD and random keys, address selection, signing, backup and restore, plus historical Ed derivation tools | ESM, types |
| `kalvora.js/native` | Native client and governance operations, encoding, validation and fee calculation; no optional Solana bridge import | ESM, types |

Every public API is exported from one of these entry points; deep imports
into `dist/` are not supported.

## Stability

| Area | Status |
|------|--------|
| Wallets and signing | Fresh-genesis Falcon addresses and registration proofs are tested against the validator vectors. Historical Ed derivation has separate test vectors. |
| Transaction builders (`build*` / `create*` / `send*`) | Alpha: shapes may still change in any release |
| Query clients (`KalvoraQueryClient`, validator, guardian) | Alpha. Fresh-genesis registry, receipt and governance reads have in-memory RPC coverage. Live rehearsal is pending. |
| Wallet adapters | Alpha: protocol constants are fixed; the adapter API may change |
| Use cases (`staking`, `bootstrapping`, `dex`, bridge, `smartSwap`) | Experimental: depend on contract deployments that may differ per network |
| Wire protocol (`proto`) | Mirrors the official protobuf definitions; changes when the protocol does |

Breaking changes are listed in the [CHANGELOG](./CHANGELOG.md).

## Development

```bash
npm install
npm run proto:install      # protobuf toolchain (buf, protoc-gen-es)
npm run build:proto        # generate proto/generated from proto/*.proto
npm run validate           # type-check + lint + tests
npm run build              # dist/ (ESM, CJS bundle, types) + bundle validation
```

| Script | Purpose |
|--------|---------|
| `npm run type-check` / `lint` / `lint:fix` | TypeScript and ESLint |
| `npm test` / `test:watch` / `test:coverage` | Offline unit tests (vitest) |
| `npm run test:live` | Read-only checks against a node; set `KALVORA_LIVE_ENDPOINT` |
| `npm run docs` | TypeDoc API reference in `docs/api/` |
| `npm run proto:check` | Maintainers: fail if `proto/` differs from the official protos (`--source <dir>` or `KALVORA_PROTO_SOURCE`) |
| `npm run proto:sync` | Maintainers: copy the official protos verbatim (then `build:proto`) |

Generated protobuf output and build output are git-ignored. Unit tests never
touch the network: builders run with an explicit `nonce` and `feeAmountParts`,
and RPC code runs against ConnectRPC's in-memory transport.

## Security notes

- **Never put keys in URLs or logs.** Private keys, mnemonics and seeds do not
  belong in query strings, analytics, error reports or console output. The
  SDK's logger redacts known secret fields, but it cannot protect values you
  log yourself.
- **Protect backups.** A Falcon backup contains the unencrypted secret key. Store it in the wallet's protected key store and clear any caller-owned raw key or seed buffers after use.
- **HTTPS only.** The transport uses HTTPS on port 443 and never silently
  downgrades to HTTP. `fallbackToHttp` works only for loopback and private
  development hosts, and endpoint URLs with embedded credentials are rejected.
- **Prefer external signers.** In dApps, let the user's wallet sign through
  `KalvoraWalletAdapter` or WalletConnect so private keys never enter your
  page. Deep-link callbacks are accepted only for a live request this page
  started, and a returned address must match the wallet's public key.
- **Test on protonet first**, and pin an exact SDK version in production.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for attribution.
