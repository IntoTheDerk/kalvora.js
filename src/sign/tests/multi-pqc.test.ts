import { create, toBinary } from '@bufbuild/protobuf';
import { sha3_256 } from '@noble/hashes/sha3.js';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

vi.unmock('@connectrpc/connect');
vi.unmock('@connectrpc/connect-web');

import {
  ActivateWalletKeyTXNSchema,
  CoinTXNSchema,
  GovernanceProposalSchema,
  MintTXNSchema,
  UpdateWalletKeysTXNSchema,
  WalletRegistrationSchema
} from '../../../proto/generated/txn_pb.js';
import { buildCoinTXN, createCoinTXN } from '../../coin-txn/transaction.js';
import {
  KEY_ALGORITHM,
  keygenPqc,
  pqcSignatureSize,
  SUPPORTED_KEY_ALGORITHMS,
  verifyPqcSignature
} from '../../shared/crypto/pqc-algorithms.js';
import { deriveChainId } from '../../shared/network/chain-id.js';
import { KALVORA_NATIVE_TOKEN } from '../../shared/network/constants.js';
import { buildStandardBaseTXN } from '../../shared/tx/base.js';
import {
  buildValidatorHeartbeatTXN,
  buildValidatorRegistrationTXN,
  createValidatorHeartbeatTXN,
  createValidatorRegistrationTXN,
  sendValidatorHeartbeatTXN,
  sendValidatorRegistrationTXN
} from '../../validator-ops/transaction.js';
import { PqcKey, PqcWallet } from '../../wallet-creation/pqc.js';
import {
  buildActivateWalletKey,
  buildUpdateWalletKeys,
  buildWalletRegistration,
  createSignedDirectKeyBinding
} from '../../wallet-registration/index.js';
import { createSigningDraft, importSigningDraft } from '../draft.js';
import {
  countersignTransaction,
  getSponsorSigningBytes,
  getTransactionSigningBytes,
  signAndFinalize,
  signCoinTXN,
  signUpdateWalletKeys
} from '../finalize.js';
import {
  allowsFeePayer,
  assertAuthenticationBudget,
  assertRegisteredSubmission,
  MAX_AUTH_BYTES
} from '../resources.js';

const chainId = deriveChainId('kal_proto', '47'.repeat(32));
const context = { chainId };
const offline = { nonce: 1, feeAmountParts: '500', grpcConfig: { transactionContext: context } };

