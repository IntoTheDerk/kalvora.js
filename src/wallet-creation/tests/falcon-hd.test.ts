import { createHash } from 'node:crypto';

import { falcon1024padded } from '@noble/post-quantum/falcon.js';
import { entropyToMnemonic, mnemonicToSeedSync, wordlists } from 'bip39';
import bs58 from 'bs58';
import { beforeAll, describe, expect, it } from 'vitest';

import { buildWalletRegistration, FalconKey as RootFalconKey, getTransactionSigningBytes, signAndFinalize } from '../../../index.js';
import { FalconKey, FALCON_HD_V1, FALCON_HD_V2, FALCON_VARIANT, verifyFalconSignature, WALLET_HASH } from '../../../wallet.js';

import v1Fixtures from './fixtures/falcon-hd-v1.json';
import v2Fixtures from './fixtures/falcon-hd-v2.json';

interface RecoveryVector {
  mnemonic: string; passphrase: string; variant: 1 | 2;
  accountIndex: number; seed48: string; publicKeySha256: string; publicKey?: string; walletAddress: string;
}
const v1 = v1Fixtures as (RecoveryVector & { networkName: 'kal_proto' | 'kal_main' })[];
const v2 = v2Fixtures as RecoveryVector[];
const phrase = v2[0]!.mnemonic;
const protonet = { networkName: 'kal_proto' } as const;

function checkVector(key: FalconKey, vector: RecoveryVector): void {
  expect(vector.seed48).toMatch(/^[0-9a-f]{96}$/u);
  expect(falcon1024padded.keygen(Buffer.from(vector.seed48, 'hex')).publicKey).toEqual(key.rawPublicKey);
  expect(createHash('sha256').update(key.rawPublicKey).digest('hex')).toBe(vector.publicKeySha256);
  expect(key.walletAddress).toBe(vector.walletAddress);
  if (vector.publicKey !== undefined) expect(key.publicKey).toBe(vector.publicKey);
}

describe('Falcon HD recovery v1', () => {
  it.each(v1)('handles $networkName Falcon variant $variant account $accountIndex under Level 5 policy', vector => {
    const { networkName, variant, accountIndex, passphrase } = vector;
    if (variant === FALCON_VARIANT.FALCON_512) {
      expect(() => FalconKey.fromMnemonic(vector.mnemonic, { scheme: FALCON_HD_V1, networkName, variant, accountIndex, passphrase })).toThrow('Falcon-512 is disabled');
      return;
    }
    checkVector(FalconKey.fromMnemonic(vector.mnemonic, { scheme: FALCON_HD_V1, networkName, variant, accountIndex, passphrase }), vector);
  });

  it('requires the original network for version 1 recovery', () => {
    const seed = mnemonicToSeedSync(phrase);
    const proto = FalconKey.fromSeed(seed, { scheme: FALCON_HD_V1, networkName: 'kal_proto' });
    const main = FalconKey.fromSeed(seed, { scheme: FALCON_HD_V1, networkName: 'kal_main' });
    expect(proto.variant).toBe(FALCON_VARIANT.FALCON_1024);
    expect(main.publicKey).not.toBe(proto.publicKey);
    // @ts-expect-error JS callers can omit the network on a v1 restore.
    expect(() => FalconKey.fromSeed(seed, { scheme: FALCON_HD_V1 })).toThrow(/network/i);
  });
});

