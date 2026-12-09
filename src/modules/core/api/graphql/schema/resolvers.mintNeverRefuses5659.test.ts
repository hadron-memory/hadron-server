/**
 * #5659: the two name-derived memory doors that mint through `mintMemoryUrnV2` -> `mintLocalSlug` (`createAppMemory`,
 * `createMemoryInApp` for the app and knowledge classes) never refuse at 100 author-derived candidates
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:01: a slug derived from a name never refuses the entity's creation).
 * Gate: CHECKED T1 (Xabat, issuecomment on #5659); Spec FIT (Victor).
 *
 * Red on main: the mint probed `<slug>`, then `<slug>-<agent>`, `<slug>-<agent>-2` ... `<slug>-<agent>-100` and threw a
 * plain Error, so the 101st same-name create under one root and one Agent answered INTERNAL_SERVER_ERROR. The pins seed
 * the 101 holders directly (the desired slug and the 100 aliases) rather than making 101 creates, so they run fast.
 *
 * Kept: the lost-race alias path (retryDerivedSlugRace, pinned in resolvers.derivedSlugRace5300.test.ts) and a SUPPLIED
 * slug's own refusal (resolvers.slugArg5203.test.ts); neither door takes a supplied slug.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../../platform/test/appWithKey.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let graphsPath: string;
vi.mock('../../../../../shared/config.js', async (original) => ({
  ...await original<typeof import('../../../../../shared/config.js')>(),
  get GRAPHS_PATH() { return graphsPath; },
}));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
beforeAll(() => { graphsPath = mkdtempSync(join(process.env.GRAPHS_PATH!, 'mintneverrefuses5659-')); });
beforeEach(() => { rmSync(graphsPath, { recursive: true, force: true }); mkdirSync(graphsPath); });
afterAll(() => rmSync(graphsPath, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const M = resolvers.Mutation as any;
let org: any, admin: any, app: any, installed: any;
const ctx = (userId: string): Context => ({ db, userId, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'mint5659.test' } });
  admin = await db.user.create({ data: { githubId: 565901, githubUsername: 'admin5659' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  installed = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: `${org.urn}:coach`, organizationId: org.id } });
  app = (await createDbAppWithKey(db, 'coach-app', org.id)).app;
  await createDbAppAgent(db, app.id, installed.id);
  await createDbAppMember(db, app.id, admin.id, 'owner');
});

/** The author stem each door aliases with: the App's slug for createAppMemory, the Agent's for createMemoryInApp. */
const doors = [
  { door: 'createAppMemory', stem: () => app.urn.split(':').pop() as string,
    create: (name: string) => M.createAppMemory({}, { appRef: app.id, name }, ctx(admin.id)) },
  { door: 'createMemoryInApp app', stem: () => 'coach',
    create: (name: string) => M.createMemoryInApp({}, { appRef: app.id, agentRef: installed.id, memoryClass: 'app', name }, ctx(admin.id)) },
  { door: 'createMemoryInApp knowledge', stem: () => 'coach',
    create: (name: string) => M.createMemoryInApp({}, { appRef: app.id, agentRef: installed.id, memoryClass: 'knowledge', name }, ctx(admin.id)) },
];

/** Holders of `<root>:notes`, `<root>:notes-<stem>` and `<root>:notes-<stem>-2` .. `-<last>`, as free-standing knowledge rows. */
async function seedHolders(stem: string, last: number): Promise<void> {
  const slugs = ['notes', `notes-${stem}`];
  for (let n = 2; n <= last; n++) slugs.push(`notes-${stem}-${n}`);
  await db.memory.createMany({ data: slugs.map((slug) => ({
    id: generateId(), urn: `${org.urn}:${slug}`, name: 'Notes', organizationId: org.id, class: 'knowledge' as const,
  })) });
}

for (const { door, stem, create } of doors) {
  describe(`#5659 ${door}: the name-derived mint does not refuse at 100 candidates`, () => {
    it('the 101st same-name create succeeds with the next author-derived alias', async () => {
      await seedHolders(stem(), 100); // the desired slug plus all 100 candidates main tried
      const created = await create('Notes');
      const row = await db.memory.findUniqueOrThrow({ where: { id: created.id }, select: { urn: true, name: true } });
      expect(row).toEqual({ urn: `${org.urn}:notes-${stem()}-101`, name: 'Notes' });
    });

    it('a soft-deleted holder is still skipped past the old cap (never reclaimed)', async () => {
      await seedHolders(stem(), 101);
      await db.memory.updateMany({ where: { urn: `${org.urn}:notes-${stem()}-101` }, data: { deletedAt: new Date() } });
      const created = await create('Notes');
      const row = await db.memory.findUniqueOrThrow({ where: { id: created.id }, select: { urn: true } });
      expect(row.urn).toBe(`${org.urn}:notes-${stem()}-102`);
    });
  });
}
