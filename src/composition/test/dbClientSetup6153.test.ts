/**
 * #6153: the test setup fills the database client's two slots as the composition does
 * (`src/composition/test/registerHooks.ts`, `shared/integrations/db/needs.ts`).
 *
 * This file loads nothing of the composition, so what it reads is what the setup provided: a test file that never
 * imports the server's resolver map writes its nodes through these fillers. With an empty set here, such a test
 * would stamp no editor and still pass; with a refusal that never refuses, a test of the worker-reference fence
 * would see the database's raw error.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import { emptyActor, runAsActor } from '../../shared/lib/requestActor.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { ATTRIBUTED_NODE_FIELDS } from '../../modules/core/lib/nodeTrackedFields.js';
import { workerReferenceError } from '../../modules/platform/lib/workerReferenceError.js';

beforeEach(async () => { await cleanDb(db); });

describe('the test setup fills the database client\'s slots', () => {
  it('under the composition\'s names, with the composition\'s functions', () => {
    expect(dbClientNeeds.providers()).toEqual({ authoredNodeFields: ['core'], refusalOfDatabaseError: ['platform'] });
    expect(dbClientNeeds.use('authoredNodeFields')()).toBe(ATTRIBUTED_NODE_FIELDS);
    expect(dbClientNeeds.use('refusalOfDatabaseError')).toBe(workerReferenceError);
  });

  it('so a node update in a test that never loads the composition records its editor', async () => {
    const user = await db.user.create({ data: { handle: 'editor-setup6153', email: 'editor-setup6153@example.test', roles: [] } });
    const org = await db.organization.create({ data: { name: 'setup6153', urn: 'setup6153.test' } });
    const memory = await db.memory.create({ data: { organizationId: org.id, urn: 'setup6153.test:m', name: 'm', class: 'knowledge', visibility: 'ORGANIZATION' } });
    const node = await db.node.create({ data: { memoryId: memory.id, loc: 'n', name: 'n' } });
    await runAsActor({ ...emptyActor(), userId: user.id }, () => db.node.update({ where: { id: node.id }, data: { content: 'edited' } }));
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).updatedByUserId).toBe(user.id);
  });
});
