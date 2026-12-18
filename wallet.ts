/**
 * kalvora.js/wallet — the wallet and key surface of kalvora.js on its own.
 *
 * Offline Falcon key generation, HD account recovery, backup, signing,
 * address encoding and legacy Ed wallet tooling. Use it where
 * a Kalvora key or address is all you need, such as a browser custody layer.
 *
 * Falcon HD recovery is specified in docs/guides/falcon-hd.md. Historical Ed25519
 * and Ed448 derivation is specified in docs/guides/hd-derivation.md.
 *
 * Everything here is also exported, unchanged, from the main `kalvora.js`
 * entry.
 */

export * from './src/wallet-creation/falcon.js';
export * from './src/wallet-creation/pqc.js';
export * from './src/shared/crypto/pqc-algorithms.js';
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
