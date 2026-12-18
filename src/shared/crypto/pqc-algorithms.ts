import { falcon1024padded, falcon512padded } from '@noble/post-quantum/falcon.js';
import { ml_dsa44, ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import {
  slh_dsa_sha2_128f,
  slh_dsa_sha2_128s,
  slh_dsa_sha2_192s,
  slh_dsa_sha2_256s
} from '@noble/post-quantum/slh-dsa.js';

/** Numeric IDs are shared with `kal_txn.KeyAlgorithm` in `txn.proto`. Keep free of protobuf runtime imports. */
export const KEY_ALGORITHM = {
  UNSPECIFIED: 0,
  FN_DSA_512: 1,
  FN_DSA_1024: 2,
  ML_DSA_44: 3,
  ML_DSA_65: 4,
  ML_DSA_87: 5,
  SLH_DSA_SHA2_128S: 6,
  SLH_DSA_SHA2_192S: 7,
  SLH_DSA_SHA2_128F: 8,
  SLH_DSA_SHA2_256S: 9
} as const;

export type SupportedKeyAlgorithm = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type KeyAlgorithmValue = (typeof KEY_ALGORITHM)[keyof typeof KEY_ALGORITHM];

export const SUPPORTED_KEY_ALGORITHMS: readonly SupportedKeyAlgorithm[] = [
  KEY_ALGORITHM.FN_DSA_512,
  KEY_ALGORITHM.FN_DSA_1024,
  KEY_ALGORITHM.ML_DSA_44,
  KEY_ALGORITHM.ML_DSA_65,
  KEY_ALGORITHM.ML_DSA_87,
  KEY_ALGORITHM.SLH_DSA_SHA2_128S,
  KEY_ALGORITHM.SLH_DSA_SHA2_192S,
  KEY_ALGORITHM.SLH_DSA_SHA2_128F,
  KEY_ALGORITHM.SLH_DSA_SHA2_256S
] as const;

export const MAX_PQC_PUBLIC_KEY_BYTES = 2592;
export const MAX_PQC_SECRET_KEY_BYTES = 4896;
export const MAX_PQC_SIGNATURE_BYTES = 29792;

export interface PqcAlgorithmSpec {
  readonly algorithm: SupportedKeyAlgorithm;
  readonly name: string;
  readonly publicKeyBytes: number;
  readonly secretKeyBytes: number;
  readonly signatureBytes: number;
  readonly cpuWeight: number;
  readonly seedBytes: number;
  readonly publicKeyHeader?: number;
  readonly secretKeyHeader?: number;
  readonly signatureHeader?: number;
}

export const PQC_ALGORITHM_SPEC: Readonly<Record<SupportedKeyAlgorithm, PqcAlgorithmSpec>> = {
  [KEY_ALGORITHM.FN_DSA_512]: {
    algorithm: KEY_ALGORITHM.FN_DSA_512,
    name: 'FN_DSA_512',
    publicKeyBytes: 897,
    secretKeyBytes: 1281,
    signatureBytes: 666,
    cpuWeight: 1,
    seedBytes: 48,
    publicKeyHeader: 0x09,
    secretKeyHeader: 0x59,
    signatureHeader: 0x39
  },
  [KEY_ALGORITHM.FN_DSA_1024]: {
    algorithm: KEY_ALGORITHM.FN_DSA_1024,
    name: 'FN_DSA_1024',
    publicKeyBytes: 1793,
    secretKeyBytes: 2305,
    signatureBytes: 1280,
    cpuWeight: 3,
    seedBytes: 48,
    publicKeyHeader: 0x0a,
    secretKeyHeader: 0x5a,
    signatureHeader: 0x3a
  },
  [KEY_ALGORITHM.ML_DSA_44]: {
    algorithm: KEY_ALGORITHM.ML_DSA_44,
    name: 'ML_DSA_44',
    publicKeyBytes: 1312,
    secretKeyBytes: 2560,
    signatureBytes: 2420,
    cpuWeight: 1,
    seedBytes: 32
  },
  [KEY_ALGORITHM.ML_DSA_65]: {
    algorithm: KEY_ALGORITHM.ML_DSA_65,
    name: 'ML_DSA_65',
    publicKeyBytes: 1952,
    secretKeyBytes: 4032,
    signatureBytes: 3309,
    cpuWeight: 2,
    seedBytes: 32
  },
  [KEY_ALGORITHM.ML_DSA_87]: {
    algorithm: KEY_ALGORITHM.ML_DSA_87,
    name: 'ML_DSA_87',
    publicKeyBytes: 2592,
    secretKeyBytes: 4896,
    signatureBytes: 4627,
    cpuWeight: 2,
    seedBytes: 32
  },
  [KEY_ALGORITHM.SLH_DSA_SHA2_128S]: {
    algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S,
    name: 'SLH_DSA_SHA2_128S',
    publicKeyBytes: 32,
    secretKeyBytes: 64,
    signatureBytes: 7856,
    cpuWeight: 14,
    seedBytes: 48
  },
  [KEY_ALGORITHM.SLH_DSA_SHA2_192S]: {
    algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_192S,
    name: 'SLH_DSA_SHA2_192S',
    publicKeyBytes: 48,
    secretKeyBytes: 96,
    signatureBytes: 16224,
    cpuWeight: 16,
    seedBytes: 72
  },
  [KEY_ALGORITHM.SLH_DSA_SHA2_128F]: {
    algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128F,
    name: 'SLH_DSA_SHA2_128F',
    publicKeyBytes: 32,
    secretKeyBytes: 64,
    signatureBytes: 17088,
    cpuWeight: 35,
    seedBytes: 48
  },
  [KEY_ALGORITHM.SLH_DSA_SHA2_256S]: {
    algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_256S,
    name: 'SLH_DSA_SHA2_256S',
    publicKeyBytes: 64,
    secretKeyBytes: 128,
    signatureBytes: 29792,
    cpuWeight: 26,
    seedBytes: 96
  }
} as const;

interface PqcSignerImpl {
  keygen(seed?: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array };
  getPublicKey(secretKey: Uint8Array): Uint8Array;
  sign(message: Uint8Array, secretKey: Uint8Array): Uint8Array;
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
}

const PQC_SIGNER_IMPL: Readonly<Record<SupportedKeyAlgorithm, PqcSignerImpl>> = {
  [KEY_ALGORITHM.FN_DSA_512]: falcon512padded,
  [KEY_ALGORITHM.FN_DSA_1024]: falcon1024padded,
  [KEY_ALGORITHM.ML_DSA_44]: ml_dsa44,
  [KEY_ALGORITHM.ML_DSA_65]: ml_dsa65,
  [KEY_ALGORITHM.ML_DSA_87]: ml_dsa87,
  [KEY_ALGORITHM.SLH_DSA_SHA2_128S]: slh_dsa_sha2_128s,
  [KEY_ALGORITHM.SLH_DSA_SHA2_192S]: slh_dsa_sha2_192s,
  [KEY_ALGORITHM.SLH_DSA_SHA2_128F]: slh_dsa_sha2_128f,
  [KEY_ALGORITHM.SLH_DSA_SHA2_256S]: slh_dsa_sha2_256s
};

export function isSupportedKeyAlgorithm(algorithm: unknown): algorithm is SupportedKeyAlgorithm {
  return typeof algorithm === 'number' && Number.isInteger(algorithm) && algorithm >= 1 && algorithm <= 9;
}

function getSpec(algorithm: number): PqcAlgorithmSpec {
  if (!isSupportedKeyAlgorithm(algorithm)) {
    throw new Error(`Unsupported KeyAlgorithm: ${String(algorithm)}`);
  }
  return PQC_ALGORITHM_SPEC[algorithm];
}

export function pqcAlgorithmName(algorithm: number): string {
  return getSpec(algorithm).name;
}

export function pqcPublicKeySize(algorithm: number): number {
  return getSpec(algorithm).publicKeyBytes;
}

export function pqcSecretKeySize(algorithm: number): number {
  return getSpec(algorithm).secretKeyBytes;
}

export function pqcSignatureSize(algorithm: number): number {
  return getSpec(algorithm).signatureBytes;
}

export function pqcCpuWeight(algorithm: number): number {
  return getSpec(algorithm).cpuWeight;
}

export function pqcSeedSize(algorithm: number): number {
  return getSpec(algorithm).seedBytes;
}

/**
 * Validate padded FN-DSA public key coefficients:
 * byte[0] == header (0x09 or 0x0a), followed by 2^logn 14-bit MSB-first coefficients < 12289,
 * with zero trailing remainder bits.
 */
function hasValidFalconCoefficients(rawPublicKey: Uint8Array, expectedHeader: number): boolean {
  if (rawPublicKey.length === 0 || rawPublicKey[0] !== expectedHeader) return false;
  let buffer = 0;
  let bits = 0;
  for (const byte of rawPublicKey.subarray(1)) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    if (bits >= 14) {
      bits -= 14;
      if (((buffer >>> bits) & 0x3fff) >= 12289) return false;
    }
  }
  return bits === 0;
}

