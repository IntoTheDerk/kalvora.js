# Transaction signing

Ordinary user transactions bind their concrete protobuf type, the `KAL_USER_TXN_V1` domain and a trusted 32-byte chain ID before fee sizing. Derive the ID with `deriveChainId(networkName, finalGenesisHash)`. Wallet applications can resolve the current hash from their authenticated indexer and supply the transaction context for each signing operation.

## Owner and multisig proofs

Use `signAndFinalize(txn, signer)` with a `0x04` personal signer (`KalvoraSigner`) or a `0x05` multisig signer (`MultisigSigner`). The signing copy clears `base.hash`, `base.signature`, `base.publicKey.multisigSignatures`, and `base.feePayer`. A `0x04` wallet places its PQC signature in `base.signature` with `base.signatureAlgorithm` set (`1..9`). Every `0x05` member signs the exact same bytes, with proofs placed strictly ascending by raw `walletAddress` into `base.publicKey.multisigSignatures` (`base.signature` absent and `base.signatureAlgorithm = 0`). The multisig wallet owns its own nonce.

For Coin, build the authorization inputs and nonces, then pass the signers in order to `signCoinTXN(txn, signers)`. All inputs sign the same bytes with all `auth.signature[]` and `auth.publicKey[i].multisigSignatures[]` cleared while preserving `auth.signatureAlgorithm[]`. Each `0x05` multisig input leaves `auth.signature[i]` empty (`auth.signatureAlgorithm[i] = 0`) and stores sorted proofs in `auth.publicKey[i].multisigSignatures[]`. A Coin sponsor contributes a signed zero-amount input and its own fee shares.

## Sponsorship and offline signing

For a supported non-Coin type, include the sponsor in fee sizing, collect the owner proof, then call `countersignTransaction(txn, sponsor, sponsorNonce)`. The countersignature covers the owner's approval and the sponsor's address and nonce. `finalizeTransactionHash` clears only the hash and commits all attached proofs with SHA3-256. Changing the cap, nonce, timestamp or another signed field requires fresh proofs.

For detached signing, `getTransactionSigningBytes` and `getSponsorSigningBytes` return the corresponding canonical protobuf bytes. Confirm the chain and intent independently on the signing device. Route validator assignments through the [two-role registration helpers](../validator-ops/README.md).

For multi-day approvals, persist a prepared signing draft (`createSigningDraft`) with its optional signed deadline (`expiresAt` requires `>= 2` valid signers and a satisfied `>= 2`-signer combination). Import the same bytes (`importSigningDraft`) to verify and attach each member proof. [Multisig deadlines and resumable signing](../../docs/guides/v47-multisig-expiry.md)

The historical Ed helpers `signWithKey` and `signCoinTXNWithKeys` remain available for archived formats. Fresh-genesis transactions use registered signer paths.