describe('Multi-PQC signing, sponsorship, drafts, and resource budgets', () => {
  it.each(SUPPORTED_KEY_ALGORITHMS)('signs and verifies WalletRegistration and sponsors for KeyAlgorithm %i', async algorithm => {
    const sponsor = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_44 });
    const owner = PqcKey.generate({ algorithm });
    const reg = await buildWalletRegistration(owner.toRegistrationInput(), offline);
    await signAndFinalize(reg, owner, context);

    expect(reg.base?.signatureAlgorithm).toBe(algorithm);
    expect(reg.base?.signature).toHaveLength(pqcSignatureSize(algorithm));
    const ownerBytes = getTransactionSigningBytes(reg, context);
    expect(verifyPqcSignature(algorithm, owner.rawPublicKey, ownerBytes, reg.base!.signature!)).toBe(true);

    await countersignTransaction(reg, sponsor, 7n, context);
    expect(reg.base?.feePayer?.signatureAlgorithm).toBe(KEY_ALGORITHM.ML_DSA_44);
    const sponsorBytes = getSponsorSigningBytes(reg, context);
    expect(verifyPqcSignature(KEY_ALGORITHM.ML_DSA_44, sponsor.rawPublicKey, sponsorBytes, reg.base!.feePayer!.signature)).toBe(true);

    const copy = { ...reg, base: { ...reg.base! } };
    delete copy.base.hash;
    expect(reg.base?.hash).toEqual(sha3_256(toBinary(WalletRegistrationSchema, copy)));
    expect(() => assertRegisteredSubmission(reg)).not.toThrow();
  });

  it('rejects missing or zero signer KeyAlgorithm in signAndFinalize', async () => {
    const owner = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_44 });
    const reg = await buildWalletRegistration(owner.toRegistrationInput(), offline);
    const badSigner = {
      publicKey: owner.publicKey,
      walletAddress: owner.walletAddress,
      sign: (data: Uint8Array) => owner.sign(data)
    };
    await expect(signAndFinalize(reg, badSigner, context)).rejects.toThrow('Unsupported or missing signer KeyAlgorithm');
    await expect(signAndFinalize(reg, { ...badSigner, algorithm: 0 as never }, context))
      .rejects.toThrow('Unsupported or missing signer KeyAlgorithm');
  });

  it('signs ActivateWalletKeyTXN and UpdateWalletKeysTXN (with DirectKeyBinding before base.signature) + sponsorship', async () => {
    expect(allowsFeePayer(ActivateWalletKeyTXNSchema.typeName)).toBe(true);
    expect(allowsFeePayer(UpdateWalletKeysTXNSchema.typeName)).toBe(true);

    const wallet = PqcWallet.generate({
      algorithms: [KEY_ALGORITHM.FN_DSA_512, KEY_ALGORITHM.ML_DSA_65]
    });
    const sponsor = PqcKey.generate({ algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S });

    const activate = await buildActivateWalletKey(wallet.getActivationInput(KEY_ALGORITHM.ML_DSA_65), {
      ...offline,
      nonce: 2
    });
    await signAndFinalize(activate, wallet.getKey(KEY_ALGORITHM.ML_DSA_65), context);
    await countersignTransaction(activate, sponsor, 10n, context);
    expect(() => assertRegisteredSubmission(activate)).not.toThrow();

    const newMl87 = keygenPqc(KEY_ALGORITHM.ML_DSA_87);
    const bindingNonce = new Uint8Array(32).fill(0x2a);
    const unsignedUpdate = await buildUpdateWalletKeys({
      walletAddress: wallet.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_512,
      addKeys: [{
        key: { algorithm: KEY_ALGORITHM.ML_DSA_87, rawPublicKey: newMl87.publicKey },
        bindingNonce,
        ownershipSignature: new Uint8Array(0)
      }],
      removeAlgorithms: [KEY_ALGORITHM.ML_DSA_65]
    }, { ...offline, nonce: 3 });

    // DirectKeyBinding.ownershipSignature must be attached BEFORE base.signature
    await expect(signAndFinalize(unsignedUpdate, wallet.getKey(KEY_ALGORITHM.FN_DSA_512), context))
      .rejects.toThrow('DirectKeyBinding ownershipSignature');

    await signUpdateWalletKeys(
      unsignedUpdate,
      wallet.getKey(KEY_ALGORITHM.FN_DSA_512),
      { addKeys: [newMl87.secretKey] },
      context
    );
    expect(unsignedUpdate.addKeys[0]!.ownershipSignature).toHaveLength(pqcSignatureSize(KEY_ALGORITHM.ML_DSA_87));
    expect(() => assertRegisteredSubmission(unsignedUpdate)).not.toThrow();

    // Direct signing with pre-signed binding also succeeds
    const preSignedBinding = await createSignedDirectKeyBinding({
      chainId,
      walletAddress: wallet.walletAddress,
      baseNonce: 4n,
      algorithm: KEY_ALGORITHM.ML_DSA_87,
      rawPublicKey: newMl87.publicKey
    }, newMl87.secretKey);
    const update2 = await buildUpdateWalletKeys({
      walletAddress: wallet.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.FN_DSA_512,
      rotateKeys: [preSignedBinding]
    }, { ...offline, nonce: 4 });
    await signAndFinalize(update2, wallet.getKey(KEY_ALGORITHM.FN_DSA_512), context);
    await countersignTransaction(update2, sponsor, 11n, context);
    expect(() => assertRegisteredSubmission(update2)).not.toThrow();
  });

  it('signs multi-input Multi-PQC CoinTXN with aligned auth.signatureAlgorithm[]', async () => {
    const senderA = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 });
    const senderB = PqcKey.generate({ algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S });
    const recipient = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 });

    const coin = await createCoinTXN(
      [
        { signer: senderA, amount: '5', feePercent: '50', nonce: 2n },
        { signer: senderB, amount: '3', feePercent: '50', nonce: 4n }
      ],
      [{ to: recipient.walletAddress, amount: '8' }],
      KALVORA_NATIVE_TOKEN,
      { baseFeeParts: '200' },
      '',
      { transactionContext: context },
      { tokenInfoMap: new Map([[KALVORA_NATIVE_TOKEN, { contractId: KALVORA_NATIVE_TOKEN, denomination: '1', rate: '1', authorized: true } as never]]) }
    );

    expect(coin.auth?.signatureAlgorithm).toEqual([KEY_ALGORITHM.ML_DSA_65, KEY_ALGORITHM.SLH_DSA_SHA2_128S]);
    expect(coin.auth?.signature.map(s => s.length)).toEqual([
      pqcSignatureSize(KEY_ALGORITHM.ML_DSA_65),
      pqcSignatureSize(KEY_ALGORITHM.SLH_DSA_SHA2_128S)
    ]);
    const preimage = getTransactionSigningBytes(coin, context);
    expect(verifyPqcSignature(KEY_ALGORITHM.ML_DSA_65, senderA.rawPublicKey, preimage, coin.auth!.signature[0]!)).toBe(true);
    expect(verifyPqcSignature(KEY_ALGORITHM.SLH_DSA_SHA2_128S, senderB.rawPublicKey, preimage, coin.auth!.signature[1]!)).toBe(true);
    expect(() => assertRegisteredSubmission(coin)).not.toThrow();

    // Direct buildCoinTXN + signCoinTXN path
    const unsigned = await buildCoinTXN(
      [{ publicKey: senderA.walletAddress, amount: '2', nonce: 3n, signatureAlgorithm: KEY_ALGORITHM.ML_DSA_65 }],
      [{ to: recipient.walletAddress, amount: '2' }],
      KALVORA_NATIVE_TOKEN,
      { baseFeeParts: '200' },
      '',
      { transactionContext: context },
      { tokenInfoMap: new Map([[KALVORA_NATIVE_TOKEN, { contractId: KALVORA_NATIVE_TOKEN, denomination: '1', rate: '1', authorized: true } as never]]) }
    );
    expect(unsigned.auth?.signatureAlgorithm).toEqual([KEY_ALGORITHM.ML_DSA_65]);
    await signCoinTXN(unsigned, [senderA], context);
    expect(() => assertRegisteredSubmission(unsigned)).not.toThrow();
  });

  it('carries KeyAlgorithm on DetachedTransactionProof and SigningDraft roundtrip', async () => {
    const owner = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_87 });
    const sponsor = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 });
    const reg = await buildWalletRegistration(owner.toRegistrationInput(), offline);

    const draft = createSigningDraft(reg, { context });
    const proof = await draft.sign({}, owner);
    expect(proof.algorithm).toBe(KEY_ALGORITHM.ML_DSA_87);
    draft.attach(proof);

    const snapshot = JSON.parse(JSON.stringify(draft.export()));
    const resumed = importSigningDraft(snapshot, { context });
    const finalized = await resumed.finalizeSponsored(sponsor, 2n);
    expect(finalized.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.ML_DSA_87);
    expect(finalized.base?.feePayer?.signatureAlgorithm).toBe(KEY_ALGORITHM.FN_DSA_512);
    expect(() => assertRegisteredSubmission(finalized)).not.toThrow();

    const saltedWallet = PqcWallet.generate({
      algorithms: [KEY_ALGORITHM.FN_DSA_1024, KEY_ALGORITHM.ML_DSA_65]
    });
    const activate = await buildActivateWalletKey(saltedWallet.getActivationInput(KEY_ALGORITHM.ML_DSA_65), {
      ...offline,
      nonce: 2
    });
    const activateDraft = createSigningDraft(activate, { context });
    const activateProof = await activateDraft.sign({}, saltedWallet.getKey(KEY_ALGORITHM.ML_DSA_65));
    expect(activateProof.algorithm).toBe(KEY_ALGORITHM.ML_DSA_65);
    activateDraft.attach(activateProof);
    const resumedActivate = importSigningDraft(JSON.parse(JSON.stringify(activateDraft.export())), { context });
    const finalizedActivate = resumedActivate.finalize();
    expect(finalizedActivate.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.ML_DSA_65);
    expect(() => assertRegisteredSubmission(finalizedActivate)).not.toThrow();
  });

  it('enforces 512 KiB auth_bytes and 128 CPU verification weight budgets', () => {
    const addr = new Uint8Array(32).fill(1);
    const slh128fSig = new Uint8Array(pqcSignatureSize(KEY_ALGORITHM.SLH_DSA_SHA2_128F)); // cpuWeight = 35
    // 3x SLH_DSA_SHA2_128F = 105 <= 128 passes
    const coinOk = create(CoinTXNSchema, {
      base: buildStandardBaseTXN({ publicKeyId: bs58.encode(addr), nonce: 1n, context }, CoinTXNSchema.typeName),
      auth: {
        publicKey: [{ walletAddress: addr }, { walletAddress: addr }, { walletAddress: addr }],
        nonce: [1n, 2n, 3n],
        signature: [slh128fSig, slh128fSig, slh128fSig],
        signatureAlgorithm: [
          KEY_ALGORITHM.SLH_DSA_SHA2_128F,
          KEY_ALGORITHM.SLH_DSA_SHA2_128F,
          KEY_ALGORITHM.SLH_DSA_SHA2_128F
        ]
      },
      inputTransfers: [{ amount: '1' }, { amount: '1' }, { amount: '1' }]
    });
    expect(() => assertAuthenticationBudget(coinOk)).not.toThrow();

    // 4x SLH_DSA_SHA2_128F = 140 > 128 fails CPU weight budget
    const coinHeavy = create(CoinTXNSchema, {
      base: coinOk.base,
      auth: {
        publicKey: [{ walletAddress: addr }, { walletAddress: addr }, { walletAddress: addr }, { walletAddress: addr }],
        nonce: [1n, 2n, 3n, 4n],
        signature: [slh128fSig, slh128fSig, slh128fSig, slh128fSig],
        signatureAlgorithm: [
          KEY_ALGORITHM.SLH_DSA_SHA2_128F,
          KEY_ALGORITHM.SLH_DSA_SHA2_128F,
          KEY_ALGORITHM.SLH_DSA_SHA2_128F,
          KEY_ALGORITHM.SLH_DSA_SHA2_128F
        ]
      },
      inputTransfers: [{ amount: '1' }, { amount: '1' }, { amount: '1' }, { amount: '1' }]
    });
    expect(() => assertAuthenticationBudget(coinHeavy)).toThrow('authentication budget');

    // > 256 KiB and <= 512 KiB authBytes now allowed (e.g. 10x SLH_DSA_SHA2_256S in proposal exceeds CPU 260, so use ML_DSA_87 = cpu 2, sig 4627 B: 60 children = 277 KiB, cpu 120 <= 128!)
    const ml87Child = create(MintTXNSchema, {
      base: {
        ...buildStandardBaseTXN({ publicKeyId: bs58.encode(addr), nonce: 1n, context }, MintTXNSchema.typeName),
        signatureAlgorithm: KEY_ALGORITHM.ML_DSA_87,
        signature: new Uint8Array(pqcSignatureSize(KEY_ALGORITHM.ML_DSA_87))
      }
    });
    const serialized = toBinary(MintTXNSchema, ml87Child);
    const proposal = create(GovernanceProposalSchema, {
      governanceTxn: Array.from({ length: 60 }, () => ({ txnType: 2, serializedTxn: serialized }))
    });
    expect(60 * serialized.length).toBeGreaterThan(256 * 1024);
    expect(60 * serialized.length).toBeLessThan(MAX_AUTH_BYTES);
    expect(() => assertAuthenticationBudget(proposal)).not.toThrow();
  });

  it('supports Multi-PQC ValidatorRegistration and 64 KiB ValidatorHeartbeat', async () => {
    const ownerKey = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 });
    const opKey = PqcKey.generate({ algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_256S });
    const owner = Object.assign(ownerKey, { chainId });
    const operator = Object.assign(opKey, { chainId });

    const unsignedReg = await buildValidatorRegistrationTXN({
      publicKey: owner.walletAddress,
      generatedPublicKey: operator.walletAddress,
      generatedSignatureAlgorithm: KEY_ALGORITHM.SLH_DSA_SHA2_256S,
      register: true,
      validator: { host: 'val.example.com', clientPort: 50052, validatorPort: 50051 }
    }, { ...offline, signatureAlgorithm: KEY_ALGORITHM.ML_DSA_65 });
    expect(unsignedReg.generatedSignatureAlgorithm).toBe(KEY_ALGORITHM.SLH_DSA_SHA2_256S);

    const signedReg = await createValidatorRegistrationTXN({
      publicKey: owner.walletAddress,
      register: true,
      validator: { host: 'val.example.com', clientPort: 50052, validatorPort: 50051 }
    }, owner, operator, offline);
    expect(signedReg.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.ML_DSA_65);
    expect(signedReg.generatedSignatureAlgorithm).toBe(KEY_ALGORITHM.SLH_DSA_SHA2_256S);
    expect(signedReg.generatedSignature).toHaveLength(pqcSignatureSize(KEY_ALGORITHM.SLH_DSA_SHA2_256S));

    const hb = await createValidatorHeartbeatTXN({
      publicKey: operator.walletAddress,
      ownerAddress: owner.walletAddress,
      online: true,
      version: 1
    }, operator, offline);
    expect(hb.base?.signatureAlgorithm).toBe(KEY_ALGORITHM.SLH_DSA_SHA2_256S);
    expect(toBinary(hb.$typeName === 'kal_txn.ValidatorHeartbeat' ? (await import('../../../proto/generated/txn_pb.js')).ValidatorHeartbeatSchema : never(), hb).length).toBeGreaterThan(4096);

    const mockRpc = async () => ({});
    const { createRouterTransport } = await import('@connectrpc/connect');
    const { ValidatorService } = await import('../../../proto/generated/validator_pb.js');
    const transport = createRouterTransport(r => r.service(ValidatorService, {
      validatorRegistration: mockRpc,
      validatorHeartbeat: mockRpc
    }));
    await expect(sendValidatorRegistrationTXN(signedReg, { transactionContext: context, transport })).resolves.toHaveLength(64);
    await expect(sendValidatorHeartbeatTXN(hb, { transactionContext: context, transport })).resolves.toHaveLength(64);
    await expect(buildValidatorHeartbeatTXN({
      publicKey: operator.walletAddress,
      ownerAddress: owner.walletAddress,
      online: true,
      version: 1
    }, offline)).resolves.toBeDefined();
  }, 20_000);
});

function never(): never {
  throw new Error('Unexpected schema');
}
