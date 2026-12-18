import bs58 from 'bs58';

import type { WalletHash } from '../../proto/generated/txn_pb.js';
import {
  isCanonicalPqcPublicKey,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  type SupportedKeyAlgorithm,
  verifyPqcSignature
} from '../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress, isValidWalletHash, WALLET_HASH } from '../shared/crypto/wallet-address.js';
import {
  deriveMerkleWalletAddress,
  deriveSingleKeyMerkleRoot,
  ZERO_LEAF_SALT
} from '../shared/crypto/wallet-merkle.js';

/** Identity supplied by a compatible wallet. The app supplies its own trusted chain ID. */
export interface ExternalSigningAccount {
  walletAddress: string;
  chainId: Uint8Array;
  algorithm?: SupportedKeyAlgorithm;
  merkleRoot?: Uint8Array;
  walletHash?: WalletHash;
}

const UNIQUE_LENGTH_TO_ALGO: ReadonlyMap<number, SupportedKeyAlgorithm> = new Map([
  [897, KEY_ALGORITHM.FN_DSA_512],
  [1793, KEY_ALGORITHM.FN_DSA_1024],
  [1312, KEY_ALGORITHM.ML_DSA_44],
  [1952, KEY_ALGORITHM.ML_DSA_65],
  [2592, KEY_ALGORITHM.ML_DSA_87],
  [48, KEY_ALGORITHM.SLH_DSA_SHA2_192S],
  [64, KEY_ALGORITHM.SLH_DSA_SHA2_256S]
]);

export function decodePqcPublicKey(
  publicKey: string,
  explicitAlgorithm?: SupportedKeyAlgorithm
): { rawPublicKey: Uint8Array; algorithm: SupportedKeyAlgorithm } {
  if (typeof publicKey !== 'string' || publicKey.length === 0 || publicKey.length > 4000) {
    throw new Error('Invalid PQC public key length');
  }
  const raw = bs58.decode(publicKey);
  if (explicitAlgorithm !== undefined) {
    if (!isSupportedKeyAlgorithm(explicitAlgorithm) || !isCanonicalPqcPublicKey(explicitAlgorithm, raw)) {
      throw new Error('Invalid or non-canonical PQC public key');
    }
    return { rawPublicKey: raw, algorithm: explicitAlgorithm };
  }
  const inferred = UNIQUE_LENGTH_TO_ALGO.get(raw.length);
  if (inferred === undefined || !isCanonicalPqcPublicKey(inferred, raw)) {
    throw new Error('Invalid or ambiguous PQC public key; specify KeyAlgorithm');
  }
  return { rawPublicKey: raw, algorithm: inferred };
}

export function verifyDecodedPqcSignature(
  publicKey: string,
  message: Uint8Array,
  signature: Uint8Array,
  explicitAlgorithm?: SupportedKeyAlgorithm
): boolean {
  try {
    const { rawPublicKey, algorithm } = decodePqcPublicKey(publicKey, explicitAlgorithm);
    return verifyPqcSignature(algorithm, rawPublicKey, message, signature);
  } catch {
    return false;
  }
}

export function selectedMerkleWalletHash(merkleRoot: Uint8Array, address: string): WalletHash {
  const selected = decodeWalletAddress(address);
  for (const walletHash of Object.values(WALLET_HASH)) {
    const derived = deriveMerkleWalletAddress(merkleRoot, walletHash);
    if (derived.length === selected.length && derived.every((value, i) => value === selected[i])) return walletHash;
  }
  throw new Error('Wallet returned an address that does not match its Merkle root');
}

/** Identity shared by injected providers, deep links and WalletConnect. */
export class WalletSigningAccount {
  readonly publicKey: string;
  readonly walletAddress?: string;
  readonly rawPublicKey?: Uint8Array;
  readonly algorithm?: SupportedKeyAlgorithm;
  readonly walletHash?: WalletHash;
  readonly merkleRoot?: Uint8Array;
  readonly chainId?: Uint8Array;

  constructor(publicKey: string, account?: ExternalSigningAccount) {
    if (!publicKey) throw new Error('publicKey is required');
    this.publicKey = publicKey;
    if (!publicKey.includes('_')) {
      const decoded = decodePqcPublicKey(publicKey, account?.algorithm);
      if (!account || !(account.chainId instanceof Uint8Array) || account.chainId.length !== 32) {
        throw new Error('PQC signing requires the selected wallet address and a trusted 32-byte wire chain ID');
      }
      decodeWalletAddress(account.walletAddress);
      if (account.merkleRoot !== undefined) {
        const hash = selectedMerkleWalletHash(account.merkleRoot, account.walletAddress);
        if (account.walletHash !== undefined && account.walletHash !== hash) {
          throw new Error('Wallet returned an address that does not match its walletHash');
        }
        this.walletHash = hash;
        this.merkleRoot = account.merkleRoot.slice();
      } else if (account.walletHash !== undefined) {
        if (!isValidWalletHash(account.walletHash)) throw new Error('Invalid walletHash');
        this.walletHash = account.walletHash;
      } else {
        try {
          const zeroRoot = deriveSingleKeyMerkleRoot(decoded.algorithm, decoded.rawPublicKey, ZERO_LEAF_SALT);
          this.walletHash = selectedMerkleWalletHash(zeroRoot, account.walletAddress);
          this.merkleRoot = zeroRoot;
        } catch {
          // Salted multi-key Merkle wallets without an explicit merkleRoot cannot derive walletHash locally.
        }
      }
      this.algorithm = decoded.algorithm;
      this.rawPublicKey = decoded.rawPublicKey;
      this.walletAddress = account.walletAddress;
      this.chainId = account.chainId.slice();
    }
  }
}
