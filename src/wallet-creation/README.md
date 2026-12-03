# Wallet Creation

## Fresh-genesis wallets

Use `FalconWallet` for new receiving addresses. Obtain the chain name and final block-zero hash from the operator through a trusted channel. The default wallet uses padded Falcon-512 and an explicit BLAKE3-256 address hash.

```ts
import { FalconWallet, FALCON_VARIANT, WALLET_HASH } from 'kalvora.js/wallet';

const wallet = FalconWallet.generate({
  networkName: 'kal_proto',
  genesisHash: trustedFinalGenesisHashHex,
  variant: FALCON_VARIANT.FALCON_1024,
  walletHash: WALLET_HASH.SHA3_512
});
const receivingAddress = wallet.walletAddress;
await protectedKeyStore.save(wallet.exportBackup());
const restored = FalconWallet.restore(await protectedKeyStore.load());
```

`exportBackup()` returns an **unencrypted secret** with the variant, hash selection, chain name, genesis pin and receiving address. Store it in a protected key store. Restore derives the public key and checks the recorded address. Key generation and signing need a runtime with secure `crypto.getRandomValues`. Both variants have been exercised in Node and Microsoft Edge. Browser adapters can delegate key custody to a compatible wallet.

Ordinary incoming payments can fund the address before registration. Submit its signed wallet registration, match the hash to a finalized receipt with an explicit successful status, and check the registered key. If registration finalizes at height H, spending, sponsoring, and safe-send eligibility begin at H+1. Track balances and nonces per selected address when one key uses several hashes.

## Offline Falcon keys

`FalconKey.generate({ networkName: 'kal_proto' })` generates an address and signing key without a network call. Store `key.exportBackup()` in the encrypted wallet profile. `FalconKey.restore(backup)` accepts both the version 2 key backup and a version 1 Falcon wallet backup. Each returns the original address for its selected hash.

Resolve the current transaction context from your operator’s authenticated indexer when building a transaction. Supply that context to the builder and signing operation. Offline room membership and wallet recovery require only the key.

## Shared wallets

Exchange Base58 Falcon public keys. Each member uses their default BLAKE3-256 address and registers that single-key wallet before the group submits its shared policy. Creation sorts keys by raw member address with each key’s class assignment attached. A numeric threshold selects a single class and retains the original M-of-N address format.

```ts
import {
  createMultisigWallet, importMultisigWallet, prepareMultisigRegistration,
  signMultisigRegistration, assembleMultisigRegistration
} from 'kalvora.js';

const wallet = createMultisigWallet(publicKeys, threshold);
const restored = importMultisigWallet(wallet.memberAddresses, threshold, wallet.address);
const terms = { chainId: trustedWireChainId, feeAmountParts: approvedKalvCap, timestampMs };
const { transaction } = prepareMultisigRegistration(publicKeys, threshold, terms);

// On each member's device after reviewing the shared wallet and the exact fee cap:
const witness = await signMultisigRegistration(publicKeys, threshold, terms, localFalconSigner);

// After collecting enough witnesses over those same terms:
const signed = await assembleMultisigRegistration(publicKeys, threshold, terms, witnesses);
```

For class rules, pass a `MultisigClassPolicy` wherever the examples pass `threshold`. For example, a treasury with two finance signers and one director can choose either both finance signers or one finance signer plus the director.

```ts
const classes = {
  classIds: [1, 1, 2], // In the same order as publicKeys at creation.
  patterns: [
    [{ classId: 1, required: 2 }],
    [{ classId: 1, required: 1 }, { classId: 2, required: 1 }],
  ],
};
const treasury = createMultisigWallet(publicKeys, classes);
const slotRules = {
  classIds: treasury.policy.members.map(member => member.classId),
  patterns: treasury.policy.patterns.map(pattern => pattern.thresholds),
};
const recovered = importMultisigWallet(treasury.memberAddresses, slotRules, treasury.address);
const slots = selectMultisigWitnessSlots(slotRules, availableSlots);
```

