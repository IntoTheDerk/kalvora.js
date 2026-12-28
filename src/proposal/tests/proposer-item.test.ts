import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { describe, expect, it } from 'vitest';

import { GovernanceProposalSchema } from '../../../proto/generated/txn_pb.js';
import { GENESIS_CONTRACT_IDS } from '../../protocol/contract-id.js';
import { ED25519_TEST_KEYS } from '../../test-utils/keys.test.js';
import { buildGovernanceProposalTXN, type GovernanceProposalInput } from '../governance.js';

const MAX_UINT256 = (1n << 256n) - 1n;
const FIXED_TIMESTAMP = new Date('2026-07-25T09:22:00.000Z');
const OFFLINE_OPTIONS = {
  nonce: 1,
  feeAmountParts: '1000',
  timestamp: FIXED_TIMESTAMP
};

function baseInput(overrides: Partial<GovernanceProposalInput> = {}): GovernanceProposalInput {
  return {
    contractId: GENESIS_CONTRACT_IDS.PREGOV,
    title: 'Proposer item test',
    synopsis: 'Verify field 15 encoding',
    body: 'Body text for proposerItem validation.',
    publicKey: ED25519_TEST_KEYS.alice.publicKey,
    ...overrides
  };
}

describe('GovernanceProposal proposerItem (field 15)', () => {
  it('serializes and decodes valid proposerItem values including uint256 bounds', async () => {
    const validItemIds = ['0', '1', '42', MAX_UINT256.toString()];

    for (const itemId of validItemIds) {
      const proposal = await buildGovernanceProposalTXN(
        baseInput({
          proposerItem: {
            contractId: GENESIS_CONTRACT_IDS.KALV,
            itemId
          }
        }),
        OFFLINE_OPTIONS
      );

      expect(proposal.proposerItem).toBeDefined();
      expect(proposal.proposerItem?.contractId).toBe(GENESIS_CONTRACT_IDS.KALV);
      expect(proposal.proposerItem?.itemId).toBe(itemId);

      const bytes = toBinary(GovernanceProposalSchema, proposal);
      const decoded = fromBinary(GovernanceProposalSchema, bytes);
      expect(decoded.proposerItem?.contractId).toBe(GENESIS_CONTRACT_IDS.KALV);
      expect(decoded.proposerItem?.itemId).toBe(itemId);
    }
  });

  it('omits field 15 completely when proposerItem is not provided', async () => {
    const withoutProposerItem = await buildGovernanceProposalTXN(baseInput(), OFFLINE_OPTIONS);
    const withExplicitUndefined = await buildGovernanceProposalTXN(
      baseInput({ proposerItem: undefined }),
      OFFLINE_OPTIONS
    );
    const withProposerItem = await buildGovernanceProposalTXN(
      baseInput({
        proposerItem: {
          contractId: GENESIS_CONTRACT_IDS.KALV,
          itemId: '7'
        }
      }),
      OFFLINE_OPTIONS
    );

    expect(withoutProposerItem.proposerItem).toBeUndefined();
    expect(withExplicitUndefined.proposerItem).toBeUndefined();

    const baseBytes = toBinary(GovernanceProposalSchema, withoutProposerItem);
    const explicitUndefinedBytes = toBinary(GovernanceProposalSchema, withExplicitUndefined);
    const withItemBytes = toBinary(GovernanceProposalSchema, withProposerItem);

    expect(explicitUndefinedBytes).toEqual(baseBytes);
    expect(withItemBytes.length).toBeGreaterThan(baseBytes.length);
    // Field 15, wire type 2 (length-delimited) => tag byte (15 << 3) | 2 = 0x7a.
    expect(withItemBytes.slice(baseBytes.length)[0]).toBe(0x7a);

    const decoded = fromBinary(GovernanceProposalSchema, baseBytes);
    expect(decoded.proposerItem).toBeUndefined();
  });

  it('rejects invalid proposerItem.contractId values', async () => {
    for (const contractId of ['', 'not-a-contract-id', `${GENESIS_CONTRACT_IDS.KALV.slice(0, -1)}1`]) {
      await expect(
        buildGovernanceProposalTXN(
          baseInput({ proposerItem: { contractId, itemId: '1' } }),
          OFFLINE_OPTIONS
        )
      ).rejects.toThrow(/proposerItem\.contractId/);
    }
  });

  it.each([
    ['empty string', ''],
    ['leading zero', '01'],
    ['double zero', '00'],
    ['negative', '-1'],
    ['non-numeric', 'abc'],
    ['whitespace', ' 1'],
    ['2^256 (78 digits, out of range)', (MAX_UINT256 + 1n).toString()],
    ['79-digit integer', `1${'0'.repeat(78)}`]
  ])('rejects invalid proposerItem.itemId (%s)', async (_label, itemId) => {
    await expect(
      buildGovernanceProposalTXN(
        baseInput({
          proposerItem: {
            contractId: GENESIS_CONTRACT_IDS.KALV,
            itemId
          }
        }),
        OFFLINE_OPTIONS
      )
    ).rejects.toThrow(/proposerItem\.itemId/);
  });
});
