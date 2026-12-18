import { toBinary } from '@bufbuild/protobuf';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import { TRANSACTION_TYPE, WalletHash } from '../../../proto/generated/txn_pb.js';
import {
  KEY_ALGORITHM,
  keygenPqc,
  SUPPORTED_KEY_ALGORITHMS,
  type SupportedKeyAlgorithm
} from '../../shared/crypto/pqc-algorithms.js';
import {
  deriveMerkleWalletAddress,
  verifyDirectKeyBinding,
  verifyWalletMerkleProof
} from '../../shared/crypto/wallet-merkle.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { PqcKey, PqcWallet } from '../../wallet-creation/pqc.js';
import {
  buildActivateWalletKey,
  buildUpdateWalletKeys,
  buildWalletRegistration,
  createSignedDirectKeyBinding
} from '../index.js';

const chainId = deriveChainId('kal_proto', '47'.repeat(32));
const OFFLINE = {
  nonce: 1,
  feeAmountParts: '100',
  grpcConfig: { transactionContext: { chainId } }
};

describe('Multi-PQC wallet registration and key lifecycle builders', () => {
  it('builds WalletRegistration (multiPqc) for every supported KeyAlgorithm', async () => {
    for (const algorithm of SUPPORTED_KEY_ALGORITHMS) {
      const key = PqcKey.generate({ algorithm, walletHash: WalletHash.SHA3_256 });
      const reg = await buildWalletRegistration(key.toRegistrationInput(), OFFLINE);
      expect(reg.base?.intendedType).toBe(TRANSACTION_TYPE.REGISTER_WALLET_TYPE);
      expect(reg.base?.signatureAlgorithm).toBe(algorithm);
      expect(reg.base?.publicKey?.walletAddress).toEqual(bs58.decode(key.walletAddress));
      expect(reg.walletHash).toBe(WalletHash.SHA3_256);
      expect(reg.identity.case).toBe('multiPqc');
      if (reg.identity.case !== 'multiPqc') throw new Error('Expected multiPqc');
      expect(reg.identity.value.initialKey?.algorithm).toBe(algorithm);
      expect(reg.identity.value.initialKey?.rawPublicKey).toEqual(key.rawPublicKey);
      expect(reg.identity.value.merkleRoot).toEqual(key.merkleRoot);
    }
  });

  it('validates Merkle proofs and rejects expiresAt on multiPqc WalletRegistration', async () => {
    const wallet = PqcWallet.generate({
      algorithms: [KEY_ALGORITHM.FN_DSA_512, KEY_ALGORITHM.ML_DSA_65, KEY_ALGORITHM.SLH_DSA_SHA2_128S],
      walletHash: WalletHash.BLAKE3_512
    });
    const input = wallet.getRegistrationInput(KEY_ALGORITHM.ML_DSA_65);
    const reg = await buildWalletRegistration(input, OFFLINE);
    expect(reg.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.ML_DSA_65);
    expect(reg.base?.publicKey?.walletAddress).toEqual(
      deriveMerkleWalletAddress(input.multiPqc.merkleRoot, WalletHash.BLAKE3_512)
    );
    if (reg.identity.case !== 'multiPqc') throw new Error('Expected multiPqc');
    expect(reg.identity.value.merkleProof).toHaveLength(2);
    expect(verifyWalletMerkleProof({
      algorithm: reg.identity.value.initialKey!.algorithm,
      rawPublicKey: reg.identity.value.initialKey!.rawPublicKey,
      leafSalt: reg.identity.value.leafSalt,
      leafIndex: reg.identity.value.leafIndex,
      merkleProof: reg.identity.value.merkleProof,
      expectedRoot: reg.identity.value.merkleRoot
    })).toBe(true);

    // Reject expiresAt on multiPqc
    await expect(buildWalletRegistration(input, {
      ...OFFLINE,
      expiresAt: new Date(Date.now() + 60_000),
      grpcConfig: { transactionContext: { chainId, validatorVersion: 200044 } }
    })).rejects.toThrow('qualifying multisig policy');

    // Tampered Merkle proof rejected
    const badProof = input.multiPqc.merkleProof.map(p => p.slice());
    badProof[0]![0]! ^= 1;
    await expect(buildWalletRegistration({
      ...input,
      multiPqc: { ...input.multiPqc, merkleProof: badProof }
    }, OFFLINE)).rejects.toThrow('Invalid MultiKeyRegistration Merkle proof');

    // Zero root rejected
    await expect(buildWalletRegistration({
      ...input,
      multiPqc: { ...input.multiPqc, merkleRoot: new Uint8Array(32) }
    }, OFFLINE)).rejects.toThrow('32 non-zero');
  });

  it('builds ActivateWalletKeyTXN (type 26) and rejects invalid bounds and expiresAt', async () => {
    const wallet = PqcWallet.generate({
      algorithms: [
        KEY_ALGORITHM.FN_DSA_512,
        KEY_ALGORITHM.FN_DSA_1024,
        KEY_ALGORITHM.ML_DSA_44,
        KEY_ALGORITHM.ML_DSA_65,
        KEY_ALGORITHM.ML_DSA_87,
        KEY_ALGORITHM.SLH_DSA_SHA2_128S,
        KEY_ALGORITHM.SLH_DSA_SHA2_192S,
        KEY_ALGORITHM.SLH_DSA_SHA2_128F,
        KEY_ALGORITHM.SLH_DSA_SHA2_256S
      ]
    });
    const activation = wallet.getActivationInput(KEY_ALGORITHM.SLH_DSA_SHA2_192S);
    const txn = await buildActivateWalletKey(activation, { ...OFFLINE, nonce: 2 });
    expect(txn.base?.intendedType).toBe(TRANSACTION_TYPE.ACTIVATE_WALLET_KEY_TYPE);
    expect(txn.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.SLH_DSA_SHA2_192S);
    expect(txn.key?.algorithm).toBe(KEY_ALGORITHM.SLH_DSA_SHA2_192S);
    expect(txn.merkleProof).toHaveLength(4);
    expect(toBinary(txn.$typeName === 'kal_txn.ActivateWalletKeyTXN' ? (await import('../../../proto/generated/txn_pb.js')).ActivateWalletKeyTXNSchema : never(), txn).length).toBeGreaterThan(0);

    await expect(buildActivateWalletKey(activation, {
      ...OFFLINE,
      nonce: 2,
      expiresAt: new Date(Date.now() + 60_000),
      grpcConfig: { transactionContext: { chainId, validatorVersion: 200044 } }
    })).rejects.toThrow('expiresAt');

    await expect(buildActivateWalletKey({
      ...activation,
      leafSalt: new Uint8Array(31)
    }, { ...OFFLINE, nonce: 2 })).rejects.toThrow('32 bytes');

    await expect(buildActivateWalletKey({
      ...activation,
      merkleProof: Array.from({ length: 9 }, () => new Uint8Array(32))
    }, { ...OFFLINE, nonce: 2 })).rejects.toThrow('depth');

    await expect(buildActivateWalletKey({
      ...activation,
      leafIndex: 16
    }, { ...OFFLINE, nonce: 2 })).rejects.toThrow('leafIndex');

    await expect(buildActivateWalletKey({
      ...activation,
      expectedMerkleRoot: new Uint8Array(32).fill(9)
    }, { ...OFFLINE, nonce: 2 })).rejects.toThrow('Merkle proof');
  });

  it('builds UpdateWalletKeysTXN (type 27) and validates mutations, disjoint algorithms, and DirectKeyBinding', async () => {
    const owner = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 });
    const addKey = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 });
    const rotateKp = keygenPqc(KEY_ALGORITHM.FN_DSA_1024);
    const walletBytes = bs58.decode(owner.walletAddress);

    const addBinding = await createSignedDirectKeyBinding({
      chainId,
      walletAddress: owner.walletAddress,
      baseNonce: 3n,
      algorithm: KEY_ALGORITHM.ML_DSA_65,
      rawPublicKey: addKey.rawPublicKey
    }, addKey);
    const rotateBinding = await createSignedDirectKeyBinding({
      chainId,
      walletAddress: walletBytes,
      baseNonce: 3n,
      algorithm: KEY_ALGORITHM.FN_DSA_1024,
      rawPublicKey: rotateKp.publicKey
    }, rotateKp.secretKey);

    expect(verifyDirectKeyBinding({
      chainId,
      walletAddress: walletBytes,
      baseNonce: 3n,
      algorithm: KEY_ALGORITHM.ML_DSA_65,
      rawPublicKey: addKey.rawPublicKey,
      bindingNonce: addBinding.bindingNonce
    }, addBinding.ownershipSignature)).toBe(true);

    const txn = await buildUpdateWalletKeys({
      walletAddress: owner.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_1024,
      newMerkleRoot: new Uint8Array(32).fill(0x55),
      addKeys: [addBinding],
      rotateKeys: [rotateBinding],
      removeAlgorithms: [KEY_ALGORITHM.SLH_DSA_SHA2_128S]
    }, { ...OFFLINE, nonce: 3 });

    expect(txn.base?.intendedType).toBe(TRANSACTION_TYPE.UPDATE_WALLET_KEYS_TYPE);
    expect(txn.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.FN_DSA_1024);
    expect(txn.addKeys).toHaveLength(1);
    expect(txn.rotateKeys).toHaveLength(1);
    expect(txn.removeAlgorithms).toEqual([KEY_ALGORITHM.SLH_DSA_SHA2_128S]);

    // Empty mutation rejected
    await expect(buildUpdateWalletKeys({
      walletAddress: owner.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_1024
    }, { ...OFFLINE, nonce: 3 })).rejects.toThrow('at least one mutation');

    // newMerkleRoot + clearMerkleRoot mutually exclusive
    await expect(buildUpdateWalletKeys({
      walletAddress: owner.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_1024,
      newMerkleRoot: new Uint8Array(32).fill(1),
      clearMerkleRoot: true
    }, { ...OFFLINE, nonce: 3 })).rejects.toThrow('mutually exclusive');

    // Zero newMerkleRoot rejected
    await expect(buildUpdateWalletKeys({
      walletAddress: owner.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_1024,
      newMerkleRoot: new Uint8Array(32)
    }, { ...OFFLINE, nonce: 3 })).rejects.toThrow('32 non-zero');

    // Duplicate algorithm across addKeys and removeAlgorithms rejected
    await expect(buildUpdateWalletKeys({
      walletAddress: owner.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_1024,
      addKeys: [addBinding],
      removeAlgorithms: [KEY_ALGORITHM.ML_DSA_65 as SupportedKeyAlgorithm]
    }, { ...OFFLINE, nonce: 3 })).rejects.toThrow('Duplicate KeyAlgorithm');

    // expiresAt rejected
    await expect(buildUpdateWalletKeys({
      walletAddress: owner.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_1024,
      clearMerkleRoot: true
    }, {
      ...OFFLINE,
      nonce: 3,
      expiresAt: new Date(Date.now() + 60_000),
      grpcConfig: { transactionContext: { chainId, validatorVersion: 200044 } }
    })).rejects.toThrow('expiresAt');

    // Mismatched nonce in pre-signed DirectKeyBinding rejected
    await expect(buildUpdateWalletKeys({
      walletAddress: owner.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_1024,
      addKeys: [addBinding]
    }, { ...OFFLINE, nonce: 4 })).rejects.toThrow('ownershipSignature');
  });
});

function never(): never {
  throw new Error('Unexpected schema branch');
}
