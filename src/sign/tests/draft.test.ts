import { clone, create, toBinary } from '@bufbuild/protobuf';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import { CoinTXNSchema, MintTXNSchema, WalletPolicySchema, WalletRegistrationSchema, type CoinTXN, type WalletPolicy } from '../../../proto/generated/txn_pb.js';
import { serializeTransaction } from '../../adapter/serialization.js';
import { KEY_ALGORITHM, verifyPqcSignature } from '../../shared/crypto/pqc-algorithms.js';
import { ZERO_LEAF_SALT } from '../../shared/crypto/wallet-merkle.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { PqcKey } from '../../wallet-creation/pqc.js';
import { derivePolicyAddress, policyAllowsExpiry } from '../../wallet-registration/policy.js';
import { transactionContextFields } from '../context.js';
import { createSigningDraft, importSigningDraft } from '../draft.js';
import { countersignTransaction, finalizeTransactionHash, getSponsorSigningBytes, getTransactionSigningBytes, signAndFinalize, signCoinTXN, signWithKey } from '../finalize.js';

const network = { networkName: 'kal_proto' as const, genesisHash: '03'.repeat(32) };
const chainId = deriveChainId(network.networkName, network.genesisHash);
const alice = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
const bob = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
const sponsor = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, leafSalt: ZERO_LEAF_SALT });
const members = [alice, bob, sponsor];
const context = { chainId, validatorVersion: 200044 };
const times = { timestamp: { seconds: 100n, nanos: 743 }, expiresAt: { seconds: 172900n, nanos: 945 } };
const two = create(WalletPolicySchema, {
  members: members.map((w, classId) => ({ classId, walletAddress: bs58.decode(w.walletAddress) })),
  patterns: [{ thresholds: [{ classId: 0, required: 1 }, { classId: 1, required: 1 }] }]
});
const alternative = clone(WalletPolicySchema, two);
alternative.patterns.push(create(WalletPolicySchema, { patterns: [{ thresholds: [{ classId: 2, required: 1 }] }] }).patterns[0]!);

function owner(policy: WalletPolicy, selected = members.slice(0, 2)) {
  return { policy, walletHash: 1, members: selected.map((signer, slot) => ({ signer, slot })) };
}
function registration(policy: WalletPolicy) {
  return create(WalletRegistrationSchema, { walletHash: 1, identity: { case: 'policy', value: policy },
    base: { ...transactionContextFields(WalletRegistrationSchema.typeName, context), ...times,
      publicKey: { walletAddress: derivePolicyAddress(policy) }, nonce: 1n, feeAmount: '1000' } });
}
function coin(mixed: boolean) {
  const treasury = { governanceAuth: Uint8Array.of(1, 2) };
  const wallet = { walletAddress: derivePolicyAddress(two) };
  const baseKey = mixed ? treasury : wallet;
  return create(CoinTXNSchema, {
    base: { ...transactionContextFields(CoinTXNSchema.typeName, context), ...times, publicKey: baseKey },
    auth: { publicKey: mixed ? [treasury, wallet] : [wallet], nonce: mixed ? [0n, 2n] : [2n] },
    inputTransfers: mixed ? [{ amount: '4' }, { amount: '5' }] : [{ amount: '9' }],
    outputTransfers: [{ walletAddress: bs58.decode(alice.walletAddress), amount: '9' }]
  });
}

