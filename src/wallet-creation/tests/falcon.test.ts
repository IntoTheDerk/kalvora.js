import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import vectors from '../../../docs/kalvora-js-protocol-handoff-2026-11-25/tests/transactions/falcon_wallet_vectors.json';
import { validateBase58Address } from '../../shared/utils/validation.js';
import {
  decodeWalletAddress,
  deriveFalconAddress,
  FalconKey,
  FalconWallet,
  falconSignatureSize,
  FALCON_VARIANT,
  isWalletAddress,
  verifyFalconSignature,
  WALLET_HASH
} from '../falcon.js';

const pin = { networkName: 'kal_main', genesisHash: '47'.repeat(32) } as const;
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));

describe('Falcon interoperability', () => {
  it.each(vectors.single_wallets)('derives all 11 legacy direct-key addresses for $variant', fixture => {
    const key = bytes(fixture.raw_public_key);
    for (const [name, id] of Object.entries(WALLET_HASH)) {
      const digest = deriveFalconAddress(key, id);
      expect(Buffer.from(digest).toString('hex')).toBe(
        fixture.addresses[name as keyof typeof fixture.addresses]
      );
      const display = bs58.encode(digest);
      expect(decodeWalletAddress(display)).toEqual(digest);
      expect(validateBase58Address(display).isValid).toBe(true);
    }
  });

  it.each([FALCON_VARIANT.FALCON_512, FALCON_VARIANT.FALCON_1024] as const)(
    'generates, backs up, restores and signs with Falcon variant %i (default remains 1024)',
    async variant => {
      const wallet = FalconWallet.generate({ ...pin, variant, walletHash: WALLET_HASH.BLAKE3_9001 });
      expect(wallet.variant).toBe(variant);
      const backup = JSON.parse(JSON.stringify(wallet.exportBackup()));
      expect(JSON.stringify(wallet)).not.toContain(backup.secretKey);
      const restored = FalconWallet.restore(backup);
      expect(wallet.walletAddress).toBe(restored.walletAddress);
      expect(wallet.chainId).toEqual(restored.chainId);
      const data = Uint8Array.of(4, 0, 7);
      const signature = await wallet.sign(data);
      const second = await restored.sign(data);
      expect(signature).toHaveLength(falconSignatureSize(variant));
      expect(signature).not.toEqual(second);
      expect(verifyFalconSignature(wallet.rawPublicKey, data, second)).toBe(true);
      expect(() => FalconWallet.restore({ ...backup, walletHash: WALLET_HASH.SHA3_512 })).toThrow('address');
    }
  );

  it('restores offline Falcon keys and old backups (default Falcon-1024)', async () => {
    const key = FalconKey.generate({ networkName: 'kal_proto' });
    expect(key.variant).toBe(FALCON_VARIANT.FALCON_1024);
    const backup = key.exportBackup();
    expect(backup.version).toBe(2);
    expect(backup).not.toHaveProperty('genesisHash');
    expect(key).not.toHaveProperty('chainId');
    expect(JSON.stringify(key)).not.toContain(backup.secretKey);
    const restored = FalconKey.restore(JSON.parse(JSON.stringify(backup)));
    const data = Uint8Array.of(4, 0, 7);
    expect(restored.walletAddress).toBe(key.walletAddress);
    expect(verifyFalconSignature(key.rawPublicKey, data, await restored.sign(data))).toBe(true);
    const old = FalconWallet.generate({ ...pin }).exportBackup();
    for (const genesisHash of ['11'.repeat(32), '22'.repeat(32)]) {
      const migrated = FalconKey.restore({ ...old, genesisHash });
      expect(migrated.walletAddress).toBe(old.walletAddress);
      expect(migrated.exportBackup()).not.toHaveProperty('genesisHash');
      expect(verifyFalconSignature(migrated.rawPublicKey, data, await migrated.sign(data))).toBe(true);
    }
    expect(() => FalconKey.restore({ ...backup, walletAddress: old.walletAddress })).toThrow('address');
  });

  it('preserves leading zeroes and rejects unsupported widths, padding, key headers, coefficients and hash IDs', () => {
    expect(decodeWalletAddress('1'.repeat(32))).toEqual(new Uint8Array(32));
    expect(isWalletAddress('1'.repeat(31))).toBe(false);
    const wide = new Uint8Array(1126);
    wide[1125] = 1;
    expect(isWalletAddress(bs58.encode(wide))).toBe(false);
    expect(() => deriveFalconAddress(new Uint8Array(897))).toThrow('header');
    const malformed = bytes(vectors.single_wallets[1]!.raw_public_key);
    malformed[1] = malformed[2] = 0xff;
    expect(() => deriveFalconAddress(malformed)).toThrow('coefficient');
    expect(() => deriveFalconAddress(bytes(vectors.single_wallets[1]!.raw_public_key), 0)).toThrow('hash');
  });
});
