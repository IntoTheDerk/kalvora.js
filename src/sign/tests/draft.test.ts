import { clone, create, toBinary } from '@bufbuild/protobuf';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import {
  CoinTXNSchema,
  MintTXNSchema,
  MultisigWalletRegistrationSchema,
  WalletHash,
  type CoinTXN
} from '../../../proto/generated/txn_pb.js';
import { serializeTransaction } from '../../adapter/serialization.js';
import {
  compareBytesUnsigned,
  deriveMultisigAddressV2,
  policyAllowsMultisigExpiry,
  type MultisigPolicyInput
} from '../../shared/crypto/multisig-policy.js';
import { KEY_ALGORITHM, verifyPqcSignature } from '../../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress } from '../../shared/crypto/wallet-address.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { PqcKey } from '../../wallet-creation/pqc.js';
import { createMultisigPolicy, toProtoMultisigPolicy, type MultisigSigner } from '../../wallet-registration/multisig.js';
import { transactionContextFields } from '../context.js';
import { createSigningDraft, importSigningDraft } from '../draft.js';
import {
  countersignTransaction,
  finalizeTransactionHash,
  getSponsorSigningBytes,
  getTransactionSigningBytes,
  signAndFinalize,
  signCoinTXN,
  signWithKey
} from '../finalize.js';

const network = { networkName: 'kal_proto' as const, genesisHash: '03'.repeat(32) };
const chainId = deriveChainId(network.networkName, network.genesisHash);
const alice = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 }), { chainId });
const bob = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 }), { chainId });
const sponsor = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 }), { chainId });
const members = [alice, bob, sponsor];
const memberByAddress = new Map(members.map(m => [m.walletAddress, m]));

const context = { chainId, validatorVersion: 200048 };
const times = { timestamp: { seconds: 100n, nanos: 743 }, expiresAt: { seconds: 172900n, nanos: 945 } };
const salt = new Uint8Array(32).fill(0x55);

const two = createMultisigPolicy({
  tiers: [
    { tierId: 1, members: [alice.walletAddress] },
    { tierId: 2, members: [bob.walletAddress] }
  ],
  combinations: [[{ tierId: 1, required: 1 }, { tierId: 2, required: 1 }]]
});

const alternative = createMultisigPolicy({
  tiers: [
    { tierId: 1, members: [alice.walletAddress] },
    { tierId: 2, members: [bob.walletAddress] },
    { tierId: 3, members: [sponsor.walletAddress] }
  ],
  combinations: [
    [{ tierId: 1, required: 1 }, { tierId: 2, required: 1 }],
    [{ tierId: 3, required: 1 }]
  ]
});

const singletonOnly = createMultisigPolicy({
  tiers: [
    { tierId: 1, members: [alice.walletAddress] },
    { tierId: 2, members: [bob.walletAddress] }
  ],
  combinations: [[{ tierId: 1, required: 1 }]]
});

const twoAddressBytes = deriveMultisigAddressV2(two, salt, WalletHash.BLAKE3_256);

function owner(policy: MultisigPolicyInput, selected = [alice, bob]): MultisigSigner {
  return { policy, members: selected, salt, walletHash: WalletHash.BLAKE3_256 };
}

function registration(policy: MultisigPolicyInput, withExpiry = true) {
  const walletAddress = deriveMultisigAddressV2(policy, salt, WalletHash.BLAKE3_256);
  return create(MultisigWalletRegistrationSchema, {
    walletHash: WalletHash.BLAKE3_256,
    salt,
    policy: toProtoMultisigPolicy(policy),
    base: {
      ...transactionContextFields(MultisigWalletRegistrationSchema.typeName, context),
      timestamp: times.timestamp,
      ...(withExpiry && { expiresAt: times.expiresAt }),
      publicKey: { walletAddress },
      nonce: 1n,
      feeAmount: '1000'
    }
  });
}

function coin(mixed: boolean) {
  const treasury = { governanceAuth: Uint8Array.of(1, 2) };
  const wallet = { walletAddress: twoAddressBytes };
  const baseKey = mixed ? treasury : wallet;
  return create(CoinTXNSchema, {
    base: { ...transactionContextFields(CoinTXNSchema.typeName, context), ...times, publicKey: baseKey },
    auth: { publicKey: mixed ? [treasury, wallet] : [wallet], nonce: mixed ? [0n, 2n] : [2n] },
    inputTransfers: mixed ? [{ amount: '4' }, { amount: '5' }] : [{ amount: '9' }],
    outputTransfers: [{ walletAddress: decodeWalletAddress(alice.walletAddress), amount: '9' }]
  });
}

