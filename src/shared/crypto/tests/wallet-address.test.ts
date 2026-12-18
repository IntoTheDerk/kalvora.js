import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import {
  decodeWalletAddress,
  hashWalletIdentity,
  isValidWalletHash,
  isWalletAddress,
  isWalletAddressBytes,
  WALLET_HASH
} from '../wallet-address.js';

describe('wallet-address utilities', () => {
  it('validates WalletHash enum values 1..11', () => {
    for (const id of Object.values(WALLET_HASH)) {
      expect(isValidWalletHash(id)).toBe(true);
    }
    expect(isValidWalletHash(0)).toBe(false);
    expect(isValidWalletHash(12)).toBe(false);
    expect(isValidWalletHash(1.5)).toBe(false);
    expect(isValidWalletHash('1')).toBe(false);
  });

  it('preserves leading zeroes and rejects unsupported widths, padding, and hash IDs', () => {
    expect(decodeWalletAddress('1'.repeat(32))).toEqual(new Uint8Array(32));
    expect(isWalletAddress('1'.repeat(32))).toBe(true);
    expect(isWalletAddress('1'.repeat(31))).toBe(false);
    expect(isWalletAddress(123)).toBe(false);

    const wide = new Uint8Array(1126);
    wide[1125] = 0x80;
    expect(isWalletAddressBytes(wide)).toBe(true);
    expect(isWalletAddress(bs58.encode(wide))).toBe(true);

    wide[1125] = 1;
    expect(isWalletAddressBytes(wide)).toBe(false);
    expect(isWalletAddress(bs58.encode(wide))).toBe(false);

    expect(() => hashWalletIdentity(Uint8Array.of(1, 2, 3), 0)).toThrow('hash');
  });
});
