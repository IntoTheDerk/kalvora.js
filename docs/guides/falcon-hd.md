# Falcon HD v1

Falcon HD v1 lets one recovery phrase restore multiple Kalvora Falcon accounts offline. To recover a particular address, use the original phrase and optional passphrase, network name, Falcon variant, account index and wallet hash. The defaults are padded Falcon-512, account `0` and `BLAKE3_256`. The network name is required.

## Create and restore an account

For a new wallet, generate a 24-word English BIP-39 phrase in the wallet’s private environment. Keep the phrase and any passphrase in protected recovery storage. Keep a separate account record with the scheme version, derivation settings and expected public address. Both methods below are available from the offline `kalvora.js/wallet` entry point.

```ts
import { FalconKey, FALCON_HD_V1, FALCON_VARIANT, WALLET_HASH, generateMnemonicPhrase } from 'kalvora.js/wallet';

const phrase = generateMnemonicPhrase(24);
const account = {
  networkName: 'kal_proto' as const,
  variant: FALCON_VARIANT.FALCON_512,
  accountIndex: 0,
  walletHash: WALLET_HASH.BLAKE3_256
};
const key = FalconKey.fromMnemonic(phrase, account);
const accountRecord = { scheme: FALCON_HD_V1, ...account, expectedAddress: key.walletAddress };
```

On recovery, load the record and enter the original phrase. A BIP-39 passphrase defaults to the empty string. Each other passphrase produces a different seed, even when the mnemonic checksum is valid. Compare the derived address with the saved address before using the key.

```ts
const restored = FalconKey.fromMnemonic(recoveredPhrase, {
  networkName: accountRecord.networkName,
  variant: accountRecord.variant,
  accountIndex: accountRecord.accountIndex,
  walletHash: accountRecord.walletHash,
  passphrase: recoveredPassphrase
});
if (restored.walletAddress !== accountRecord.expectedAddress) {
  throw new Error('Recovery settings do not match the saved Falcon address');
}
```

A wallet that already holds the 64-byte BIP-39 seed can call `FalconKey.fromSeed(seed64, account)` directly. The passphrase has already been incorporated into that seed. To derive another account, choose a new `accountIndex` and record it. The same seed and settings reproduce the same encoded key pair. Falcon signing uses fresh randomness, so verify a restored key by its public key or address. Two valid signatures over the same transaction can differ.

In a browser, the SDK’s BIP-39 mnemonic helpers and `FalconKey.fromMnemonic` use the `bip39` package, which expects a global `Buffer`. Configure a `Buffer` polyfill if your runtime needs one. A host that already derives the BIP-39 seed can supply its 64-byte `Uint8Array` directly to `FalconKey.fromSeed`.

## Byte specification

The labels, seed expansion and Falcon seed-to-key mapping below are part of the v1 recovery contract. An incompatible change needs a new profile identifier and an explicit choice by the recovering wallet.

