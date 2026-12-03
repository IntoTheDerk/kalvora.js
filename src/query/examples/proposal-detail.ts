import { createQueryClient } from '../../../index.js';

const [endpoint, proposalId] = process.argv.slice(2);
if (!endpoint || !proposalId) {
  throw new Error('Usage: npx tsx src/query/examples/proposal-detail.ts <endpoint> <proposal-hash-hex>');
}

const query = createQueryClient({ endpoint });
let page = await query.getProposalDetail(proposalId, { pageSize: 50 });
console.log({ phase: page.phase, stage: page.stage, granular: page.granular });

for (;;) {
  console.log(page.voters);
  if (!page.hasMore) break;
  page = await query.getProposalDetail(proposalId, {
    pageSize: 50,
    voterOffset: page.nextVoterOffset,
    expectedStateDigest: page.stateDigest
  });
}
