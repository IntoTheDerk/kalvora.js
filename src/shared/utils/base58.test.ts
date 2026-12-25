import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import { decodeFalconPublicKey } from '../../adapter/signing-account.js';
import { FalconKey } from '../../wallet-creation/falcon.js';
import { decodeWalletAddress } from '../crypto/falcon-address.js';

import { decodeBase58Fast, decodeBase58UnsafeFast, encodeBase58Fast } from './base58.js';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INVALID_CHARS = ['0', 'O', 'I', 'l', ' ', '\t', '\n', '\r', '\0', '_', '-', '+', '/', '=', 'é', '中', '😀', '\uD800', '\uDC00', '\u0080', '\u00FF', '\u0100'];

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function randomBytes(rng: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = Math.floor(rng() * 256);
  }
  return out;
}

function randomBase58String(rng: () => number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALPHABET.charAt(Math.floor(rng() * ALPHABET.length));
  }
  return out;
}

function expectDecodeParity(input: string): void {
  const fastUnsafe = decodeBase58UnsafeFast(input);
  const refUnsafe = bs58.decodeUnsafe(input);
  expect(fastUnsafe).toEqual(refUnsafe);

  let fastError: unknown;
  let refError: unknown;
  let fastDecoded: Uint8Array | undefined;
  let refDecoded: Uint8Array | undefined;

  try {
    fastDecoded = decodeBase58Fast(input);
  } catch (err) {
    fastError = err;
  }
  try {
    refDecoded = bs58.decode(input);
  } catch (err) {
    refError = err;
  }

  if (refError !== undefined) {
    expect(fastError).toBeInstanceOf(Error);
    expect((fastError as Error).message).toBe((refError as Error).message);
  } else {
    expect(fastError).toBeUndefined();
    expect(fastDecoded).toEqual(refDecoded);
  }
}

function expectRoundTripParity(bytes: Uint8Array): void {
  const fastEnc = encodeBase58Fast(bytes);
  const refEnc = bs58.encode(bytes);
  expect(fastEnc).toBe(refEnc);

  const fastDec = decodeBase58Fast(refEnc);
  const refDec = bs58.decode(refEnc);
  expect(fastDec).toEqual(refDec);
  expect(fastDec).toEqual(bytes);
}

