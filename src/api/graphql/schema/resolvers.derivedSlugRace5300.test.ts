/**
 * #5300 item 1: a derived slug never refuses the create, even when the create loses the race for it
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:01, "that derivation may never refuse the entity's creation").
 *
 * The probe that picks a derived slug is advisory: two creates under one name can both read the same free candidate,
 * and the loser hits the URN unique (P2002). Before #5300, createAgent and cloneAgent answered AGENT_URN_TAKEN,
 * createMemory and createApp a raw unique violation, and createMemoryInApp (app/knowledge) MEMORY_URN_CONFLICT.
 * Each derived door now runs the create again and takes the next candidate.
 *
 * Two pins per door, both deterministic:
 * - a winner that commits BETWEEN the loser's probe and its insert (a row is written right after the probe returns);
 * - two concurrent creates through the door that both finish probing before either inserts (a two-party barrier on
 *   the probe), so both read the same candidate. Two clones into one organization serialize on its exclusive anchor,
 *   so cloneAgent races createAgent, which derives under the same namespace.
 *
 * A SUPPLIED slug is never retried: it keeps each door's own refusal (the last describe).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { generateId } from '../../../lib/id.js';
import { cleanDb, createDbAppAgent, createDbAppMember, createDbAppWithKey } from '../../../test/helpers.js';
import { resolvers, type Context } from './resolvers.js';

/** The probe hooks: `afterProbe` runs once after the next probe returns; `barrier` holds the next `parties` probes until all arrived. */
const hooks = vi.hoisted(() => ({
  afterProbe: null as null | ((minted: string) => Promise<void>),
  barrier: null as null | { parties: number; arrived: number; release: () => void; done: Promise<void> },
  probes: 0,
}));

async function afterProbe(minted: string): Promise<void> {
  hooks.probes++;
  const once = hooks.afterProbe;
  if (once) {
    hooks.afterProbe = null;
    await once(minted);
  }
  const b = hooks.barrier;
  if (b && b.arrived < b.parties) {
    b.arrived++;
    if (b.arrived === b.parties) b.release();
    // Never hang the suite: a door that serializes the two creates times out here and the pin's assertions say so.
    await Promise.race([b.done, new Promise((r) => setTimeout(r, 5_000))]);
  }
}

vi.mock('../../../lib/derivedSlug.js', async (original) => {
  const m = await original<typeof import('../../../lib/derivedSlug.js')>();
  return {
    ...m,
    nextFreeDerivedSlug: async (...args: unknown[]) => {
      const minted = await (m.nextFreeDerivedSlug as (...a: unknown[]) => Promise<string>)(...args);
      await afterProbe(minted);
      return minted;
    },
  };
});
vi.mock('../../../lib/mintMemoryUrnV2.js', async (original) => {
  const m = await original<typeof import('../../../lib/mintMemoryUrnV2.js')>();
  return {
    ...m,
    mintMemoryUrnV2: async (...args: unknown[]) => {
      const minted = await (m.mintMemoryUrnV2 as (...a: unknown[]) => Promise<string>)(...args);
      await afterProbe(minted);
      return minted;
    },
  };
});

let graphsPath: string;
vi.mock('../../../config.js', async (original) => ({
  ...await original<typeof import('../../../config.js')>(),
  get GRAPHS_PATH() { return graphsPath; },
}));
vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
beforeAll(() => { graphsPath = mkdtempSync(join(process.env.GRAPHS_PATH!, 'derivedslugrace5300-')); });
beforeEach(() => { rmSync(graphsPath, { recursive: true, force: true }); mkdirSync(graphsPath); });
afterAll(() => rmSync(graphsPath, { recursive: true, force: true }));
afterEach(() => {
  hooks.afterProbe = null;
  hooks.barrier = null;
  vi.restoreAllMocks();
});

const M = resolvers.Mutation as any;
let org: any, admin: any, app: any, installed: any, source: any;
const ctx = (userId: string): Context => ({ db, userId, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'derivedslugrace5300.test' } });
  admin = await db.user.create({ data: { githubId: 530031, githubUsername: 'admin5300' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  installed = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: `${org.urn}:coach`, organizationId: org.id } });
  app = (await createDbAppWithKey(db, 'coach-app', org.id)).app;
  await createDbAppAgent(db, app.id, installed.id);
  await createDbAppMember(db, app.id, admin.id, 'owner');
  source = await M.createAgent({}, { orgRef: org.id, name: 'Clone Source' }, ctx(admin.id));
  hooks.probes = 0;
});

