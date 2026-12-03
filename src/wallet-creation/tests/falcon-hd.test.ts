import { createHash } from 'node:crypto';

import { falcon1024padded, falcon512padded } from '@noble/post-quantum/falcon.js';
import { entropyToMnemonic, mnemonicToSeedSync, wordlists } from 'bip39';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import { buildWalletRegistration, FalconKey as RootFalconKey, getTransactionSigningBytes, signAndFinalize } from '../../../index.js';
import { FalconKey, FALCON_VARIANT, verifyFalconSignature, WALLET_HASH } from '../../../wallet.js';

import fixtures from './fixtures/falcon-hd-v1.json';

const vectors = fixtures as {
  mnemonic: string; passphrase: string; networkName: 'kal_proto' | 'kal_main'; variant: 1 | 2;
  accountIndex: number; seed48: string; publicKeySha256: string; publicKey?: string; walletAddress: string;
}[];
const phrase = vectors[0]!.mnemonic;
const protonet = { networkName: 'kal_proto' } as const;

describe('Falcon HD recovery v1', () => {
  it.each(vectors)('recovers $networkName Falcon variant $variant account $accountIndex', vector => {
    const { networkName, variant, accountIndex, passphrase } = vector;
    const key = FalconKey.fromMnemonic(vector.mnemonic, { networkName, variant, accountIndex, passphrase });
    const algorithm = variant === FALCON_VARIANT.FALCON_512 ? falcon512padded : falcon1024padded;
    expect(vector.seed48).toMatch(/^[0-9a-f]{96}$/u);
    expect(algorithm.keygen(Buffer.from(vector.seed48, 'hex')).publicKey).toEqual(key.rawPublicKey);
    expect(createHash('sha256').update(key.rawPublicKey).digest('hex')).toBe(vector.publicKeySha256);
    expect(key.walletAddress).toBe(vector.walletAddress);
    if (vector.publicKey !== undefined) expect(key.publicKey).toBe(vector.publicKey);
  });

  it('uses the default variant, account zero and BLAKE3 address without changing the seed buffer', () => {
    const seed = mnemonicToSeedSync(phrase);
    const preserved = Uint8Array.from(seed);
    expect(RootFalconKey).toBe(FalconKey);
    const key = RootFalconKey.fromSeed(seed, protonet);
    expect(key.variant).toBe(FALCON_VARIANT.FALCON_512);
    expect(key.walletHash).toBe(WALLET_HASH.BLAKE3_256);
    expect(key.walletAddress).toBe(vectors[0]!.walletAddress);
    const alias = FalconKey.fromSeed(seed, { ...protonet, walletHash: WALLET_HASH.SHA3_256 });
    expect(alias.publicKey).toBe(key.publicKey);
    expect(alias.walletAddress).not.toBe(key.walletAddress);
    const main = FalconKey.fromSeed(seed, { networkName: 'kal_main' });
    expect(main.publicKey).not.toBe(key.publicKey);
    const large = FalconKey.fromSeed(seed, { ...protonet, variant: FALCON_VARIANT.FALCON_1024 });
    expect(large.rawPublicKey).toHaveLength(1793);
    expect(large.walletAddress).not.toBe(key.walletAddress);
    expect(Uint8Array.from(seed)).toEqual(preserved);
  });

  it('normalizes passphrase Unicode while retaining significant spaces', () => {
    const composed = 'café';
    const expected = FalconKey.fromSeed(mnemonicToSeedSync(phrase, composed), protonet);
    expect(FalconKey.fromMnemonic(phrase, { ...protonet, passphrase: composed.normalize('NFD') }).publicKey).toBe(expected.publicKey);
    expect(FalconKey.fromMnemonic(phrase, { ...protonet, passphrase: composed }).publicKey).toBe(expected.publicKey);
    expect(FalconKey.fromMnemonic(phrase, { ...protonet, passphrase: `${composed} ` }).publicKey).not.toBe(expected.publicKey);
  });

  it('rejects malformed seed lengths, phrases and selectors', () => {
    for (const length of [32, 63, 65]) {
      expect(() => FalconKey.fromSeed(new Uint8Array(length), protonet)).toThrow();
    }
    for (const invalid of [Array(12).fill('abandon').join(' '), entropyToMnemonic('00'.repeat(16), wordlists.spanish)]) {
      expect(() => FalconKey.fromMnemonic(invalid, protonet)).toThrow();
    }
    const seed = new Uint8Array(64);
    for (const accountIndex of [-1, 1.5, NaN, 0x80000000]) {
      expect(() => FalconKey.fromSeed(seed, { ...protonet, accountIndex })).toThrow();
    }
    expect(() => FalconKey.fromSeed(seed, { networkName: 'unknown' as 'kal_proto' })).toThrow();
    expect(() => FalconKey.fromSeed(seed, { ...protonet, variant: 0 })).toThrow();
    expect(() => FalconKey.fromSeed(seed, { ...protonet, walletHash: 0 })).toThrow();
  });

  it('restores a derived key from a version 2 backup and signs an offline registration', async () => {
    const key = FalconKey.fromMnemonic(phrase, { ...protonet, accountIndex: 0x7fffffff });
    const backup = key.exportBackup();
    expect(backup.version).toBe(2);
    const restored = FalconKey.restore(JSON.parse(JSON.stringify(backup)));
    expect(restored.walletAddress).toBe(key.walletAddress);
    const context = { chainId: new Uint8Array(32).fill(0x42) };
    const registration = await buildWalletRegistration({ rawPublicKey: key.rawPublicKey, variant: key.variant }, {
      nonce: 1n, feeAmountParts: '100', grpcConfig: { transactionContext: context }
    });
    const signingBytes = getTransactionSigningBytes(registration, context);
    const signed = await signAndFinalize(registration, restored, context);
    expect(signed.base?.publicKey?.walletAddress).toEqual(bs58.decode(key.walletAddress));
    expect(verifyFalconSignature(key.rawPublicKey, signingBytes, signed.base!.signature!)).toBe(true);
  });
});
