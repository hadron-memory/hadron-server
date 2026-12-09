/**
 * The run-by-hand entry of `src/modules/analytics/jobs/foldReadUsageEvents.ts` (#6153). What the job does, its switches and what a
 * production run needs are stated in that file.
 *
 *   pnpm tsx scripts/jobs/foldReadUsageEvents.ts [--apply]
 *
 * The entry is here and not in the job's own file because the database client is used only in a process that loaded
 * the composition (`src/shared/integrations/db/needs.ts`), and a module's file may not import the composition. The
 * first import below does that; `pnpm modules:slots` fails if it is removed.
 */
// FIRST, before anything is loaded: a failure to load (the client refuses an invalid pool setting when it is imported)
// is reported by the class alone, like every other failure of this job (#6010).
import './foldReadUsageEvents.loadFailure.js';
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { errorClass, foldReadUsageEvents } from '../../src/modules/analytics/jobs/foldReadUsageEvents.js';

// The loop's policy for a hand run too: the class only, never a message that can carry connection or query text.
// The fold and the disconnect sit under it here, and the loading above under `foldReadUsageEvents.loadFailure.ts`, so
// no failure reaches Node's default output.
const fail = (err: unknown) => {
  console.error(`usage_read_fold.failed error=${errorClass(err)}`);
  process.exitCode = 1;
};
let client: { $disconnect(): Promise<void> } | null = null;
try {
  client = db;
  console.log(JSON.stringify(await foldReadUsageEvents(db, { apply: process.argv.includes('--apply') })));
} catch (err) {
  fail(err);
}
try {
  await client?.$disconnect();
} catch (err) {
  fail(err);
}
