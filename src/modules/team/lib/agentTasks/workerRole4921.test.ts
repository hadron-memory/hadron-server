import { expect, it } from 'vitest';
import { workerHasRole } from './workerRole.js';

/** #5804: `(db, appId, workerId, roles)`, the order `isLeadWorker` takes. The fake answers only the right (worker, App) pair. */
const db = { worker: { findFirst: async ({ where }: { where: { id: string; appId: string } }) =>
  where.id === 'worker' && where.appId === 'app' ? { role: ' Incident-Lead ' } : null } } as never;

it('#4921 normalizes both the stored role and a list entry', async () => {
  expect(await workerHasRole(db, 'app', 'worker', [' incident-LEAD '])).toBe(true);
  expect(await workerHasRole(db, 'app', 'worker', ['other'])).toBe(false);
});

it('#5804 takes the App before the worker, as isLeadWorker does', async () => {
  expect(await workerHasRole(db, 'worker', 'app', [' incident-LEAD '])).toBe(false); // the old order names no such worker
});
