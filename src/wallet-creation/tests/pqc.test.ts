import { mnemonicToSeedSync } from 'bip39';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import {
  deriveMerkleWalletAddress,
  derivePqcAccountMaterial,
  KEY_ALGORITHM,
  MULTI_PQC_HD_V1,
  PqcKey,
  PqcWallet,
  SUPPORTED_KEY_ALGORITHMS,
  verifyDirectKeyBinding,
  verifyPqcSignature,
  verifyWalletMerkleProof,
  WALLET_HASH
} from '../../../wallet.js';

const TEST_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('Multi-PQC HD, PqcKey, and PqcWallet', () => {
  it('derives deterministic keygenSeed and leafSalt across all 9 algorithms', () => {
    const seed = mnemonicToSeedSync(TEST_MNEMONIC);
    const preserved = seed.slice();

    const first = derivePqcAccountMaterial(seed, {
      algorithm: KEY_ALGORITHM.ML_DSA_65,
      accountIndex: 0
    });
    const repeat = derivePqcAccountMaterial(seed, {
      algorithm: KEY_ALGORITHM.ML_DSA_65,
      accountIndex: 0
    });
    const nextIdx = derivePqcAccountMaterial(seed, {
      algorithm: KEY_ALGORITHM.ML_DSA_65,
      accountIndex: 1
    });
    const otherAlgo = derivePqcAccountMaterial(seed, {
      algorithm: KEY_ALGORITHM.ML_DSA_44,
      accountIndex: 0
    });

    expect(first.keygenSeed).toEqual(repeat.keygenSeed);
    expect(first.leafSalt).toEqual(repeat.leafSalt);
    expect(first.leafSalt).toHaveLength(32);
    expect(first.keygenSeed).not.toEqual(first.leafSalt);
    expect(nextIdx.keygenSeed).not.toEqual(first.keygenSeed);
    expect(nextIdx.leafSalt).not.toEqual(first.leafSalt);
    expect(otherAlgo.leafSalt).not.toEqual(first.leafSalt);
    expect(seed).toEqual(preserved);
  });

  it.each(SUPPORTED_KEY_ALGORITHMS)(
    'generates, derives HD, backs up v3, restores, and signs for PqcKey algorithm %i',
    async algo => {
      const generated = PqcKey.generate({
        algorithm: algo,
        walletHash: WALLET_HASH.SHA3_256,
        networkName: 'kal_proto'
      });
      expect(generated.algorithm).toBe(algo);
      expect(generated.address).toBe(generated.walletAddress);
      expect(generated.leafIndex).toBe(0);
      expect(generated.merkleProof).toHaveLength(0);
      if (algo === KEY_ALGORITHM.FN_DSA_512 || algo === KEY_ALGORITHM.FN_DSA_1024) {
        expect(generated.variant).toBe(algo);
      } else {
        expect(generated.variant).toBeUndefined();
      }

      const backup = JSON.parse(JSON.stringify(generated.exportBackup()));
      expect(backup.version).toBe(3);
      expect(JSON.stringify(generated)).not.toContain(backup.secretKey);

      const restored = PqcKey.restore(backup);
      expect(restored.walletAddress).toBe(generated.walletAddress);
      expect(restored.merkleRoot).toEqual(generated.merkleRoot);
      expect(restored.leafSalt).toEqual(generated.leafSalt);

      const msg = Uint8Array.of(1, 2, 3, algo);
      const sig = await restored.sign(msg);
      expect(verifyPqcSignature(algo, generated.rawPublicKey, msg, sig)).toBe(true);

      const chainId = new Uint8Array(32).fill(0x42);
      const binding = await restored.signDirectKeyBinding({ chainId, baseNonce: 3n });
      expect(
        verifyDirectKeyBinding(
          {
            chainId,
            walletAddress: bs58.decode(restored.walletAddress),
            baseNonce: 3n,
            algorithm: algo,
            rawPublicKey: restored.rawPublicKey,
            bindingNonce: binding.bindingNonce
          },
          binding.ownershipSignature
        )
      ).toBe(true);

      const regInput = restored.toRegistrationInput();
      expect(regInput.walletHash).toBe(WALLET_HASH.SHA3_256);
      expect(regInput.multiPqc.initialKey.algorithm).toBe(algo);
      expect(regInput.multiPqc.merkleRoot).toEqual(restored.merkleRoot);

      const actInput = restored.toActivateKeyInput();
      expect(actInput.walletAddress).toBe(restored.walletAddress);
      expect(actInput.key.algorithm).toBe(algo);
      expect(actInput.expectedMerkleRoot).toEqual(restored.merkleRoot);
    }
  );

  it('recovers deterministic PqcKey via fromMnemonic and rejects tampered v3 backups', () => {
    expect(MULTI_PQC_HD_V1).toBe('Kalvora Multi-PQC HD v1');
    const k1 = PqcKey.fromMnemonic(TEST_MNEMONIC, {
      algorithm: KEY_ALGORITHM.ML_DSA_87,
      accountIndex: 2,
      walletHash: WALLET_HASH.BLAKE3_512
    });
    const k2 = PqcKey.fromMnemonic(TEST_MNEMONIC, {
      algorithm: KEY_ALGORITHM.ML_DSA_87,
      accountIndex: 2,
      walletHash: WALLET_HASH.BLAKE3_512,
      networkName: 'kal_proto'
    });
    expect(k1.walletAddress).toBe(k2.walletAddress);
    expect(k1.rawPublicKey).toEqual(k2.rawPublicKey);

    const backup = k1.exportBackup();
    expect(() => PqcKey.restore({ ...backup, walletAddress: '1'.repeat(32) })).toThrow();
    expect(() =>
      PqcKey.restore({ ...backup, leafSalt: 'ff'.repeat(32) })
    ).toThrow();
    expect(() =>
      PqcKey.restore({ ...backup, merkleRoot: '00'.repeat(32) })
    ).toThrow();
  });

  it('creates multi-key PqcWallet sharing one Merkle tree and walletAddress', async () => {
    const selected = [
      KEY_ALGORITHM.SLH_DSA_SHA2_128S,
      KEY_ALGORITHM.ML_DSA_65,
      KEY_ALGORITHM.FN_DSA_1024
    ] as const;

    const wallet = PqcWallet.fromMnemonic(TEST_MNEMONIC, {
      algorithms: selected,
      accountIndex: 0,
      walletHash: WALLET_HASH.BLAKE3_256
    });
    const repeat = PqcWallet.fromMnemonic(TEST_MNEMONIC, {
      algorithms: [...selected].reverse(),
      accountIndex: 0,
      walletHash: WALLET_HASH.BLAKE3_256
    });

    expect(wallet.walletAddress).toBe(repeat.walletAddress);
    expect(wallet.merkleRoot).toEqual(repeat.merkleRoot);
    expect(wallet.depth).toBe(2);
    expect(wallet.algorithms).toEqual([
      KEY_ALGORITHM.FN_DSA_1024,
      KEY_ALGORITHM.ML_DSA_65,
      KEY_ALGORITHM.SLH_DSA_SHA2_128S
    ]);

    expect(bs58.encode(deriveMerkleWalletAddress(wallet.merkleRoot, wallet.walletHash))).toBe(
      wallet.walletAddress
    );

    for (const key of wallet.keys) {
      expect(key.walletAddress).toBe(wallet.walletAddress);
      expect(key.merkleRoot).toEqual(wallet.merkleRoot);
      expect(
        verifyWalletMerkleProof({
          algorithm: key.algorithm,
          rawPublicKey: key.rawPublicKey,
          leafSalt: key.leafSalt,
          leafIndex: key.leafIndex,
          merkleProof: key.merkleProof,
          expectedRoot: wallet.merkleRoot
        })
      ).toBe(true);
    }

    const reg = wallet.getRegistrationInput(KEY_ALGORITHM.FN_DSA_1024);
    expect(reg.multiPqc.initialKey.algorithm).toBe(KEY_ALGORITHM.FN_DSA_1024);
    const act = wallet.getActivationInput(KEY_ALGORITHM.SLH_DSA_SHA2_128S);
    expect(act.key.algorithm).toBe(KEY_ALGORITHM.SLH_DSA_SHA2_128S);
    expect(act.leafIndex).toBe(2);

    const restoredWallet = PqcWallet.restore(wallet.exportBackups());
    expect(restoredWallet.walletAddress).toBe(wallet.walletAddress);
    expect(restoredWallet.algorithms).toEqual(wallet.algorithms);

    const msg = Uint8Array.of(9, 8, 7);
    const sig = await restoredWallet.getKey(KEY_ALGORITHM.ML_DSA_65).sign(msg);
    expect(
      verifyPqcSignature(
        KEY_ALGORITHM.ML_DSA_65,
        wallet.getKey(KEY_ALGORITHM.ML_DSA_65).rawPublicKey,
        msg,
        sig
      )
    ).toBe(true);
  });
});
