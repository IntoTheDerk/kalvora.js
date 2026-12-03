import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { shake256 } from '@noble/hashes/sha3.js';
import { abytes, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { falcon512padded, falcon1024padded } from '@noble/post-quantum/falcon.js';
import { mnemonicToSeedSync, validateMnemonic, wordlists } from 'bip39';
import bs58 from 'bs58';

import type { FalconVariant, WalletHash } from '../../proto/generated/txn_pb.js';
import {
  deriveFalconAddress, falconSignatureSize, falconVariantFromKey, FALCON_VARIANT, WALLET_HASH
} from '../shared/crypto/falcon-address.js';
import { deriveChainId } from '../shared/network/chain-id.js';
import type { KalvoraSigner } from '../sign/signer.js';

export * from '../shared/crypto/falcon-address.js';

function algorithm(variant: FalconVariant) {
  if (variant === FALCON_VARIANT.FALCON_512) return falcon512padded;
  if (variant === FALCON_VARIANT.FALCON_1024) return falcon1024padded;
  throw new Error('Unknown Falcon variant');
}

export function verifyFalconSignature(rawPublicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    const variant = falconVariantFromKey(rawPublicKey);
    return signature.length === falconSignatureSize(variant) && algorithm(variant).verify(signature, message, rawPublicKey);
  } catch {
    return false;
  }
}

export interface FalconKeyOptions {
  networkName: 'kal_main' | 'kal_proto';
  variant?: FalconVariant;
  walletHash?: WalletHash;
}

/** Kalvora Falcon HD v1. Each network, variant and account has its own secret key. */
export interface FalconHDOptions extends FalconKeyOptions {
  /** Integer from 0 through 2^31 - 1. Defaults to the first account, 0. */
  accountIndex?: number;
}

/** Recovery profile identifier and first SLIP-0021 child label. */
export const FALCON_HD_V1 = 'Kalvora Falcon HD v1';

// SLIP-0021 uses the left half for child derivation and the right half for key material.
function falconAccountSeed(
  seed: Uint8Array, networkName: FalconKeyOptions['networkName'], variant: FalconVariant, accountIndex: number
): Uint8Array {
  abytes(seed, 64, 'BIP39 seed');
  if (networkName !== 'kal_main' && networkName !== 'kal_proto') throw new Error('Unknown Falcon network');
  if (!Number.isInteger(accountIndex) || accountIndex < 0 || accountIndex > 0x7fffffff) {
    throw new RangeError('Falcon accountIndex must be an integer from 0 through 2147483647');
  }
  const labels = [
    utf8ToBytes(FALCON_HD_V1), utf8ToBytes(networkName),
    utf8ToBytes(variant === FALCON_VARIANT.FALCON_512 ? 'Falcon-512' : 'Falcon-1024'),
    utf8ToBytes(String(accountIndex))
  ];
  let node = hmac(sha512, utf8ToBytes('Symmetric key seed'), seed);
  try {
    for (const label of labels) {
      const child = hmac(sha512, node.subarray(0, 32), concatBytes(Uint8Array.of(0), label));
      node.fill(0);
      node = child;
    }
    return shake256(node.subarray(32), { dkLen: 48 });
  } finally {
    node.fill(0);
  }
}

export interface FalconWalletOptions extends FalconKeyOptions {
  /** Block zero used to derive the wire context for this explicitly bound signer. */
  genesisHash: string;
}

interface BackupFields {
  networkName: FalconKeyOptions['networkName'];
  variant: FalconVariant;
  walletHash: WalletHash;
  walletAddress: string;
  secretKey: string;
}

/** Sensitive, unencrypted backup. Store it in the caller's protected key store. */
export interface FalconWalletBackup extends BackupFields {
  version: 1;
  genesisHash: string;
}

/** Key material and address selection survive a change in the validator's wire context. */
export interface FalconKeyBackup extends BackupFields {
  version: 2;
}

function restoreKeyPair(backup: BackupFields) {
  if (!Number.isInteger(backup.walletHash)) throw new Error('Invalid Falcon wallet backup');
  const algo = algorithm(backup.variant);
  const secretLength = algo.lengths.secretKey as number;
  if (typeof backup.secretKey !== 'string' || backup.secretKey.length > Math.ceil(secretLength * 8 / Math.log2(58))) {
    throw new Error('Invalid Falcon backup secret key length');
  }
  const secretKey = bs58.decode(backup.secretKey);
  if (secretKey.length !== secretLength) throw new Error('Invalid Falcon backup secret key length');
  const publicKey = algo.getPublicKey(secretKey);
  if (bs58.encode(deriveFalconAddress(publicKey, backup.walletHash)) !== backup.walletAddress) {
    throw new Error('Backup address does not match the Falcon key and wallet hash');
  }
  return { publicKey, secretKey };
}

