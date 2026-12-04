# Falcon HD account recovery

Falcon HD v2 is the default for new mnemonic accounts. One phrase can restore multiple numbered Falcon accounts offline. For a given passphrase, Falcon variant and account index, the same public key works across Kalvora networks. Selecting the same address hash also gives the same address. Each deployment maintains its own registrations, balances and nonces.

## Create two accounts and restore one

Generate an English BIP-39 phrase in the wallet’s private environment and keep it and any passphrase in protected recovery storage. The offline `kalvora.js/wallet` entry point enforces padded Falcon-1024 (`FALCON_VARIANT.FALCON_1024`, account `0`, BLAKE3-256 address hash, empty passphrase) and rejects Falcon-512.

```ts
import { FalconKey, FALCON_HD_V2, FALCON_VARIANT, WALLET_HASH, generateMnemonicPhrase } from 'kalvora.js/wallet';

const phrase = generateMnemonicPhrase(24);
const first = FalconKey.fromMnemonic(phrase);                       // Account 0
const second = FalconKey.fromMnemonic(phrase, { accountIndex: 1 }); // Account 1

const records = [first, second].map((key, accountIndex) => ({
  scheme: FALCON_HD_V2,
  variant: FALCON_VARIANT.FALCON_1024,
  accountIndex,
  walletHash: WALLET_HASH.BLAKE3_256,
  expectedAddress: key.walletAddress
} as const));
```

Save each record with the wallet’s recovery metadata. Enter the original phrase and passphrase when restoring an account. Each distinct normalized passphrase produces a different seed, even when the mnemonic checksum is valid. Compare the address with the saved record before using the key.

```ts
const accountRecord = records[1]; // The saved record for account 1
if (!accountRecord) throw new Error('Missing record for account 1');
const restored = FalconKey.fromMnemonic(recoveredPhrase, {
  scheme: accountRecord.scheme,
  variant: accountRecord.variant,
  accountIndex: accountRecord.accountIndex,
  walletHash: accountRecord.walletHash,
  passphrase: recoveredPassphrase
});
if (restored.walletAddress !== accountRecord.expectedAddress) {
  throw new Error('Recovery settings do not match the saved Falcon address');
}
```

A wallet that already holds the 64-byte BIP-39 seed can call `FalconKey.fromSeed(seed64)` for account 0 or `FalconKey.fromSeed(seed64, { accountIndex: 1 })` for account 1. The passphrase is already incorporated in the seed. In v2, `networkName` is optional key metadata and defaults to `kal_main`. Setting it to `kal_proto` preserves the derived key and address. To sign a transaction, supply the intended deployment’s trusted chain context separately. Falcon signing uses fresh randomness, so two valid signatures over the same transaction can differ.

In a browser, the SDK’s BIP-39 mnemonic helpers and `FalconKey.fromMnemonic` use the `bip39` package, which expects a global `Buffer`. Configure a `Buffer` polyfill if your runtime needs one. A host that already derives the BIP-39 seed can supply its 64-byte `Uint8Array` directly to `FalconKey.fromSeed`.

## Byte specification

The v2 profile fixes the labels, seed expansion and Falcon seed-to-key mapping. Ports can reproduce a wallet by comparing the intermediate account seed and public outputs with the published vectors.