describe('Falcon HD recovery v2', () => {
  it.each(v2)('handles Falcon variant $variant account $accountIndex without a network under Level 5 policy', vector => {
    const { variant, accountIndex, passphrase } = vector;
    if (variant === FALCON_VARIANT.FALCON_512) {
      expect(() => FalconKey.fromMnemonic(vector.mnemonic, { variant, accountIndex, passphrase })).toThrow('Falcon-512 is disabled');
      return;
    }
    checkVector(FalconKey.fromMnemonic(vector.mnemonic, { variant, accountIndex, passphrase }), vector);
  });

  it('uses the default Falcon-1024 variant, account zero and BLAKE3 address without changing the seed buffer', () => {
    const seed = mnemonicToSeedSync(phrase);
    const preserved = Uint8Array.from(seed);
    expect(RootFalconKey).toBe(FalconKey);
    const key = RootFalconKey.fromSeed(seed);
    expect(key.variant).toBe(FALCON_VARIANT.FALCON_1024);
    expect(key.rawPublicKey).toHaveLength(1793);
    expect(key.walletHash).toBe(WALLET_HASH.BLAKE3_256);
    expect(FalconKey.fromMnemonic(phrase).walletAddress).toBe(key.walletAddress);
    const next = FalconKey.fromSeed(seed, { accountIndex: 1 });
    expect(next.variant).toBe(FALCON_VARIANT.FALCON_1024);
    expect(next.publicKey).not.toBe(key.publicKey);
    const alias = FalconKey.fromSeed(seed, { ...protonet, walletHash: WALLET_HASH.SHA3_256 });
    expect(alias.publicKey).toBe(key.publicKey);
    expect(alias.walletAddress).not.toBe(key.walletAddress);
    expect(() => FalconKey.fromSeed(seed, { ...protonet, variant: FALCON_VARIANT.FALCON_512 })).toThrow('Falcon-512 is disabled');
    expect(Uint8Array.from(seed)).toEqual(preserved);
  });

  describe('network labels', () => {
    let account: FalconKey;
    beforeAll(() => {
      account = FalconKey.fromMnemonic(phrase, { scheme: FALCON_HD_V2 });
    });

    it.each(['kal_main', 'kal_proto'] as const)('ignores %s in both default and explicit v2', networkName => {
      for (const options of [{ networkName }, { networkName, scheme: FALCON_HD_V2 }] as const) {
        const other = FalconKey.fromMnemonic(phrase, options);
        expect(other.publicKey).toBe(account.publicKey);
        expect(other.exportBackup().secretKey === account.exportBackup().secretKey).toBe(true);
        expect(other.walletAddress).toBe(account.walletAddress);
      }
    });

    it('keeps the v2 address distinct from the v1 address', () => {
      const v1Account = FalconKey.fromMnemonic(phrase, { scheme: FALCON_HD_V1, networkName: 'kal_proto' });
      expect(account.walletAddress).not.toBe(v1Account.walletAddress);
    });
  });

  describe('passphrase normalization', () => {
    const composed = 'café';
    let expected: FalconKey;
    beforeAll(() => {
      expected = FalconKey.fromSeed(mnemonicToSeedSync(phrase, composed), protonet);
    });

    it('normalizes composed and decomposed Unicode', () => {
      expect(FalconKey.fromMnemonic(phrase, { ...protonet, passphrase: composed.normalize('NFD') }).publicKey).toBe(expected.publicKey);
      expect(FalconKey.fromMnemonic(phrase, { ...protonet, passphrase: composed }).publicKey).toBe(expected.publicKey);
    });

    it('retains significant spaces', () => {
      expect(FalconKey.fromMnemonic(phrase, { ...protonet, passphrase: `${composed} ` }).publicKey).not.toBe(expected.publicKey);
    });
  });

  it('rejects malformed seed lengths, phrases and selectors', () => {
    for (const length of [32, 63, 65]) {
      expect(() => FalconKey.fromSeed(new Uint8Array(length), protonet)).toThrow();
    }
    for (const invalid of [Array(12).fill('abandon').join(' '), entropyToMnemonic('00'.repeat(16), wordlists.spanish)]) {
      expect(() => FalconKey.fromMnemonic(invalid, protonet)).toThrow();
    }
    const seed = new Uint8Array(64);
    // @ts-expect-error JS callers can supply an unknown recovery scheme.
    expect(() => FalconKey.fromSeed(seed, { scheme: 'Kalvora Falcon HD v3' })).toThrow(/scheme/i);
    for (const accountIndex of [-1, 1.5, NaN, 0x80000000]) {
      expect(() => FalconKey.fromSeed(seed, { ...protonet, accountIndex })).toThrow();
    }
    expect(() => FalconKey.fromSeed(seed, { networkName: 'unknown' as 'kal_proto' })).toThrow();
    expect(() => FalconKey.fromSeed(seed, { ...protonet, variant: 0 })).toThrow();
    expect(() => FalconKey.fromSeed(seed, { ...protonet, walletHash: 0 })).toThrow();
  });

  it('restores a derived key from a version 2 backup and signs an offline registration', async () => {
    const key = FalconKey.fromMnemonic(phrase, { accountIndex: 0x7fffffff });
    const backup = key.exportBackup();
    expect(backup.version).toBe(2);
    const restored = FalconKey.restore(JSON.parse(JSON.stringify(backup)));
    expect(restored.walletAddress).toBe(key.walletAddress);
    const context = { chainId: new Uint8Array(32).fill(0x42) };
    const registration = await buildWalletRegistration({ rawPublicKey: key.rawPublicKey, variant: key.variant }, {
      nonce: 1n, feeAmountParts: '100', grpcConfig: { transactionContext: context }
    });
    const signingBytes = getTransactionSigningBytes(registration, context);
    const otherChain = { chainId: new Uint8Array(32).fill(0x24) };
    await expect(signAndFinalize(registration, restored, otherChain)).rejects.toThrow(/chainId/);
    const signed = await signAndFinalize(registration, restored, context);
    expect(signed.base?.publicKey?.walletAddress).toEqual(bs58.decode(key.walletAddress));
    expect(verifyFalconSignature(key.rawPublicKey, signingBytes, signed.base!.signature!)).toBe(true);
    const otherRegistration = await buildWalletRegistration({ rawPublicKey: key.rawPublicKey, variant: key.variant }, {
      nonce: 1n, feeAmountParts: '100', timestamp: registration.base!.timestamp!, grpcConfig: { transactionContext: otherChain }
    });
    const otherBytes = getTransactionSigningBytes(otherRegistration, otherChain);
    expect(verifyFalconSignature(key.rawPublicKey, otherBytes, signed.base!.signature!)).toBe(false);
    await signAndFinalize(otherRegistration, restored, otherChain);
    expect(verifyFalconSignature(key.rawPublicKey, otherBytes, otherRegistration.base!.signature!)).toBe(true);
  });
});
