/** Run with npx tsx src/contract/update/examples/example.ts. Both transactions are signed offline. */
import { pathToFileURL } from 'node:url';

import { clone, create } from '@bufbuild/protobuf';

import {
  ContractFeesSchema, KeyValuePairSchema, RestrictedKeySchema, type InstrumentContract
} from '../../../../proto/generated/txn_pb.js';
import { KEY_ALGORITHM } from '../../../shared/crypto/pqc-algorithms.js';
import { decodeWalletAddress } from '../../../shared/crypto/wallet-address.js';
import { deriveChainId } from '../../../shared/network/chain-id.js';
import { KALVORA_NATIVE_TOKEN } from '../../../shared/network/constants.js';
import { PqcKey } from '../../../wallet-creation/pqc.js';
import { createContractExample, exampleNetwork } from '../../create/examples/example.js';
import { convertPercentToContractFeePercent } from '../../shared/utils.js';
import { createContractUpdateTXN } from '../transaction.js';

const exampleContext = { chainId: deriveChainId('kal_proto', '47'.repeat(32)) };

export async function updateContractExample(owner: PqcKey, current: InstrumentContract) {
  if (!current.contractFees) throw new Error('The example expects an existing percentage fee schedule');
  const contractFees = clone(ContractFeesSchema, current.contractFees);
  contractFees.fee = convertPercentToContractFeePercent(1);
  const operator = PqcKey.generate({ algorithm: KEY_ALGORITHM.ML_DSA_65, ...exampleNetwork });
  // Carry forward the direct recovery grant when replacing the grant list.
  const restrictedKeys = [
    ...current.restrictedKeys,
    create(RestrictedKeySchema, { publicKey: { walletAddress: decodeWalletAddress(operator.walletAddress) }, vote: true })
  ];
  return createContractUpdateTXN({
    contractId: current.contractId, contractVersion: current.contractVersion + 1n,
    publicKeyBase58Identifier: owner.walletAddress, privateKeyBase58: owner,
    // Assumes registration used nonce 1 and token creation used nonce 2.
    nonce: 3n, feeId: KALVORA_NATIVE_TOKEN, feeAmountParts: '1000000000',
    name: 'Updated Example Token',
    restrictedKeys,
    contractFees,
    customParameters: [create(KeyValuePairSchema, { key: 'website', value: 'https://example.org/token' })],
    kycStatus: false,
    grpcConfig: { transactionContext: exampleContext }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const owner = PqcKey.generate({ algorithm: KEY_ALGORITHM.FN_DSA_1024, ...exampleNetwork });
  const current = await createContractExample(owner);
  const update = await updateContractExample(owner, current);
  console.log('Signed offline token update', update.contractId, update.contractVersion.toString());
}