1. **Mnemonic to seed.** Validate the English BIP-39 words and checksum. Encode the NFKD-normalized phrase as UTF-8. Use it as the PBKDF2 password. The salt is the UTF-8 encoding of `mnemonic` followed immediately by the NFKD-normalized passphrase. PBKDF2-HMAC-SHA512 with 2,048 iterations produces exactly 64 bytes. `fromSeed` starts with those 64 bytes. [BIP-39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki)
2. **Seed to account node.** Use SLIP-0021 HMAC-SHA512 with the three labels below. Each operation returns a 64-byte node. Slices use zero-based, half-open offsets. `||` means raw byte concatenation. [SLIP-0021](https://github.com/satoshilabs/slips/blob/master/slip-0021.md)

   ```text
   node = HMAC-SHA512(key = ASCII("Symmetric key seed"), data = seed64)
   labels = [
     ASCII("Kalvora Falcon HD v2"),
     ASCII(variantLabel),
     ASCII(minimal_decimal(accountIndex))
   ]
   for label in labels:
       node = HMAC-SHA512(key = node[0:32], data = 0x00 || label)
   ```

   `variantLabel` is exactly `Falcon-512` or `Falcon-1024`, including the capital F and ASCII hyphen. Each child has one leading zero byte before its label. Text labels end at their final character. `accountIndex` is an integer from `0` through `2147483647` (`0x7fffffff`). Use its shortest unsigned ASCII decimal spelling, with zero written as `0`. The label bytes for indices `0`, `1` and `10` are respectively `30`, `31` and `31 30` in hexadecimal. For index `10` the complete child HMAC data is `00 31 30`.

3. **Account node to key pair.** Compute `seed48 = SHAKE256(node[32:64], outputLengthInBytes = 48)`. Feed those exact 48 bytes directly to `falcon512padded.keygen(seed48)` or `falcon1024padded.keygen(seed48)` as selected by the variant. Both profiles use the deterministic round-3 Falcon seed-to-key mapping in `@noble/post-quantum` 0.7.1. [FIPS 202](https://csrc.nist.gov/pubs/fips/202/final) · [Noble 0.7.1 Falcon source](https://github.com/paulmillr/noble-post-quantum/blob/a23736036d4d5b34dd3a9e0ee312fd43d00154ac/src/falcon.ts)
4. **Public key to address.** Apply the chosen Kalvora `walletHash` to the complete encoded Falcon public key and Base58-encode the resulting address bytes, retaining leading zeros. The hash selection affects the address. Selecting another variant or account index changes the key pair.

The v2 fixtures publish each 48-byte seed, SHA-256 digest of the encoded public key and Base58 address. An independent Python implementation reproduced all four account seeds. Supplying those seeds to native liboqs 0.16.0 reproduced the public keys, which yielded the recorded BLAKE3-256 addresses. The mnemonic and seeds in the fixtures are public test data. [Falcon HD v2 JSON vectors](../../src/wallet-creation/tests/fixtures/falcon-hd-v2.json)

## Recover a wallet from the v1 Git preview

The earlier Git preview derived separate keys for `kal_main` and `kal_proto`. To recover one of those addresses, supply the original network name and select `FALCON_HD_V1` explicitly. Preserve the scheme and original network in its recovery record, along with the variant, account index, wallet hash and expected address. An HD scheme identifies a mnemonic derivation algorithm. A secret-key backup has its own format version.

```ts
import { FalconKey, FALCON_HD_V1 } from 'kalvora.js/wallet';

const legacyKey = FalconKey.fromMnemonic(recoveredPhrase, {
  scheme: FALCON_HD_V1,
  networkName: legacyRecord.networkName,
  variant: legacyRecord.variant,
  accountIndex: legacyRecord.accountIndex,
  walletHash: legacyRecord.walletHash,
  passphrase: recoveredPassphrase
});
if (legacyKey.walletAddress !== legacyRecord.expectedAddress) {
  throw new Error('Recovered v1 address differs from the saved wallet');
}
```

For v1, replace the v2 label list in step 2 with `["Kalvora Falcon HD v1", networkName, variantLabel, minimal_decimal(accountIndex)]`, encoding each label in ASCII. Use exactly `kal_main` or `kal_proto`. All other derivation steps are identical. An independent native check supplied each v1 vector’s 48-byte seed to liboqs 0.16.0 and reproduced all four public keys. [Frozen v1 JSON vectors](../../src/wallet-creation/tests/fixtures/falcon-hd-v1.json) · [Original Git preview guide](https://github.com/IntoTheDerk/kalvora.js/blob/10931ff21281d3e1dbc1f1bbdf4d59b159ec0c06/docs/guides/falcon-hd.md)

## Account discovery and migration

Derivation is private. There is no xpub for generating further Falcon public keys or addresses. A watch-only wallet can keep the public addresses that the owner has already derived. Save every issued index and address hash choice, including addresses created offline. Multiple hashes on one public key have independent registrations, balances and nonces.

Restore the recorded indices first. If the record is incomplete, choose a bounded range of indices for each variant, derive the candidate addresses, and query registration and activity separately on each deployment. For v1, derive each candidate using the original network name. An empty or unregistered account can precede a funded account at a higher index. Reaching a gap limit ends that scan and leaves higher indices undiscovered. An RPC error leaves the lookup unresolved. A saved expected address also lets the wallet confirm recovery when the account has never appeared on-chain.

Existing keys created by `FalconKey.generate` or `FalconWallet.generate` came from independent randomness. Restore them with their original version 2 or version 1 secret-key backup using `FalconKey.restore(backup)`. A derived account’s `exportBackup()` also restores that individual key. Keep the original mnemonic or seed and settings to recover sibling accounts.

To move funds to an HD account, create and back up a new phrase, verify the recovered address, register that address on the intended deployment, and use the old wallet to authorize the transfer. An existing shared policy retains its original member addresses, so keep its member backups while it controls assets. Historical Ed25519 and Ed448 wallets have their own derivation rules. [Wallet registration](./getting-started.md) · [Historical Ed key derivation](./hd-derivation.md)