abstract class FalconSigner implements KalvoraSigner {
  readonly publicKey: string;
  readonly walletAddress: string;
  readonly variant: FalconVariant;
  readonly walletHash: WalletHash;
  readonly networkName: FalconKeyOptions['networkName'];
  readonly #secretKey: Uint8Array;
  readonly #rawPublicKey: Uint8Array;

  protected constructor(options: FalconKeyOptions, keys: { publicKey: Uint8Array; secretKey: Uint8Array }) {
    if (options.networkName !== 'kal_main' && options.networkName !== 'kal_proto') throw new Error('Unknown Falcon network');
    this.networkName = options.networkName;
    this.variant = falconVariantFromKey(keys.publicKey);
    this.walletHash = options.walletHash ?? WALLET_HASH.BLAKE3_256;
    this.#rawPublicKey = keys.publicKey;
    this.#secretKey = keys.secretKey;
    this.publicKey = bs58.encode(keys.publicKey);
    this.walletAddress = bs58.encode(deriveFalconAddress(keys.publicKey, this.walletHash));
  }

  get address(): string { return this.walletAddress; }
  get rawPublicKey(): Uint8Array { return this.#rawPublicKey.slice(); }

  async sign(data: Uint8Array): Promise<Uint8Array> {
    return algorithm(this.variant).sign(data, this.#secretKey);
  }

  protected backupFields(): BackupFields {
    return {
      variant: this.variant, walletHash: this.walletHash, networkName: this.networkName,
      walletAddress: this.walletAddress, secretKey: bs58.encode(this.#secretKey)
    };
  }
}

/** Offline Falcon key. Supply the current transaction context when building a chain transaction. */
export class FalconKey extends FalconSigner {
  /** Recover a v1 account from a 64-byte BIP39 seed. The caller retains ownership of the seed. */
  static fromSeed(seed: Uint8Array, options: FalconHDOptions): FalconKey {
    const { networkName, variant = FALCON_VARIANT.FALCON_512, accountIndex = 0, walletHash = WALLET_HASH.BLAKE3_256 } = options;
    if (!Object.values<number>(WALLET_HASH).includes(walletHash)) throw new Error('Unknown wallet hash');
    const falcon = algorithm(variant);
    const accountSeed = falconAccountSeed(seed, networkName, variant, accountIndex);
    try {
      return new FalconKey({ networkName, variant, walletHash }, falcon.keygen(accountSeed));
    } finally {
      accountSeed.fill(0);
    }
  }

  /** Recover a v1 account from an English BIP39 mnemonic and optional BIP39 passphrase. */
  static fromMnemonic(mnemonic: string, options: FalconHDOptions & { passphrase?: string }): FalconKey {
    const { passphrase = '' } = options;
    if (typeof passphrase !== 'string') throw new TypeError('BIP39 passphrase must be a string');
    if (typeof mnemonic !== 'string' || !wordlists.english || !validateMnemonic(mnemonic, wordlists.english)) {
      throw new Error('Invalid English BIP39 mnemonic');
    }
    const seed = mnemonicToSeedSync(mnemonic, passphrase);
    try {
      return FalconKey.fromSeed(seed, options);
    } finally {
      seed.fill(0);
    }
  }

  static generate(options: FalconKeyOptions): FalconKey {
    return new FalconKey(options, algorithm(options.variant ?? FALCON_VARIANT.FALCON_512).keygen());
  }

  static restore(backup: FalconKeyBackup | FalconWalletBackup): FalconKey {
    if (backup.version !== 1 && backup.version !== 2) throw new Error('Invalid Falcon wallet backup');
    return new FalconKey(backup, restoreKeyPair(backup));
  }

  exportBackup(): FalconKeyBackup {
    return { version: 2, ...this.backupFields() };
  }
}

/** Single-key Falcon wallet explicitly bound to a wire chain ID by the caller. */
export class FalconWallet extends FalconSigner {
  readonly genesisHash: string;
  readonly #chainId: Uint8Array;

  private constructor(options: FalconWalletOptions, keys: { publicKey: Uint8Array; secretKey: Uint8Array }) {
    super(options, keys);
    this.genesisHash = options.genesisHash;
    this.#chainId = deriveChainId(options.networkName, options.genesisHash);
  }

  static generate(options: FalconWalletOptions): FalconWallet {
    return new FalconWallet(options, algorithm(options.variant ?? FALCON_VARIANT.FALCON_512).keygen());
  }

  static restore(backup: FalconWalletBackup): FalconWallet {
    if (backup.version !== 1) throw new Error('Invalid Falcon wallet backup');
    return new FalconWallet(backup, restoreKeyPair(backup));
  }

  get chainId(): Uint8Array { return this.#chainId.slice(); }

  exportBackup(): FalconWalletBackup {
    return { version: 1, ...this.backupFields(), genesisHash: this.genesisHash };
  }
}
