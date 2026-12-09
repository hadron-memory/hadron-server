/**
 * The run-by-hand entry of `src/modules/core/jobs/janitorAssets.ts` (#6153). What the job does, its switches and what a
 * production run needs are stated in that file.
 *
 *   pnpm tsx scripts/jobs/janitorAssets.ts
 *
 * The entry is here and not in the job's own file because the database client is used only in a process that loaded
 * the composition (`src/shared/integrations/db/needs.ts`), and a module's file may not import the composition. The
 * first import below does that; `pnpm modules:slots` fails if it is removed.
 */
import '../../src/composition/hooks.js';
import { runAssetJanitor } from '../../src/modules/core/jobs/janitorAssets.js';

runAssetJanitor()
  .then((outcome) => {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ ...outcome, ranAt: new Date().toISOString() }));
    process.exit(outcome.errors > 0 ? 1 : 0);
  })
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  });
