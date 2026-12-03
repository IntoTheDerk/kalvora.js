import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { create, toBinary } from '@bufbuild/protobuf';

import { TokenFeeInfoSchema } from '../proto/generated/kal_api_pb.js';
import { CoinTXNSchema, WalletRegistrationSchema, type CoinTXN, type WalletRegistration } from '../proto/generated/txn_pb.js';
import { buildCoinTXN } from '../src/coin-txn/transaction.js';
import { KALVORA_NATIVE_TOKEN } from '../src/shared/network/constants.js';
import { assertTransactionTimeWindow } from '../src/shared/tx/expiry.js';
import { createSigningDraft, importSigningDraft, type SigningDraftSnapshot } from '../src/sign/draft.js';
import { signAndFinalize } from '../src/sign/finalize.js';
import { FalconWallet } from '../src/wallet-creation/falcon.js';
import { buildWalletRegistration, createMultisigWallet } from '../src/wallet-registration/index.js';

const network = { networkName: 'kal_main' as const, genesisHash: '47'.repeat(32) };
const validatorVersion = 200044;

async function prepare(directory: string) {
  const members = [FalconWallet.generate(network), FalconWallet.generate(network)];
  const room = createMultisigWallet(members.map(member => member.publicKey), 2);
  const [first, second] = room.memberAddresses.map(address => members.find(member => member.walletAddress === address));
  assert(first && second);
  const context = { chainId: first.chainId, validatorVersion };
  const grpcConfig = { transactionContext: context };
  const feeAmountParts = '1000000000000000000';
  // Simulate the first approval two days before the second process reads its actual clock.
  const timestamp = { seconds: BigInt(Math.floor(Date.now() / 1000)) - 2n * 86400n - 1n, nanos: 123456789 };
  const expiresAt = { seconds: timestamp.seconds + 3n * 86400n, nanos: 987654321 };
  assertTransactionTimeWindow({ timestamp, expiresAt }, timestamp, context);
  await mkdir(directory, { recursive: true });
  for (const [slot, member] of [first, second].entries()) {
    const registration = await buildWalletRegistration(member, { nonce: 1, feeAmountParts, timestamp, grpcConfig });
    await signAndFinalize(registration, member, context);
    await writeFile(join(directory, `member-${slot}.pb`), toBinary(WalletRegistrationSchema, registration));
  }

  const policy = { policy: room.policy, walletHash: first.walletHash };
  const registration = await buildWalletRegistration({ ...policy, memberKeys: [first, second] },
    { nonce: 1, feeAmountParts, timestamp, expiresAt, grpcConfig });
  const registrationDraft = createSigningDraft(registration, { context });
  registrationDraft.attach(await registrationDraft.sign({ memberSlot: 0 }, first));
  const token = create(TokenFeeInfoSchema, { contractId: KALVORA_NATIVE_TOKEN, denomination: '1000000000' });
  const coin = await buildCoinTXN(
    [{ publicKey: room.address, nonce: 2, amount: '0.000000007' }],
    [{ to: first.walletAddress, amount: '0.000000007' }], token.contractId,
    { baseFeeParts: feeAmountParts }, '', grpcConfig, { timestamp, expiresAt, tokenInfoMap: new Map([[token.contractId, token]]) }
  );
  const coinDraft = createSigningDraft(coin, { context, policies: [policy] });
  coinDraft.attach(await coinDraft.sign({ inputSlot: 0, memberSlot: 0 }, first));
  for (const [name, draft] of [['policy', registrationDraft], ['coin', coinDraft]] as const) {
    await writeFile(join(directory, `${name}-partial.json`), JSON.stringify(draft.export()));
    await writeFile(join(directory, `${name}-preimage.bin`), draft.signingBytes());
  }

  // Hand the disposable second key to a fresh process through stdin. The fixture files contain public data only.
  const child = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), directory, '--resume'], {
    input: JSON.stringify(second.exportBackup()), stdio: ['pipe', 'inherit', 'inherit']
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, 'Second signing process failed');
}

async function resume(directory: string) {
  const second = FalconWallet.restore(JSON.parse(readFileSync(0, 'utf8')));
  const context = { chainId: second.chainId, validatorVersion };
  async function reopen<T extends CoinTXN | WalletRegistration>(name: string) {
    const snapshot: SigningDraftSnapshot = JSON.parse(await readFile(join(directory, `${name}-partial.json`), 'utf8'));
    const draft = importSigningDraft<T>(snapshot, { context });
    assert.deepEqual(Buffer.from(draft.signingBytes()), await readFile(join(directory, `${name}-preimage.bin`)));
    const base = draft.transaction().base;
    assert(base?.timestamp && base.expiresAt);
    const secondApproval = new Date();
    assert(BigInt(Math.floor(secondApproval.getTime() / 1000)) - base.timestamp.seconds >= 2n * 86400n);
    assertTransactionTimeWindow({ timestamp: base.timestamp, expiresAt: base.expiresAt }, secondApproval, context);
    return draft;
  }
  const registration = await reopen<WalletRegistration>('policy');
  registration.attach(await registration.sign({ memberSlot: 1 }, second));
  await writeFile(join(directory, 'policy.pb'), toBinary(WalletRegistrationSchema, registration.finalize()));
  const coin = await reopen<CoinTXN>('coin');
  coin.attach(await coin.sign({ inputSlot: 0, memberSlot: 1 }, second));
  await writeFile(join(directory, 'coin.pb'), toBinary(CoinTXNSchema, coin.finalize()));
}

const output = process.argv[2];
if (!output) throw new Error('Usage: tsx scripts/export-multisig-expiry-interop.ts <output-directory>');
if (process.argv[3] === '--resume') await resume(resolve(output));
else await prepare(resolve(output));
