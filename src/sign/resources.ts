import { clone, fromBinary, isMessage, toBinary, type Message } from '@bufbuild/protobuf';

import {
  ActivateWalletKeyTXNSchema, DirectKeyBindingSchema, MultiKeyRegistrationSchema, PublicKeyEntrySchema,
  PublicKeySchema, RestrictedKeySchema, UpdateWalletKeysTXNSchema, WalletRegistrationSchema,
  type BaseTXN, type CoinTXN, type GovernanceProposal, type GovernanceTXN,
  type KeyAlgorithm, type PublicKey, type UpdateWalletKeysTXN, type ValidatorRegistration
} from '../../proto/generated/txn_pb.js';
import { getSchemaForTypeName } from '../adapter/serialization.js';
import { isCanonicalContractId } from '../protocol/contract-id.js';
import { isPaymentRecipientBytes } from '../shared/crypto/address-utils.js';
import {
  isCanonicalPqcPublicKey,
  isCanonicalPqcSignature,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  pqcCpuWeight
} from '../shared/crypto/pqc-algorithms.js';
import { createTransactionHash } from '../shared/crypto/signature-utils.js';
import { isWalletAddressBytes } from '../shared/crypto/wallet-address.js';
import {
  DIRECT_KEY_BINDING_NONCE_BYTES,
  isZeroMerkleRoot,
  WALLET_LEAF_SALT_BYTES,
  WALLET_MERKLE_HASH_BYTES,
  WALLET_MERKLE_MAX_DEPTH
} from '../shared/crypto/wallet-merkle.js';
import { bytesEqual } from '../shared/utils/byte-utils.js';

export const MAX_AUTH_BYTES = 512 * 1024;
export const MAX_CPU_VERIFICATION_WEIGHT = 128;
export const MAX_VERIFICATIONS = 64;
export const MAX_VERIFICATION_BYTES = 8 * 1024 * 1024;
export const MAX_COIN_SLOTS = 64;

const sponsorTypes = new Set([
  'GovernanceVote', 'GovernanceProposal', 'ProposalCancelTXN', 'WalletRegistration',
  'ActivateWalletKeyTXN', 'UpdateWalletKeysTXN', 'DelegatedTXN',
  'NFTTXN', 'MintTXN', 'ItemizedMintTXN', 'BurnSBTTXN', 'InstrumentContract', 'ContractUpdateTXN',
  'ExpenseRatioTXN', 'RevokeTXN', 'ComplianceTXN', 'AllowanceTXN', 'SmartContractTXN',
  'SmartContractInstantiateTXN', 'SmartContractExecuteTXN'
].map(name => `kal_txn.${name}`));

export function allowsFeePayer(typeName: string): boolean {
  return sponsorTypes.has(typeName);
}

function registeredAddress(key?: PublicKey): Uint8Array {
  if (!key?.walletAddress || !isWalletAddressBytes(key.walletAddress) || key.single.length || key.multi ||
      key.smartContractAuth !== undefined || key.governanceAuth !== undefined || key.parentContract !== undefined) {
    throw new Error('Fresh-genesis submission requires registered wallet addresses');
  }
  return key.walletAddress;
}

function isValidSignatureForAlgorithm(signature: Uint8Array | undefined, algorithm: KeyAlgorithm | undefined): boolean {
  if (!signature || signature.length === 0) return false;
  if (algorithm !== undefined && algorithm !== KEY_ALGORITHM.UNSPECIFIED) {
    return isSupportedKeyAlgorithm(algorithm) && isCanonicalPqcSignature(algorithm, signature);
  }
  return signature.length === 1280;
}

function checkKey(key: PublicKey, restricted: boolean): void {
  if (restricted && key.witnesses.length) throw new Error('Restricted keys cannot contain witnesses');
  if (key.walletAddress !== undefined) {
    registeredAddress(key);
    let previous = -1;
    for (const { slot, signature } of key.witnesses) {
      if (!Number.isInteger(slot) || slot <= previous || slot >= MAX_COIN_SLOTS || signature?.length !== 1280) {
        throw new Error('Invalid policy witness');
      }
      previous = slot;
    }
    return;
  }
  if (key.single.length || key.multi || key.witnesses.length) throw new Error('Invalid fresh-genesis public key');
  if (restricted && key.parentContract !== undefined && key.governanceAuth === undefined && key.smartContractAuth === undefined &&
      isCanonicalContractId(key.parentContract)) return;
  if (key.parentContract !== undefined || (key.governanceAuth !== undefined) === (key.smartContractAuth !== undefined) ||
      !(key.governanceAuth ?? key.smartContractAuth)?.length) throw new Error('Invalid internal authorization key');
}

