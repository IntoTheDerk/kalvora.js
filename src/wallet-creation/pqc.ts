import { hmac } from '@noble/hashes/hmac.js';
import { sha512 } from '@noble/hashes/sha2.js';
import { shake256 } from '@noble/hashes/sha3.js';
import { abytes, bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { mnemonicToSeedSync, validateMnemonic, wordlists } from 'bip39';
import bs58 from 'bs58';

import type { FalconVariant, WalletHash } from '../../proto/generated/txn_pb.js';
import { FALCON_VARIANT, isValidWalletHash, WALLET_HASH } from '../shared/crypto/falcon-address.js';
import {
  getPqcPublicKey,
  isCanonicalPqcSecretKey,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  keygenPqc,
  pqcAlgorithmName,
  pqcSecretKeySize,
  pqcSeedSize,
  signPqc,
  type SupportedKeyAlgorithm
} from '../shared/crypto/pqc-algorithms.js';
import {
  type ActivateWalletKeyInput,
  buildWalletMerkleTree,
  deriveMerkleWalletAddress,
  DIRECT_KEY_BINDING_NONCE_BYTES,
  type DirectKeyBindingInput,
  isZeroMerkleRoot,
  type MultiKeyRegistrationInput,
  signDirectKeyBinding as signDirectKeyBindingRaw,
  verifyWalletMerkleProof,
  WALLET_LEAF_SALT_BYTES,
  WALLET_MERKLE_HASH_BYTES,
  WALLET_MERKLE_MAX_DEPTH,
  type WalletMerkleTree
} from '../shared/crypto/wallet-merkle.js';
import type { KalvoraSigner } from '../sign/signer.js';

export const MULTI_PQC_HD_V1 = 'Kalvora Multi-PQC HD v1';

export type PqcNetworkName = 'kal_main' | 'kal_proto';

export interface PqcAccountMaterialOptions {
  readonly algorithm: SupportedKeyAlgorithm;
  readonly accountIndex?: number;
}

export interface PqcAccountMaterial {
  readonly keygenSeed: Uint8Array;
  readonly leafSalt: Uint8Array;
}

export interface PqcKeyGenerateOptions {
  readonly algorithm?: SupportedKeyAlgorithm;
  readonly walletHash?: WalletHash;
  readonly networkName?: PqcNetworkName;
  readonly leafSalt?: Uint8Array;
}

export interface PqcKeyHDOptions {
  readonly algorithm?: SupportedKeyAlgorithm;
  readonly accountIndex?: number;
  readonly walletHash?: WalletHash;
  readonly networkName?: PqcNetworkName;
}

export interface PqcKeyMnemonicOptions extends PqcKeyHDOptions {
  readonly passphrase?: string;
}

export interface PqcKeyDirectBindingOptions {
  readonly chainId: Uint8Array;
  readonly walletAddress?: Uint8Array;
  readonly baseNonce: bigint | number;
  readonly bindingNonce?: Uint8Array;
}

export interface PqcKeyBackup {
  readonly version: 3;
  readonly algorithm: SupportedKeyAlgorithm;
  readonly walletHash: WalletHash;
  readonly networkName: PqcNetworkName;
  readonly walletAddress: string;
  readonly secretKey: string;
  readonly leafSalt: string;
  readonly merkleRoot: string;
  readonly leafIndex: number;
  readonly merkleProof: readonly string[];
}

export interface PqcWalletGenerateOptions {
  readonly algorithms?: readonly SupportedKeyAlgorithm[];
  readonly walletHash?: WalletHash;
  readonly networkName?: PqcNetworkName;
  readonly leafSalts?: Partial<Record<SupportedKeyAlgorithm, Uint8Array>>;
}

export interface PqcWalletHDOptions {
  readonly algorithms?: readonly SupportedKeyAlgorithm[];
  readonly accountIndex?: number;
  readonly walletHash?: WalletHash;
  readonly networkName?: PqcNetworkName;
}

export interface PqcWalletMnemonicOptions extends PqcWalletHDOptions {
  readonly passphrase?: string;
}

interface PqcKeyConstructionParams {
  readonly algorithm: SupportedKeyAlgorithm;
  readonly walletHash: WalletHash;
  readonly networkName: PqcNetworkName;
  readonly walletAddress: string;
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
  readonly leafSalt: Uint8Array;
  readonly merkleRoot: Uint8Array;
  readonly leafIndex: number;
  readonly merkleProof: readonly Uint8Array[];
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function assertNetworkName(networkName: unknown): PqcNetworkName {
  if (networkName !== 'kal_main' && networkName !== 'kal_proto') {
    throw new Error(`Unknown Kalvora network: ${String(networkName)}`);
  }
  return networkName;
}

function assertWalletHash(walletHash: unknown): WalletHash {
  if (!isValidWalletHash(walletHash)) {
    throw new Error(`Unknown wallet hash: ${String(walletHash)}`);
  }
  return walletHash;
}

function assertAlgorithm(algorithm: unknown): SupportedKeyAlgorithm {
  if (!isSupportedKeyAlgorithm(algorithm)) {
    throw new Error(`Unsupported KeyAlgorithm: ${String(algorithm)}`);
  }
  return algorithm;
}

function assertAccountIndex(accountIndex: number): number {
  if (!Number.isInteger(accountIndex) || accountIndex < 0 || accountIndex > 0x7fffffff) {
    throw new RangeError('accountIndex must be an integer from 0 through 2147483647');
  }
  return accountIndex;
}

function assertAlgorithmsList(algorithms: readonly SupportedKeyAlgorithm[]): SupportedKeyAlgorithm[] {
  if (!Array.isArray(algorithms) || algorithms.length === 0 || algorithms.length > 9) {
    throw new Error('PqcWallet requires 1..9 unique supported algorithms');
  }
  const seen = new Set<SupportedKeyAlgorithm>();
  const validated: SupportedKeyAlgorithm[] = [];
  for (const algo of algorithms) {
    const valid = assertAlgorithm(algo);
    if (seen.has(valid)) {
      throw new Error(`Duplicate KeyAlgorithm in PqcWallet: ${valid}`);
    }
    seen.add(valid);
    validated.push(valid);
  }
  return validated;
}

function decodeHexFixed(value: unknown, expectedBytes: number, field: string): Uint8Array {
  if (typeof value !== 'string' || !/^[0-9a-f]+$/iu.test(value) || value.length !== expectedBytes * 2) {
    throw new Error(`Invalid ${field}: expected ${expectedBytes}-byte hex string`);
  }
  return hexToBytes(value);
}

/**
 * Deterministic SLIP-0021 derivation for Multi-PQC accounts (`Kalvora Multi-PQC HD v1`):
 * - Root: HMAC-SHA512("Symmetric key seed", seed64)
 * - Children: [MULTI_PQC_HD_V1, String(accountIndex), pqcAlgorithmName(algorithm)]
 * - Leaf `'keygen'`: SHAKE256(rightHalf32, { dkLen: pqcSeedSize(algorithm) })
 * - Leaf `'leaf-salt'`: SHAKE256(rightHalf32, { dkLen: 32 })
 */
export function derivePqcAccountMaterial(
  seed64: Uint8Array,
  options: PqcAccountMaterialOptions
): PqcAccountMaterial {
  abytes(seed64, 64, 'BIP39 seed');
  const algorithm = assertAlgorithm(options.algorithm);
  const accountIndex = assertAccountIndex(options.accountIndex ?? 0);

  const labels = [MULTI_PQC_HD_V1, String(accountIndex), pqcAlgorithmName(algorithm)];
  let node = hmac(sha512, utf8ToBytes('Symmetric key seed'), seed64);
  try {
    for (const label of labels) {
      const child = hmac(sha512, node.subarray(0, 32), concatBytes(Uint8Array.of(0), utf8ToBytes(label)));
      node.fill(0);
      node = child;
    }

    const keygenNode = hmac(sha512, node.subarray(0, 32), concatBytes(Uint8Array.of(0), utf8ToBytes('keygen')));
    let keygenSeed: Uint8Array;
    try {
      keygenSeed = shake256(keygenNode.subarray(32), { dkLen: pqcSeedSize(algorithm) });
    } finally {
      keygenNode.fill(0);
    }

    const saltNode = hmac(sha512, node.subarray(0, 32), concatBytes(Uint8Array.of(0), utf8ToBytes('leaf-salt')));
    let leafSalt: Uint8Array;
    try {
      leafSalt = shake256(saltNode.subarray(32), { dkLen: WALLET_LEAF_SALT_BYTES });
    } finally {
      saltNode.fill(0);
    }

    return { keygenSeed, leafSalt };
  } finally {
    node.fill(0);
  }
}

function buildSingleKeyTree(
  algorithm: SupportedKeyAlgorithm,
  rawPublicKey: Uint8Array,
  leafSalt: Uint8Array
): WalletMerkleTree {
  return buildWalletMerkleTree([{ algorithm, rawPublicKey, leafSalt }]);
}

export class PqcKey implements KalvoraSigner {
  readonly algorithm: SupportedKeyAlgorithm;
  readonly walletHash: WalletHash;
  readonly walletAddress: string;
  readonly publicKey: string;
  readonly leafIndex: number;
  readonly networkName: PqcNetworkName;
  readonly variant?: FalconVariant;

  readonly #rawPublicKey: Uint8Array;
  readonly #secretKey: Uint8Array;
  readonly #leafSalt: Uint8Array;
  readonly #merkleRoot: Uint8Array;
  readonly #merkleProof: readonly Uint8Array[];

  private constructor(params: PqcKeyConstructionParams) {
    this.algorithm = params.algorithm;
    this.walletHash = params.walletHash;
    this.networkName = params.networkName;
    this.walletAddress = params.walletAddress;
    this.#rawPublicKey = params.publicKey.slice();
    this.#secretKey = params.secretKey.slice();
    this.#leafSalt = params.leafSalt.slice();
    this.#merkleRoot = params.merkleRoot.slice();
    this.leafIndex = params.leafIndex;
    this.#merkleProof = params.merkleProof.map(p => p.slice());
    this.publicKey = bs58.encode(this.#rawPublicKey);
    if (params.algorithm === KEY_ALGORITHM.FN_DSA_512) {
      this.variant = FALCON_VARIANT.FALCON_512;
    } else if (params.algorithm === KEY_ALGORITHM.FN_DSA_1024) {
      this.variant = FALCON_VARIANT.FALCON_1024;
    }
  }

  /** @internal */
  static _fromConstructed(params: PqcKeyConstructionParams): PqcKey {
    return new PqcKey(params);
  }

  static generate(options: PqcKeyGenerateOptions = {}): PqcKey {
    const algorithm = assertAlgorithm(options.algorithm ?? KEY_ALGORITHM.FN_DSA_1024);
    const walletHash = assertWalletHash(options.walletHash ?? WALLET_HASH.BLAKE3_256);
    const networkName = assertNetworkName(options.networkName ?? 'kal_main');
    const leafSalt = options.leafSalt !== undefined ? options.leafSalt.slice() : randomBytes(WALLET_LEAF_SALT_BYTES);
    if (leafSalt.length !== WALLET_LEAF_SALT_BYTES) {
      throw new Error(`leafSalt must be exactly ${WALLET_LEAF_SALT_BYTES} bytes`);
    }

    const keys = keygenPqc(algorithm);
    try {
      const tree = buildSingleKeyTree(algorithm, keys.publicKey, leafSalt);
      const leaf = tree.leaves[0];
      if (!leaf) throw new Error('Internal Merkle tree error');
      const walletAddress = bs58.encode(deriveMerkleWalletAddress(tree.root, walletHash));
      return new PqcKey({
        algorithm,
        walletHash,
        networkName,
        walletAddress,
        publicKey: keys.publicKey,
        secretKey: keys.secretKey,
        leafSalt,
        merkleRoot: tree.root,
        leafIndex: leaf.leafIndex,
        merkleProof: leaf.merkleProof
      });
    } finally {
      keys.secretKey.fill(0);
    }
  }

  static fromSeed(seed64: Uint8Array, options: PqcKeyHDOptions = {}): PqcKey {
    const algorithm = assertAlgorithm(options.algorithm ?? KEY_ALGORITHM.FN_DSA_1024);
    const walletHash = assertWalletHash(options.walletHash ?? WALLET_HASH.BLAKE3_256);
    const networkName = assertNetworkName(options.networkName ?? 'kal_main');
    const { keygenSeed, leafSalt } = derivePqcAccountMaterial(seed64, {
      algorithm,
      accountIndex: options.accountIndex ?? 0
    });
    try {
      const keys = keygenPqc(algorithm, keygenSeed);
      try {
        const tree = buildSingleKeyTree(algorithm, keys.publicKey, leafSalt);
        const leaf = tree.leaves[0];
        if (!leaf) throw new Error('Internal Merkle tree error');
        const walletAddress = bs58.encode(deriveMerkleWalletAddress(tree.root, walletHash));
        return new PqcKey({
          algorithm,
          walletHash,
          networkName,
          walletAddress,
          publicKey: keys.publicKey,
          secretKey: keys.secretKey,
          leafSalt,
          merkleRoot: tree.root,
          leafIndex: leaf.leafIndex,
          merkleProof: leaf.merkleProof
        });
      } finally {
        keys.secretKey.fill(0);
      }
    } finally {
      keygenSeed.fill(0);
    }
  }

  static fromMnemonic(mnemonic: string, options: PqcKeyMnemonicOptions = {}): PqcKey {
    const { passphrase = '' } = options;
    if (typeof passphrase !== 'string') throw new TypeError('BIP39 passphrase must be a string');
    if (typeof mnemonic !== 'string' || !wordlists.english || !validateMnemonic(mnemonic, wordlists.english)) {
      throw new Error('Invalid English BIP39 mnemonic');
    }
    const seed = mnemonicToSeedSync(mnemonic, passphrase);
    try {
      return PqcKey.fromSeed(seed, options);
    } finally {
      seed.fill(0);
    }
  }

  static restore(backup: PqcKeyBackup): PqcKey {
    if (!backup || typeof backup !== 'object' || backup.version !== 3) {
      throw new Error('Invalid PQC key backup version');
    }
    const algorithm = assertAlgorithm(backup.algorithm);
    const walletHash = assertWalletHash(backup.walletHash);
    const networkName = assertNetworkName(backup.networkName);

    const secretLength = pqcSecretKeySize(algorithm);
    if (
      typeof backup.secretKey !== 'string' ||
      backup.secretKey.length === 0 ||
      backup.secretKey.length > Math.ceil((secretLength * 8) / Math.log2(58)) + 1
    ) {
      throw new Error('Invalid PQC backup secret key length');
    }
    const secretKey = bs58.decode(backup.secretKey);
    try {
      if (!isCanonicalPqcSecretKey(algorithm, secretKey)) {
        throw new Error('Invalid PQC backup secret key');
      }
      const publicKey = getPqcPublicKey(algorithm, secretKey);
      const leafSalt = decodeHexFixed(backup.leafSalt, WALLET_LEAF_SALT_BYTES, 'leafSalt');
      const merkleRoot = decodeHexFixed(backup.merkleRoot, WALLET_MERKLE_HASH_BYTES, 'merkleRoot');
      if (isZeroMerkleRoot(merkleRoot)) {
        throw new Error('Backup merkleRoot cannot be all zeros');
      }
      if (!Array.isArray(backup.merkleProof) || backup.merkleProof.length > WALLET_MERKLE_MAX_DEPTH) {
        throw new Error('Invalid PQC backup merkleProof');
      }
      const merkleProof = backup.merkleProof.map((item, idx) =>
        decodeHexFixed(item, WALLET_MERKLE_HASH_BYTES, `merkleProof[${idx}]`)
      );
      if (
        !Number.isInteger(backup.leafIndex) ||
        backup.leafIndex < 0 ||
        backup.leafIndex >= (1 << merkleProof.length)
      ) {
        throw new Error('Invalid PQC backup leafIndex');
      }
      if (
        !verifyWalletMerkleProof({
          algorithm,
          rawPublicKey: publicKey,
          leafSalt,
          leafIndex: backup.leafIndex,
          merkleProof,
          expectedRoot: merkleRoot
        })
      ) {
        throw new Error('Backup key and Merkle proof do not match merkleRoot');
      }
      const expectedAddress = bs58.encode(deriveMerkleWalletAddress(merkleRoot, walletHash));
      if (backup.walletAddress !== expectedAddress) {
        throw new Error('Backup walletAddress does not match merkleRoot and walletHash');
      }
      return new PqcKey({
        algorithm,
        walletHash,
        networkName,
        walletAddress: expectedAddress,
        publicKey,
        secretKey,
        leafSalt,
        merkleRoot,
        leafIndex: backup.leafIndex,
        merkleProof
      });
    } finally {
      secretKey.fill(0);
    }
  }

  get address(): string {
    return this.walletAddress;
  }

  get rawPublicKey(): Uint8Array {
    return this.#rawPublicKey.slice();
  }

  get leafSalt(): Uint8Array {
    return this.#leafSalt.slice();
  }

  get merkleRoot(): Uint8Array {
    return this.#merkleRoot.slice();
  }

  get merkleProof(): readonly Uint8Array[] {
    return this.#merkleProof.map(p => p.slice());
  }

  async sign(data: Uint8Array): Promise<Uint8Array> {
    return signPqc(this.algorithm, data, this.#secretKey);
  }

  async signDirectKeyBinding(params: PqcKeyDirectBindingOptions): Promise<DirectKeyBindingInput> {
    const walletAddress = params.walletAddress ?? bs58.decode(this.walletAddress);
    const bindingNonce =
      params.bindingNonce !== undefined
        ? params.bindingNonce.slice()
        : randomBytes(DIRECT_KEY_BINDING_NONCE_BYTES);
    const ownershipSignature = signDirectKeyBindingRaw(
      {
        chainId: params.chainId,
        walletAddress,
        baseNonce: params.baseNonce,
        algorithm: this.algorithm,
        rawPublicKey: this.#rawPublicKey,
        bindingNonce
      },
      this.#secretKey
    );
    return {
      key: {
        algorithm: this.algorithm,
        rawPublicKey: this.rawPublicKey
      },
      bindingNonce,
      ownershipSignature
    };
  }

  toRegistrationInput(): { readonly multiPqc: MultiKeyRegistrationInput; readonly walletHash: WalletHash } {
    return {
      multiPqc: {
        merkleRoot: this.merkleRoot,
        initialKey: {
          algorithm: this.algorithm,
          rawPublicKey: this.rawPublicKey
        },
        leafSalt: this.leafSalt,
        leafIndex: this.leafIndex,
        merkleProof: this.merkleProof
      },
      walletHash: this.walletHash
    };
  }

  toActivateKeyInput(): ActivateWalletKeyInput {
    return {
      walletAddress: this.walletAddress,
      key: {
        algorithm: this.algorithm,
        rawPublicKey: this.rawPublicKey
      },
      leafSalt: this.leafSalt,
      leafIndex: this.leafIndex,
      merkleProof: this.merkleProof,
      expectedMerkleRoot: this.merkleRoot
    };
  }

  exportBackup(): PqcKeyBackup {
    return {
      version: 3,
      algorithm: this.algorithm,
      walletHash: this.walletHash,
      networkName: this.networkName,
      walletAddress: this.walletAddress,
      secretKey: bs58.encode(this.#secretKey),
      leafSalt: bytesToHex(this.#leafSalt),
      merkleRoot: bytesToHex(this.#merkleRoot),
      leafIndex: this.leafIndex,
      merkleProof: this.#merkleProof.map(p => bytesToHex(p))
    };
  }
}

export class PqcWallet {
  readonly walletAddress: string;
  readonly walletHash: WalletHash;
  readonly networkName: PqcNetworkName;
  readonly depth: number;
  readonly algorithms: readonly SupportedKeyAlgorithm[];
  readonly keys: readonly PqcKey[];

  readonly #merkleRoot: Uint8Array;
  readonly #keysByAlgorithm: ReadonlyMap<SupportedKeyAlgorithm, PqcKey>;

  private constructor(params: {
    walletAddress: string;
    walletHash: WalletHash;
    networkName: PqcNetworkName;
    merkleRoot: Uint8Array;
    depth: number;
    keys: readonly PqcKey[];
  }) {
    this.walletAddress = params.walletAddress;
    this.walletHash = params.walletHash;
    this.networkName = params.networkName;
    this.#merkleRoot = params.merkleRoot.slice();
    this.depth = params.depth;
    this.keys = [...params.keys];
    this.algorithms = this.keys.map(k => k.algorithm);
    this.#keysByAlgorithm = new Map(this.keys.map(k => [k.algorithm, k]));
  }

  private static fromKeyMaterials(
    materials: ReadonlyArray<{
      algorithm: SupportedKeyAlgorithm;
      publicKey: Uint8Array;
      secretKey: Uint8Array;
      leafSalt: Uint8Array;
    }>,
    walletHash: WalletHash,
    networkName: PqcNetworkName
  ): PqcWallet {
    const tree = buildWalletMerkleTree(
      materials.map(m => ({
        algorithm: m.algorithm,
        rawPublicKey: m.publicKey,
        leafSalt: m.leafSalt
      }))
    );
    const walletAddress = bs58.encode(deriveMerkleWalletAddress(tree.root, walletHash));
    const materialByAlgo = new Map(materials.map(m => [m.algorithm, m]));
    const keys = tree.leaves.map(leaf => {
      const mat = materialByAlgo.get(leaf.algorithm);
      if (!mat) throw new Error(`Missing key material for algorithm ${leaf.algorithm}`);
      return PqcKey._fromConstructed({
        algorithm: leaf.algorithm,
        walletHash,
        networkName,
        walletAddress,
        publicKey: leaf.rawPublicKey,
        secretKey: mat.secretKey,
        leafSalt: leaf.leafSalt,
        merkleRoot: tree.root,
        leafIndex: leaf.leafIndex,
        merkleProof: leaf.merkleProof
      });
    });

    return new PqcWallet({
      walletAddress,
      walletHash,
      networkName,
      merkleRoot: tree.root,
      depth: tree.depth,
      keys
    });
  }

  static generate(options: PqcWalletGenerateOptions = {}): PqcWallet {
    const algorithms = assertAlgorithmsList(options.algorithms ?? [KEY_ALGORITHM.FN_DSA_1024]);
    const walletHash = assertWalletHash(options.walletHash ?? WALLET_HASH.BLAKE3_256);
    const networkName = assertNetworkName(options.networkName ?? 'kal_main');

    const materials: Array<{
      algorithm: SupportedKeyAlgorithm;
      publicKey: Uint8Array;
      secretKey: Uint8Array;
      leafSalt: Uint8Array;
    }> = [];

    try {
      for (const algorithm of algorithms) {
        const providedSalt = options.leafSalts?.[algorithm];
        const leafSalt =
          providedSalt !== undefined ? providedSalt.slice() : randomBytes(WALLET_LEAF_SALT_BYTES);
        if (leafSalt.length !== WALLET_LEAF_SALT_BYTES) {
          throw new Error(`leafSalt for algorithm ${algorithm} must be ${WALLET_LEAF_SALT_BYTES} bytes`);
        }
        const kp = keygenPqc(algorithm);
        materials.push({
          algorithm,
          publicKey: kp.publicKey,
          secretKey: kp.secretKey,
          leafSalt
        });
      }
      return PqcWallet.fromKeyMaterials(materials, walletHash, networkName);
    } finally {
      for (const mat of materials) {
        mat.secretKey.fill(0);
      }
    }
  }

  static fromSeed(seed64: Uint8Array, options: PqcWalletHDOptions = {}): PqcWallet {
    const algorithms = assertAlgorithmsList(options.algorithms ?? [KEY_ALGORITHM.FN_DSA_1024]);
    const walletHash = assertWalletHash(options.walletHash ?? WALLET_HASH.BLAKE3_256);
    const networkName = assertNetworkName(options.networkName ?? 'kal_main');
    const accountIndex = assertAccountIndex(options.accountIndex ?? 0);

    const materials: Array<{
      algorithm: SupportedKeyAlgorithm;
      publicKey: Uint8Array;
      secretKey: Uint8Array;
      leafSalt: Uint8Array;
    }> = [];

    try {
      for (const algorithm of algorithms) {
        const { keygenSeed, leafSalt } = derivePqcAccountMaterial(seed64, { algorithm, accountIndex });
        try {
          const kp = keygenPqc(algorithm, keygenSeed);
          materials.push({
            algorithm,
            publicKey: kp.publicKey,
            secretKey: kp.secretKey,
            leafSalt
          });
        } finally {
          keygenSeed.fill(0);
        }
      }
      return PqcWallet.fromKeyMaterials(materials, walletHash, networkName);
    } finally {
      for (const mat of materials) {
        mat.secretKey.fill(0);
      }
    }
  }

  static fromMnemonic(mnemonic: string, options: PqcWalletMnemonicOptions = {}): PqcWallet {
    const { passphrase = '' } = options;
    if (typeof passphrase !== 'string') throw new TypeError('BIP39 passphrase must be a string');
    if (typeof mnemonic !== 'string' || !wordlists.english || !validateMnemonic(mnemonic, wordlists.english)) {
      throw new Error('Invalid English BIP39 mnemonic');
    }
    const seed = mnemonicToSeedSync(mnemonic, passphrase);
    try {
      return PqcWallet.fromSeed(seed, options);
    } finally {
      seed.fill(0);
    }
  }

  static restore(backups: readonly PqcKeyBackup[]): PqcWallet {
    if (!Array.isArray(backups) || backups.length === 0 || backups.length > 9) {
      throw new Error('PqcWallet.restore requires 1..9 key backups');
    }
    const restoredKeys = backups.map(b => PqcKey.restore(b));
    const first = restoredKeys[0];
    if (!first) throw new Error('PqcWallet.restore requires at least one key backup');

    const rootHex = bytesToHex(first.merkleRoot);
    const seen = new Set<SupportedKeyAlgorithm>();
    for (const key of restoredKeys) {
      if (seen.has(key.algorithm)) {
        throw new Error(`Duplicate KeyAlgorithm in PqcWallet backups: ${key.algorithm}`);
      }
      seen.add(key.algorithm);
      if (
        key.walletHash !== first.walletHash ||
        key.networkName !== first.networkName ||
        key.walletAddress !== first.walletAddress ||
        bytesToHex(key.merkleRoot) !== rootHex
      ) {
        throw new Error('PqcWallet backups must share the same walletAddress, merkleRoot, walletHash, and networkName');
      }
    }

    const sorted = [...restoredKeys].sort((a, b) => a.algorithm - b.algorithm);
    const depth = first.merkleProof.length;
    return new PqcWallet({
      walletAddress: first.walletAddress,
      walletHash: first.walletHash,
      networkName: first.networkName,
      merkleRoot: first.merkleRoot,
      depth,
      keys: sorted
    });
  }

  get address(): string {
    return this.walletAddress;
  }

  get merkleRoot(): Uint8Array {
    return this.#merkleRoot.slice();
  }

  hasKey(algorithm: SupportedKeyAlgorithm): boolean {
    return this.#keysByAlgorithm.has(algorithm);
  }

  getKey(algorithm: SupportedKeyAlgorithm): PqcKey {
    const key = this.#keysByAlgorithm.get(algorithm);
    if (!key) {
      throw new Error(`Algorithm ${algorithm} is not present in this PqcWallet`);
    }
    return key;
  }

  getRegistrationInput(
    initialAlgorithm?: SupportedKeyAlgorithm
  ): { readonly multiPqc: MultiKeyRegistrationInput; readonly walletHash: WalletHash } {
    const target = initialAlgorithm ?? this.algorithms[0];
    if (target === undefined) {
      throw new Error('PqcWallet has no keys');
    }
    return this.getKey(target).toRegistrationInput();
  }

  getActivationInput(algorithm: SupportedKeyAlgorithm): ActivateWalletKeyInput {
    return this.getKey(algorithm).toActivateKeyInput();
  }

  exportBackups(): PqcKeyBackup[] {
    return this.keys.map(k => k.exportBackup());
  }
}
