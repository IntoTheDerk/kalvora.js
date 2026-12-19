/**
 * kalvora.js/wallet — the wallet and key surface of kalvora.js on its own.
 *
 * Offline Multi-PQC key generation, HD account recovery, backup, signing,
 * Merkle wallet address encoding and legacy Ed wallet tooling. Use it where
 * a Kalvora key or address is all you need, such as a browser custody layer.
 *
 * Multi-PQC HD recovery is specified in docs/guides/multi-pqc-hd.md. Historical
 * Ed25519 and Ed448 derivation is specified in docs/guides/hd-derivation.md.
 *
 * Everything here is also exported, unchanged, from the main `kalvora.js`
 * entry.
 */

export * from './src/wallet-creation/pqc.js';
export * from './src/shared/crypto/multisig-policy.js';
export * from './src/shared/crypto/pqc-algorithms.js';
export * from './src/shared/crypto/wallet-address.js';
export * from './src/shared/crypto/wallet-merkle.js';

export {
  WalletCreationError,
  InvalidKeyTypeError,
  InvalidHashTypeError,
  InvalidMnemonicLengthError,
  InvalidMnemonicError,
  InvalidDerivationPathError,
  InvalidHDParameterError,
  MissingParameterError,
  CryptographicError
} from './src/wallet-creation/errors.js';

export {
  WalletFactory,
  createWallet,
  deriveMultipleWallets,
  createBaseWallet,
  createHDWallet,
  deriveMultipleAddresses,
  getHDWalletInfo,
  generateMnemonicPhrase,
  validateMnemonicPhrase,
  generateSeed,
  buildDerivationPath,
  generateKalvoraAddress,
  generateKalvoraPublicKeyIdentifier,
  generateAddressFromPublicKey,
  CryptoUtils,
  KEY_TYPE,
  HASH_TYPE,
  VALID_KEY_TYPES,
  VALID_HASH_TYPES,
  KEY_TYPE_PREFIXES,
  HASH_TYPE_PREFIXES,
  isValidKeyType,
  isValidHashType,
  KALVORA_TYPE,
  KALVORA_TYPE_HEX,
  KALVORA_SYMBOL,
  KALVORA_NAME,
  SLIP0010_DERIVATION_PATH,
  MNEMONIC_LENGTHS,
  deriveHDPrivateKey,
  type WalletOptions,
  type Wallet,
  type HDOptions,
  type MultipleWalletOptions,
  type KeyType,
  type HashType,
  type MnemonicLength
} from './src/wallet-creation/index.js';
