/**
 * The run-by-hand entry of `src/modules/core/jobs/backfillNodeBytes.ts` (#6153). What the job does, its switches and what a
 * production run needs are stated in that file.
 *
 *   pnpm tsx scripts/jobs/backfillNodeBytes.ts [--apply] [--batch N] [--limit N] [--after <node id>]
 *
 * The entry is here and not in the job's own file because the database client is used only in a process that loaded
 * the composition (`src/shared/integrations/db/needs.ts`), and a module's file may not import the composition. The
 * first import below does that; `pnpm modules:slots` fails if it is removed.
 */
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { parseBackfillArgs, backfillNodeBytes, type NodeBytesBackfillOptions } from '../../src/modules/core/jobs/backfillNodeBytes.js';

const prisma = db;
const shutdown = async (code: number): Promise<never> => {
  await prisma.$disconnect();
  process.exit(code);
};
let parsed: NodeBytesBackfillOptions;
try {
  parsed = parseBackfillArgs(process.argv.slice(2));
} catch (e) {
  console.error(`${(e as Error).message}\nusage: backfillNodeBytes.ts [--apply] [--batch N] [--limit N] [--after <node id>]`);
  await shutdown(2);
}
try {
  const report = await backfillNodeBytes(prisma, { ...parsed!, onBatch: (cursor, filled) => console.error(`batch committed: ${filled} filled so far, resume with --after ${cursor}`) });
  console.log(JSON.stringify(report, null, 2));
  if (parsed!.apply !== true) console.log('\nDry run, nothing written. Re-run with --apply (production needs the recorded grant).');
  if (!report.complete) console.log(`\nPartial: continue with --after ${report.cursor}`);
} catch (e) {
  console.error(e);
  await shutdown(1);
}
await shutdown(0);
