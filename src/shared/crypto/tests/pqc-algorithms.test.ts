import { describe, expect, it } from 'vitest';

import {
  getPqcPublicKey,
  isCanonicalPqcPublicKey,
  isCanonicalPqcSecretKey,
  isCanonicalPqcSignature,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  keygenPqc,
  PQC_ALGORITHM_SPEC,
  pqcAlgorithmName,
  pqcCpuWeight,
  pqcPublicKeySize,
  pqcSecretKeySize,
  pqcSeedSize,
  pqcSignatureSize,
  signPqc,
  SUPPORTED_KEY_ALGORITHMS,
  verifyPqcSignature
} from '../pqc-algorithms.js';

describe('PQC 9-algorithm suite', () => {
  it('exposes exact parameter specs for algorithms 1..9', () => {
    expect(SUPPORTED_KEY_ALGORITHMS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(isSupportedKeyAlgorithm(0)).toBe(false);
    expect(isSupportedKeyAlgorithm(10)).toBe(false);
    expect(isSupportedKeyAlgorithm(1.5)).toBe(false);
    expect(isSupportedKeyAlgorithm('1')).toBe(false);

    for (const algo of SUPPORTED_KEY_ALGORITHMS) {
      expect(isSupportedKeyAlgorithm(algo)).toBe(true);
      const spec = PQC_ALGORITHM_SPEC[algo];
      expect(pqcAlgorithmName(algo)).toBe(spec.name);
      expect(pqcPublicKeySize(algo)).toBe(spec.publicKeyBytes);
      expect(pqcSecretKeySize(algo)).toBe(spec.secretKeyBytes);
      expect(pqcSignatureSize(algo)).toBe(spec.signatureBytes);
      expect(pqcCpuWeight(algo)).toBe(spec.cpuWeight);
      expect(pqcSeedSize(algo)).toBe(spec.seedBytes);
    }
  });

  it.each(SUPPORTED_KEY_ALGORITHMS)(
    'generates, derives PK, signs and verifies for KeyAlgorithm %i',
    algo => {
      const seed = new Uint8Array(pqcSeedSize(algo)).fill(algo + 0x10);
      const kp1 = keygenPqc(algo, seed);
      const kp2 = keygenPqc(algo, seed);
      expect(kp1.publicKey).toEqual(kp2.publicKey);
      expect(kp1.secretKey).toEqual(kp2.secretKey);
      expect(isCanonicalPqcPublicKey(algo, kp1.publicKey)).toBe(true);
      expect(isCanonicalPqcSecretKey(algo, kp1.secretKey)).toBe(true);
      expect(getPqcPublicKey(algo, kp1.secretKey)).toEqual(kp1.publicKey);

      const message = Uint8Array.of(0x4b, 0x41, 0x4c, algo);
      const sig = signPqc(algo, message, kp1.secretKey);
      expect(isCanonicalPqcSignature(algo, sig)).toBe(true);
      expect(verifyPqcSignature(algo, kp1.publicKey, message, sig)).toBe(true);

      // Mutated message fails
      const badMsg = message.slice();
      badMsg[0] = (badMsg[0] as number) ^ 0xff;
      expect(verifyPqcSignature(algo, kp1.publicKey, badMsg, sig)).toBe(false);

      // Mutated signature fails
      const badSig = sig.slice();
      const mid = Math.floor(badSig.length / 2);
      badSig[mid] = (badSig[mid] as number) ^ 0x01;
      expect(verifyPqcSignature(algo, kp1.publicKey, message, badSig)).toBe(false);

      // Cross-algorithm rejection across all other 8 algorithms
      for (const otherAlgo of SUPPORTED_KEY_ALGORITHMS) {
        if (otherAlgo === algo) continue;
        expect(verifyPqcSignature(otherAlgo, kp1.publicKey, message, sig)).toBe(false);
      }
    }
  );

  it('validates canonical headers and FN-DSA 14-bit coefficients', () => {
    for (const algo of [KEY_ALGORITHM.FN_DSA_512, KEY_ALGORITHM.FN_DSA_1024] as const) {
      const kp = keygenPqc(algo);
      expect(isCanonicalPqcPublicKey(algo, kp.publicKey)).toBe(true);

      // Bad PK header
      const badHeaderPk = kp.publicKey.slice();
      badHeaderPk[0] = 0x00;
      expect(isCanonicalPqcPublicKey(algo, badHeaderPk)).toBe(false);

      // Out-of-range 14-bit coefficient (>= 12289)
      const badCoeffPk = kp.publicKey.slice();
      badCoeffPk[1] = 0xff;
      badCoeffPk[2] = 0xff;
      expect(isCanonicalPqcPublicKey(algo, badCoeffPk)).toBe(false);

      // Bad SK header
      const badSk = kp.secretKey.slice();
      badSk[0] = 0x00;
      expect(isCanonicalPqcSecretKey(algo, badSk)).toBe(false);
      expect(() => signPqc(algo, Uint8Array.of(1), badSk)).toThrow();

      // Bad Sig header
      const sig = signPqc(algo, Uint8Array.of(1, 2, 3), kp.secretKey);
      const badSig = sig.slice();
      badSig[0] = 0x00;
      expect(isCanonicalPqcSignature(algo, badSig)).toBe(false);
      expect(verifyPqcSignature(algo, kp.publicKey, Uint8Array.of(1, 2, 3), badSig)).toBe(false);
    }

    // Wrong length rejected
    expect(isCanonicalPqcPublicKey(KEY_ALGORITHM.ML_DSA_44, new Uint8Array(10))).toBe(false);
    expect(isCanonicalPqcSecretKey(KEY_ALGORITHM.ML_DSA_44, new Uint8Array(10))).toBe(false);
    expect(isCanonicalPqcSignature(KEY_ALGORITHM.ML_DSA_44, new Uint8Array(10))).toBe(false);
    expect(verifyPqcSignature(0, new Uint8Array(32), Uint8Array.of(1), new Uint8Array(64))).toBe(false);
  });
});
