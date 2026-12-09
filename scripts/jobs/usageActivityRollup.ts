/**
 * The run-by-hand entry of `src/modules/analytics/jobs/usageActivityRollup.ts` (#6153). What the job does, its switches and what a
 * production run needs are stated in that file.
 *
 *   pnpm tsx scripts/jobs/usageActivityRollup.ts backfill|drift
 *
 * The entry is here and not in the job's own file because the database client is used only in a process that loaded
 * the composition (`src/shared/integrations/db/needs.ts`), and a module's file may not import the composition. The
 * first import below does that; `pnpm modules:slots` fails if it is removed.
 */
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { backfillUsageActivityRollup, findUsageActivityRollupDrift } from '../../src/modules/analytics/jobs/usageActivityRollup.js';

const command = process.argv[2];
if (command === 'backfill') console.log(JSON.stringify(await backfillUsageActivityRollup(db)));
else if (command === 'drift') console.log(JSON.stringify(await findUsageActivityRollupDrift(db)));
else {
  console.error('usage: tsx scripts/jobs/usageActivityRollup.ts backfill|drift');
  process.exitCode = 1;
}
await db.$disconnect();
