import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';

import { WalletRegistrationSchema } from '../../../../proto/generated/txn_pb.js';
import {
  KEY_ALGORITHM,
  keygenPqc,
  PQC_ALGORITHM_SPEC,
  SUPPORTED_KEY_ALGORITHMS,
  type SupportedKeyAlgorithm,
  verifyPqcSignature
} from '../pqc-algorithms.js';
import { WALLET_HASH } from '../wallet-address.js';
import {
  buildWalletMerkleTree,
  computeDirectKeyBindingDigest,
  computeWalletLeafHash,
  computeWalletNodeHash,
  deriveMerkleWalletAddress,
  deriveSingleKeyMerkleAddress,
  deriveSingleKeyMerkleRoot,
  emptyWalletLeafHash,
  isZeroMerkleRoot,
  signDirectKeyBinding,
  verifyDirectKeyBinding,
  verifyWalletMerkleProof,
  ZERO_LEAF_SALT
} from '../wallet-merkle.js';

import vectors from './fixtures/falcon_wallet_vectors.json';

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function syntheticPublicKey(algo: SupportedKeyAlgorithm, fill = 0x11): Uint8Array {
  const spec = PQC_ALGORITHM_SPEC[algo];
  const pk = new Uint8Array(spec.publicKeyBytes);
  if (spec.publicKeyHeader !== undefined) {
    pk[0] = spec.publicKeyHeader;
    return pk;
  }
  pk.fill(fill);
  return pk;
}

