import { clone, fromBinary, isMessage, toBinary, type DescMessage, type Message } from '@bufbuild/protobuf';

import {
  ActivateWalletKeyTXNSchema,
  CoinTXNSchema,
  DirectKeyBindingSchema,
  MultiKeyRegistrationSchema,
  MultisigPolicySchema,
  MultisigWalletRegistrationSchema,
  PublicKeyEntrySchema,
  PublicKeySchema,
  RestrictedKeySchema,
  UpdateMultisigTXNSchema,
  UpdateWalletKeysTXNSchema,
  ValidatorRegistrationSchema,
  WalletRegistrationSchema,
  type BaseTXN,
  type CoinTXN,
  type GovernanceProposal,
  type GovernanceTXN,
  type KeyAlgorithm,
  type MultisigWalletRegistration,
  type PublicKey,
  type UpdateMultisigTXN,
  type UpdateWalletKeysTXN,
  type ValidatorRegistration
} from '../../proto/generated/txn_pb.js';
import { getSchemaForTypeName } from '../adapter/serialization.js';
import { isCanonicalContractId } from '../protocol/contract-id.js';
import { isPaymentRecipientBytes } from '../shared/crypto/address-utils.js';
import {
  compareBytesUnsigned,
  deriveMultisigAddressV2,
  evaluateMultisigPolicy,
  MULTISIG_SALT_BYTES
} from '../shared/crypto/multisig-policy.js';
import {
  isCanonicalPqcPublicKey,
  isCanonicalPqcSignature,
  isSupportedKeyAlgorithm,
  KEY_ALGORITHM,
  pqcCpuWeight
} from '../shared/crypto/pqc-algorithms.js';
import { createTransactionHash } from '../shared/crypto/signature-utils.js';
import { isValidWalletHash, isWalletAddressBytes } from '../shared/crypto/wallet-address.js';
import {
  DIRECT_KEY_BINDING_NONCE_BYTES,
  isZeroMerkleRoot,
  WALLET_LEAF_SALT_BYTES,
  WALLET_MERKLE_HASH_BYTES,
  WALLET_MERKLE_MAX_DEPTH
} from '../shared/crypto/wallet-merkle.js';
import { bytesEqual } from '../shared/utils/byte-utils.js';
import { fromProtoMultisigPolicy } from '../wallet-registration/multisig.js';

export const MAX_AUTH_BYTES = 512 * 1024;
export const MAX_CPU_VERIFICATION_WEIGHT = 128;
export const MAX_VERIFICATIONS = 128;
export const MAX_VERIFICATION_BYTES = 8 * 1024 * 1024;
export const MAX_COIN_SLOTS = 64;
export const MAX_TYPED_WIRE_FIELDS = 4608;