Keep permanent slot, pattern and threshold order in the public backup and import. The shared address commits to each order. The returned numeric `threshold` gives the minimum total signatures in any pattern. Use `selectMultisigWitnessSlots` to determine whether the available slots satisfy a complete rule. `multisigFeeProofSlots` accepts one Falcon variant per permanent slot and returns a layout that covers the largest eligible signature bytes and verification count for a fee quote.

The shared address pays its initial registration in native KAL with nonce 1. All signers use the same millisecond timestamp within the validator's ten-minute window and independently configure their trusted chain ID. The producer submits the returned signed registration through the existing transaction client and checks the finalized receipt plus registered policy. Distinguish an offline address, a queued transaction and a registered wallet in the UI. The general registration builder covers sponsorship, other hash choices and more complex policies.

## Legacy Ed25519 and Ed448 wallets

The HD and mnemonic APIs below restore earlier key formats. Existing holders need a fresh Falcon receiving address for the new genesis.

## What it does

- Creates HD wallets using BIP39 mnemonics
- Supports Ed25519 and Ed448 key types
- Generates addresses with multiple hash algorithms
- Derives Ed25519 keys with standard SLIP-0010, and Ed448 keys with Kalvora's own scheme (no Ed448 standard exists)

## Key Features

- **HD Wallets**: Create multiple addresses from one mnemonic
- **Multiple Key Types**: Ed25519 (fast) and Ed448 (maximum security)
- **Hash Chaining**: SHA3-256, SHA3-512, BLAKE3
- **SLIP-0010 for Ed25519**: Same keys as any SLIP-0010 wallet for the same seed and path; see [HD derivation](../../docs/guides/hd-derivation.md)
- **Extended Keys**: Full xpriv/xpub support for advanced use cases

## Supported Key Types

- **Ed25519**: Fast, efficient, widely supported
- **Ed448**: Maximum security, larger keys, higher computational cost

## Supported Hash Algorithms

- **BLAKE3**: Modern, fast, secure - typical for most wallets
- **SHA3-256**: Time tested security
- **SHA3-512**: Higher security, larger output

## Hash Chaining

Hash chaining applies multiple hash functions sequentially. For example, `[SHA3_256, BLAKE3]` means: `BLAKE3(SHA3_256(publicKey))`. This creates unique address spaces and additional security layers.

## Basic Usage

```typescript
import { WalletFactory, KEY_TYPE, HASH_TYPE } from "<hosted location>";

const factory = new WalletFactory();

// Create a basic wallet
const wallet = await factory.createWallet({
  keyType: KEY_TYPE.ED25519,
  hashTypes: [HASH_TYPE.SHA3_256],
  mnemonic: "your twelve word mnemonic phrase here...",
});

console.log("Address:", wallet.address);
console.log("Private Key:", wallet.privateKey);
console.log("Public Key:", wallet.publicKey);
```

## Advanced Usage

### Different Key Types

```typescript
// Ed25519 wallet (recommended for most use cases)
const ed25519Wallet = await factory.createWallet({
  keyType: KEY_TYPE.ED25519,
  hashTypes: [HASH_TYPE.SHA3_256],
  mnemonic: "your mnemonic phrase here",
});

// Ed448 wallet (maximum security)
const ed448Wallet = await factory.createWallet({
  keyType: KEY_TYPE.ED448,
  hashTypes: [HASH_TYPE.SHA3_512],
  mnemonic: "your mnemonic phrase here",
});
```

### Hash Chaining

```typescript
// Single hash
const singleHashWallet = await factory.createWallet({
  keyType: KEY_TYPE.ED25519,
  hashTypes: [HASH_TYPE.SHA3_256],
  mnemonic: "your mnemonic phrase here",
});

// Hash chaining (applied right-to-left)
const chainedWallet = await factory.createWallet({
  keyType: KEY_TYPE.ED25519,
  hashTypes: [HASH_TYPE.SHA3_512, HASH_TYPE.BLAKE3],
  mnemonic: "your mnemonic phrase here",
});
```

### HD Wallet Derivation

