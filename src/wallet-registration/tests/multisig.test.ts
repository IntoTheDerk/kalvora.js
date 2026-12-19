import { toBinary } from '@bufbuild/protobuf';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import {
  MultisigWalletRegistrationSchema,
  UpdateMultisigTXNSchema,
  WalletHash
} from '../../../proto/generated/txn_pb.js';
import {
  compareBytesUnsigned,
  deriveMultisigAddressV2,
  encodeCanonicalMultisigPolicy
} from '../../shared/crypto/multisig-policy.js';
import { KEY_ALGORITHM } from '../../shared/crypto/pqc-algorithms.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { signAndFinalize } from '../../sign/finalize.js';
import { assertRegisteredSubmission } from '../../sign/resources.js';
import { PqcKey } from '../../wallet-creation/pqc.js';
import {
  buildMultisigWalletRegistration,
  buildUpdateMultisig,
  buildWalletRegistration,
  createMultisigPolicy,
  createMultisigWallet,
  fromProtoMultisigPolicy
} from '../index.js';

describe('0x05 tiered multisig wallet builders & lifecycle', () => {
  const chainId = deriveChainId('kal_proto', 'ab'.repeat(32));

  it('creates canonical multisig policies and salted order-independent 0x05 wallets across algorithms', () => {
    const alice = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 });
    const bob = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 });
    const carol = PqcKey.generate({ algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S, walletHash: WalletHash.BLAKE3_9001 });
    const salt = new Uint8Array(32).fill(0x11);

    const w1 = createMultisigWallet({
      tiers: [
        { tierId: 1, members: [alice.walletAddress, bob.walletAddress] },
        { tierId: 2, members: [carol.walletAddress] }
      ],
      combinations: [[{ tierId: 1, required: 1 }, { tierId: 2, required: 1 }]],
      salt
    });
    const w2 = createMultisigWallet({
      tiers: [
        { tierId: 2, members: [carol.walletAddress] },
        { tierId: 1, members: [bob.walletAddress, alice.walletAddress] }
      ],
      combinations: [[{ tierId: 2, required: 1 }, { tierId: 1, required: 1 }]],
      salt
    });
    expect(w1.address).toBe(w2.address);
    expect(w1.salt).toEqual(salt);

    const otherSalt = new Uint8Array(32).fill(0x12);
    expect(createMultisigWallet({ policy: w1.policy, salt: otherSalt }).address).not.toBe(w1.address);

    // M2a: duplicate member across tiers must be rejected
    expect(() => createMultisigPolicy({
      tiers: [
        { tierId: 1, members: [alice.walletAddress] },
        { tierId: 2, members: [alice.walletAddress] }
      ],
      combinations: [[{ tierId: 1, required: 1 }]]
    })).toThrow(/Duplicate member/);
  });

  it('rejects expiresAt on 0x04 WalletRegistration and enforces M6b on MultisigWalletRegistration (28)', async () => {
    const a = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 }), { chainId });
    const b = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_44 }), { chainId });
    const expiresAt = { seconds: 1900000n, nanos: 3 };
    const timestamp = { seconds: 1700000n, nanos: 123000007 };

    await expect(buildWalletRegistration(a.toRegistrationInput(), {
      nonce: 1,
      feeAmountParts: '100',
      timestamp,
      expiresAt,
      grpcConfig: { transactionContext: { chainId, validatorVersion: 200048 } }
    })).rejects.toThrow(/expiresAt/);

    const singlePolicy = createMultisigPolicy({
      tiers: [{ tierId: 1, members: [a.walletAddress, b.walletAddress] }],
      combinations: [[{ tierId: 1, required: 1 }]]
    });
    await expect(buildMultisigWalletRegistration({ policy: singlePolicy }, {
      feeAmountParts: '100',
      timestamp,
      expiresAt,
      grpcConfig: { transactionContext: { chainId, validatorVersion: 200048 } }
    })).rejects.toThrow(/expiresAt/);

    const pairPolicy = createMultisigPolicy({
      tiers: [{ tierId: 1, members: [a.walletAddress, b.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]]
    });
    const salt = new Uint8Array(32).fill(0x33);
    const reg = await buildMultisigWalletRegistration({ policy: pairPolicy, salt }, {
      feeAmountParts: '123',
      timestamp,
      expiresAt,
      grpcConfig: { transactionContext: { chainId, validatorVersion: 200048 } }
    });
    expect(reg.$typeName).toBe('kal_txn.MultisigWalletRegistration');
    expect(reg.base?.nonce).toBe(1n);
    expect(reg.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.UNSPECIFIED);
    expect(reg.base?.publicKey?.walletAddress).toEqual(deriveMultisigAddressV2(pairPolicy, salt));

    const now = vi.spyOn(Date, 'now').mockReturnValue(1700000123);
    try {
      await signAndFinalize(reg, { policy: pairPolicy, salt, members: [b, a] }, { chainId, validatorVersion: 200048 });
    } finally {
      now.mockRestore();
    }
    expect(reg.base?.signature).toBeUndefined();
    const sigs = reg.base!.publicKey!.multisigSignatures;
    expect(sigs).toHaveLength(2);
    expect(compareBytesUnsigned(sigs[0]!.walletAddress, sigs[1]!.walletAddress)).toBeLessThan(0);
    expect(() => assertRegisteredSubmission(reg)).not.toThrow();
  });

  it('builds and signs UpdateMultisigTXN (29) preserving immutable multisig address', async () => {
    const alice = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 }), { chainId });
    const bob = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_87 }), { chainId });
    const carol = Object.assign(PqcKey.generate({ algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_192S }), { chainId });

    const current = createMultisigWallet({
      tiers: [{ tierId: 1, members: [alice.walletAddress, bob.walletAddress] }],
      combinations: [[{ tierId: 1, required: 1 }]]
    });
    const nextPolicy = createMultisigPolicy({
      tiers: [
        { tierId: 1, members: [alice.walletAddress, bob.walletAddress] },
        { tierId: 2, members: [carol.walletAddress] }
      ],
      combinations: [[{ tierId: 1, required: 1 }, { tierId: 2, required: 1 }]]
    });

    await expect(buildUpdateMultisig({
      walletAddress: current.address,
      policy: nextPolicy,
      currentPolicy: current.policy
    }, {
      nonce: 2,
      feeAmountParts: '500',
      expiresAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + 3600), nanos: 0 },
      grpcConfig: { transactionContext: { chainId, validatorVersion: 200048 } }
    })).rejects.toThrow(/expiresAt/);

    const update = await buildUpdateMultisig({
      walletAddress: current.address,
      policy: nextPolicy,
      currentPolicy: current.policy
    }, {
      nonce: 2,
      feeAmountParts: '500',
      grpcConfig: { transactionContext: { chainId, validatorVersion: 200048 } }
    });
    expect(update.$typeName).toBe('kal_txn.UpdateMultisigTXN');
    expect(update.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.UNSPECIFIED);
    expect(bs58.encode(update.base!.publicKey!.walletAddress!)).toBe(current.address);
    expect(Buffer.from(encodeCanonicalMultisigPolicy(fromProtoMultisigPolicy(update.policy!))))
      .toEqual(Buffer.from(encodeCanonicalMultisigPolicy(nextPolicy)));

    await signAndFinalize(update, { policy: current.policy, members: [bob] }, { chainId, validatorVersion: 200048 });
    expect(update.base?.publicKey?.multisigSignatures).toHaveLength(1);
    expect(update.base?.publicKey?.multisigSignatures[0]?.signatureAlgorithm).toBe(KEY_ALGORITHM.ML_DSA_87);
    expect(() => assertRegisteredSubmission(update)).not.toThrow();
    expect(toBinary(UpdateMultisigTXNSchema, update).length).toBeGreaterThan(0);
    expect(toBinary(MultisigWalletRegistrationSchema, await buildMultisigWalletRegistration(
      { policy: nextPolicy, salt: current.salt },
      { feeAmountParts: '1', grpcConfig: { transactionContext: { chainId } } }
    )).length).toBeGreaterThan(0);
  });
});
