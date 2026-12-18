# Multi-PQC HD account derivation and recovery (`Kalvora Multi-PQC HD v1`)

`MULTI_PQC_HD_V1` derives deterministic keypairs and 32-byte Merkle leaf salts across all 9 supported PQC signature schemes (`FN_DSA_512` through `SLH_DSA_SHA2_256S`) from a single 64-byte BIP-39 seed. Multiple keys for the same `accountIndex` can be combined into a single Dynamic Salted Merkle Tree (`PqcWallet`) sharing one `walletAddress`.

## Quick start (`kalvora.js/wallet`)

```ts
import {
  KEY_ALGORITHM,
  MULTI_PQC_HD_V1,
  PqcKey,
  PqcWallet,
  WALLET_HASH,
  generateMnemonicPhrase
} from 'kalvora.js/wallet';

const mnemonic = generateMnemonicPhrase(24);

// Single-key HD account (depth-0 Merkle tree)
const single = PqcKey.fromMnemonic(mnemonic, {
  algorithm: KEY_ALGORITHM.ML_DSA_65,
  accountIndex: 0,
  walletHash: WALLET_HASH.BLAKE3_256
});

// Multi-key HD wallet sharing one Merkle root and walletAddress
const multi = PqcWallet.fromMnemonic(mnemonic, {
  algorithms: [
    KEY_ALGORITHM.FN_DSA_1024,
    KEY_ALGORITHM.ML_DSA_65,
    KEY_ALGORITHM.SLH_DSA_SHA2_128S
  ],
  accountIndex: 0,
  walletHash: WALLET_HASH.BLAKE3_256
});

// Registration input for initial key + later ActivateWalletKeyTXN inputs
const regInput = multi.getRegistrationInput(KEY_ALGORITHM.FN_DSA_1024);
const activateMlDsa = multi.getActivationInput(KEY_ALGORITHM.ML_DSA_65);
```

Keep `(algorithm, leafSalt, merkleRoot, walletHash, accountIndex)` with your wallet's recovery metadata alongside the BIP-39 mnemonic/passphrase, and verify the reproduced `merkleRoot` and `walletAddress` on restore.

## Byte specification (`MULTI_PQC_HD_V1`)

1. **Mnemonic to 64-byte seed.** Validate the English BIP-39 mnemonic and compute the 64-byte seed using PBKDF2-HMAC-SHA512 (`2048` iterations) over NFKD-normalized UTF-8 `mnemonic` and `"mnemonic" || NFKD(passphrase)`.
2. **SLIP-0021 account node.** Starting from the 64-byte BIP-39 seed:

   ```text
   node = HMAC-SHA512(key = ASCII("Symmetric key seed"), data = seed64)
   labels = [
     ASCII("Kalvora Multi-PQC HD v1"),
     ASCII(minimal_decimal(accountIndex)),
     ASCII(pqcAlgorithmName(algorithm))
   ]
   for label in labels:
       node = HMAC-SHA512(key = node[0:32], data = 0x00 || label)
   ```

   - `accountIndex` is an integer in `[0, 2147483647]` (`0x7fffffff`), encoded as minimal unsigned decimal ASCII (`"0"`, `"1"`, etc.).
   - `pqcAlgorithmName(algorithm)` is the exact protobuf `KeyAlgorithm` name: `FN_DSA_512`, `FN_DSA_1024`, `ML_DSA_44`, `ML_DSA_65`, `ML_DSA_87`, `SLH_DSA_SHA2_128S`, `SLH_DSA_SHA2_192S`, `SLH_DSA_SHA2_128F`, or `SLH_DSA_SHA2_256S`.

3. **Sibling child expansion (`keygen` and `leaf-salt`).** From the algorithm node `node`, derive two independent children:

   ```text
   keygen_node   = HMAC-SHA512(key = node[0:32], data = 0x00 || ASCII("keygen"))
   keygenSeed    = SHAKE256(keygen_node[32:64], outputLengthInBytes = pqcSeedSize(algorithm))

   salt_node     = HMAC-SHA512(key = node[0:32], data = 0x00 || ASCII("leaf-salt"))
   leafSalt      = SHAKE256(salt_node[32:64], outputLengthInBytes = 32)
   ```

   Seed byte lengths (`pqcSeedSize(algorithm)`):
   - `FN_DSA_512` (`1`), `FN_DSA_1024` (`2`): `48` bytes (`falcon512padded` / `falcon1024padded` deterministic `keygen(seed48)`)
   - `ML_DSA_44` (`3`), `ML_DSA_65` (`4`), `ML_DSA_87` (`5`): `32` bytes (Pure FIPS 204 `ml_dsa*.keygen(seed32)`)
   - `SLH_DSA_SHA2_128S` (`6`), `SLH_DSA_SHA2_128F` (`8`): `48` bytes (`3 * 16`, Pure FIPS 205 `slh_dsa_sha2_128*.keygen(seed48)`)
   - `SLH_DSA_SHA2_192S` (`7`): `72` bytes (`3 * 24`, Pure FIPS 205 `slh_dsa_sha2_192s.keygen(seed72)`)
   - `SLH_DSA_SHA2_256S` (`9`): `96` bytes (`3 * 32`, Pure FIPS 205 `slh_dsa_sha2_256s.keygen(seed96)`)

4. **Dynamic Salted Merkle Tree and address.**
   - Sort selected leaves strictly ascending by `uint16(algorithm)`.
   - Compute `Leaf(algo, raw_pk, leafSalt) = SHA3-256(0x00 || "KAL_KEY_LEAF_V1" || u16_be(algo) || raw_pk || leafSalt)`.
   - Pad level 0 to the smallest power of `2` (`width >= count`) with `EmptyLeaf = SHA3-256(0x00 || "KAL_KEY_EMPTY_V1")`.
   - Combine pairs bottom-up with `Node(left, right) = SHA3-256(0x01 || "KAL_KEY_NODE_V1" || left || right)`.
   - Derive `walletAddress = hashWalletIdentity("KAL_WALLET_MERKLE_V1" || merkleRoot, walletHash)` and Base58-encode it (preserving leading zero bytes).

All intermediate HMAC nodes and keygen seeds are zeroed in `finally` blocks after key generation.