type Kind = 'memory' | 'agent' | 'app';
type Door = {
  door: string;
  kind: Kind;
  /** What the probe returns: a slug atom, or (the app-memory doors' mint) the whole bare URN. */
  mints: 'slug' | 'urn';
  create: (name: string) => Promise<{ id: string }>;
};
const doors: Door[] = [
  { door: 'createMemory', kind: 'memory', mints: 'slug', create: (name) => M.createMemory({}, { orgRef: org.id, name }, ctx(admin.id)) },
  { door: 'createAppMemory', kind: 'memory', mints: 'urn', create: (name) => M.createAppMemory({}, { appRef: app.id, name }, ctx(admin.id)) },
  { door: 'createMemoryInApp app', kind: 'memory', mints: 'urn', create: (name) => M.createMemoryInApp(
    {}, { appRef: app.id, agentRef: installed.id, memoryClass: 'app', name }, ctx(admin.id)) },
  { door: 'createAgent', kind: 'agent', mints: 'slug', create: (name) => M.createAgent({}, { orgRef: org.id, name }, ctx(admin.id)) },
  { door: 'cloneAgent', kind: 'agent', mints: 'slug', create: (name) => M.cloneAgent({}, { source: source.id, target: org.id, name }, ctx(admin.id)) },
  { door: 'createApp', kind: 'app', mints: 'slug', create: (name) => M.createApp({}, { orgRef: org.id, agentRef: source.id, name }, ctx(admin.id)) },
];

async function urnOf(kind: Kind, id: string): Promise<string> {
  if (kind === 'memory') return (await db.memory.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn;
  if (kind === 'agent') return (await db.agent.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn;
  return (await db.app.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn;
}

/** A winner's row at `urn`, written from another connection, as a concurrent create that committed would leave it. */
async function writeWinner(kind: Kind, urn: string): Promise<string> {
  if (kind === 'memory') {
    return (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn, name: 'winner', class: 'knowledge' } })).id;
  }
  if (kind === 'agent') return (await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn, name: 'winner' } })).id;
  return (await db.app.create({ data: { organizationId: org.id, urn, name: 'winner' } })).id;
}

describe('#5300 item 1: a derived create that loses the race for its slug takes the next candidate', () => {
  for (const d of doors) {
    it(`${d.door}: a winner committing between the probe and the insert does not refuse the create`, async () => {
      let winnerUrn = '';
      let winnerId = '';
      hooks.afterProbe = async (minted) => {
        winnerUrn = d.mints === 'urn' ? minted : `${org.urn}:${minted}`;
        winnerId = await writeWinner(d.kind, winnerUrn);
      };
      const created = await d.create('Racer');
      expect(winnerUrn).not.toBe('');
      const urn = await urnOf(d.kind, created.id);
      expect(urn).not.toBe(winnerUrn);
      expect(urn.startsWith(`${org.urn}:`)).toBe(true);
      // The winner is untouched: the loser never takes over its row.
      expect(await urnOf(d.kind, winnerId)).toBe(winnerUrn);
      expect(created.id).not.toBe(winnerId);
    });
  }

  const concurrent: { door: string; kind: Kind; a: () => Promise<{ id: string }>; b: () => Promise<{ id: string }> }[] = [
    ...doors.filter((d) => d.door !== 'cloneAgent').map((d) => ({ door: d.door, kind: d.kind, a: () => d.create('Twin'), b: () => d.create('Twin') })),
    {
      door: 'cloneAgent (against createAgent)',
      kind: 'agent' as const,
      a: () => M.cloneAgent({}, { source: source.id, target: org.id, name: 'Twin' }, ctx(admin.id)),
      b: () => M.createAgent({}, { orgRef: org.id, name: 'Twin' }, ctx(admin.id)),
    },
  ];
  for (const c of concurrent) {
    it(`${c.door}: two concurrent creates under one name, both probing before either inserts, both succeed`, async () => {
      let release!: () => void;
      const done = new Promise<void>((r) => { release = r; });
      hooks.barrier = { parties: 2, arrived: 0, release, done };
      const results = await Promise.allSettled([c.a(), c.b()]);
      // Both probes read the same free candidate before either inserted: the race this pin is about happened.
      expect(hooks.barrier.arrived).toBe(2);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => String(r.reason?.message ?? r.reason));
      expect(rejected).toEqual([]);
      const ids = results.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id);
      const urns = await Promise.all(ids.map((id) => urnOf(c.kind, id)));
      expect(new Set(urns).size).toBe(2);
    });
  }
});

describe('#5300 item 1: a SUPPLIED slug is never retried and keeps the door\'s own refusal', () => {
  it('createAgent with a supplied slug that a winner takes after the pre-check answers AGENT_URN_TAKEN', async () => {
    // The supplied path has no probe to hook, so the winner is written by a spy on the pre-check read.
    const findUnique = db.agent.findUnique.bind(db.agent);
    vi.spyOn(db.agent, 'findUnique').mockImplementationOnce(async (args: any) => {
      const r = await findUnique(args);
      await writeWinner('agent', `${org.urn}:taken-slug`);
      return r;
    });
    await expect(M.createAgent({}, { orgRef: org.id, name: 'Anything', slug: 'taken-slug' }, ctx(admin.id)))
      .rejects.toMatchObject({ extensions: { code: 'AGENT_URN_TAKEN' } });
    expect(await db.agent.count({ where: { urn: { startsWith: `${org.urn}:taken-slug-` } } })).toBe(0);
  });
});
