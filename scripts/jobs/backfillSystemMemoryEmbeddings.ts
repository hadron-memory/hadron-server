/**
 * The run-by-hand entry of `src/modules/core/jobs/backfillSystemMemoryEmbeddings.ts` (#6153). What the job does, its switches and what a
 * production run needs are stated in that file.
 *
 *   pnpm tsx scripts/jobs/backfillSystemMemoryEmbeddings.ts [--apply] [--node-limit N] [--memory-limit M] [--batch N] [--after memoryId:nodeId]
 *
 * The entry is here and not in the job's own file because the database client is used only in a process that loaded
 * the composition (`src/shared/integrations/db/needs.ts`), and a module's file may not import the composition. The
 * first import below does that; `pnpm modules:slots` fails if it is removed.
 */
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { parseBackfillArgs, backfillSystemMemoryEmbeddings } from '../../src/modules/core/jobs/backfillSystemMemoryEmbeddings.js';

// It exits explicitly: an apply that stamps anything publishes the drain
// wake, which opens the process-wide bus client, and that open connection would otherwise keep
// the process alive after the report (#2243).
const prisma = db;
const { closeBusClient } = await import('../../src/shared/lib/bus/index.js');
const shutdown = async (code: number): Promise<never> => {
  await closeBusClient();
  await prisma.$disconnect();
  process.exit(code);
};
let parsed: ReturnType<typeof parseBackfillArgs>;
try {
  parsed = parseBackfillArgs(process.argv.slice(2));
} catch (e) {
  console.error(`${(e as Error).message}\nusage: backfillSystemMemoryEmbeddings.ts [--apply] [--node-limit N] [--memory-limit M] [--batch N] [--after memoryId:nodeId]`);
  await shutdown(2);
}
try {
  const apply = parsed!.apply === true;
  const report = await backfillSystemMemoryEmbeddings(prisma, parsed!);
  console.log(JSON.stringify(report, null, 2));
  if (!apply) console.log('\nDry run — nothing written. Re-run with --apply (production needs the recorded grant).');
  if (!report.complete) console.log(`\nPartial: continue with --after ${report.cursor}`);
} catch (e) {
  console.error(e);
  await shutdown(1);
}
await shutdown(0);