1. **Mnemonic to seed.** Validate the English BIP-39 words and checksum. Encode the NFKD-normalized phrase as UTF-8. Use it as the PBKDF2 password. The salt is the UTF-8 encoding of `mnemonic` followed immediately by the NFKD-normalized passphrase. PBKDF2-HMAC-SHA512 with 2,048 iterations produces exactly 64 bytes. `fromSeed` starts with those 64 bytes. [BIP-39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki)
2. **Seed to account node.** Use SLIP-0021 HMAC-SHA512 with the four Kalvora labels below. Each operation returns a 64-byte node. Slices use zero-based, half-open offsets. `||` means raw byte concatenation. [SLIP-0021](https://github.com/satoshilabs/slips/blob/master/slip-0021.md)

   ```text
   node = HMAC-SHA512(key = ASCII("Symmetric key seed"), data = seed64)
   labels = [
     ASCII("Kalvora Falcon HD v1"),
     ASCII(networkName),
     ASCII(variantLabel),
     ASCII(minimal_decimal(accountIndex))
   ]
   for label in labels:
       node = HMAC-SHA512(key = node[0:32], data = 0x00 || label)
   ```

   `networkName` is exactly `kal_main` or `kal_proto`. `variantLabel` is exactly `Falcon-512` or `Falcon-1024`, including the capital F and ASCII hyphen. Each child has one leading zero byte before its label. Text labels end at their final character. `accountIndex` is an integer from `0` through `2147483647` (`0x7fffffff`). Use its shortest unsigned ASCII decimal spelling, with zero written as `0`. The label bytes for indices `0`, `1` and `10` are respectively `30`, `31` and `31 30` in hexadecimal. For index `10` the complete child HMAC data is `00 31 30`.

3. **Account node to key pair.** Compute `seed48 = SHAKE256(node[32:64], outputLengthInBytes = 48)`. Feed those exact 48 bytes directly to `falcon512padded.keygen(seed48)` or `falcon1024padded.keygen(seed48)` as selected by the variant. Falcon HD v1 uses the deterministic round-3 Falcon seed-to-key mapping in `@noble/post-quantum` 0.7.1. Ports must reproduce its encoded keys. [FIPS 202](https://csrc.nist.gov/pubs/fips/202/final) · [Noble 0.7.1 Falcon source](https://github.com/paulmillr/noble-post-quantum/blob/a23736036d4d5b34dd3a9e0ee312fd43d00154ac/src/falcon.ts)
4. **Public key to address.** Apply the chosen Kalvora `walletHash` to the complete encoded Falcon public key and Base58-encode the resulting address bytes, retaining leading zeros. The hash selection affects only the address. Selecting another network name, variant or index changes the key pair. Genesis is outside the derivation. Supply the deployment’s current trusted chain ID separately when building or signing a transaction.

The first public test vector uses the English BIP-39 phrase made from eleven copies of `abandon` followed by `about`, an empty passphrase, `kal_proto`, Falcon-512 and index `0`. Its BLAKE3-256 address is `DH8kvi14kbJZshECsJYhTcoTmsCYHkXbjNokTSfJ93UT`. For cross-language tests, compare the 48-byte seed, SHA-256 of the encoded public key and Base58 address at each applicable vector. The mnemonic and seeds in these vectors are public test data. [Falcon HD v1 JSON vectors](../../src/wallet-creation/tests/fixtures/falcon-hd-v1.json)

An independent native check using liboqs 0.16.0 reproduced the public keys for all four vectors. For that check, the harness supplied each vector’s `seed48` as the single 48-byte entropy request made by Falcon key generation.

## Account discovery and migration

Derivation is private. There is no xpub for generating further Falcon public keys or addresses. A watch-only wallet can keep the public addresses that the owner has already derived. Save every issued index and address hash choice, including addresses created offline. Multiple hashes on one public key have independent registrations, balances and nonces.

Restore the recorded indices first. If the record is incomplete, choose a bounded range to scan on each relevant network and variant, then check each selected address hash for registration and activity on that deployment. An empty or unregistered account can precede a funded account at a higher index. Reaching a gap limit ends that scan and leaves higher indices undiscovered. An RPC error leaves the lookup unresolved. A saved expected address also lets the wallet confirm recovery when the account has never appeared on-chain.

Existing keys created by `FalconKey.generate` or `FalconWallet.generate` came from independent randomness. Restore them with their original version 2 or version 1 secret-key backup using `FalconKey.restore(backup)`. A derived account’s `exportBackup()` also restores that individual key. Keep the original mnemonic or seed and settings to recover sibling accounts.

To move funds to an HD account, create and back up a new phrase, verify the recovered address, register that address on the intended deployment, and use the old wallet to authorize the transfer. An existing shared policy retains its original member addresses, so keep its member backups while it controls assets. Historical Ed25519 and Ed448 wallets have their own derivation rules. [Wallet registration](./getting-started.md) · [Historical Ed key derivation](./hd-derivation.md)