export function isCanonicalPqcPublicKey(algorithm: number, rawPublicKey: Uint8Array): boolean {
  if (!(rawPublicKey instanceof Uint8Array) || !isSupportedKeyAlgorithm(algorithm)) return false;
  const spec = PQC_ALGORITHM_SPEC[algorithm];
  if (rawPublicKey.length !== spec.publicKeyBytes) return false;
  if (spec.publicKeyHeader !== undefined) {
    return hasValidFalconCoefficients(rawPublicKey, spec.publicKeyHeader);
  }
  return true;
}

export function isCanonicalPqcSecretKey(algorithm: number, secretKey: Uint8Array): boolean {
  if (!(secretKey instanceof Uint8Array) || !isSupportedKeyAlgorithm(algorithm)) return false;
  const spec = PQC_ALGORITHM_SPEC[algorithm];
  if (secretKey.length !== spec.secretKeyBytes) return false;
  if (spec.secretKeyHeader !== undefined && secretKey[0] !== spec.secretKeyHeader) return false;
  return true;
}

export function isCanonicalPqcSignature(algorithm: number, signature: Uint8Array): boolean {
  if (!(signature instanceof Uint8Array) || !isSupportedKeyAlgorithm(algorithm)) return false;
  const spec = PQC_ALGORITHM_SPEC[algorithm];
  if (signature.length !== spec.signatureBytes) return false;
  if (spec.signatureHeader !== undefined && signature[0] !== spec.signatureHeader) return false;
  return true;
}