function checkProof(key: PublicKey | undefined, signature: Uint8Array | undefined, algorithm?: KeyAlgorithm) {
  registeredAddress(key);
  if (key?.witnesses.length) {
    if (signature?.length) throw new Error('Policy authorization must contain only witnesses');
    return;
  }
  if (algorithm !== undefined && algorithm !== KEY_ALGORITHM.UNSPECIFIED) {
    if (!isSupportedKeyAlgorithm(algorithm) || !signature || !isCanonicalPqcSignature(algorithm, signature)) {
      throw new Error('Missing or non-canonical PQC signature');
    }
    return;
  }
  if (signature?.length !== 1280) throw new Error('Missing padded Falcon proof');
}

/** A completed Coin retains one outer entry per input, including each governance or policy input. */
export function assertCoinSubmissionProofs(coin: CoinTXN, governanceAuthority?: Uint8Array): void {
  const base = coin.base;
  if (!base || base.signature !== undefined || base.feePayer || base.publicKey?.witnesses.length) throw new Error('Coin proofs belong in authorization slots');
  if (coin.outputTransfers.some(output => !isPaymentRecipientBytes(output.walletAddress))) throw new Error('Invalid Coin recipient wallet address');
  const auth = coin.auth;
  if (!auth || auth.signature.length !== auth.publicKey.length ||
      (auth.signatureAlgorithm.length !== 0 && auth.signatureAlgorithm.length !== auth.publicKey.length)) {
    throw new Error('Coin requires one proof slot per authorization');
  }
  auth.publicKey.forEach((key, i) => {
    if (governanceAuthority && key.governanceAuth && bytesEqual(governanceAuthority, key.governanceAuth)) {
      if (auth.signature[i]?.length || key.witnesses.length) throw new Error('Governance Coin input must have an empty proof slot');
    } else checkProof(key, auth.signature[i], auth.signatureAlgorithm[i]);
  });
}

/** Verify the signed envelope before passing it to a fresh-genesis RPC. */
export function assertRegisteredSubmission(txn: Message & { base?: BaseTXN }): void {
  const base = txn.base;
  if (!base?.hash || base.hash.length !== 32) throw new Error('Expected a signed 32-byte transaction hash');
  const owner = registeredAddress(base.publicKey);
  if (txn.$typeName === 'kal_txn.CoinTXN') {
    assertCoinSubmissionProofs(txn as CoinTXN);
  } else {
    checkProof(base.publicKey, base.signature, base.signatureAlgorithm);
    if (base.publicKey?.witnesses.length && base.signature !== undefined) throw new Error('Policy base signature must be absent');
    if (base.feePayer) {
      const sponsor = registeredAddress(base.feePayer.publicKey);
      if (!allowsFeePayer(txn.$typeName) || base.feePayer.publicKey?.witnesses.length || base.feePayer.nonce <= 0n ||
          (owner.length === sponsor.length && owner.every((byte, i) => byte === sponsor[i]))) throw new Error('Invalid registered sponsor');
      checkProof(base.feePayer.publicKey, base.feePayer.signature, base.feePayer.signatureAlgorithm);
    }
  }
  assertAuthenticationBudget(txn);
  const schema = getSchemaForTypeName(txn.$typeName);
  if (!schema) throw new Error('Unsupported transaction type');
  const copy = clone(schema, txn) as Message & { base?: BaseTXN };
  if (!copy.base) throw new Error('Missing transaction base');
  delete copy.base.hash;
  const digest = createTransactionHash(toBinary(schema, copy));
  if (base.hash.some((byte, i) => byte !== digest[i])) throw new Error('Signed transaction hash does not match its bytes');
}

// Only these transaction types can be serialized governance children.
const childTypes: Readonly<Record<number, string>> = {
  1: 'CoinTXN', 2: 'MintTXN', 3: 'ItemizedMintTXN', 4: 'InstrumentContract', 5: 'GovernanceVote',
  7: 'SmartContractTXN', 8: 'SmartContractExecuteTXN', 9: 'ExpenseRatioTXN', 10: 'NFTTXN',
  11: 'ContractUpdateTXN', 15: 'DelegatedTXN', 16: 'RevokeTXN', 19: 'ComplianceTXN',
  20: 'BurnSBTTXN', 21: 'RequiredVersion', 22: 'SmartContractInstantiateTXN', 23: 'AllowanceTXN', 24: 'ProposalCancelTXN'
};

