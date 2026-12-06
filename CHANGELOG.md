# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). While the version is `0.0.x`, any
release may change APIs; pin an exact version.

## [Unreleased]

## [0.0.2-alpha.2] — 2026-12-05

### Changed

- Falcon-1024 (NIST Security Level 5) is the only enabled Falcon variant.
  Wallet creation, restoration, multisig members, signing and validator
  operations reject Falcon-512 keys and signatures. Ed25519 and Ed448 wallets
  are unchanged.

### Added

- dApps can work with shared (multisig policy) wallets. A wallet may return a
  `{ kind: 'shared', address }` account (deep link: `zera_account_kind=shared`)
  and answer `zera_signTransaction` with `{ status: 'proposed' | 'submitted',
  proposalId, transactionHash?, walletAddress }` (deep link: `zera_status`,
  `zera_proposal_id`, `zera_tx_hash`). New: `KalvoraWalletAdapter.accountKind`,
  `requestTransaction`, `consumePendingTransactionResult` and the
  `transactionResult` event, `WalletConnectSharedWallet`,
  `SharedWalletApprovalRequiredError`, `KALVORA_ACCOUNT_KINDS` and
  `KALVORA_TRANSACTION_RESULT_STATUS`, and four `KALVORA_DEEP_LINK_PARAMS`
  entries. Existing wire values and key-account behaviour are unchanged; the
  signing paths throw `SharedWalletApprovalRequiredError` if a shared wallet
  answers them. [Wallet adapter guide](docs/adapter-integration-guide.md#shared-multisig-policy-wallets)

## [0.0.2-alpha.1] — 2026-12-03

### Added

- Create and recover numbered Falcon accounts from one BIP-39 phrase with
  `FalconKey.fromMnemonic` or from its 64-byte seed with `FalconKey.fromSeed`.
  The default v2 profile derives each variant and account index once across
  Kalvora networks. Recover an account from the network-bound v1 Git preview
  by passing `scheme: FALCON_HD_V1` and its original `networkName`.
  [Recovery specifications and public vectors](docs/guides/falcon-hd.md)

## [0.0.2-alpha.0] — prerelease

### Added

- Import `kalvora.js/native` for native Kalvora queries, governance builders
  and wallet operations through ESM without installing the Solana bridge.
  The native and root entry points export the same SDK `VERSION`.
- Pinned Git installs generate the protobuf bindings and build the SDK during
  `prepare`. The npm tarball contains the compiled entry points.

### Changed

- **Breaking installation change for root ESM consumers.** Install
  `@solana/web3.js@^1.98.4` and `@solana/spl-token@^0.4.14` alongside
  `kalvora.js`. Both packages are optional peers. Native and wallet ESM
  consumers can omit them. If either peer is already installed, its version
  must satisfy the declared range.
- Text proposals preserve leading and trailing whitespace in the Markdown
  body through signing and serialization.

## [0.0.1-alpha.4] — npm prerelease

This npm package includes the SDK changes since npm `0.0.1-alpha.3`. Earlier
GitHub prereleases used version numbers `alpha.4` through `alpha.9`. The
[original GitHub alpha.4 archive](https://github.com/IntoTheDerk/kalvora.js/releases/tag/v0.0.1-alpha.4)
contains the first shared-wallet implementation. After publication, install
this build with `npm install --save-exact kalvora.js@0.0.1-alpha.4`.

### Added

- Create, import and register shared Falcon wallets with M-of-N thresholds, signer classes and alternative signing rules. Members can approve the same registration on independent devices. [Shared wallet creation](./src/wallet-creation/README.md#shared-wallets)
- Quote and send native KAL from a registered shared wallet. Each member reviews the same payment and signs in its permanent policy slot. [Shared wallet payments](./src/coin-txn/README.md#shared-wallet-payments)
- Generate and restore chain-independent keys offline with `FalconKey`. Version 1 wallet backups and version 2 key backups restore the same key. Supply the selected network’s trusted transaction context when signing. [Wallet creation](./src/wallet-creation/README.md)
- Set an optional signed deadline on eligible multisig transactions for validator versions `200044` and `200045`. Save a prepared transaction, resume it on another device and verify detached Falcon proofs. Supported transactions can add a sponsor after owner approval. Omitting the deadline preserves the existing signing bytes and ten-minute window. [V47 dev-client guide](docs/guides/v47-multisig-expiry.md)
- Build and sign a proposal containing a Coin payment with both governance and wallet inputs. Submission checks the proposal and child deadlines at nanosecond precision. First inclusion at the deadline is valid. [Governance and eligibility](docs/guides/v47-multisig-expiry.md#which-transactions-qualify)

### Fixed

- Shared transfer fee quotes use the caller’s current transaction context and check the registered policy, identities, nonce, fees and balance.
- Coin quotes calculate recipient initialization fees for the transferred instrument. A transfer to an existing balance row, including a zero balance, incurs only the ordinary fee.

## [0.0.1-alpha.3] — prerelease

### Changed

- Migrate fresh-genesis wallets to registered Falcon addresses. Derive the wire chain ID from the network name and final genesis hash. The SDK supports registrations, single-key and policy spends, sponsorship and two-role validator assignments.
- Add registry and governance queries, signed response verification, V2 wallet-created contract IDs, typed grants and safe sends. See the [implementation overview and acceptance status](./docs/protocol-migration-overview-2026-11-25.md).
- Correct Coin amount and fee conversion for nondecimal denominations and large values. Verify the default-zero vanity nonce on wallet-created contracts, validate recipient and nested proof shapes, and preserve the order of governance results when v35 closes multiple steps in one block. Unary RPCs honor configured deadlines during submission and receipt recovery.

- **Breaking:** remove Quash APIs and retired restricted-key delay/quash and
  contract quash-threshold fields. Legacy signed transactions must be rebuilt
  and signed again.
- **Breaking:** smart-contract execute/instantiate allowances use a finite
  uint256 `allowedAmount` or the exact string `"unlimited"`. Omitted lists
  and unlisted tokens have zero caller-wallet spending budget.
- Processing-result decoders require explicit `TXNStatusFees.status` presence;
  transaction polling ignores hash-only rows. Receipt polling does not verify
  block finality evidence.

### Added

- Canonical offline/multisig signing and hashing helpers, sponsor signing
  bytes, and explicit transaction-context overrides. See
  [transaction signing](./src/sign/README.md).
- Optional BLS attestation key input for validator registration, with key/proof
  byte-length validation.

## [0.0.1-alpha.2] — 2026-10-01

Checksummed contract IDs, executable governance proposals, and the re-issued
`kal_guardian` proto.

### Changed

- **Breaking:** `guardian.proto` is updated to the re-issued bridge guardian
  proto. Its package is now `kal_guardian`, so `GuardianService.typeName` and
  `KalvoraRpcError.service` for guardian calls are
  `kal_guardian.GuardianService`; callers passing their own `transport` send
  `/kal_guardian.GuardianService/*` (the default transport still sends the
  Envoy alias `/guardian/*`). The generated Kalvora-side names drop the former
  network name: messages `KalPayload`, `KalContractPayload`, `KalMintPayload`,
  `KalReleasePayload`, `KalRefundPayload`; fields `kalContractId`,
  `kalWalletAddress`, `kalKey`, `kalPayloads`, `kalPayload`. `NETWORK_TYPE`
  gains `KALVORA` (`0`), `ETHEREUM` (`2`) and `ZERA` (`3`).
  `NETWORK_TYPE_KALVORA` is unchanged (`0`); `GUARDIAN_KALVORA_PAYLOAD_CASE`
  is now `'kalPayload'`. The `KalvoraGuardian*Payload` aliases keep working.

### Added

- Contract-id helpers: `deriveGenesisContractId`, `deriveOrdinaryContractId`,
  `deriveContractDataHash`, `encodeContractId`, `isCanonicalContractId`,
  `decodeContractId`, `GENESIS_CONTRACT_IDS`, and `GENESIS_CONTRACT_NONCES`.
  `buildContractTXN` derives the id from `vanityNonce`. See
  [Contract IDs](./docs/guides/contract-ids.md).
- `buildGovernanceProposalTXN` (`buildGovernanceProposal`) for proposals that
  carry transactions, plus `applyProposalStageFee` and
  `FORBIDDEN_OPTION_WORDS`. Usage, including a coin transfer attachment, is
  in [src/proposal/README.md](./src/proposal/README.md).
- Query helpers: `getContractItem`, `acceptSmartContractEvent`,
  `verifySmartContractEventSignature`, `nextSmartContractEventSearchStart`.
  `getContractSupply` also returns `circulation`.
- `itemFeeParts` and `parseUint256`. Builder aliases `buildCoinTransfer`,
  `buildInstrumentContract`, `buildItemMint`, `buildNftTransfer`,
  `buildSbtBurn`, `buildRevoke`, and signed `buildMint`.
- The 2026-09-30 SDK audit is recorded in
  [docs/audit-2026-09-30.md](./docs/audit-2026-09-30.md).

## [0.0.1-alpha.1] — 2026-09-29

Documentation cleanup, a rewritten README, and a few SDK-only renames. Key
derivation and every derived address are byte-identical to 0.0.1-alpha.0.

Earlier builds (`0.1.0` and `0.0.1-alpha.0`) are withdrawn from npm and
replaced by this release.

### Changed

- **Breaking:** the Solana bridge lock options (`LockSplOptions`,
  `LockSolOptions`, `LockToken2022Options` and the token-type routed lock)
  take `kalvoraAddress`, and `BurnWrappedOptions` takes `kalvoraRecipient`.
  The value is Borsh-encoded positionally, so the instruction bytes are
  unchanged (pinned by golden tests).
- **Breaking:** `releaseKalvora`, `mintSol`, `createSol` and their `*AndSend`
  variants name their first parameter `toKalvoraAddress` (positional; only the
  name and the "is required" error message change).
- **Breaking:** the root type export for the Kalvora-bound guardian payload is
  `KalvoraGuardianPayload`, and `guardianBridge` exports
  `KalvoraGuardianPayload`, `KalvoraGuardianContractPayload`,
  `KalvoraGuardianMintPayload`, `KalvoraGuardianReleasePayload` and
  `KalvoraGuardianRefundPayload` in place of the generated message names. The
  generated bindings are still available under `proto.guardian`.
- **Breaking:** the Kalvora-side bridge namespace inside the bridge use-case
  module is `kalvora`.
- The README quick start now creates a standard Kalvora address (base58 of the
  raw public key, no `hashTypes`) instead of a legacy hashed address.
- Documentation: the README is rewritten; guides, module READMEs, TSDoc and
  examples describe wire values through named constants; the migration guide
  for the SDK this project was derived from is removed.

### Added

- Wallet protocol constants, exported from the package root and pinned by
  tests: `KALVORA_INJECTED_PROVIDER_KEY`, `KALVORA_PROVIDER_FLAG`,
  `KALVORA_PROVIDER_METHODS`, `KALVORA_DEEP_LINK_SCHEME`,
  `KALVORA_DEFAULT_DEEP_LINK` and `KALVORA_DEEP_LINK_PARAMS`. The adapter and
  signers use them; their values are unchanged.
- `LEGACY_TXN_TYPE_PREFIX`, the pre-rename transaction package prefix that
  serialized envelopes may still carry.
- Guardian protocol names: `NETWORK_TYPE_KALVORA` (equal to the guardian
  enum's Kalvora value, `0`) and `GUARDIAN_KALVORA_PAYLOAD_CASE`.
- `BRIDGE_FUNCTIONS`: the bridge proxy contract's function names, used by the
  Kalvora-side bridge builders.

## [0.0.1-alpha.0] — withdrawn (alpha pre-release)

Renumbered kalvora.js as an **alpha**, made Ed25519 HD derivation standard
SLIP-0010, and switched the SDK to the official Kalvora protos (`txn.proto`,
`validator.proto`, `kal_api.proto`).

The version went *down* from 0.1.0 on purpose: 0.1.0 was an earlier
pre-release, published before the key derivation and wire protocol were
settled, and has been withdrawn; everything it added is part of the `0.0.x`
line. The `0.0.x` line carries no compatibility promise between releases.

### Changed

- **Breaking (keys): Ed25519 HD derivation is now standard
  [SLIP-0010](https://github.com/satoshilabs/slips/blob/master/slip-0010.md).**
  It previously used the Ed448-style scheme — master key `"Kalvora seed"` and
  a child step over little-endian `index || key` — which was described as
  SLIP-0010 but was not. It now uses the `"ed25519 seed"`
  master key and `0x00 || key || ser32BE(index)`, so every SLIP-0010 wallet
  derives the same Ed25519 key from the same seed and path. **The same
  mnemonic now gives a different Ed25519 address**: the BIP-39 test
  mnemonic's first address changes from
  `Hb6KH2BhgcjCYnc3JwDU1VNfbLds2yfMDMVwZGUWSunE` to
  `35q7SEc9HVV7Gd9oVKCnZjPMxpLrH9DftTcBUyHahTZP`. No Kalvora wallet had
  shipped on the old scheme, so there is no legacy option.
- **Breaking:** an Ed25519 derivation path with an unhardened segment now
  throws, since SLIP-0010 defines only hardened Ed25519 children. Every path
  the SDK builds itself is already fully hardened.
- **Ed448 derivation is unchanged.** SLIP-0010 does not define Ed448 and no
  other standard does, so Ed448 keeps Kalvora's scheme byte for byte, now
  pinned by reference vectors. See
  [docs/guides/hd-derivation.md](./docs/guides/hd-derivation.md).

- **Breaking:** protobuf packages moved to the official `kal_txn`,
  `kal_api`, `kal_validator` packages. Every generated `$typeName` /
  `typeName` changes accordingly (e.g. `kal_txn.CoinTXN`), as do
  `SerializedTransaction.type`, `SMART_SWAP_TRANSACTION_TYPE`
  (`kal_txn.SmartContractExecuteTXN`) and `KalvoraRpcError.service`. The
  guardian service keeps its own proto package (the guardian proto was not
  re-issued).
- **Breaking (wire):** fully qualified gRPC paths are now
  `/kal_api.APIService/*`, `/kal_txn.TXNService/*`,
  `/kal_validator.ValidatorService/*`. The default transport still sends the
  Envoy aliases `/api/*`, `/txn/*`, `/validator/*`, `/guardian/*`
  (unchanged); only callers passing their own `transport` send the fully
  qualified path. Nodes and their Envoy routes must serve the `kal_*`
  services.
- **Breaking:** the API proto file is now `proto/kal_api.proto` and its
  bindings `proto/generated/kal_api_pb.js` (was `api.proto` / `api_pb.js`);
  `dist/proto/` ships `kal_api.proto` and now also `guardian.proto`.
- Proto sources are committed byte-identical to the official release (CRLF
  line endings, no repo-local options; `proto/.gitattributes` disables
  line-ending conversion). `proto:sync` / `proto:check` accept the official
  flat release or a kalvora-indexer checkout, no longer normalise trailing
  newlines, and treat `guardian.proto` as optional.
- `deserializeTransaction` and `getSchemaForTypeName` accept type names with
  the pre-rename transaction package prefix (message bytes are unchanged by
  the rename); the Smart Swap facade accepts such an envelope for
  `SmartContractExecuteTXN` and reports it as `kal_txn`.
- **Breaking:** native token symbol is `KALV` everywhere. `KALVORA_SYMBOL`
  (and therefore `wallet.symbol` on created wallets) changes from `KAL` to
  `KALV`, matching `KALVORA_NETWORKS.protonet.nativeSymbol`;
  `TransactionFormatter.formatAmount` defaults to `KALV`, and the internal
  `formatAmount` helper labels the native token `KALV` instead of slicing the
  contract ID. The `KAL`+Base58 contract-ID prefix is unchanged.
- **Breaking (default endpoint):** the default gRPC-Web origin is now
  `https://kal-proto.visiondynamics.ch` (Envoy, port 443), replacing
  `kal-protonet.visiondynamics.ch`, in `createClient`, `PROTONET_GRPC_CONFIG`,
  `KALVORA_PROTONET_ENDPOINT`, the `protonet` network preset, examples and
  docs. Callers passing an explicit `host`/`endpoint` are unaffected.

### Added

- `kalvora.js/wallet`: the wallet surface on its own (mnemonics, HD
  derivation, key pairs, address encoding), depending only on
  `@noble/curves`, `@noble/hashes`, `bip39`, and `bs58`, with no network or
  protobuf code. ESM-only; the same exports remain on the main entry.
- `deriveHDPrivateKey(seed, path?, keyType?)`: the 32-byte key at a path and
  nothing else, zeroing every intermediate node. Defaults to Ed25519 at
  `m/44'/5258'/0'/0'/0'`.
- `docs/guides/hd-derivation.md`: the byte-level derivation spec for both key
  types, with reference vectors; the SLIP-0010 Ed25519 test vector 1 and the
  Kalvora vectors are checked in `hd-derivation-vectors.test.ts`.

- `TextGovernanceProposalInput.proposalType` (`ProposalType`, field 11).
  Defaults to `ProposalType.NONE`, which is not encoded, so existing proposals
  are byte-identical; the v1 golden vector is unchanged.
- `ProposalLedgerView.statuses` (`ProposalStatusView[]`) from
  `ProposalLedgerResponse.proposal_statuses`, with the pre-governance phase,
  outcome, window dates, fees, `promotionPending` and the contract's
  `PreGovernance` policy.
- `TransactionResult.proposalIdentifier` (`TXNStatusFees.proposal_identifier`).
- `CheckpointInfo.fileHash`, `publicKey` and `signature` (returned as
  received; not verified by the SDK).
- Exports: `ProposalType`, `PROPOSAL_PHASE`, `PRE_GOVERNANCE_OUTCOME`,
  `ProposalStatusView`, `normalizeTransactionTypeName`.
- New protocol fields are available through the raw bindings (`proto.*`):
  `NFT.parameters/expiry/valid_from`, `Voter.phase`, `Proposal` fields 19–25,
  `ProposalResult.pre_governance`.

### Removed

- **Breaking:** `ValidatorInfoInput.stakedContractIds`. `Validator` field 5
  (`staked_contract_ids`) is reserved because staking is KALV-only; passing the
  option now throws instead of being silently dropped.
- **Breaking:** `StakeMultipliers` message (`proto.validator`).
- **Breaking:** the governance auth message is now `KalGovernanceAuth`;
  `ProcessLedger.cycle_contract_ids` changed from `bytes` to `string`
  (canonical Base58 contract IDs). Neither was used by the typed API.
