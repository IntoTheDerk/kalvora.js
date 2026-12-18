import { clone, create } from '@bufbuild/protobuf';
import bs58 from 'bs58';

import {
  FeePayerSchema,
  WalletWitnessSchema,
  type FalconVariant,
  type KeyAlgorithm,
  type PublicKey
} from '../../../proto/generated/txn_pb.js';
import { getSchemaForTypeName } from '../../adapter/serialization.js';
import { createValidatorAPIClient } from '../../grpc/api/validator-api-client.js';
import { allowsFeePayer } from '../../sign/resources.js';
import type { GRPCConfig } from '../../types/index.js';
import { getKeyTypeFromPublicKey, getPublicKeyIdentifierFromBytes } from '../crypto/address-utils.js';
import { decodeWalletAddress } from '../crypto/falcon-address.js';
import {
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  PQC_ALGORITHM_SPEC,
  pqcSignatureSize,
  type SupportedKeyAlgorithm
} from '../crypto/pqc-algorithms.js';

import { getSignatureSize } from './base-fee-constants.js';
import type { TransactionMessage } from './universal-fee-calculator.js';

export type SignerProofLayout =
  | SupportedKeyAlgorithm
  | FalconVariant
  | readonly { slot: number; variant?: FalconVariant; algorithm?: SupportedKeyAlgorithm }[];

export interface ProofLayout {
  owner?: SignerProofLayout;
  coin?: readonly SignerProofLayout[];
  sponsor?: { address: string; nonce: bigint; algorithm?: SupportedKeyAlgorithm; variant?: FalconVariant };
  operator?: SupportedKeyAlgorithm | FalconVariant;
}

function placeholderSignature(algorithm: SupportedKeyAlgorithm): Uint8Array {
  const sig = new Uint8Array(pqcSignatureSize(algorithm));
  const header = PQC_ALGORITHM_SPEC[algorithm].signatureHeader;
  if (header !== undefined) sig[0] = header;
  return sig;
}

