import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import { HASH_TYPE, KEY_TYPE } from '../constants.js';
import { createHashChain } from '../hash-utils.js';
import { deriveMultipleWallets, generateKalvoraAddress, generateMnemonicPhrase } from '../index.js';

describe('createHashChain', () => {
  it('does not mutate caller hashTypes array across repeated calls', () => {
    const input = new TextEncoder().encode('kalvora-hash-chain-test');
    const hashTypes = [HASH_TYPE.SHA3_256, HASH_TYPE.BLAKE3];
    const snapshot = [...hashTypes];

    const first = createHashChain(hashTypes, input);
    expect(hashTypes).toEqual(snapshot);

    const second = createHashChain(hashTypes, input);
    expect(hashTypes).toEqual(snapshot);
    expect(second).toEqual(first);
  });

  it('preserves hash application order (reversed traversal without mutation)', () => {
    const input = new Uint8Array([1, 2, 3, 4, 5]);
    const forward = [HASH_TYPE.SHA3_256, HASH_TYPE.BLAKE3];
    const singleFirst = createHashChain([HASH_TYPE.BLAKE3], input);
    const expected = createHashChain([HASH_TYPE.SHA3_256], singleFirst);

    expect(createHashChain(forward, input)).toEqual(expected);
    expect(forward).toEqual([HASH_TYPE.SHA3_256, HASH_TYPE.BLAKE3]);
  });

  it('keeps hashTypes order intact and hashes every account consistently in deriveMultipleWallets', async () => {
    const mnemonic = generateMnemonicPhrase(12);
    const hashTypes = [HASH_TYPE.SHA3_256, HASH_TYPE.BLAKE3];
    const snapshot = [...hashTypes];

    const wallets = await deriveMultipleWallets({
      keyType: KEY_TYPE.ED25519,
      mnemonic,
      hashTypes,
      hdOptions: { accountIndex: 0 },
      count: 3
    });

    expect(wallets).toHaveLength(3);
    expect(hashTypes).toEqual(snapshot);
    for (const wallet of wallets) {
      expect(wallet.hashTypes).toEqual(snapshot);
      const rawPubKey = bs58.decode(wallet.publicKeyPackage!);
      expect(wallet.address).toBe(generateKalvoraAddress(rawPubKey, KEY_TYPE.ED25519, snapshot));
    }
  });
});