describe('detached 0x05 multisig signing drafts', () => {
  it('resumes exact Coin bytes, verifies imported proofs, sorts multisigSignatures ascending and isolates review copies', async () => {
    const payment = coin(false);
    const draft = createSigningDraft(payment, {
      context,
      policies: [{ policy: two, walletAddress: twoAddressBytes, salt }]
    });
    const bytes = draft.signingBytes();
    const proof = await draft.sign({ inputSlot: 0, memberAddress: bob.walletAddress }, bob);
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
    expect(() => importSigningDraft(snapshot, { context: { chainId: new Uint8Array(32), validatorVersion: 200048 } })).toThrow('chainId');
    expect(() => importSigningDraft(snapshot, { context: { chainId, validatorVersion: 200043 } })).toThrow('compatible');
    for (const tamper of ['change', 'remove']) {
      const altered = draft.transaction();
      if (tamper === 'change') altered.base!.expiresAt!.nanos++;
      else delete altered.base!.expiresAt;
      expect(() => importSigningDraft({ ...snapshot, transaction: serializeTransaction(altered) }, { context })).toThrow(/signature/);
    }
    expect(() => resumed.attach({ ...proof, inputSlot: 1 })).toThrow('selected input slot');
    expect(() => importSigningDraft({ ...snapshot, proofs: [{ ...proof, authorizerAddress: alice.walletAddress }] }, { context })).toThrow('authorizer address');

    resumed.attach(await resumed.sign({ inputSlot: 0, memberAddress: alice.walletAddress }, alice));
    const signed = resumed.finalize();
    expect(signed.auth!.signature).toEqual([new Uint8Array()]);
    const sigs = signed.auth!.publicKey[0]!.multisigSignatures;
    expect(sigs).toHaveLength(2);
    expect(compareBytesUnsigned(sigs[0]!.walletAddress, sigs[1]!.walletAddress)).toBeLessThan(0);
    for (const entry of sigs) {
      const member = memberByAddress.get(bs58.encode(entry.walletAddress))!;
      expect(verifyPqcSignature(entry.signatureAlgorithm as KEY_ALGORITHM, member.rawPublicKey, bytes, entry.signature)).toBe(true);
    }

    const oldHash = signed.base!.hash;
    delete signed.base!.expiresAt;
    finalizeTransactionHash(signed, context);
    expect(signed.base!.hash).not.toEqual(oldHash);
    const firstSigner = memberByAddress.get(bs58.encode(sigs[0]!.walletAddress))!;
    expect(verifyPqcSignature(sigs[0]!.signatureAlgorithm as KEY_ALGORITHM, firstSigner.rawPublicKey, getTransactionSigningBytes(signed, context), sigs[0]!.signature)).toBe(false);
  });

  it('enforces M6b expiresAt eligibility: requires >= 2 signers AND a satisfied >= 2-signer combination', async () => {
    expect(policyAllowsMultisigExpiry(alternative)).toBe(true);
    expect(policyAllowsMultisigExpiry(singletonOnly)).toBe(false);

    // 1-signer combo alone cannot authorize expiresAt even on alternative policy
    await expect(signAndFinalize(registration(alternative, true), owner(alternative, [sponsor]), context)).rejects.toThrow(/expiresAt|qualifying/);

    // Adding an extra redundant signer to a 1-signer-only policy still rejects expiresAt (M6b)
    await expect(signAndFinalize(registration(singletonOnly, true), owner(singletonOnly, [alice, bob]), context)).rejects.toThrow(/expiresAt|qualifying/);
    const draftSingleton = createSigningDraft(registration(singletonOnly, false), { context });
    draftSingleton.attach(await draftSingleton.sign({}, alice));
    const signedNoExpiry = draftSingleton.finalize();
    expect(signedNoExpiry.base?.publicKey?.multisigSignatures).toHaveLength(1);

    // 1-signer-only policy with expiresAt fails right at draft creation
    expect(() => createSigningDraft(registration(singletonOnly, true), { context })).toThrow(/qualifying/);

    // 2-signer combo satisfies M6b
    const regAlt = registration(alternative, true);
    await signAndFinalize(regAlt, owner(alternative, [alice, bob]), context);
    expect(regAlt.base!.publicKey!.multisigSignatures).toHaveLength(2);
    expect(regAlt.base!.signatureAlgorithm).toBe(KEY_ALGORITHM.UNSPECIFIED);

    // Removing one signature breaks >= 2 requirement on sponsor countersign
    regAlt.base!.publicKey!.multisigSignatures = [regAlt.base!.publicKey!.multisigSignatures[0]!];
    await expect(countersignTransaction(regAlt, sponsor, 7n, context)).rejects.toThrow('explicit expiry');
  });

  it('assembles 0x05 registration and sponsors the completed multisig proof with a single 0x04 FeePayer', async () => {
    const draft = createSigningDraft(registration(two, true), { context });
    draft.attach(await draft.sign({ memberAddress: bob.walletAddress }, bob));
    draft.attach(await draft.sign({ memberAddress: alice.walletAddress }, alice));
    const signed = await draft.finalizeSponsored(sponsor, 7n);
    expect(signed.base!.signature).toBeUndefined();
    expect(signed.base!.signatureAlgorithm).toBe(KEY_ALGORITHM.UNSPECIFIED);
    expect(signed.base!.publicKey!.multisigSignatures).toHaveLength(2);
    expect(signed.base!.feePayer!.signatureAlgorithm).toBe(KEY_ALGORITHM.FN_DSA_512);
    expect(verifyPqcSignature(KEY_ALGORITHM.FN_DSA_512, sponsor.rawPublicKey, getSponsorSigningBytes(signed, context), signed.base!.feePayer!.signature)).toBe(true);

    const single = create(MintTXNSchema, {
      base: {
        ...transactionContextFields(MintTXNSchema.typeName, context),
        ...times,
        publicKey: { walletAddress: decodeWalletAddress(alice.walletAddress) }
      }
    });
    await expect(signAndFinalize(single, alice, context)).rejects.toThrow('qualifying');
    await expect(countersignTransaction(single, sponsor, 3n, context)).rejects.toThrow('sponsor cannot authorize');
    expect(() => signWithKey(single, '', '', context)).toThrow('qualifying');
  });

  it('uses only real Coin input authorizers, including alongside the governance treasury', async () => {
    const governed = coin(true);
    const draft = createSigningDraft(governed, { context, policies: [{ policy: two, walletAddress: twoAddressBytes, salt }] });
    await expect(draft.sign({ inputSlot: 0 }, alice)).rejects.toThrow('registered wallet');
    for (const member of [alice, bob]) {
      draft.attach(await draft.sign({ inputSlot: 1, memberAddress: member.walletAddress }, member));
    }
    const signed = draft.finalize();
    expect(signed.auth!.signature.map(s => s.length)).toEqual([0, 0]);
    expect(signed.auth!.publicKey.map(k => k.multisigSignatures.length)).toEqual([0, 2]);
    expect(getTransactionSigningBytes(signed, context)).toEqual(draft.signingBytes());

    await signCoinTXN(governed, [null, owner(two)], context);
    expect(governed.auth!.signature).toEqual(signed.auth!.signature);
    expect(toBinary(CoinTXNSchema, governed).length).toBe(toBinary(CoinTXNSchema, signed).length);

    const plain = coin(false);
    plain.auth!.publicKey[0]!.walletAddress = decodeWalletAddress(alice.walletAddress);
    plain.auth!.publicKey.push(create(CoinTXNSchema, { auth: { publicKey: [{ walletAddress: decodeWalletAddress(bob.walletAddress) }] } }).auth!.publicKey[0]!);
    plain.auth!.nonce.push(4n);
    plain.inputTransfers.push(plain.inputTransfers[0]!);
    await expect(signCoinTXN(plain, [alice, bob], context)).rejects.toThrow('qualifying');
    expect(() => createSigningDraft(plain, { context, policies: [{ policy: two, walletAddress: twoAddressBytes, salt }] })).toThrow('does not match a draft authorizer');
  });

  it('checks raw PQC public keys and signatures for each multisig member', async () => {
    const real = owner(two);
    const spoof = { publicKey: 'unverified', algorithm: KEY_ALGORITHM.FN_DSA_1024, walletAddress: alice.walletAddress, sign: bob.sign.bind(bob) };
    await expect(signAndFinalize(registration(two, true), { ...real, members: [spoof, bob] }, context)).rejects.toThrow(/PQC public key/);
    const bob2 = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 });
    await expect(signCoinTXN(coin(false), [{
      ...real,
      members: [alice, { publicKey: bob.publicKey, algorithm: bob.algorithm, walletAddress: bob.walletAddress, sign: bob2.sign.bind(bob2) }]
    }], context)).rejects.toThrow(/invalid/i);
  });
});