describe('Wallet Merkle tree & golden vectors', () => {
  it('matches a45fabf8 falcon_wallet_vectors.json Merkle roots, all 11 addresses, and signed_registration', () => {
    expect(vectors.single_wallets).toHaveLength(2);

    for (const entry of vectors.single_wallets) {
      const algo = entry.algorithm === 'FN_DSA_512' ? KEY_ALGORITHM.FN_DSA_512 : KEY_ALGORITHM.FN_DSA_1024;
      const rawPk = hexToBytes(entry.raw_public_key);
      const leafSalt = hexToBytes(entry.leaf_salt);
      const expectedRoot = hexToBytes(entry.merkle_root);

      const tree = buildWalletMerkleTree([{ algorithm: algo, rawPublicKey: rawPk, leafSalt }]);
      expect(tree.depth).toBe(0);
      expect(tree.root).toEqual(expectedRoot);
      expect(deriveSingleKeyMerkleRoot(algo, rawPk, leafSalt)).toEqual(expectedRoot);
      expect(tree.leaves[0]?.merkleProof).toEqual([]);
      expect(
        verifyWalletMerkleProof({
          algorithm: algo,
          rawPublicKey: rawPk,
          leafSalt,
          leafIndex: 0,
          merkleProof: [],
          expectedRoot
        })
      ).toBe(true);

      for (const [whName, whId] of Object.entries(WALLET_HASH)) {
        const derived = deriveMerkleWalletAddress(expectedRoot, whId);
        const derivedSingle = deriveSingleKeyMerkleAddress(algo, rawPk, { leafSalt, walletHash: whId });
        expect(derivedSingle).toEqual(derived);
        expect(Buffer.from(derived).toString('hex')).toBe(
          entry.addresses[whName as keyof typeof entry.addresses]
        );
      }

      const wire = hexToBytes(entry.signed_registration);
      const txn = fromBinary(WalletRegistrationSchema, wire);
      expect(toBinary(WalletRegistrationSchema, txn)).toEqual(wire);
      expect(txn.identity.case).toBe('multiPqc');
      if (txn.identity.case !== 'multiPqc') throw new Error('expected multiPqc');
      expect(txn.identity.value.merkleRoot).toEqual(expectedRoot);
      expect(txn.identity.value.initialKey?.algorithm).toBe(algo);
      expect(txn.identity.value.initialKey?.rawPublicKey).toEqual(rawPk);
      expect(txn.identity.value.leafSalt).toEqual(leafSalt);
      expect(txn.identity.value.leafIndex).toBe(0);
      expect(txn.identity.value.merkleProof).toEqual([]);

      const base = txn.base;
      expect(base).toBeDefined();
      if (!base) throw new Error('missing base');
      expect(base.signatureAlgorithm).toBe(algo);

      const recordedHash = base.hash;
      delete base.hash;
      expect(sha3_256(toBinary(WalletRegistrationSchema, txn))).toEqual(recordedHash);

      const sig = base.signature;
      delete base.signature;
      delete base.feePayer;
      if (base.publicKey) base.publicKey.multisigSignatures = [];
      const preimage = toBinary(WalletRegistrationSchema, txn);
      expect(verifyPqcSignature(algo, rawPk, preimage, sig)).toBe(true);
      expect(verifyPqcSignature(algo, rawPk, wire, sig)).toBe(false);
    }
  });

  it('builds and verifies Merkle depths 0, 2, and 4 and rejects tampering', () => {
    const empty = emptyWalletLeafHash();
    expect(empty).toEqual(sha3_256(Buffer.concat([Uint8Array.of(0x00), utf8ToBytes('KAL_KEY_EMPTY_V1')])));

    // Depth 0
    const pk1 = syntheticPublicKey(KEY_ALGORITHM.FN_DSA_512);
    const salt1 = new Uint8Array(32).fill(0x01);
    const t1 = buildWalletMerkleTree([{ algorithm: KEY_ALGORITHM.FN_DSA_512, rawPublicKey: pk1, leafSalt: salt1 }]);
    expect(t1.depth).toBe(0);
    expect(t1.root).toEqual(computeWalletLeafHash(KEY_ALGORITHM.FN_DSA_512, pk1, salt1));
    expect(t1.leaves[0]?.merkleProof).toEqual([]);
    expect(
      verifyWalletMerkleProof({
        algorithm: KEY_ALGORITHM.FN_DSA_512,
        rawPublicKey: pk1,
        leafSalt: salt1,
        leafIndex: 0,
        merkleProof: [],
        expectedRoot: t1.root
      })
    ).toBe(true);

    // Depth 2 (3 keys inserted out of order + 1 EmptyLeaf)
    const e6 = {
      algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S,
      rawPublicKey: syntheticPublicKey(KEY_ALGORITHM.SLH_DSA_SHA2_128S, 0x61),
      leafSalt: new Uint8Array(32).fill(0x06)
    };
    const e1 = {
      algorithm: KEY_ALGORITHM.FN_DSA_512,
      rawPublicKey: pk1,
      leafSalt: salt1
    };
    const e3 = {
      algorithm: KEY_ALGORITHM.ML_DSA_44,
      rawPublicKey: syntheticPublicKey(KEY_ALGORITHM.ML_DSA_44, 0x31),
      leafSalt: new Uint8Array(32).fill(0x03)
    };
    const t3 = buildWalletMerkleTree([e6, e1, e3]);
    expect(t3.depth).toBe(2);
    expect(t3.leaves.map(l => l.algorithm)).toEqual([1, 3, 6]);
    const l1 = computeWalletLeafHash(e1.algorithm, e1.rawPublicKey, e1.leafSalt);
    const l3 = computeWalletLeafHash(e3.algorithm, e3.rawPublicKey, e3.leafSalt);
    const l6 = computeWalletLeafHash(e6.algorithm, e6.rawPublicKey, e6.leafSalt);
    const expectedT3Root = computeWalletNodeHash(
      computeWalletNodeHash(l1, l3),
      computeWalletNodeHash(l6, empty)
    );
    expect(t3.root).toEqual(expectedT3Root);
    for (const lp of t3.leaves) {
      expect(lp.merkleProof).toHaveLength(2);
      expect(
        verifyWalletMerkleProof({
          ...lp,
          expectedRoot: t3.root
        })
      ).toBe(true);
    }

    // Depth 4 (all 9 algorithms inserted in reverse order)
    const all9 = [...SUPPORTED_KEY_ALGORITHMS]
      .reverse()
      .map(algo => ({
        algorithm: algo,
        rawPublicKey: syntheticPublicKey(algo, 0x20 + algo),
        leafSalt: new Uint8Array(32).fill(algo)
      }));
    const t9 = buildWalletMerkleTree(all9);
    expect(t9.depth).toBe(4);
    expect(t9.leaves.map(l => l.algorithm)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    t9.leaves.forEach((lp, idx) => {
      expect(lp.leafIndex).toBe(idx);
      expect(lp.merkleProof).toHaveLength(4);
      expect(verifyWalletMerkleProof({ ...lp, expectedRoot: t9.root })).toBe(true);
    });

    // Tamper rejections against depth-4 tree
    const target = t9.leaves[5]!;
    expect(target.algorithm).toBe(KEY_ALGORITHM.SLH_DSA_SHA2_128S);

    // 1. Bad salt
    const badSalt = target.leafSalt.slice();
    badSalt[0] = (badSalt[0] as number) ^ 0x01;
    expect(verifyWalletMerkleProof({ ...target, leafSalt: badSalt, expectedRoot: t9.root })).toBe(false);
    expect(verifyWalletMerkleProof({ ...target, leafSalt: target.leafSalt.subarray(0, 31), expectedRoot: t9.root })).toBe(false);

    // 2. Bad sibling
    const badProof = target.merkleProof.map(p => p.slice());
    badProof[0]![31] = (badProof[0]![31] as number) ^ 0x80;
    expect(verifyWalletMerkleProof({ ...target, merkleProof: badProof, expectedRoot: t9.root })).toBe(false);

    // 3. Bad leafIndex
    expect(verifyWalletMerkleProof({ ...target, leafIndex: target.leafIndex ^ 1, expectedRoot: t9.root })).toBe(false);
    expect(verifyWalletMerkleProof({ ...target, leafIndex: 16, expectedRoot: t9.root })).toBe(false);

    // 4. Cross-algorithm 32B PK substitution (6 -> 8)
    expect(
      verifyWalletMerkleProof({
        ...target,
        algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128F,
        expectedRoot: t9.root
      })
    ).toBe(false);

    // 5. Zero root rejected
    expect(isZeroMerkleRoot(new Uint8Array(32))).toBe(true);
    expect(verifyWalletMerkleProof({ ...target, expectedRoot: new Uint8Array(32) })).toBe(false);
    expect(() => deriveMerkleWalletAddress(new Uint8Array(32))).toThrow();

    // 6. Corrupted rawPublicKey rejected
    const badPk = target.rawPublicKey.slice();
    badPk[0] = (badPk[0] as number) ^ 0x01;
    expect(verifyWalletMerkleProof({ ...target, rawPublicKey: badPk, expectedRoot: t9.root })).toBe(false);

    // 7. Empty / duplicate algorithm rejected
    expect(() => buildWalletMerkleTree([])).toThrow();
    expect(() =>
      buildWalletMerkleTree([
        { algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S, rawPublicKey: syntheticPublicKey(KEY_ALGORITHM.SLH_DSA_SHA2_128S, 1), leafSalt: ZERO_LEAF_SALT },
        { algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S, rawPublicKey: syntheticPublicKey(KEY_ALGORITHM.SLH_DSA_SHA2_128S, 2), leafSalt: salt1 }
      ])
    ).toThrow();
  });

  it('computes, signs, and verifies DirectKeyBinding digests with full tamper sensitivity', () => {
    const chainId = utf8ToBytes('kal_proto');
    const walletAddress = new Uint8Array(32).fill(0xaa);
    const baseNonce = 7;
    const algorithm = KEY_ALGORITHM.ML_DSA_44;
    const kp = keygenPqc(algorithm);
    const bindingNonce = new Uint8Array(32).fill(0xbb);

    const params = {
      chainId,
      walletAddress,
      baseNonce,
      algorithm,
      rawPublicKey: kp.publicKey,
      bindingNonce
    };

    const digest = computeDirectKeyBindingDigest(params);
    expect(digest).toHaveLength(32);

    const sig = signDirectKeyBinding(params, kp.secretKey);
    expect(verifyDirectKeyBinding(params, sig)).toBe(true);

    // Tamper sensitivity across every parameter
    expect(verifyDirectKeyBinding({ ...params, chainId: utf8ToBytes('kal_main') }, sig)).toBe(false);
    expect(verifyDirectKeyBinding({ ...params, walletAddress: new Uint8Array(32).fill(0xac) }, sig)).toBe(false);
    expect(verifyDirectKeyBinding({ ...params, baseNonce: 8n }, sig)).toBe(false);
    const tamperedBn = bindingNonce.slice();
    tamperedBn[0] = (tamperedBn[0] as number) ^ 0x01;
    expect(verifyDirectKeyBinding({ ...params, bindingNonce: tamperedBn }, sig)).toBe(false);

    // Cross-algorithm 32B PK check (128S vs 128F)
    const slh = keygenPqc(KEY_ALGORITHM.SLH_DSA_SHA2_128S);
    const slhParams = {
      chainId,
      walletAddress,
      baseNonce,
      algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S,
      rawPublicKey: slh.publicKey,
      bindingNonce
    };
    const slhDigest = computeDirectKeyBindingDigest(slhParams);
    const otherDigest = computeDirectKeyBindingDigest({
      ...slhParams,
      algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128F
    });
    expect(slhDigest).not.toEqual(otherDigest);

    // Invalid params rejected
    expect(() => computeDirectKeyBindingDigest({ ...params, chainId: new Uint8Array(0) })).toThrow();
    expect(() => computeDirectKeyBindingDigest({ ...params, walletAddress: new Uint8Array(0) })).toThrow();
    expect(() => computeDirectKeyBindingDigest({ ...params, baseNonce: 0 })).toThrow();
    expect(() => computeDirectKeyBindingDigest({ ...params, bindingNonce: new Uint8Array(31) })).toThrow();
  });
});