const sponsorTypes = new Set([
  'GovernanceVote', 'GovernanceProposal', 'ProposalCancelTXN', 'WalletRegistration',
  'ActivateWalletKeyTXN', 'UpdateWalletKeysTXN', 'MultisigWalletRegistration', 'UpdateMultisigTXN',
  'DelegatedTXN', 'NFTTXN', 'MintTXN', 'ItemizedMintTXN', 'BurnSBTTXN',
  'InstrumentContract', 'ContractUpdateTXN', 'ExpenseRatioTXN', 'RevokeTXN', 'ComplianceTXN',
  'AllowanceTXN', 'SmartContractTXN', 'SmartContractInstantiateTXN', 'SmartContractExecuteTXN'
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
  return algorithm !== undefined && isSupportedKeyAlgorithm(algorithm) && isCanonicalPqcSignature(algorithm, signature);
}

function checkMultisigSignatures(key: PublicKey, allowNonEmpty: boolean): void {
  if (!allowNonEmpty && key.multisigSignatures.length > 0) {
    throw new Error('Multisig signatures are not allowed on this key');
  }
  if (key.multisigSignatures.length > MAX_VERIFICATIONS) {
    throw new Error('Multisig signatures exceed max_verifications');
  }
  let previous: Uint8Array | undefined;
  for (const entry of key.multisigSignatures) {
    if (!isWalletAddressBytes(entry.walletAddress)) {
      throw new Error('Invalid multisig signer walletAddress');
    }
    if (previous !== undefined && compareBytesUnsigned(previous, entry.walletAddress) >= 0) {
      throw new Error('Multisig signatures must be strictly sorted ascending with no duplicate addresses');
    }
    previous = entry.walletAddress;
    if (!isSupportedKeyAlgorithm(entry.signatureAlgorithm) || !isCanonicalPqcSignature(entry.signatureAlgorithm, entry.signature)) {
      throw new Error('Invalid multisig member PQC signature');
    }
  }
}

function checkKey(key: PublicKey, restricted: boolean): void {
  if (restricted && key.multisigSignatures.length) throw new Error('Restricted keys cannot contain multisigSignatures');
  if (key.walletAddress !== undefined) {
    registeredAddress(key);
    checkMultisigSignatures(key, !restricted);
    return;
  }
  if (key.single.length || key.multi || key.multisigSignatures.length) throw new Error('Invalid fresh-genesis public key');
  if (restricted && key.parentContract !== undefined && key.governanceAuth === undefined && key.smartContractAuth === undefined &&
      isCanonicalContractId(key.parentContract)) return;
  if (key.parentContract !== undefined || (key.governanceAuth !== undefined) === (key.smartContractAuth !== undefined) ||
      !(key.governanceAuth ?? key.smartContractAuth)?.length) throw new Error('Invalid internal authorization key');
}

function checkProof(key: PublicKey | undefined, signature: Uint8Array | undefined, algorithm?: KeyAlgorithm) {
  registeredAddress(key);
  if (key?.multisigSignatures.length) {
    if (signature?.length) throw new Error('Multisig authorization must contain only multisigSignatures');
    if (algorithm !== undefined && algorithm !== KEY_ALGORITHM.UNSPECIFIED) {
      throw new Error('Multisig authorization must leave signatureAlgorithm unspecified (0)');
    }
    checkMultisigSignatures(key, true);
    return;
  }
  if (algorithm === undefined || !isSupportedKeyAlgorithm(algorithm) || !signature || !isCanonicalPqcSignature(algorithm, signature)) {
    throw new Error('Missing or non-canonical PQC signature');
  }
}

/** A completed Coin retains one outer entry per input, including each governance or multisig input. */
export function assertCoinSubmissionProofs(coin: CoinTXN, governanceAuthority?: Uint8Array): void {
  const base = coin.base;
  if (!base || base.signature !== undefined || base.feePayer || base.publicKey?.multisigSignatures.length) {
    throw new Error('Coin proofs belong in authorization slots');
  }
  if (coin.outputTransfers.some(output => !isPaymentRecipientBytes(output.walletAddress))) {
    throw new Error('Invalid Coin recipient wallet address');
  }
  const auth = coin.auth;
  if (!auth || auth.signature.length !== auth.publicKey.length ||
      (auth.signatureAlgorithm.length !== 0 && auth.signatureAlgorithm.length !== auth.publicKey.length)) {
    throw new Error('Coin requires one proof slot per authorization');
  }
  auth.publicKey.forEach((key, i) => {
    if (governanceAuthority && key.governanceAuth && bytesEqual(governanceAuthority, key.governanceAuth)) {
      if (auth.signature[i]?.length || key.multisigSignatures.length) throw new Error('Governance Coin input must have an empty proof slot');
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
    if (base.publicKey?.multisigSignatures.length && base.signature !== undefined) {
      throw new Error('Multisig base signature must be absent');
    }
    if (isMessage(txn, WalletRegistrationSchema)) {
      if (base.publicKey?.multisigSignatures.length || txn.identity.case !== 'multiPqc' || base.expiresAt) {
        throw new Error('WalletRegistration requires a 0x04 multiPqc identity without expiresAt');
      }
    } else if (isMessage(txn, MultisigWalletRegistrationSchema)) {
      const reg = txn as MultisigWalletRegistration;
      if (!base.publicKey?.multisigSignatures.length || base.signature?.length || base.signatureAlgorithm !== KEY_ALGORITHM.UNSPECIFIED) {
        throw new Error('MultisigWalletRegistration requires 0x05 multisigSignatures and signatureAlgorithm = 0');
      }
      if (reg.salt.length !== MULTISIG_SALT_BYTES || !isValidWalletHash(reg.walletHash) || !reg.policy) {
        throw new Error('Invalid MultisigWalletRegistration salt, walletHash, or policy');
      }
      const policy = fromProtoMultisigPolicy(reg.policy);
      if (!bytesEqual(deriveMultisigAddressV2(policy, reg.salt, reg.walletHash), owner)) {
        throw new Error('MultisigWalletRegistration address does not match policy and salt');
      }
      const evaluation = evaluateMultisigPolicy(policy, base.publicKey.multisigSignatures.map(s => s.walletAddress));
      if (!evaluation.satisfied) {
        throw new Error('MultisigWalletRegistration signatures do not satisfy any policy combination');
      }
      if (base.expiresAt && !evaluation.qualifiesForExpiry) {
        throw new Error('MultisigWalletRegistration expiresAt requires >= 2 valid signers and a >= 2-signer combination');
      }
    } else if (isMessage(txn, UpdateMultisigTXNSchema)) {
      const upd = txn as UpdateMultisigTXN;
      if (!base.publicKey?.multisigSignatures.length || base.signature?.length || base.signatureAlgorithm !== KEY_ALGORITHM.UNSPECIFIED) {
        throw new Error('UpdateMultisigTXN requires 0x05 multisigSignatures and signatureAlgorithm = 0');
      }
      if (!upd.policy) {
        throw new Error('UpdateMultisigTXN requires a replacement policy');
      }
      fromProtoMultisigPolicy(upd.policy);
      if (base.expiresAt && base.publicKey.multisigSignatures.length < 2) {
        throw new Error('UpdateMultisigTXN expiresAt requires >= 2 multisig signatures');
      }
    } else if (isMessage(txn, ValidatorRegistrationSchema)) {
      const reg = txn as ValidatorRegistration;
      if (base.publicKey?.multisigSignatures.length || reg.generatedPublicKey?.multisigSignatures.length) {
        throw new Error('ValidatorRegistration owner and operator must be single 0x04 wallets');
      }
      if (reg.register) {
        if (!isSupportedKeyAlgorithm(reg.generatedSignatureAlgorithm) || !isCanonicalPqcSignature(reg.generatedSignatureAlgorithm, reg.generatedSignature)) {
          throw new Error('ValidatorRegistration requires a valid 0x04 operational signature');
        }
      }
    }

    if (base.feePayer) {
      const sponsor = registeredAddress(base.feePayer.publicKey);
      if (!allowsFeePayer(txn.$typeName) || base.feePayer.publicKey?.multisigSignatures.length || base.feePayer.nonce <= 0n ||
          bytesEqual(owner, sponsor)) {
        throw new Error('Invalid registered sponsor');
      }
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

function readVarint(bytes: Uint8Array, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  let offset = pos;
  while (offset < bytes.length) {
    const byte = bytes[offset] as number;
    offset += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result >>> 0, offset];
    shift += 7;
    if (shift > 35) break;
  }
  throw new Error('Malformed protobuf varint');
}

function countTypedWireFields(schema: DescMessage, bytes: Uint8Array): number {
  const msgFields = new Map<number, DescMessage>();
  for (const field of schema.fields) {
    if (field.message) msgFields.set(field.number, field.message);
  }
  let count = 0;
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, nextPos] = readVarint(bytes, pos);
    pos = nextPos;
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    count += 1;
    if (count > MAX_TYPED_WIRE_FIELDS) return count;
    if (wireType === 0) {
      while (pos < bytes.length && ((bytes[pos] as number) & 0x80) !== 0) pos += 1;
      pos += 1;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 2) {
      const [len, bodyPos] = readVarint(bytes, pos);
      const end = bodyPos + len;
      if (end > bytes.length) throw new Error('Truncated protobuf length-delimited field');
      const childSchema = msgFields.get(fieldNumber);
      if (childSchema) {
        count += countTypedWireFields(childSchema, bytes.subarray(bodyPos, end));
        if (count > MAX_TYPED_WIRE_FIELDS) return count;
      }
      pos = end;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType}`);
    }
  }
  return count;
}

function stripSignaturesLength(schema: DescMessage, message: Message): number {
  const copy = clone(schema, message) as Message & { base?: BaseTXN };
  if (copy.base) {
    delete copy.base.hash;
    delete copy.base.signature;
    if (copy.base.publicKey) copy.base.publicKey.multisigSignatures = [];
    if (copy.base.feePayer) copy.base.feePayer.signature = new Uint8Array(0);
  }
  if (isMessage(copy, CoinTXNSchema) && copy.auth) {
    copy.auth.signature = [];
    for (const key of copy.auth.publicKey) key.multisigSignatures = [];
  }
  if (isMessage(copy, ValidatorRegistrationSchema)) {
    copy.generatedSignature = new Uint8Array(0);
  }
  if (isMessage(copy, UpdateWalletKeysTXNSchema)) {
    for (const binding of [...copy.addKeys, ...copy.rotateKeys]) {
      binding.ownershipSignature = new Uint8Array(0);
    }
  }
  return toBinary(schema, copy).length;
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
    if (isMessage(message, MultisigWalletRegistrationSchema)) {
      if (message.salt.length !== MULTISIG_SALT_BYTES) throw new Error('Invalid MultisigWalletRegistration salt');
      if (message.policy) {
        fromProtoMultisigPolicy(message.policy);
        authBytes += message.salt.length + toBinary(MultisigPolicySchema, message.policy).length;
      } else {
        authBytes += message.salt.length;
      }
    }
    if (isMessage(message, UpdateMultisigTXNSchema) && message.policy) {
      fromProtoMultisigPolicy(message.policy);
      authBytes += toBinary(MultisigPolicySchema, message.policy).length;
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
    const wire = toBinary(schema, message);
    if (countTypedWireFields(schema, wire) > MAX_TYPED_WIRE_FIELDS) {
      throw new Error('Transaction exceeds maximum typed wire fields budget');
    }
    const base = message.base;
    const isCoin = message.$typeName === 'kal_txn.CoinTXN';
    let checks = 0;
    function proof(key?: PublicKey, signature?: Uint8Array, algorithm?: KeyAlgorithm, consumed = true) {
      authBytes += signature?.length ?? 0;
      if (signature?.length) {
        if (!key?.walletAddress || key.multisigSignatures.length || !isValidSignatureForAlgorithm(signature, algorithm)) {
          throw new Error('Invalid detached PQC proof');
        }
      }
      if (consumed) {
        if (signature?.length) {
          checks += 1;
          cpuWeight += pqcCpuWeight(algorithm as number);
        }
        for (const sig of key?.multisigSignatures ?? []) {
          if (!isSupportedKeyAlgorithm(sig.signatureAlgorithm) || !isCanonicalPqcSignature(sig.signatureAlgorithm, sig.signature)) {
            throw new Error('Invalid detached multisig PQC signature');
          }
          checks += 1;
          cpuWeight += pqcCpuWeight(sig.signatureAlgorithm);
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
    verificationBytes += checks * stripSignaturesLength(schema, message);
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
