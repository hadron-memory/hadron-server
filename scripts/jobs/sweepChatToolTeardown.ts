/**
 * The run-by-hand entry of `src/modules/platform/jobs/sweepChatToolTeardown.ts` (#6153). What the job does, its switches and what a
 * production run needs are stated in that file.
 *
 *   pnpm tsx scripts/jobs/sweepChatToolTeardown.ts
 *
 * The entry is here and not in the job's own file because the database client is used only in a process that loaded
 * the composition (`src/shared/integrations/db/needs.ts`), and a module's file may not import the composition. The
 * first import below does that; `pnpm modules:slots` fails if it is removed.
 */
import '../../src/composition/hooks.js';
import { db } from '../../src/shared/integrations/db/client.js';
import {  } from '../../src/modules/platform/jobs/sweepChatToolTeardown.js';
import { chatToolTeardownSweepTick } from '../../src/modules/platform/lib/chatToolTeardown.js';

console.log(JSON.stringify(await chatToolTeardownSweepTick(db)));
await db.$disconnect();