describe('base58 fast parity against bs58', () => {
  it('matches on empty input and all-1 strings across lengths', () => {
    expectDecodeParity('');
    expect(encodeBase58Fast(new Uint8Array(0))).toBe('');

    for (let len = 1; len <= 64; len++) {
      expectDecodeParity('1'.repeat(len));
      expectRoundTripParity(new Uint8Array(len));
    }
    for (const len of [100, 512, 1126, 1793, 2450]) {
      expectDecodeParity('1'.repeat(len));
      expectRoundTripParity(new Uint8Array(len));
    }
  });

  it('matches on leading-zero payloads and boundary all-0xff payloads', () => {
    const rng = createRng(0x13579bdf);
    for (let zeroes = 1; zeroes <= 20; zeroes++) {
      for (const tailLen of [1, 7, 32, 64, 65, 128, 1793]) {
        const bytes = new Uint8Array(zeroes + tailLen);
        bytes.set(randomBytes(rng, tailLen), zeroes);
        expectRoundTripParity(bytes);
      }
    }
    for (const len of [1, 2, 7, 8, 9, 10, 18, 31, 32, 33, 63, 64, 65, 66, 1126, 1793, 2305]) {
      const ff = new Uint8Array(len).fill(0xff);
      expectRoundTripParity(ff);
    }
  });

  it('matches across 1..100B random fuzz inputs (500 cases)', () => {
    const rng = createRng(0x2468ace1);
    let cases = 0;
    for (let len = 1; len <= 100; len++) {
      for (let sample = 0; sample < 5; sample++) {
        expectRoundTripParity(randomBytes(rng, len));
        cases++;
      }
    }
    expect(cases).toBe(500);
  });

  it('matches across 32B addresses (500 cases)', () => {
    const rng = createRng(0xdeadbeef);
    for (let i = 0; i < 500; i++) {
      const bytes = randomBytes(rng, 32);
      if (i % 10 === 0) bytes[0] = 0;
      if (i % 25 === 0) bytes[1] = 0;
      expectRoundTripParity(bytes);
    }
  });

  it('matches across 1,126B BLAKE3_9001 addresses, 1,793B Falcon-1024 keys, and 2,305B secret keys', () => {
    const rng = createRng(0xcafebabe);
    for (let i = 0; i < 100; i++) {
      const addr = randomBytes(rng, 1126);
      addr[1125] = (addr[1125] ?? 0) & 0x80;
      if (i % 5 === 0) addr[0] = 0;
      expectRoundTripParity(addr);
    }
    for (let i = 0; i < 100; i++) {
      const pub = randomBytes(rng, 1793);
      pub[0] = 0x0a;
      expectRoundTripParity(pub);
    }
    for (let i = 0; i < 50; i++) {
      const sec = randomBytes(rng, 2305);
      expectRoundTripParity(sec);
    }
  });

  it('matches on every ASCII code point 0..127 and invalid alphabet/whitespace/Unicode/surrogate inputs', () => {
    for (let code = 0; code < 128; code++) {
      expectDecodeParity(String.fromCharCode(code));
      expectDecodeParity(`A${String.fromCharCode(code)}Z`);
    }
    const explicitInvalid = [
      '0', 'O', 'I', 'l', '0OIl', '10', '1O', '1I', '1l',
      ' ', '  abc', 'abc  ', 'ab cd', 'ab\tcd', 'ab\ncd', 'ab\rcd',
      '😀', '1😀1', '\uD800', '\uDC00', '\uD83D', '\uDE00',
      'é', '中文', '\u0080', '\u00FF', '\u0100', 'abc\u0000def',
      `${'1'.repeat(2449)}0`,
      `0${'1'.repeat(2449)}`
    ];
    for (const s of explicitInvalid) {
      expectDecodeParity(s);
    }
  });

  it('matches on invalid characters injected at random offsets inside 2,450-char strings (500 cases)', () => {
    const rng = createRng(0xfeedface);
    for (let i = 0; i < 500; i++) {
      const base = randomBase58String(rng, 2450);
      const offset = Math.floor(rng() * base.length);
      const bad = INVALID_CHARS[Math.floor(rng() * INVALID_CHARS.length)]!;
      const mutated = base.slice(0, offset) + bad + base.slice(offset + 1);
      expectDecodeParity(mutated);
    }
  });

  it('matches TypeError checks on invalid argument types', () => {
    expect(() => decodeBase58Fast(123 as unknown as string)).toThrow(TypeError);
    expect(() => decodeBase58Fast(123 as unknown as string)).toThrow('Expected String');
    expect(() => decodeBase58UnsafeFast(null as unknown as string)).toThrow(TypeError);
    expect(() => encodeBase58Fast('not bytes' as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => encodeBase58Fast('not bytes' as unknown as Uint8Array)).toThrow('Expected Uint8Array');
  });

  it('round-trips a real Falcon-1024 key and wallet address through updated helpers', () => {
    const key = FalconKey.generate({ networkName: 'kal_main' });
    expect(key.publicKey).toBe(bs58.encode(key.rawPublicKey));
    expect(decodeFalconPublicKey(key.publicKey)).toEqual(key.rawPublicKey);
    expect(decodeWalletAddress(key.walletAddress)).toEqual(bs58.decode(key.walletAddress));
    const backup = key.exportBackup();
    const restored = FalconKey.restore(backup);
    expect(restored.publicKey).toBe(key.publicKey);
    expect(restored.walletAddress).toBe(key.walletAddress);
  });
});