/** Size the actual protobuf fields, including enclosing message length prefixes. */
export async function signedFeeTemplate(txn: TransactionMessage, layout: ProofLayout = {}, config?: GRPCConfig) {
  const schema = getSchemaForTypeName(txn.$typeName);
  if (!schema || !txn.base) throw new Error('Cannot size transaction without a concrete schema and base envelope');
  const copy = clone(schema, txn) as TransactionMessage;
  const base = copy.base;
  if (!base) throw new Error('Missing base envelope');
  base.hash = new Uint8Array(32);

  async function placeholder(
    key: PublicKey | undefined,
    selected?: SignerProofLayout
  ): Promise<{ signature: Uint8Array; algorithm?: SupportedKeyAlgorithm }> {
    if (!key) throw new Error('Signer identity required for a fee quote');
    if (key.governanceAuth || key.smartContractAuth) return { signature: new Uint8Array() };
    if (selected === undefined && key.walletAddress) {
      const response = await createValidatorAPIClient(config).getSigningWallet(bs58.encode(key.walletAddress));
      if (response.identity.case === 'policy') {
        throw new Error('Provide the selected witness slots and variants for a policy fee quote');
      }
      if (response.keys.length === 1) {
        const algo = response.keys[0]?.algorithm;
        if (!isSupportedKeyAlgorithm(algo)) throw new Error('Unsupported wallet key algorithm');
        selected = algo;
      } else if (response.keys.length > 1) {
        throw new Error('Specify the signing KeyAlgorithm in proofLayout for a multi-key wallet');
      } else if (response.identity.case === 'falcon') {
        selected = response.identity.value.variant as unknown as SupportedKeyAlgorithm;
      } else {
        throw new Error('Provide the signing KeyAlgorithm in proofLayout for this wallet');
      }
    }
    if (selected === undefined) {
      return {
        signature: new Uint8Array(getSignatureSize(getKeyTypeFromPublicKey(getPublicKeyIdentifierFromBytes(key.single))))
      };
    }
    if (typeof selected === 'number') {
      if (!isSupportedKeyAlgorithm(selected)) {
        throw new Error(`Unsupported KeyAlgorithm for fee quote: ${String(selected)}`);
      }
      return { signature: placeholderSignature(selected), algorithm: selected as SupportedKeyAlgorithm };
    }
    if (!selected.length || selected.length > 64) throw new Error('Select 1 to 64 policy witnesses for the fee quote');
    let previous = -1;
    key.witnesses = selected.map(({ slot, algorithm, variant }) => {
      if (!Number.isInteger(slot) || slot <= previous || slot >= 64) throw new Error('Invalid policy witness slots for fee quote');
      previous = slot;
      const algo = algorithm ?? variant ?? KEY_ALGORITHM.FN_DSA_1024;
      if (!isSupportedKeyAlgorithm(algo)) throw new Error(`Unsupported witness KeyAlgorithm: ${String(algo)}`);
      return create(WalletWitnessSchema, { slot, signature: placeholderSignature(algo) });
    });
    return { signature: new Uint8Array() };
  }

  if (copy.$typeName === 'kal_txn.CoinTXN') {
    if (!copy.auth?.publicKey.length || layout.sponsor || base.feePayer) throw new Error('Coin fees require authorization inputs');
    if (layout.coin && layout.coin.length !== copy.auth.publicKey.length) throw new Error('Supply a proof layout for each Coin authorization');
    const resolvedAlgos: KeyAlgorithm[] = [];
    copy.auth.signature = await Promise.all(copy.auth.publicKey.map(async (key, i) => {
      const existingAlgo = copy.auth?.signatureAlgorithm[i];
      const preselected = layout.coin?.[i] ?? (
        existingAlgo !== undefined && isSupportedKeyAlgorithm(existingAlgo)
          ? (existingAlgo as SupportedKeyAlgorithm)
          : undefined
      );
      const res = await placeholder(key, preselected);
      resolvedAlgos[i] = res.algorithm ?? KEY_ALGORITHM.UNSPECIFIED;
      return res.signature;
    }));
    if (resolvedAlgos.some(algo => algo !== KEY_ALGORITHM.UNSPECIFIED)) {
      copy.auth.signatureAlgorithm = resolvedAlgos;
    }
  } else {
    let inferredOwner: SupportedKeyAlgorithm | undefined;
    if (copy.$typeName === 'kal_txn.WalletRegistration' && copy.identity.case === 'multiPqc') {
      const algo = copy.identity.value.initialKey?.algorithm;
      if (isSupportedKeyAlgorithm(algo)) inferredOwner = algo;
    } else if (copy.$typeName === 'kal_txn.ActivateWalletKeyTXN') {
      const algo = copy.key?.algorithm;
      if (isSupportedKeyAlgorithm(algo)) inferredOwner = algo;
    } else if (isSupportedKeyAlgorithm(base.signatureAlgorithm)) {
      inferredOwner = base.signatureAlgorithm;
    }

    const owner = await placeholder(base.publicKey, layout.owner ?? inferredOwner);
    if (owner.signature.length) base.signature = owner.signature;
    else delete base.signature;
    if (owner.algorithm !== undefined) {
      base.signatureAlgorithm = owner.algorithm;
    }

    if (copy.$typeName === 'kal_txn.UpdateWalletKeysTXN') {
      for (const binding of [...copy.addKeys, ...copy.rotateKeys]) {
        if (binding.key && isSupportedKeyAlgorithm(binding.key.algorithm) && binding.ownershipSignature.length === 0) {
          binding.ownershipSignature = placeholderSignature(binding.key.algorithm);
        }
      }
    }

    if (layout.sponsor) {
      const { address, nonce, algorithm, variant } = layout.sponsor;
      const sponsorAlgo = algorithm ?? variant;
      if (!isSupportedKeyAlgorithm(sponsorAlgo)) throw new Error('Invalid sponsor KeyAlgorithm for the fee quote');
      if (!allowsFeePayer(copy.$typeName) || !base.publicKey?.walletAddress || bs58.encode(base.publicKey.walletAddress) === address ||
          nonce <= 0n || nonce > 0xffffffffffffffffn) throw new Error('Invalid sponsor for the fee quote');
      base.feePayer = create(FeePayerSchema, {
        publicKey: { walletAddress: decodeWalletAddress(address) },
        nonce,
        signatureAlgorithm: sponsorAlgo as unknown as KeyAlgorithm,
        signature: placeholderSignature(sponsorAlgo)
      });
    }
    if (copy.$typeName === 'kal_txn.ValidatorRegistration' && copy.register && copy.generatedPublicKey) {
      const opPreselected = layout.operator ?? (
        isSupportedKeyAlgorithm(copy.generatedSignatureAlgorithm)
          ? (copy.generatedSignatureAlgorithm as SupportedKeyAlgorithm)
          : undefined
      );
      const op = await placeholder(copy.generatedPublicKey, opPreselected);
      copy.generatedSignature = op.signature;
      if (op.algorithm !== undefined) {
        copy.generatedSignatureAlgorithm = op.algorithm as unknown as KeyAlgorithm;
      }
    }
  }
  return { copy, schema };
}
