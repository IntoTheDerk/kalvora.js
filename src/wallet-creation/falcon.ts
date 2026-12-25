import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { shake256 } from '@noble/hashes/sha3.js';
import { abytes, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { falcon1024padded } from '@noble/post-quantum/falcon.js';
import { mnemonicToSeedSync, validateMnemonic, wordlists } from 'bip39';

import type { FalconVariant, WalletHash } from '../../proto/generated/txn_pb.js';
import {
  deriveFalconAddress, falconSignatureSize, falconVariantFromKey, FALCON_VARIANT, WALLET_HASH
} from '../shared/crypto/falcon-address.js';
import { deriveChainId } from '../shared/network/chain-id.js';
import { decodeBase58Fast, encodeBase58Fast } from '../shared/utils/base58.js';
import type { KalvoraSigner } from '../sign/signer.js';

export * from '../shared/crypto/falcon-address.js';

function algorithm(variant: FalconVariant) {
  if (variant === FALCON_VARIANT.FALCON_512) {
    throw new Error('Falcon-512 is disabled; Falcon-1024 (NIST Level 5) is required');
  }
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

/** Stable recovery identifiers used as the first SLIP-0021 child label. */
export const FALCON_HD_V1 = 'Kalvora Falcon HD v1';
export const FALCON_HD_V2 = 'Kalvora Falcon HD v2';

/** V2 derives by variant and index. Only the earlier v1 profile derives by network. */
export type FalconHDOptions = Pick<FalconKeyOptions, 'variant' | 'walletHash'> & {
  /** Integer from 0 through 2^31 - 1. Defaults to the first account, 0. */
  accountIndex?: number;
} & (
  | { scheme?: typeof FALCON_HD_V2; networkName?: FalconKeyOptions['networkName'] }
  | { scheme: typeof FALCON_HD_V1; networkName: FalconKeyOptions['networkName'] }
);

// SLIP-0021 uses the left half for child derivation and the right half for key material.
function falconAccountSeed(seed: Uint8Array, options: FalconHDOptions, variant: FalconVariant): Uint8Array {
  abytes(seed, 64, 'BIP39 seed');
  const { scheme = FALCON_HD_V2, accountIndex = 0, networkName } = options;
  if (scheme !== FALCON_HD_V1 && scheme !== FALCON_HD_V2) throw new Error('Unknown Falcon HD scheme');
  if (networkName !== undefined && networkName !== 'kal_main' && networkName !== 'kal_proto') throw new Error('Unknown Falcon network');
  if (!Number.isInteger(accountIndex) || accountIndex < 0 || accountIndex > 0x7fffffff) {
    throw new RangeError('Falcon accountIndex must be an integer from 0 through 2147483647');
  }
  const labels: string[] = [scheme];
  if (scheme === FALCON_HD_V1) {
    if (networkName === undefined) throw new Error('Falcon HD v1 recovery requires the original network');
    labels.push(networkName);
  }
  labels.push(variant === FALCON_VARIANT.FALCON_1024 ? 'Falcon-1024' : 'Falcon-512', String(accountIndex));
  let node = hmac(sha512, utf8ToBytes('Symmetric key seed'), seed);
  try {
    for (const label of labels) {
      const child = hmac(sha512, node.subarray(0, 32), concatBytes(Uint8Array.of(0), utf8ToBytes(label)));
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
  const secretKey = decodeBase58Fast(backup.secretKey);
  if (secretKey.length !== secretLength) throw new Error('Invalid Falcon backup secret key length');
  const publicKey = algo.getPublicKey(secretKey);
  if (encodeBase58Fast(deriveFalconAddress(publicKey, backup.walletHash)) !== backup.walletAddress) {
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
    this.publicKey = encodeBase58Fast(keys.publicKey);
    this.walletAddress = encodeBase58Fast(deriveFalconAddress(keys.publicKey, this.walletHash));
  }

  get address(): string { return this.walletAddress; }
  get rawPublicKey(): Uint8Array { return this.#rawPublicKey.slice(); }

  async sign(data: Uint8Array): Promise<Uint8Array> {
    return algorithm(this.variant).sign(data, this.#secretKey);
  }

  protected backupFields(): BackupFields {
    return {
      variant: this.variant, walletHash: this.walletHash, networkName: this.networkName,
      walletAddress: this.walletAddress, secretKey: encodeBase58Fast(this.#secretKey)
    };
  }
}

/** Offline Falcon key. Supply the current transaction context when building a chain transaction. */
export class FalconKey extends FalconSigner {
  /** Recover a numbered account from a 64-byte BIP39 seed. The caller retains ownership of the seed. */
  static fromSeed(seed: Uint8Array, options: FalconHDOptions = {}): FalconKey {
    const { networkName = 'kal_main', variant = FALCON_VARIANT.FALCON_1024, walletHash = WALLET_HASH.BLAKE3_256 } = options;
    if (!Object.values<number>(WALLET_HASH).includes(walletHash)) throw new Error('Unknown wallet hash');
    const falcon = algorithm(variant);
    const accountSeed = falconAccountSeed(seed, options, variant);
    try {
      return new FalconKey({ networkName, variant, walletHash }, falcon.keygen(accountSeed));
    } finally {
      accountSeed.fill(0);
    }
  }

  /** Recover a numbered account from an English BIP39 mnemonic and optional BIP39 passphrase. */
  static fromMnemonic(mnemonic: string, options: FalconHDOptions & { passphrase?: string } = {}): FalconKey {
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
    return new FalconKey(options, algorithm(options.variant ?? FALCON_VARIANT.FALCON_1024).keygen());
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
    return new FalconWallet(options, algorithm(options.variant ?? FALCON_VARIANT.FALCON_1024).keygen());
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
