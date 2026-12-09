/**
 * The run-by-hand entry of `src/modules/platform/jobs/purgeRawChatVectors.ts` (#6153). What the job does, its switches and what a
 * production run needs are stated in that file.
 *
 *   pnpm tsx scripts/jobs/purgeRawChatVectors.ts census [--timeout-ms N] | purge [--apply] [--batch N] [--limit N] [--after <node id>] [--timeout-ms N]
 *
 * The entry is here and not in the job's own file because the database client is used only in a process that loaded
 * the composition (`src/shared/integrations/db/needs.ts`), and a module's file may not import the composition. The
 * first import below does that; `pnpm modules:slots` fails if it is removed.
 */
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { parsePurgeArgs, exitCodeFor, censusRawChatVectors, purgeRawChatVectors, resumeNotice, PurgeLockHeldError, PurgeUsageError, type PurgeArgs } from '../../src/modules/platform/jobs/purgeRawChatVectors.js';

const prisma = db;
const shutdown = async (code: number): Promise<never> => {
  await prisma.$disconnect();
  process.exit(code);
};
let args: PurgeArgs;
try {
  args = parsePurgeArgs(process.argv.slice(2));
} catch (e) {
  console.error(`${(e as Error).message}\nusage: purgeRawChatVectors.ts census [--timeout-ms N]\n       purgeRawChatVectors.ts purge [--apply] [--batch N] [--limit N] [--after <node id>] [--timeout-ms N]\n--limit counts nodes LISTED as candidates per run, not nodes purged.`);
  await shutdown(exitCodeFor(e));
}
try {
  if (args!.command === 'census') {
    console.log(JSON.stringify(await censusRawChatVectors(prisma, { timeoutMs: args!.timeoutMs }), null, 2));
  } else {
    const report = await purgeRawChatVectors(prisma, {
      ...args!,
      onBatch: (cursor, locked, rows, n) => {
        console.log(`batch ${n}: locked ${locked}, vectorRows ${args!.apply ? 'deleted' : 'to delete'} ${rows}`);
        console.error(resumeNotice(args!.apply === true, cursor));
      },
    });
    const { cursor, ...totals } = report; // the cursor is a node id: terminal only, never in the printed totals
    console.log(JSON.stringify(totals, null, 2));
    if (args!.apply !== true) console.error('Dry run, nothing written. Re-run with --apply (production needs the recorded grant).');
    if (!report.complete) console.error(`Partial: continue with --after ${cursor}`);
  }
} catch (e) {
  console.error(e instanceof PurgeLockHeldError || e instanceof PurgeUsageError ? e.message : e);
  await shutdown(exitCodeFor(e));
}
await shutdown(0);
