/**
 * #5609 — a DERIVED slug skips an address that a URN alias still forwards (Holger, 2026-11-30, D-2026-11-30-R9 arm A,
 * recorded in hrn:node:hadronmemory.com:specs:cor:urn:030:01 under rule 2): "Every path that derives a name skips old
 * forwarding addresses and uses foo-2. A name the caller types can still reuse one."
 *
 * Before #5609 the derived-slug probes (src/lib/derivedSlugProbes.ts, and mintMemoryUrnV2 for the app-memory doors)
 * counted only rows holding the candidate as `urn` or `legacyUrn`. A rename records the old address in the alias map
 * (urn_aliases, src/lib/urnAlias.ts recordUrnRename), which they never read, so a namesake created after a rename took
 * the old address, and a live URN beating an alias (cor:urn:030:01 rule 2) made the old link resolve to the newcomer.
 *
 * What counts as a forwarding alias here follows the #5183 precedent (findUrnBlockers in resolvers.mutation.appMemory.ts):
 * an alias row of the door's entity type whose entity row still exists (live or soft-deleted, as the direct probe counts
 * a soft-deleted holder); an alias to a hard-deleted row forwards nowhere. For Apps, the target must be on the active
 * index (`uninstalled_at IS NULL`), the same predicate the direct App probe applies.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let graphsPath: string;
vi.mock('../../../../../shared/config.js', async (original) => ({
  ...await original<typeof import('../../../../../shared/config.js')>(),
  get GRAPHS_PATH() { return graphsPath; },
}));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
beforeAll(() => { graphsPath = mkdtempSync(join(process.env.GRAPHS_PATH!, 'derivedslugalias5609-')); });
beforeEach(() => { rmSync(graphsPath, { recursive: true, force: true }); mkdirSync(graphsPath); });
afterAll(() => rmSync(graphsPath, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let org: any, admin: any, app: any, installed: any, source: any;
const ctx = (userId: string): Context => ({ db, userId, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'derivedslugalias5609.test' } });
  admin = await db.user.create({ data: { githubId: 560931, githubUsername: 'admin5609' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  installed = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: `${org.urn}:coach`, organizationId: org.id } });
  app = (await createDbAppWithKey(db, 'coach-app', org.id)).app;
  await createDbAppAgent(db, app.id, installed.id);
  await createDbAppMember(db, app.id, admin.id, 'owner');
  source = await M.createAgent({}, { orgRef: org.id, name: 'Clone Source' }, ctx(admin.id));
});

type Kind = 'memory' | 'agent' | 'app';
const ENTITY: Record<Kind, 'MEMORY' | 'AGENT' | 'APP'> = { memory: 'MEMORY', agent: 'AGENT', app: 'APP' };
type Door = { door: string; kind: Kind; create: (name: string) => Promise<{ id: string }> };
const doors: Door[] = [
  { door: 'createMemory', kind: 'memory', create: (name) => M.createMemory({}, { orgRef: org.id, name }, ctx(admin.id)) },
  { door: 'createAppMemory', kind: 'memory', create: (name) => M.createAppMemory({}, { appRef: app.id, name }, ctx(admin.id)) },
  { door: 'createMemoryInApp app', kind: 'memory', create: (name) => M.createMemoryInApp(
    {}, { appRef: app.id, agentRef: installed.id, memoryClass: 'app', name }, ctx(admin.id)) },
  { door: 'createAgent', kind: 'agent', create: (name) => M.createAgent({}, { orgRef: org.id, name }, ctx(admin.id)) },
  { door: 'cloneAgent', kind: 'agent', create: (name) => M.cloneAgent({}, { source: source.id, target: org.id, name }, ctx(admin.id)) },
  { door: 'createApp', kind: 'app', create: (name) => M.createApp({}, { orgRef: org.id, agentRef: source.id, name }, ctx(admin.id)) },
];

async function urnOf(kind: Kind, id: string): Promise<string> {
  if (kind === 'memory') return (await db.memory.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn;
  if (kind === 'agent') return (await db.agent.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn;
  return (await db.app.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn;
}

/** An entity of `kind` that now lives at `<org>:<current>`, after a rename away from some old address. */
async function renamedHolder(kind: Kind, current: string, extra: { uninstalledAt?: Date } = {}): Promise<string> {
  const urn = `${org.urn}:${current}`;
  if (kind === 'memory') {
    return (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn, name: 'renamed', class: 'knowledge' } })).id;
  }
  if (kind === 'agent') return (await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn, name: 'renamed' } })).id;
  return (await db.app.create({ data: { organizationId: org.id, urn, name: 'renamed', ...extra } })).id;
}

