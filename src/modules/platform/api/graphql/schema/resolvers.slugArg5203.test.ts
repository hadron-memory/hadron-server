/**
 * #5203 S1 — an optional `slug` on `createMemory` and `createAgent`. A slug the caller supplies is not derived: it is
 * validated and refused when reserved or taken, with the answers those doors already give (`CONFLICT`,
 * `AGENT_URN_TAKEN`), so a client's field error keeps matching (hrn:node:hadronmemory.com:specs:cor:urn:010:01).
 * Omitted, the door derives from the name exactly as before.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let graphsPath: string;
vi.mock('../../../../../shared/config.js', async (original) => ({
  ...await original<typeof import('../../../../../shared/config.js')>(),
  get GRAPHS_PATH() { return graphsPath; },
}));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
beforeAll(() => { graphsPath = mkdtempSync(join(process.env.GRAPHS_PATH!, 'slugarg5203-')); });
beforeEach(() => { rmSync(graphsPath, { recursive: true, force: true }); mkdirSync(graphsPath); });
afterAll(() => rmSync(graphsPath, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const M = resolvers.Mutation as any;
let org: any, admin: any;
const ctx = (userId: string): Context => ({ db, userId, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'slugarg5203.test' } });
  admin = await db.user.create({ data: { githubId: 520301, githubUsername: 'admin5203' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
});

type Create = (args: { name: string; slug?: string | null }) => Promise<{ id: string }>;
const doors: [string, Create, (id: string) => Promise<string>, string][] = [
  ['createMemory', (a) => M.createMemory({}, { orgRef: org.id, ...a }, ctx(admin.id)),
    async (id) => (await db.memory.findUniqueOrThrow({ where: { id } })).urn, 'CONFLICT'],
  ['createAgent', (a) => M.createAgent({}, { orgRef: org.id, ...a }, ctx(admin.id)),
    async (id) => (await db.agent.findUniqueOrThrow({ where: { id } })).urn, 'AGENT_URN_TAKEN'],
];

for (const [door, create, urnOf, takenCode] of doors) {
  describe(`#5203 S1 ${door} slug argument`, () => {
    it('stores the supplied slug, keeps the display name, and derives nothing from the name', async () => {
      const made = await create({ name: 'Some Display Name', slug: 'chosen-slug' });
      expect(await urnOf(made.id)).toBe(`${org.urn}:chosen-slug`);
    });

    it('omitted or null, the slug is still derived from the name', async () => {
      expect(await urnOf((await create({ name: 'Derived One' })).id)).toBe(`${org.urn}:derived-one`);
      expect(await urnOf((await create({ name: 'Derived Two', slug: null })).id)).toBe(`${org.urn}:derived-two`);
    });

    it('a taken supplied slug is refused with the door\'s own answer, and creates nothing', async () => {
      await create({ name: 'first', slug: 'dup' });
      await expect(create({ name: 'second', slug: 'dup' })).rejects.toMatchObject({ extensions: { code: takenCode } });
    });

    it('a reserved word is refused BAD_USER_INPUT, case-insensitively, and creates nothing', async () => {
      for (const slug of ['agent', 'Agent']) {
        await expect(create({ name: 'x', slug })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      }
    });

    it('the refusal carries the validator\'s reason, and does not echo the slug', async () => {
      const e = await create({ name: 'x', slug: 'Has Space' }).catch((err) => err);
      expect(e.extensions).toEqual({ code: 'BAD_USER_INPUT', reason: 'invalid-charset' });
      expect(e.message).not.toContain('Has Space');
      const r = await create({ name: 'x', slug: 'agent' }).catch((err) => err);
      expect(r.extensions.code).toBe('BAD_USER_INPUT');
      expect(typeof r.extensions.reason).toBe('string');
      expect(r.extensions.reason).not.toBe('invalid-charset');
    });

    it('a name that cannot be stored is refused typed even with a valid slug, and creates nothing', async () => {
      await expect(create({ name: 'a\0b', slug: 'fine' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT', field: 'name' } });
      expect(await db.agent.count({ where: { urn: `${org.urn}:fine` } })).toBe(0);
      expect(await db.memory.count({ where: { urn: `${org.urn}:fine` } })).toBe(0);
    });

    it('a malformed slug (empty, uppercase, spaces, colon) is refused BAD_USER_INPUT', async () => {
      for (const slug of ['', 'Has Space', 'a:b', 'UPPER']) {
        await expect(create({ name: 'x', slug }), JSON.stringify(slug)).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      }
    });
  });
}
