import { fromBinary } from '@bufbuild/protobuf';
import bs58 from 'bs58';
import { describe, expect, it } from 'vitest';

import vectors from '../../../docs/kalvora-js-protocol-handoff-2026-11-25/tests/transactions/falcon_wallet_vectors.json';
import { WalletRegistrationSchema } from '../../../proto/generated/txn_pb.js';
import { FalconWallet } from '../../wallet-creation/falcon.js';
import {
  assembleMultisigRegistration, createMultisigWallet, importMultisigWallet, multisigFeeProofSlots,
  prepareMultisigRegistration, selectMultisigWitnessSlots, signMultisigRegistration, type MultisigClassPolicy
} from '../multisig.js';
import { encodePolicyDescriptor } from '../policy.js';

const treasury: MultisigClassPolicy = { classIds: [1, 1, 2], patterns: [
  [{ classId: 1, required: 2 }], [{ classId: 1, required: 1 }, { classId: 2, required: 1 }]
] };

describe('registered Falcon class policies', () => {
  it('recreates the validator registration vector including its permanent class slots and varied address lengths', () => {
    const registration = fromBinary(WalletRegistrationSchema, Buffer.from(vectors.signed_policy_registration, 'hex'));
    if (registration.identity.case !== 'policy') throw new Error('Expected a registered policy');
    const source = registration.identity.value;
    const addresses = source.members.map(m => bs58.encode(m.walletAddress));
    const classes = { classIds: source.members.map(m => m.classId), patterns: source.patterns.map(p => p.thresholds) };
    const expected = '6WUVEMEzHvQsmXwzYSEXnsyEpPsycSP7AuMq45Lw7d76';
    const saved = importMultisigWallet(addresses, classes, expected);
    expect(Buffer.from(encodePolicyDescriptor(saved.policy)).toString('hex')).toBe(vectors.policy_descriptor);
    expect(saved.memberAddresses).toEqual(addresses);
    expect(saved.threshold).toBe(2);
    expect(() => importMultisigWallet([...addresses].reverse(), classes, expected)).toThrow('does not match');
    const reorderedRule = { ...classes, patterns: [[...classes.patterns[0]!].reverse()] };
    expect(() => importMultisigWallet(addresses, reorderedRule, expected)).toThrow('does not match');
  });

  it('counts distinct signers by class, honors alternative patterns and excludes unavailable slots', () => {
    expect(selectMultisigWitnessSlots(treasury, [2, 0, 1, -1, 100])).toEqual([0, 1]);
    expect(selectMultisigWitnessSlots(treasury, [2, 1])).toEqual([1, 2]);
    expect(selectMultisigWitnessSlots(treasury, [1, 1, -1, 0.5, 10])).toBeNull();
    const strongest = { ...treasury, patterns: [[{ classId: 1, required: 2 }, { classId: 2, required: 1 }]] };
    expect(selectMultisigWitnessSlots(strongest, [0, 1])).toBeNull();
    const malformed = [
      { classIds: [0xffffffff + 1], patterns: [[{ classId: 0, required: 1 }]] },
      { classIds: [1, 2], patterns: [[{ classId: 1, required: 0 }]] },
      { classIds: [1, 2], patterns: [[{ classId: 1, required: 1 }, { classId: 1, required: 1 }]] },
      { classIds: [1, 2], patterns: [[{ classId: 3, required: 1 }]] },
      { classIds: [1, 2], patterns: [[{ classId: 1, required: 2 }]] }
    ];
    for (const policy of malformed) expect(() => selectMultisigWitnessSlots(policy, [])).toThrow();
    expect(multisigFeeProofSlots(treasury, [1, 2, 2])).toEqual([1, 2]);
    const tradeoff = { classIds: [1, 1, 2, 2, 2], patterns: [[{ classId: 1, required: 2 }], [{ classId: 2, required: 3 }]] };
    const upper = multisigFeeProofSlots(tradeoff, [2, 2, 1, 1, 1]);
    expect(upper.length).toBe(3);
    expect(upper).toEqual(expect.arrayContaining([0, 1]));
    expect(() => multisigFeeProofSlots(treasury, [1])).toThrow();
    const singleOrPair = { classIds: [1, 2, 2], patterns: [[{ classId: 1, required: 1 }], [{ classId: 2, required: 2 }]] };
    expect(selectMultisigWitnessSlots(singleOrPair, [0, 1, 2], true)).toEqual([1, 2]);
    expect(selectMultisigWitnessSlots(singleOrPair, [0, 1], true)).toBeNull();
    expect(multisigFeeProofSlots(singleOrPair, [1, 2, 1], true)).toEqual([1, 2]);
  });

  it('keeps classes with reordered participant keys and cryptographically validates both signing paths', async () => {
    const network = { networkName: 'kal_proto' as const, genesisHash: 'ab'.repeat(32) };
    const alice = FalconWallet.generate(network), ben = FalconWallet.generate(network), chen = FalconWallet.generate(network);
    const keys = [alice.publicKey, ben.publicKey, chen.publicKey];
    const terms = { feeAmountParts: '123', timestampMs: Date.now(), chainId: alice.chainId };
    const { wallet, signingBytes } = prepareMultisigRegistration(keys, treasury, terms);
    const changedOrder = { classIds: [2, 1, 1], patterns: treasury.patterns };
    expect(prepareMultisigRegistration([...keys].reverse(), changedOrder, terms).signingBytes).toEqual(signingBytes);
    expect(createMultisigWallet(keys, { ...treasury, patterns: [...treasury.patterns].reverse() }).address).not.toBe(wallet.address);
    const proofs = await Promise.all([alice, ben, chen].map(s => signMultisigRegistration(keys, treasury, terms, s)));
    for (const pair of [[proofs[0]!, proofs[1]!], [proofs[1]!, proofs[2]!]]) {
      const signed = await assembleMultisigRegistration(keys, treasury, terms, pair);
      expect(signed.base!.publicKey!.witnesses.map(w => w.slot)).toEqual(pair.map(p => p.slot).sort((a, b) => a - b));
    }
    const restricted = { classIds: [1, 1, 2], patterns: [[{ classId: 1, required: 1 }, { classId: 2, required: 1 }]] };
    await expect(assembleMultisigRegistration(keys, restricted, terms, [proofs[0]!, proofs[1]!])).rejects.toThrow('pattern');
    await expect(assembleMultisigRegistration(keys, treasury, terms, [proofs[1]!, { slot: proofs[2]!.slot, signature: proofs[1]!.signature }])).rejects.toThrow('signature');
  });
});