/** The alias row a rename of `entityId` away from `<org>:<old>` leaves (the stored form is the bare lookup URN). */
async function forward(kind: Kind, old: string, entityId: string): Promise<void> {
  await db.urnAlias.create({
    data: { id: generateId(), urn: `${org.urn}:${old}`, entityType: ENTITY[kind], entityId, reason: 'RENAME', replacedByUrn: null },
  });
}

for (const { door, kind, create } of doors) {
  describe(`#5609 ${door}: a derived slug skips an address an alias still forwards`, () => {
    it('a name whose slug an alias forwards to a renamed holder creates elsewhere, and the alias keeps its target', async () => {
      const holder = await renamedHolder(kind, `moved-${kind}`);
      await forward(kind, 'archive', holder);
      const created = await create('Archive');
      expect(await urnOf(kind, created.id)).not.toBe(`${org.urn}:archive`);
      // The old address still forwards to the renamed holder: no live row took it.
      expect(await urnOf(kind, created.id)).not.toBe(`${org.urn}:moved-${kind}`);
      expect(await db.urnAlias.count({ where: { urn: `${org.urn}:archive`, entityId: holder } })).toBe(1);
    });

    it('an alias whose entity row is gone (hard-deleted) forwards nowhere, so the create takes the bare slug', async () => {
      await forward(kind, 'ledger', generateId());
      const created = await create('Ledger');
      expect(await urnOf(kind, created.id)).toBe(`${org.urn}:ledger`);
    });

    it('an alias of ANOTHER entity type does not hold the slug', async () => {
      const other: Kind = kind === 'memory' ? 'app' : 'memory';
      await forward(other, 'atlas', await renamedHolder(other, `atlas-${other}-moved`));
      const created = await create('Atlas');
      expect(await urnOf(kind, created.id)).toBe(`${org.urn}:atlas`);
    });
  });
}

describe('#5609 the alias liveness each door applies', () => {
  it('createMemory: an alias to a SOFT-deleted memory still holds the slug (a soft-deleted holder is never reclaimed)', async () => {
    const holder = await renamedHolder('memory', 'tomb-moved');
    await db.memory.update({ where: { id: holder }, data: { deletedAt: new Date() } });
    await forward('memory', 'tomb', holder);
    const created = await M.createMemory({}, { orgRef: org.id, name: 'Tomb' }, ctx(admin.id));
    expect(await urnOf('memory', created.id)).toBe(`${org.urn}:tomb-2`);
  });

  it('createApp: an alias to an UNINSTALLED App is off the active index, so the create takes the bare slug', async () => {
    const holder = await renamedHolder('app', 'retired-moved', { uninstalledAt: new Date() });
    await forward('app', 'retired', holder);
    const created = await M.createApp({}, { orgRef: org.id, agentRef: source.id, name: 'Retired' }, ctx(admin.id));
    expect(await urnOf('app', created.id)).toBe(`${org.urn}:retired`);
  });

  it('createAgent provisioning its system memory: a MEMORY alias at <slug>-system sends the create to -2', async () => {
    await forward('memory', 'herald-system', await renamedHolder('memory', 'herald-system-moved'));
    const created = await M.createAgent({}, { orgRef: org.id, name: 'Herald' }, ctx(admin.id));
    expect(await urnOf('agent', created.id)).toBe(`${org.urn}:herald-2`);
  });
});

describe('#5609 end to end: create, rename, create again (the acceptance pin)', () => {
  it('createMemory: the second "Foo" derives foo-2, and <org>:foo still resolves to the renamed memory', async () => {
    const first = await M.createMemory({}, { orgRef: org.id, name: 'Foo' }, ctx(admin.id));
    expect(await urnOf('memory', first.id)).toBe(`${org.urn}:foo`);
    await M.updateMemory({}, { ref: first.id, urn: 'bar' }, ctx(admin.id));
    expect(await urnOf('memory', first.id)).toBe(`${org.urn}:bar`);

    const second = await M.createMemory({}, { orgRef: org.id, name: 'Foo' }, ctx(admin.id));
    expect(await urnOf('memory', second.id)).toBe(`${org.urn}:foo-2`);
    const resolved = await Q.memory({}, { ref: `hrn:mem:${org.urn}:foo` }, ctx(admin.id));
    expect(resolved?.id).toBe(first.id);
  });

  it('createMemory with a SUPPLIED slug may still reuse the forwarded address (the ruling\'s second sentence)', async () => {
    const first = await M.createMemory({}, { orgRef: org.id, name: 'Foo' }, ctx(admin.id));
    await M.updateMemory({}, { ref: first.id, urn: 'bar' }, ctx(admin.id));
    const typed = await M.createMemory({}, { orgRef: org.id, name: 'Foo', slug: 'foo' }, ctx(admin.id));
    expect(await urnOf('memory', typed.id)).toBe(`${org.urn}:foo`);
  });
});
