import { clone, create, toBinary } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';

import { CoinTXNSchema, GovernanceProposalSchema, TRANSACTION_TYPE } from '../../../proto/generated/txn_pb.js';
import { createTransactionHash } from '../../shared/crypto/signature-utils.js';
import { assertSubmissionTime } from '../../shared/tx/admission.js';
import { transactionContextFields } from '../../sign/context.js';

const context = { chainId: new Uint8Array(32).fill(7), validatorVersion: 200044 };
const issued = { seconds: 1000n, nanos: 12 };
const deadline = { seconds: 173800n, nanos: 12 };
const authority = new TextEncoder().encode('gov_treasury');
const wallet = new Uint8Array(32).fill(5);

function treasuryCoin() {
  const governance = { governanceAuth: authority };
  const witnesses = [0, 1].map(slot => ({ slot, signature: new Uint8Array(1280) }));
  return create(CoinTXNSchema, {
    base: { ...transactionContextFields(CoinTXNSchema.typeName, context), publicKey: governance, timestamp: issued, expiresAt: deadline },
    auth: { publicKey: [governance, { walletAddress: wallet, witnesses }], nonce: [0n, 2n], signature: [new Uint8Array(), new Uint8Array()] },
    inputTransfers: [{ amount: '1' }, { amount: '1' }]
  });
}

function proposal(coin: ReturnType<typeof treasuryCoin>, option: boolean) {
  const copy = clone(CoinTXNSchema, coin);
  delete copy.base!.hash;
  const txnHash = createTransactionHash(toBinary(CoinTXNSchema, copy));
  copy.base!.hash = txnHash;
  const action = { txnType: TRANSACTION_TYPE.COIN_TYPE, txnHash, serializedTxn: toBinary(CoinTXNSchema, copy) };
  return create(GovernanceProposalSchema, {
    contractId: 'treasury',
    base: { ...transactionContextFields(GovernanceProposalSchema.typeName, context), timestamp: deadline, publicKey: { walletAddress: wallet } },
    ...(option ? { governanceOptionTxns: [{ optionIndex: 1, governanceTxn: [action] }] } : { governanceTxn: [action] })
  });
}

describe('first admission of co-signed governance actions', () => {
  it.each([false, true])('intersects the outer and child windows for option branch %s', option => {
    const coin = treasuryCoin();
    const outer = proposal(coin, option);
    expect(() => assertSubmissionTime(outer, context, deadline)).not.toThrow();
    expect(() => assertSubmissionTime(outer, context, { ...deadline, nanos: deadline.nanos + 1 })).toThrow(/expired/);
    outer.base!.timestamp!.seconds = issued.seconds;
    expect(() => assertSubmissionTime(outer, context, deadline)).toThrow(/ten-minute/);
  });

  it('requires the child wallet debit and the same independently pinned version and chain', () => {
    const coin = treasuryCoin();
    expect(() => assertSubmissionTime(proposal(coin, false), { ...context, validatorVersion: 200032 }, deadline)).toThrow(/expiresAt/);
    coin.base!.chainId = new Uint8Array(32);
    expect(() => assertSubmissionTime(proposal(coin, false), context, deadline)).toThrow(/chainId/);
    coin.base!.chainId = context.chainId;
    coin.auth!.publicKey[1]!.witnesses = [];
    expect(() => assertSubmissionTime(proposal(coin, false), context, deadline)).toThrow(/multisig/);
  });

  it.each([false, true])('rejects a fresh hash over incomplete Coin proof slots in branch %s', option => {
    const coin = treasuryCoin();
    coin.auth!.signature = [];
    expect(() => assertSubmissionTime(proposal(coin, option), context, deadline)).toThrow('one proof slot per authorization');
    coin.auth!.signature = [new Uint8Array(1280), new Uint8Array()];
    expect(() => assertSubmissionTime(proposal(coin, option), context, deadline)).toThrow(/proof/);
    coin.auth!.signature[0] = new Uint8Array();
    coin.base!.signature = new Uint8Array();
    expect(() => assertSubmissionTime(proposal(coin, option), context, deadline)).toThrow('authorization slots');
    delete coin.base!.signature;
    coin.auth!.publicKey.push(create(CoinTXNSchema, { auth: { publicKey: [{ walletAddress: wallet }] } }).auth!.publicKey[0]!);
    coin.auth!.nonce.push(3n);
    coin.auth!.signature.push(new Uint8Array());
    coin.inputTransfers.push(coin.inputTransfers[0]!);
    expect(() => assertSubmissionTime(proposal(coin, option), context, deadline)).toThrow('Missing padded Falcon proof');
  });

  it.each([false, true])('checks the bound child digest and proposal authority in branch %s', option => {
    const coin = treasuryCoin();
    const outer = proposal(coin, option);
    const action = (option ? outer.governanceOptionTxns[0]!.governanceTxn : outer.governanceTxn)[0]!;
    outer.contractId = 'other-treasury';
    expect(() => assertSubmissionTime(outer, context, deadline)).toThrow('proposal contract authority');
    outer.contractId = 'treasury';
    action.txnHash[0] ^= 1;
    expect(() => assertSubmissionTime(outer, context, deadline)).toThrow('hash mismatch');
    coin.base!.hash = action.txnHash;
    action.serializedTxn = toBinary(CoinTXNSchema, coin);
    expect(() => assertSubmissionTime(outer, context, deadline)).toThrow('hash mismatch');
  });

  it('continues accepting an unsigned governance-only Coin without a wallet signing window', () => {
    const coin = treasuryCoin();
    delete coin.base!.expiresAt;
    delete coin.base!.timestamp;
    coin.auth!.publicKey.pop();
    coin.auth!.nonce.pop();
    coin.inputTransfers.pop();
    coin.auth!.signature = [];
    expect(() => assertSubmissionTime(proposal(coin, true), context, deadline)).not.toThrow();
  });
});
