import { toBinary } from '@bufbuild/protobuf';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import { WalletRegistrationSchema } from '../../../proto/generated/txn_pb.js';
import { KEY_ALGORITHM } from '../../shared/crypto/pqc-algorithms.js';
import vectors from '../../shared/crypto/tests/fixtures/falcon_wallet_vectors.json';
import { ZERO_LEAF_SALT } from '../../shared/crypto/wallet-merkle.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { assertRegisteredSubmission } from '../../sign/resources.js';
import { PqcKey } from '../../wallet-creation/pqc.js';
import { buildWalletRegistration } from '../index.js';
import {
  assembleMultisigRegistration, createMultisigWallet, getMultisigMemberAddress, importMultisigWallet,
  prepareMultisigRegistration, signMultisigRegistration
} from '../multisig.js';

const keys = vectors.single_wallets.map(f => bs58.encode(Buffer.from(f.raw_public_key, 'hex')));
// Generated independently using kalvora-indexer-rs policy_address_bytes and the two validator fixture members.
const expectedAddress = 'AtQEPzALgcsSMSEJrsXXAjfiNxdfQYZdicqux3e4FQtp';

describe('multisig room wallet', () => {
  it('rejects Falcon-512 member keys and creates Falcon-1024 multisig rooms order-independently', () => {
    expect(() => createMultisigWallet(keys, 2)).toThrow(/PQC public key/);
    const w1 = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const w2 = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const l5Keys = [w1.publicKey, w2.publicKey] as const;
    const wallet = createMultisigWallet(l5Keys, 2);
    expect(getMultisigMemberAddress(w1.publicKey)).toBe(w1.walletAddress);
    expect(createMultisigWallet([l5Keys[1], l5Keys[0]], 2)).toEqual(wallet);
    expect(importMultisigWallet(wallet.memberAddresses, 2, wallet.address)).toEqual(wallet);
    expect(() => importMultisigWallet(wallet.memberAddresses, 1, wallet.address)).toThrow('does not match');
    expect(() => importMultisigWallet([...wallet.memberAddresses].reverse(), 2, wallet.address)).toThrow('slot order');
    expect(() => importMultisigWallet(['1'.repeat(45), '1'.repeat(44)], 2, wallet.address)).toThrow('address');
  });

  it('refuses unusable member keys, repeated identities, and invalid thresholds', () => {
    const bad = Buffer.from(vectors.single_wallets[1]!.raw_public_key, 'hex');
    bad[1] = bad[2] = 0xff;
    expect(() => createMultisigWallet(['A_1', keys[1]!], 2)).toThrow();
    expect(() => createMultisigWallet([bs58.encode(bad), keys[1]!], 1)).toThrow(/PQC public key/);
    expect(() => createMultisigWallet([keys[1]!, keys[1]!], 2)).toThrow('Duplicate');
    for (const n of [0, -1, 1.5, 3, NaN]) expect(() => createMultisigWallet([keys[1]!, PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT }).publicKey], n)).toThrow('threshold');
    expect(() => createMultisigWallet([keys[1]!], 1)).toThrow('members');
    expect(() => createMultisigWallet(Array(65).fill(keys[1]), 1)).toThrow('members');
  });

  it('retains the registration deadline and timestamp across a multi-day approval', async () => {
    const chainId = deriveChainId('kal_proto', 'ab'.repeat(32));
    const a = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const b = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const room = [a.publicKey, b.publicKey];
    const terms = { chainId, validatorVersion: 200044, feeAmountParts: '123', timestampMs: 1700000123,
      timestamp: { seconds: 1700000n, nanos: 123000007 }, expiresAt: { seconds: 1900000n, nanos: 3 } };
    const now = vi.spyOn(Date, 'now').mockReturnValue(terms.timestampMs);
    try {
      const first = await signMultisigRegistration(room, 2, terms, a);
      now.mockReturnValue(terms.timestampMs + 2 * 86400000);
      const second = await signMultisigRegistration(room, 2, terms, b);
      const signed = await assembleMultisigRegistration(room, 2, terms, [first, second]);
      expect(signed.base?.timestamp).toMatchObject(terms.timestamp);
      expect(signed.base?.expiresAt).toMatchObject(terms.expiresAt);
      expect(signed.base?.publicKey?.witnesses).toHaveLength(2);
      expect(() => prepareMultisigRegistration(room, 1, terms)).toThrow('multisig policy');
      const options = { ...terms, nonce: 1, grpcConfig: { transactionContext: terms } };
      const singlePqc = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 });
      await expect(buildWalletRegistration(singlePqc.toRegistrationInput(), options)).rejects.toThrow('multisig');
    } finally { now.mockRestore(); }
  });

  it('reconstructs the standard registration bytes on two devices, verifies witnesses, and rejects tampering', async () => {
    const chainId = deriveChainId('kal_proto', 'ab'.repeat(32));
    const alice = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT }), { chainId });
    const bob = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
    const roomKeys = [alice.publicKey, bob.publicKey];
    const terms = { feeAmountParts: '123', timestampMs: Date.now(), chainId };
    const { transaction, wallet, signingBytes } = prepareMultisigRegistration(roomKeys, 2, terms);
    const ordered = wallet.memberAddresses.map(a => a === alice.address ? alice : bob);
    const standard = await buildWalletRegistration({ policy: wallet.policy, memberKeys: ordered }, {
      nonce: 1, timestamp: new Date(terms.timestampMs), feeAmountParts: terms.feeAmountParts, grpcConfig: { transactionContext: terms }
    });
    expect(toBinary(WalletRegistrationSchema, standard)).toEqual(signingBytes);
    expect(standard).toEqual(transaction);
    const proofs = await Promise.all([
      signMultisigRegistration(roomKeys, 2, terms, alice),
      signMultisigRegistration([...roomKeys].reverse(), 2, terms, bob)
    ]);
    const signed = await assembleMultisigRegistration(roomKeys, 2, terms, proofs.reverse());
    expect(signed.base!.publicKey!.witnesses.map(w => w.slot)).toEqual([0, 1]);
    expect(() => assertRegisteredSubmission(signed)).not.toThrow();
    await expect(assembleMultisigRegistration(roomKeys, 2, terms, [proofs[0]!])).rejects.toThrow('count');
    await expect(assembleMultisigRegistration(roomKeys, 2, terms, [proofs[0]!, proofs[0]!])).rejects.toThrow('distinct');
    await expect(assembleMultisigRegistration(roomKeys, 2, { ...terms, feeAmountParts: '124' }, proofs)).rejects.toThrow('signature');
    await expect(signMultisigRegistration(roomKeys, 2, { ...terms, chainId: '00'.repeat(32) }, alice)).rejects.toThrow('chainId');
    expect(() => prepareMultisigRegistration(roomKeys, 2, { ...terms, timestampMs: terms.timestampMs - 600_001 })).toThrow('timestamp');
    expect(() => prepareMultisigRegistration(roomKeys, 2, { ...terms, feeAmountParts: '0' })).toThrow('fee cap');
  });
});
