import { falcon512padded, falcon1024padded } from '@noble/post-quantum/falcon.js';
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
