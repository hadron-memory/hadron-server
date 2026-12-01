import { expect, it } from 'vitest';
import { workerHasRole } from './workerRole.js';

it('#4921 normalizes both the stored role and a list entry', async () => {
  const db = { worker: { findFirst: async () => ({ role: ' Incident-Lead ' }) } } as never;
  expect(await workerHasRole(db, 'worker', 'app', [' incident-LEAD '])).toBe(true);
  expect(await workerHasRole(db, 'worker', 'app', ['other'])).toBe(false);
});