export function keygenPqc(
  algorithm: SupportedKeyAlgorithm,
  seed?: Uint8Array
): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const spec = getSpec(algorithm);
  if (seed !== undefined && (!(seed instanceof Uint8Array) || seed.length !== spec.seedBytes)) {
    throw new Error(`Invalid seed length for ${spec.name}: expected ${spec.seedBytes} bytes`);
  }
  return PQC_SIGNER_IMPL[spec.algorithm].keygen(seed);
}

export function getPqcPublicKey(algorithm: SupportedKeyAlgorithm, secretKey: Uint8Array): Uint8Array {
  const spec = getSpec(algorithm);
  if (!isCanonicalPqcSecretKey(spec.algorithm, secretKey)) {
    throw new Error(`Invalid secret key for ${spec.name}`);
  }
  const publicKey = PQC_SIGNER_IMPL[spec.algorithm].getPublicKey(secretKey);
  if (!isCanonicalPqcPublicKey(spec.algorithm, publicKey)) {
    throw new Error(`Derived non-canonical public key for ${spec.name}`);
  }
  return publicKey;
}

export function signPqc(
  algorithm: SupportedKeyAlgorithm,
  message: Uint8Array,
  secretKey: Uint8Array
): Uint8Array {
  const spec = getSpec(algorithm);
  if (!(message instanceof Uint8Array)) {
    throw new TypeError('Message must be a Uint8Array');
  }
  if (!isCanonicalPqcSecretKey(spec.algorithm, secretKey)) {
    throw new Error(`Invalid secret key for ${spec.name}`);
  }
  // Pure FIPS 204 / FIPS 205 requires empty context (ctx = ""), so omit context option.
  const signature = PQC_SIGNER_IMPL[spec.algorithm].sign(message, secretKey);
  if (!isCanonicalPqcSignature(spec.algorithm, signature)) {
    throw new Error(`Generated non-canonical signature for ${spec.name}`);
  }
  return signature;
}

export function verifyPqcSignature(
  algorithm: number,
  rawPublicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array
): boolean {
  try {
    if (!isSupportedKeyAlgorithm(algorithm)) return false;
    if (!(message instanceof Uint8Array)) return false;
    if (!isCanonicalPqcPublicKey(algorithm, rawPublicKey)) return false;
    if (!isCanonicalPqcSignature(algorithm, signature)) return false;
    return PQC_SIGNER_IMPL[algorithm].verify(signature, message, rawPublicKey);
  } catch {
    return false;
  }
}
