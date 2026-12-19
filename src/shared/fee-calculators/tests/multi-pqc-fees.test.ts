import { create, toBinary } from '@bufbuild/protobuf';
import { createRouterTransport } from '@connectrpc/connect';
import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';

import { APIService, TokenFeeInfoSchema } from '../../../../proto/generated/kal_api_pb.js';
import {
  KeyAlgorithm,
  MintTXNSchema,
  TRANSACTION_TYPE,
  UpdateWalletKeysTXNSchema
} from '../../../../proto/generated/txn_pb.js';
import { PqcKey } from '../../../wallet-creation/pqc.js';
import {
  buildActivateWalletKey,
  buildMultisigWalletRegistration,
  buildUpdateMultisig,
  buildUpdateWalletKeys,
  buildWalletRegistration,
  createMultisigPolicy
} from '../../../wallet-registration/index.js';
import { compareBytesUnsigned } from '../../crypto/multisig-policy.js';
import {
  KEY_ALGORITHM,
  keygenPqc,
  pqcSignatureSize,
  SUPPORTED_KEY_ALGORITHMS
} from '../../crypto/pqc-algorithms.js';
import { deriveChainId } from '../../network/chain-id.js';
import { KALVORA_NATIVE_TOKEN } from '../../network/constants.js';
import { signedFeeTemplate } from '../proof-layout.js';
import { UniversalFeeCalculator } from '../universal-fee-calculator.js';

vi.unmock('@connectrpc/connect');
vi.unmock('@connectrpc/connect-web');

const chainId = deriveChainId('kal_proto', '47'.repeat(32));
const nativeToken = {
  ...TokenFeeInfoSchema,
  contractId: KALVORA_NATIVE_TOKEN,
  authorized: true,
  denomination: '1000000000',
  rate: '1000000000000000000'
};

