import { toBinary } from '@bufbuild/protobuf';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import vectors from '../../../docs/kalvora-js-protocol-handoff-2026-11-25/tests/transactions/falcon_wallet_vectors.json';
import { WalletRegistrationSchema } from '../../../proto/generated/txn_pb.js';
import { assertRegisteredSubmission } from '../../sign/resources.js';
import { FalconWallet } from '../../wallet-creation/falcon.js';
import { buildWalletRegistration } from '../index.js';
import {
  assembleMultisigRegistration, createMultisigWallet, getMultisigMemberAddress, importMultisigWallet,
  prepareMultisigRegistration, signMultisigRegistration
} from '../multisig.js';

const keys = vectors.single_wallets.map(f => bs58.encode(Buffer.from(f.raw_public_key, 'hex')));
// Generated independently using kalvora-indexer-rs policy_address_bytes and the two validator fixture members.
const expectedAddress = 'AtQEPzALgcsSMSEJrsXXAjfiNxdfQYZdicqux3e4FQtp';

describe('multisig room wallet', () => {
  it('matches the Rust indexer for both join orders and recovers from the public slot list', () => {
    const wallet = createMultisigWallet(keys, 2);
    expect(wallet.address).toBe(expectedAddress);
    expect(getMultisigMemberAddress(keys[0]!)).toBe('DDtuvqAtezkhfvGwDXhs4Km9nCERA7VX7HQtzaaoK2dR');
    expect(createMultisigWallet([...keys].reverse(), 2)).toEqual(wallet);
    expect(importMultisigWallet(wallet.memberAddresses, 2, expectedAddress)).toEqual(wallet);
    expect(() => importMultisigWallet(wallet.memberAddresses, 1, expectedAddress)).toThrow('does not match');
    expect(() => importMultisigWallet([...wallet.memberAddresses].reverse(), 2, expectedAddress)).toThrow('slot order');
    expect(() => importMultisigWallet(['1'.repeat(45), '1'.repeat(44)], 2, expectedAddress)).toThrow('address');
  });

  it('refuses unusable member keys, repeated identities, and invalid thresholds', () => {
    const bad = Buffer.from(vectors.single_wallets[0]!.raw_public_key, 'hex');
    bad[1] = bad[2] = 0xff;
    expect(() => createMultisigWallet(['A_1', keys[1]!], 2)).toThrow();
    expect(() => createMultisigWallet([bs58.encode(bad), keys[1]!], 1)).toThrow('coefficient');
    expect(() => createMultisigWallet([keys[0]!, keys[0]!], 2)).toThrow('Duplicate');
    for (const n of [0, -1, 1.5, 3, NaN]) expect(() => createMultisigWallet(keys, n)).toThrow('threshold');
    expect(() => createMultisigWallet([keys[0]!], 1)).toThrow('members');
    expect(() => createMultisigWallet(Array(65).fill(keys[0]), 1)).toThrow('members');
  });

  it('reconstructs the standard registration bytes on two devices, verifies witnesses, and rejects tampering', async () => {
    const params = { networkName: 'kal_proto' as const, genesisHash: 'ab'.repeat(32) };
    const alice = FalconWallet.generate(params);
    const bob = FalconWallet.generate({ ...params, variant: 2 });
    const roomKeys = [alice.publicKey, bob.publicKey];
    const terms = { feeAmountParts: '123', timestampMs: Date.now(), chainId: alice.chainId };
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