describe('detached signing drafts', () => {
  it('resumes exact Coin bytes, verifies imported proofs, sorts witnesses and isolates review copies', async () => {
    const payment = coin(false);
    const draft = createSigningDraft(payment, { context, policies: [owner(two)] });
    const bytes = draft.signingBytes();
    const proof = await draft.sign({ inputSlot: 0, memberSlot: 1 }, bob);
    const relayResponse = { ...proof, relayMetadata: { attemptingToPersist: 'private annotation' } };
    draft.attach(relayResponse);
    expect(draft.export().proofs).toEqual([proof]);
    expect(() => draft.attach(proof)).toThrow('Duplicate');
    expect(() => draft.finalize()).toThrow('satisfy');
    payment.base!.feeAmount = '400';
    draft.transaction().base!.expiresAt!.nanos++;
    const snapshot = JSON.parse(JSON.stringify(draft.export()));
    const resumed = importSigningDraft<CoinTXN>(snapshot, { context });
    expect(resumed.signingBytes()).toEqual(bytes);
    expect(resumed.transaction().base!.expiresAt).toMatchObject(times.expiresAt);
    expect(() => importSigningDraft(snapshot, { context: { chainId: new Uint8Array(32), validatorVersion: 200044 } })).toThrow('chainId');
    expect(() => importSigningDraft(snapshot, { context: { chainId, validatorVersion: 200043 } })).toThrow('compatible');
    for (const tamper of ['change', 'remove']) {
      const altered = draft.transaction();
      if (tamper === 'change') altered.base!.expiresAt!.nanos++;
      else delete altered.base!.expiresAt;
      expect(() => importSigningDraft({ ...snapshot, transaction: serializeTransaction(altered) }, { context })).toThrow('Falcon signature');
    }
    expect(() => resumed.attach({ ...proof, memberSlot: 0 })).toThrow('member or owner address');
    expect(() => resumed.attach({ ...proof, inputSlot: 1 })).toThrow('input slot');
    expect(() => importSigningDraft({ ...snapshot, proofs: [{ ...proof, authorizerAddress: alice.walletAddress }] }, { context })).toThrow('authorizer address');
    resumed.attach(await resumed.sign({ inputSlot: 0, memberSlot: 0 }, alice));
    const signed = resumed.finalize();
    expect(signed.auth!.signature).toEqual([new Uint8Array()]);
    expect(signed.auth!.publicKey[0]!.witnesses.map(p => p.slot)).toEqual([0, 1]);
    for (const { slot, signature } of signed.auth!.publicKey[0]!.witnesses) {
      expect(verifyPqcSignature(KEY_ALGORITHM.FN_DSA_1024, members[slot]!.rawPublicKey, bytes, signature)).toBe(true);
    }
    const oldHash = signed.base!.hash;
    delete signed.base!.expiresAt;
    finalizeTransactionHash(signed, context);
    expect(signed.base!.hash).not.toEqual(oldHash);
    expect(verifyPqcSignature(KEY_ALGORITHM.FN_DSA_1024, alice.rawPublicKey, getTransactionSigningBytes(signed, context), signed.auth!.publicKey[0]!.witnesses[0]!.signature)).toBe(false);
  });

  it('enforces satisfied singleton precedence on actual slots before prompting', async () => {
    expect(policyAllowsExpiry(alternative, [0, 1])).toBe(true);
    expect(policyAllowsExpiry(alternative, [0, 1, 2])).toBe(false);
    const attempted = vi.spyOn(sponsor, 'sign');
    try {
      const reg = registration(alternative);
      await expect(signAndFinalize(reg, owner(alternative, members), context)).rejects.toThrow('qualifying multisig');
      const draft = createSigningDraft(reg, { context });
      await expect(draft.sign({ memberSlot: 2 }, sponsor)).rejects.toThrow('qualifying multisig');
      expect(attempted).not.toHaveBeenCalled();
      await signAndFinalize(reg, owner(alternative), context);
      expect(reg.base!.publicKey!.witnesses).toHaveLength(2);
      reg.base!.publicKey!.witnesses.push({ ...reg.base!.publicKey!.witnesses[0]!, slot: 2 });
      await expect(countersignTransaction(reg, sponsor, 7n, context)).rejects.toThrow('qualifying multisig owner');
      const one = clone(WalletPolicySchema, alternative);
      one.patterns.shift();
      expect(() => createSigningDraft(registration(one), { context })).toThrow('qualifying multisig');
    } finally { attempted.mockRestore(); }
  });

  it('assembles registration under the proposed policy and sponsors the completed owner proof', async () => {
    const draft = createSigningDraft(registration(two), { context });
    for (const memberSlot of [1, 0]) draft.attach(await draft.sign({ memberSlot }, members[memberSlot]!));
    const signed = await draft.finalizeSponsored(sponsor, 7n);
    expect(signed.base!.signature).toBeUndefined();
    expect(signed.base!.publicKey!.witnesses.map(w => w.slot)).toEqual([0, 1]);
    expect(verifyPqcSignature(KEY_ALGORITHM.FN_DSA_1024, sponsor.rawPublicKey, getSponsorSigningBytes(signed, context), signed.base!.feePayer!.signature)).toBe(true);
    const single = create(MintTXNSchema, { base: { ...transactionContextFields(MintTXNSchema.typeName, context), ...times,
      publicKey: { walletAddress: bs58.decode(alice.address) } } });
    await expect(signAndFinalize(single, alice, context)).rejects.toThrow('qualifying multisig');
    await expect(countersignTransaction(single, sponsor, 3n, context)).rejects.toThrow('sponsor cannot authorize');
    expect(() => signWithKey(single, '', '', context)).toThrow('qualifying multisig');
  });

  it('uses only real Coin input authorizers, including alongside the governance treasury', async () => {
    const governed = coin(true);
    const draft = createSigningDraft(governed, { context, policies: [owner(two)] });
    await expect(draft.sign({ inputSlot: 0 }, alice)).rejects.toThrow('registered wallet');
    for (const memberSlot of [0, 1]) draft.attach(await draft.sign({ memberSlot, inputSlot: 1 }, members[memberSlot]!));
    const signed = draft.finalize();
    expect(signed.auth!.signature.map(s => s.length)).toEqual([0, 0]);
    expect(signed.auth!.publicKey.map(k => k.witnesses.length)).toEqual([0, 2]);
    expect(getTransactionSigningBytes(signed, context)).toEqual(draft.signingBytes());
    await signCoinTXN(governed, [null, owner(two)], context);
    expect(governed.auth!.signature).toEqual(signed.auth!.signature);
    expect(toBinary(CoinTXNSchema, governed).length).toBe(toBinary(CoinTXNSchema, signed).length);
    const plain = coin(false);
    plain.auth!.publicKey[0]!.walletAddress = bs58.decode(alice.address);
    plain.auth!.publicKey.push(create(CoinTXNSchema, { auth: { publicKey: [{ walletAddress: bs58.decode(bob.address) }] } }).auth!.publicKey[0]!);
    plain.auth!.nonce.push(4n);
    plain.inputTransfers.push(plain.inputTransfers[0]!);
    await expect(signCoinTXN(plain, [alice, bob], context)).rejects.toThrow('qualifying multisig Coin input');
    expect(() => createSigningDraft(plain, { context, policies: [owner(two)] })).toThrow('does not match a draft authorizer');
  });

  it('checks a raw Falcon key and signature for each actual member', async () => {
    const real = owner(two);
    const spoof = { publicKey: 'unverified', walletAddress: alice.address, sign: bob.sign.bind(bob) };
    await expect(signAndFinalize(registration(two), { ...real, members: [
      { slot: 0, signer: spoof }, real.members[1]!
    ] }, context)).rejects.toThrow(/PQC public key/);
    await expect(signCoinTXN(coin(false), [{ ...real, members: [
      real.members[0]!, { slot: 1, signer: { ...spoof, publicKey: bob.publicKey, walletAddress: bob.address, sign: alice.sign.bind(alice) } }
    ] }], context)).rejects.toThrow('invalid Falcon signature');
  });
});