```typescript
import { deriveMultipleWallets } from "<hosted location>";

// Derive multiple wallets from the same mnemonic
// For account-based systems like Kalvora, accountIndex is incremented for each wallet
const wallets = await deriveMultipleWallets({
  mnemonic: "your mnemonic phrase here",
  keyType: KEY_TYPE.ED25519,
  hashTypes: [HASH_TYPE.SHA3_256],
  count: 5, // Generate 5 wallets
  hdOptions: {
    accountIndex: 0, // Will auto-increment for each wallet (0, 1, 2, 3, 4)
  },
});

// Each wallet has a unique address from the same seed
// Derivation paths: m/44'/5258'/0'/0'/0', m/44'/5258'/1'/0'/0', etc.
wallets.forEach((wallet, index) => {
  console.log(`Wallet ${index}:`, wallet.address);
});
```

### Importing Existing Mnemonics

```typescript
// Import an existing mnemonic phrase
const importedWallet = await factory.createWallet({
  keyType: KEY_TYPE.ED25519,
  hashTypes: [HASH_TYPE.SHA3_256],
  mnemonic:
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
});

// Same mnemonic + same settings = same address
console.log("Address:", importedWallet.address);
```

## Security Considerations

### Derivation schemes

- **Ed25519** uses [SLIP-0010](https://github.com/satoshilabs/slips/blob/master/slip-0010.md)
  exactly, at `m/44'/5258'/account'/change'/address'`. Any SLIP-0010 wallet
  derives the same key from the same seed and path. SLIP-0010 defines only
  hardened children for Ed25519, so a path with an unhardened segment throws.
- **Ed448** has no HD standard, so it uses Kalvora's own scheme
  (`"Kalvora seed"` master key, little-endian `index || key` child step, and a
  SHA3-256/HMAC expansion to 57 bytes). Only kalvora.js reproduces it.

The exact bytes and reference vectors are in
[docs/guides/hd-derivation.md](../../docs/guides/hd-derivation.md).

**BIP-44 wallets:** Kalvora paths are fully hardened, so a wallet that derives
`change` and `address` unhardened (`m/44'/5258'/0'/0/0`) produces different
addresses. EdDSA has no public-key derivation, so full hardening is required.

### Memory Safety

```typescript
// Automatic secure memory clearing
wallet.secureClear(); // Clears sensitive data from memory

// Manual cleanup for sensitive operations
try {
  const sensitiveData = await performOperation();
  // ... use data
} finally {
  // Ensure cleanup
  sensitiveData.secureClear();
}
```

### Cryptographic Libraries

**Audited Libraries Only:**

- **[@noble/curves](https://github.com/paulmillr/noble-curves)** - Industry-standard Ed25519/Ed448
- **[@noble/hashes](https://github.com/paulmillr/noble-hashes)** - Secure hash functions
- **[bip39](https://github.com/bitcoinjs/bip39)** - BIP39 mnemonic generation

## Examples

See [`examples/basic-usage.ts`](./examples/basic-usage.ts) for complete examples including:

- Basic wallet creation
- Different key types and hash algorithms
- Hash chaining examples
- HD wallet derivation
- Importing existing mnemonics

## API Reference

### WalletFactory

```typescript
class WalletFactory {
  constructor();
  async createWallet(options: WalletOptions): Promise<Wallet>;
  async deriveMultipleWallets(
    options: MultipleWalletOptions
  ): Promise<Wallet[]>;
  getInfo(): FactoryInfo;
}
```

### Key Types

```typescript
enum KEY_TYPE {
  ED25519 = "ed25519",
  ED448 = "ed448",
}
```

### Hash Types

```typescript
enum HASH_TYPE {
  SHA3_256 = "sha3_256",
  SHA3_512 = "sha3_512",
  BLAKE3 = "blake3",
}
```

### Wallet Interface

```typescript
interface Wallet {
  type: "hd";
  mnemonic: string;
  privateKey: string;
  address: string;
  publicKey: string;
  publicKeyPackage: string;
  coinType: number;
  symbol: string;
  name: string;
  derivationPath: string;
  keyType: KeyType;
  hashTypes: HashType[];
  extendedPrivateKey: string;
  extendedPublicKey: string;
  fingerprint: string;
  depth: number;
  index: number;
  secureClear: () => void;
}
```
