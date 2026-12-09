/**
 * The run-by-hand entry of `src/modules/platform/jobs/backfillChannels.ts` (#6153). What the job does, its switches and what a
 * production run needs are stated in that file.
 *
 *   pnpm tsx scripts/jobs/backfillChannels.ts [--apply]
 *
 * The entry is here and not in the job's own file because the database client is used only in a process that loaded
 * the composition (`src/shared/integrations/db/needs.ts`), and a module's file may not import the composition. The
 * first import below does that; `pnpm modules:slots` fails if it is removed.
 */
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { backfillChannels } from '../../src/modules/platform/jobs/backfillChannels.js';

const prisma = db;
const apply = process.argv.includes('--apply');
const report = await backfillChannels(prisma, { apply });
console.log(JSON.stringify(report, null, 2));
if (!apply) console.log('\nDry run — re-run with --apply to write.');
await prisma.$disconnect();