describe('Multi-PQC proof-layout sizing & BaseFeeRequest quoting', () => {
  it('sizes signature placeholders for all 9 algorithms on WalletRegistration.multiPqc', async () => {
    for (const algorithm of SUPPORTED_KEY_ALGORITHMS) {
      const key = PqcKey.generate({ algorithm });
      const reg = await buildWalletRegistration(key.toRegistrationInput(), {
        nonce: 1,
        feeAmountParts: '100',
        grpcConfig: { transactionContext: { chainId } }
      });
      const { copy } = await signedFeeTemplate(reg);
      expect(copy.base?.signatureAlgorithm).toBe(algorithm);
      expect(copy.base?.signature).toHaveLength(pqcSignatureSize(algorithm));
    }
  });

  it('quotes single-wallet WalletRegistration, ActivateWalletKeyTXN, and UpdateWalletKeysTXN with BaseFeeRequest fields', async () => {
    const capturedRequests: {
      txnType: TRANSACTION_TYPE;
      keyAlgorithm?: KeyAlgorithm;
      additionalSignerAlgorithm?: KeyAlgorithm;
      addKeyCount?: number;
      rotateKeyCount?: number;
      directBindingAlgorithms: KeyAlgorithm[];
    }[] = [];

    const owner = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65 });
    const sponsor = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_512 });
    const addKp = keygenPqc(KEY_ALGORITHM.SLH_DSA_SHA2_128S);
    const rotateKp = keygenPqc(KEY_ALGORITHM.ML_DSA_87);

    const transport = createRouterTransport(({ service }) => service(APIService, {
      getTokenFeeInfo: () => ({
        tokens: [{
          contractId: KALVORA_NATIVE_TOKEN,
          authorized: true,
          denomination: '1000000000',
          rate: '1000000000000000000'
        }]
      }),
      getSigningWallet: ({ walletAddress }) => {
        if (bs58.encode(walletAddress) === owner.walletAddress) {
          return {
            merkleRoot: owner.merkleRoot,
            keys: [{ algorithm: owner.algorithm, rawPublicKey: owner.rawPublicKey }]
          };
        }
        return {};
      },
      baseFee: request => {
        capturedRequests.push({
          txnType: request.txnType,
          ...(request.keyAlgorithm !== undefined && { keyAlgorithm: request.keyAlgorithm }),
          ...(request.additionalSignerAlgorithm !== undefined && {
            additionalSignerAlgorithm: request.additionalSignerAlgorithm
          }),
          ...(request.addKeyCount !== undefined && { addKeyCount: request.addKeyCount }),
          ...(request.rotateKeyCount !== undefined && { rotateKeyCount: request.rotateKeyCount }),
          directBindingAlgorithms: [...request.directBindingAlgorithms]
        });
        return { byteFee: '1000000000', keyFee: '5000000000', newWalletFee: '0' };
      }
    }));

    const grpcConfig = { transactionContext: { chainId }, transport };

    // 1. Sponsored multiPqc WalletRegistration
    const reg = await buildWalletRegistration(owner.toRegistrationInput(), {
      nonce: 1,
      overestimatePercent: 0,
      grpcConfig,
      proofLayout: {
        sponsor: { address: sponsor.walletAddress, nonce: 2n, algorithm: KEY_ALGORITHM.FN_DSA_512 }
      }
    });
    expect(BigInt(reg.base!.feeAmount)).toBeGreaterThan(5n);

    // 2. ActivateWalletKeyTXN
    const act = await buildActivateWalletKey(owner.toActivateKeyInput(), {
      nonce: 2,
      overestimatePercent: 0,
      grpcConfig
    });
    expect(BigInt(act.base!.feeAmount)).toBeGreaterThan(5n);

    // 3. UpdateWalletKeysTXN with addKeys + rotateKeys placeholders
    const upd = await buildUpdateWalletKeys({
      walletAddress: owner.walletAddress,
      signingAlgorithm: KEY_ALGORITHM.ML_DSA_65,
      addKeys: [{
        key: { algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S, rawPublicKey: addKp.publicKey },
        bindingNonce: new Uint8Array(32).fill(1),
        ownershipSignature: new Uint8Array(0)
      }],
      rotateKeys: [{
        key: { algorithm: KEY_ALGORITHM.ML_DSA_87, rawPublicKey: rotateKp.publicKey },
        bindingNonce: new Uint8Array(32).fill(2),
        ownershipSignature: new Uint8Array(0)
      }]
    }, {
      nonce: 3,
      overestimatePercent: 0,
      grpcConfig
    });
    expect(BigInt(upd.base!.feeAmount)).toBeGreaterThan(toBinary(UpdateWalletKeysTXNSchema, upd).length);

    expect(capturedRequests).toEqual([
      {
        txnType: TRANSACTION_TYPE.REGISTER_WALLET_TYPE,
        keyAlgorithm: KEY_ALGORITHM.ML_DSA_65,
        additionalSignerAlgorithm: KEY_ALGORITHM.FN_DSA_512,
        directBindingAlgorithms: []
      },
      {
        txnType: TRANSACTION_TYPE.ACTIVATE_WALLET_KEY_TYPE,
        keyAlgorithm: KEY_ALGORITHM.ML_DSA_65,
        directBindingAlgorithms: []
      },
      {
        txnType: TRANSACTION_TYPE.UPDATE_WALLET_KEYS_TYPE,
        keyAlgorithm: KEY_ALGORITHM.ML_DSA_65,
        addKeyCount: 1,
        rotateKeyCount: 1,
        directBindingAlgorithms: [KEY_ALGORITHM.SLH_DSA_SHA2_128S, KEY_ALGORITHM.ML_DSA_87]
      }
    ]);
  });

  it('uses SigningWalletResponse.keys[] when proofLayout is omitted for single-key wallets', async () => {
    const owner = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_44 });
    const reg = await buildWalletRegistration(owner.toRegistrationInput(), {
      nonce: 1,
      feeAmountParts: '100',
      grpcConfig: { transactionContext: { chainId } }
    });
    // Simulate another transaction for an already-registered single-key wallet without signatureAlgorithm set
    const dummyBase = {
      ...reg.base!,
      signatureAlgorithm: KeyAlgorithm.KEY_ALGO_UNSPECIFIED
    };
    const mint = create(MintTXNSchema, {
      base: { ...dummyBase, intendedType: TRANSACTION_TYPE.MINT_TYPE },
      contractId: nativeToken.contractId,
      amount: '1',
      recipientAddress: new Uint8Array(32).fill(9)
    });
    const transport = createRouterTransport(({ service }) => service(APIService, {
      getSigningWallet: () => ({
        merkleRoot: owner.merkleRoot,
        keys: [{ algorithm: KEY_ALGORITHM.ML_DSA_44, rawPublicKey: owner.rawPublicKey }]
      }),
      baseFee: req => {
        expect(req.keyAlgorithm).toBe(KEY_ALGORITHM.ML_DSA_44);
        return { byteFee: '1', keyFee: '1', newWalletFee: '0' };
      }
    }));
    await UniversalFeeCalculator.calculateFee({
      protoObject: mint,
      tokenInfoMap: new Map([[KALVORA_NATIVE_TOKEN, {
        contractId: KALVORA_NATIVE_TOKEN,
        authorized: true,
        denomination: '1000000000',
        rate: '1000000000000000000'
      } as never]]),
      grpcConfig: { transactionContext: { chainId }, transport }
    });
  });

  it('sizes sorted 0x05 MultisigSignature placeholders on MultisigWalletRegistration (28) and UpdateMultisigTXN (29)', async () => {
    const m1 = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024 });
    const m2 = PqcKey.generate({ algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S });
    const policy = createMultisigPolicy({
      tiers: [{ tierId: 1, members: [m1.walletAddress, m2.walletAddress] }],
      combinations: [[{ tierId: 1, required: 2 }]]
    });
    const reg = await buildMultisigWalletRegistration({ policy }, {
      feeAmountParts: '100',
      grpcConfig: { transactionContext: { chainId } }
    });
    const { copy: sizedReg } = await signedFeeTemplate(reg, {
      owner: [
        { walletAddress: m1.walletAddress, algorithm: KEY_ALGORITHM.FN_DSA_1024 },
        { walletAddress: m2.walletAddress, algorithm: KEY_ALGORITHM.SLH_DSA_SHA2_128S }
      ]
    });
    const sigs = sizedReg.base!.publicKey!.multisigSignatures;
    expect(sigs).toHaveLength(2);
    expect(compareBytesUnsigned(sigs[0]!.walletAddress, sigs[1]!.walletAddress)).toBeLessThan(0);
    expect(sizedReg.base?.signatureAlgorithm).toBe(KeyAlgorithm.KEY_ALGO_UNSPECIFIED);

    const upd = await buildUpdateMultisig({ walletAddress: bs58.encode(reg.base!.publicKey!.walletAddress!), policy }, {
      nonce: 2,
      feeAmountParts: '100',
      grpcConfig: { transactionContext: { chainId } }
    });
    const { copy: sizedUpd } = await signedFeeTemplate(upd, {
      owner: [{ algorithm: KEY_ALGORITHM.ML_DSA_65 }, { algorithm: KEY_ALGORITHM.FN_DSA_512 }]
    });
    expect(sizedUpd.base!.publicKey!.multisigSignatures.map(s => s.signature.length)).toEqual([
      pqcSignatureSize(KEY_ALGORITHM.ML_DSA_65),
      pqcSignatureSize(KEY_ALGORITHM.FN_DSA_512)
    ]);
  });
});