export function governanceChildSchema(txnType: number) {
  const schema = getSchemaForTypeName(`kal_txn.${childTypes[txnType]}`);
  if (!schema) throw new Error('Unsupported serialized governance child');
  return schema;
}

/** Check the validator's aggregate authentication budgets, including every proposal option. */
export function assertAuthenticationBudget(txn: Message & { base?: BaseTXN }): void {
  let authBytes = 0;
  let cpuWeight = 0;
  let verifications = 0;
  let verificationBytes = 0;

  function validateMerkleProofFields(leafSalt: Uint8Array, leafIndex: number, merkleProof: readonly Uint8Array[]) {
    if (leafSalt.length !== WALLET_LEAF_SALT_BYTES || merkleProof.length > WALLET_MERKLE_MAX_DEPTH) {
      throw new Error('Invalid Merkle proof bounds');
    }
    for (const sibling of merkleProof) {
      if (sibling.length !== WALLET_MERKLE_HASH_BYTES) throw new Error('Invalid Merkle sibling length');
    }
    if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= (1 << merkleProof.length)) {
      throw new Error('Invalid Merkle leaf index');
    }
  }

  function material(message: Message, restricted = false): void {
    if (isMessage(message, PublicKeySchema)) {
      checkKey(message, restricted);
      authBytes += toBinary(PublicKeySchema, message).length;
      return;
    }
    if (isMessage(message, WalletRegistrationSchema)) {
      if (toBinary(WalletRegistrationSchema, message).length !==
          toBinary(WalletRegistrationSchema, message, { writeUnknownFields: false }).length) {
        throw new Error('Unknown wallet registration fields');
      }
      if (message.identity.case === 'multiPqc') {
        const reg = message.identity.value;
        if (reg.merkleRoot.length !== WALLET_MERKLE_HASH_BYTES || isZeroMerkleRoot(reg.merkleRoot)) {
          throw new Error('Invalid MultiKeyRegistration merkleRoot');
        }
        if (!reg.initialKey || !isSupportedKeyAlgorithm(reg.initialKey.algorithm) ||
            !isCanonicalPqcPublicKey(reg.initialKey.algorithm, reg.initialKey.rawPublicKey)) {
          throw new Error('Invalid MultiKeyRegistration initialKey');
        }
        validateMerkleProofFields(reg.leafSalt, reg.leafIndex, reg.merkleProof);
        authBytes += toBinary(MultiKeyRegistrationSchema, reg).length;
      }
    }
    if (isMessage(message, ActivateWalletKeyTXNSchema)) {
      if (!message.key || !isSupportedKeyAlgorithm(message.key.algorithm) ||
          !isCanonicalPqcPublicKey(message.key.algorithm, message.key.rawPublicKey)) {
        throw new Error('Invalid ActivateWalletKeyTXN key');
      }
      validateMerkleProofFields(message.leafSalt, message.leafIndex, message.merkleProof);
      authBytes += toBinary(PublicKeyEntrySchema, message.key).length +
        message.leafSalt.length +
        message.merkleProof.reduce((sum, sibling) => sum + sibling.length, 0);
    }
    if (isMessage(message, UpdateWalletKeysTXNSchema)) {
      authBytes += message.newMerkleRoot?.length ?? 0;
      for (const binding of [...message.addKeys, ...message.rotateKeys]) {
        authBytes += toBinary(DirectKeyBindingSchema, binding).length;
      }
    }
    if (message.$typeName === 'kal_txn.FalconPublicKey' || message.$typeName === 'kal_txn.WalletPolicy') {
      const schema = getSchemaForTypeName(message.$typeName);
      if (schema) authBytes += toBinary(schema, message).length;
      return;
    }
    for (const value of Object.values(message) as unknown[]) {
      if (isMessage(value)) material(value, isMessage(message, RestrictedKeySchema));
      else if (Array.isArray(value)) value.forEach(item => { if (isMessage(item)) material(item); });
      else if (value && typeof value === 'object' && 'case' in value && 'value' in value && isMessage(value.value)) {
        if (!isMessage(message, WalletRegistrationSchema) || value.case !== 'multiPqc') {
          material(value.value);
        }
      }
    }
  }

  function inspect(message: Message & { base?: BaseTXN }): void {
    const schema = getSchemaForTypeName(message.$typeName);
    if (!schema) throw new Error('Unknown transaction in authentication budget');
    const base = message.base;
    const isCoin = message.$typeName === 'kal_txn.CoinTXN';
    let checks = 0;
    function proof(key?: PublicKey, signature?: Uint8Array, algorithm?: KeyAlgorithm, consumed = true) {
      authBytes += signature?.length ?? 0;
      if (signature?.length) {
        if (!key?.walletAddress || key.witnesses.length || !isValidSignatureForAlgorithm(signature, algorithm)) {
          throw new Error(algorithm !== undefined && isSupportedKeyAlgorithm(algorithm)
            ? 'Invalid detached PQC proof'
            : 'Invalid detached Falcon proof');
        }
      }
      if (consumed) {
        if (signature?.length) {
          checks += 1;
          cpuWeight += algorithm !== undefined && algorithm !== KEY_ALGORITHM.UNSPECIFIED && isSupportedKeyAlgorithm(algorithm)
            ? pqcCpuWeight(algorithm)
            : 3;
        }
        for (const witness of key?.witnesses ?? []) {
          checks += 1;
          cpuWeight += witness.signature.length === 666 ? 1 : 3;
        }
      }
    }
    material(message);
    proof(base?.publicKey, base?.signature, base?.signatureAlgorithm, !isCoin);
    if (base?.feePayer) proof(base.feePayer.publicKey, base.feePayer.signature, base.feePayer.signatureAlgorithm);
    if (isCoin) {
      const { auth, inputTransfers } = message as CoinTXN;
      if (!auth || !auth.publicKey.length || auth.publicKey.length > MAX_COIN_SLOTS || auth.publicKey.length !== auth.nonce.length ||
          (auth.signature.length !== 0 && auth.signature.length !== auth.publicKey.length) ||
          (auth.signatureAlgorithm.length !== 0 && auth.signatureAlgorithm.length !== auth.publicKey.length) ||
          (auth.allowanceAddress.length ? (auth.publicKey.length !== 1 || auth.allowanceAddress.length !== inputTransfers.length) :
            auth.publicKey.length !== inputTransfers.length) || auth.allowanceAddress.length !== auth.allowanceNonce.length) {
        throw new Error('Invalid Coin authorization, allowance, or nonce slot count');
      }
      auth.publicKey.forEach((key, i) => proof(key, auth.signature[i], auth.signatureAlgorithm[i]));
    }
    if (message.$typeName === 'kal_txn.ValidatorRegistration') {
      const reg = message as ValidatorRegistration;
      proof(reg.generatedPublicKey, reg.generatedSignature, reg.generatedSignatureAlgorithm, reg.register);
    }
    if (isMessage(message, UpdateWalletKeysTXNSchema)) {
      const upd = message as UpdateWalletKeysTXN;
      if (upd.addKeys.length + upd.rotateKeys.length > MAX_VERIFICATIONS) {
        throw new Error('Transaction exceeds validator authentication budget');
      }
      for (const binding of [...upd.addKeys, ...upd.rotateKeys]) {
        if (!binding.key || !isSupportedKeyAlgorithm(binding.key.algorithm) ||
            !isCanonicalPqcPublicKey(binding.key.algorithm, binding.key.rawPublicKey) ||
            binding.bindingNonce.length !== DIRECT_KEY_BINDING_NONCE_BYTES) {
          throw new Error('Invalid DirectKeyBinding entry');
        }
        if (binding.ownershipSignature.length > 0) {
          if (!isCanonicalPqcSignature(binding.key.algorithm, binding.ownershipSignature)) {
            throw new Error('Invalid DirectKeyBinding ownership signature');
          }
          checks += 1;
          cpuWeight += pqcCpuWeight(binding.key.algorithm);
        }
      }
    }
    verifications += checks;
    verificationBytes += checks * toBinary(schema, message).length;
    if (authBytes > MAX_AUTH_BYTES || cpuWeight > MAX_CPU_VERIFICATION_WEIGHT ||
        verifications > MAX_VERIFICATIONS || verificationBytes > MAX_VERIFICATION_BYTES) {
      throw new Error('Transaction exceeds validator authentication budget');
    }
    if (message.$typeName === 'kal_txn.GovernanceProposal') {
      const proposal = message as GovernanceProposal;
      const children = [...proposal.governanceTxn, ...proposal.governanceOptionTxns.flatMap(option => option.governanceTxn)];
      if (children.length > 256) throw new Error('Proposal exceeds 256 governance actions');
      children.forEach((child: GovernanceTXN) => {
        inspect(fromBinary(governanceChildSchema(child.txnType), child.serializedTxn));
      });
    }
  }
  inspect(txn);
}
