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
import { buildSchema } from 'graphql';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { makeProbeBarrier, racePoolParties } from '../../../../../shared/test/derivedSlugRaceBarrier5617.js';

/** The probe hooks: `afterProbe` runs once after the next probe returns; `barrier` holds the next `parties` probes until all arrived. */
const hooks = vi.hoisted(() => ({
  afterProbe: null as null | ((minted: string) => Promise<void>),
  barrier: null as null | ReturnType<typeof makeProbeBarrier>,
  probes: 0,
  candidates: [] as string[],
}));

async function afterProbe(minted: string): Promise<void> {
  hooks.probes++;
  hooks.candidates.push(minted);
  const once = hooks.afterProbe;
  if (once) {
    hooks.afterProbe = null;
    await once(minted);
  }
  const b = hooks.barrier;
  if (b) await b.wait();
}

vi.mock('../../../../core/lib/derivedSlug.js', async (original) => {
  const m = await original<typeof import('../../../../core/lib/derivedSlug.js')>();
  return {
    ...m,
    nextFreeDerivedSlug: async (...args: unknown[]) => {
      const minted = await (m.nextFreeDerivedSlug as (...a: unknown[]) => Promise<string>)(...args);
      await afterProbe(minted);
      return minted;
    },
  };
});
vi.mock('../../../../core/lib/mintMemoryUrnV2.js', async (original) => {
  const m = await original<typeof import('../../../../core/lib/mintMemoryUrnV2.js')>();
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
vi.mock('../../../../../shared/config.js', async (original) => ({
  ...await original<typeof import('../../../../../shared/config.js')>(),
  get GRAPHS_PATH() { return graphsPath; },
}));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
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
  hooks.candidates = [];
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
      expect(hooks.probes).toBeGreaterThanOrEqual(2);
    });
  }

  it('createAppMemory survives five consecutive post-probe winners, requiring a sixth attempt', async () => {
    const winners: string[] = [];
    const insertWinner = async (urn: string) => {
      winners.push(urn);
      await writeWinner('memory', urn);
      if (winners.length < 5) hooks.afterProbe = insertWinner;
    };
    hooks.afterProbe = insertWinner;
    const created = await doors.find((d) => d.door === 'createAppMemory')!.create('Five Winners');
    expect(winners).toHaveLength(5);
    expect(new Set(winners).size).toBe(5);
    expect(hooks.probes).toBeGreaterThanOrEqual(6);
    expect(winners).not.toContain(await urnOf('memory', created.id));
  }, 30_000);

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
      hooks.barrier = makeProbeBarrier(2, 3_000);
      const results = await Promise.allSettled([c.a(), c.b()]);
      // Both probes read the same free candidate before either inserted: the race this pin is about happened.
      expect(hooks.barrier.arrived).toBe(2);
      expect(hooks.barrier.timedOut).toBe(false);
      expect(new Set(hooks.candidates.slice(0, 2)).size).toBe(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => String(r.reason?.message ?? r.reason));
      expect(rejected).toEqual([]);
      const ids = results.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id);
      const urns = await Promise.all(ids.map((id) => urnOf(c.kind, id)));
      expect(new Set(urns).size).toBe(2);
    }, 30_000);
  }

  // Abigail's LOCAL F1 on #5604: with 5 attempts, the sixth of six concurrent creates under one name failed. All twelve
  // probe the same candidate before any inserts (a twelve-party barrier), so each later round lets one more through.
  // createAppMemory mints inside its interactive transaction, so a barrier there holds a pooled connection per party:
  // limit the barrier to the configured pool minus one connection; the remaining creates still race them. A barrier
  // larger than the pool measures exhaustion, 'Unable to start a transaction', rather than the retry.
  const FAN_OUT = 12;
  const partiesFor = (d: Door) => d.door === 'createAppMemory'
    ? racePoolParties(process.env.DATABASE_URL, process.env, FAN_OUT)
    : FAN_OUT;
  for (const d of doors.filter((x) => x.door !== 'cloneAgent')) {
    it(`${d.door}: ${FAN_OUT} concurrent creates under one name all succeed, each at its own URN`, async () => {
      hooks.barrier = makeProbeBarrier(partiesFor(d), 3_000);
      const results = await Promise.allSettled(Array.from({ length: FAN_OUT }, () => d.create('Crowd')));
      expect(hooks.barrier.arrived).toBe(partiesFor(d));
      expect(hooks.barrier.timedOut).toBe(false);
      expect(new Set(hooks.candidates.slice(0, partiesFor(d))).size).toBe(1);
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => String(r.reason?.message ?? r.reason));
      expect(rejected).toEqual([]);
      const ids = results.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id);
      const urns = await Promise.all(ids.map((id) => urnOf(d.kind, id)));
      expect(new Set(urns).size).toBe(FAN_OUT);
    }, 60_000);
  }
});

describe('#5300 item 2: what each probe counts as a holder (Abigail LOCAL F2 on #5604)', () => {
  it('createApp: an UNINSTALLED App at the URN is off the active unique, so the create takes the bare slug', async () => {
    const gone = await db.app.create({ data: { organizationId: org.id, urn: `${org.urn}:retired`, name: 'old', uninstalledAt: new Date() } });
    const created = await M.createApp({}, { orgRef: org.id, agentRef: source.id, name: 'Retired' }, ctx(admin.id));
    expect(await urnOf('app', created.id)).toBe(`${org.urn}:retired`);
    expect(created.id).not.toBe(gone.id);
  });

  it('createApp: an INSTALLED App at the URN still sends the create to -2', async () => {
    await db.app.create({ data: { organizationId: org.id, urn: `${org.urn}:kept`, name: 'old' } });
    const created = await M.createApp({}, { orgRef: org.id, agentRef: source.id, name: 'Kept' }, ctx(admin.id));
    expect(await urnOf('app', created.id)).toBe(`${org.urn}:kept-2`);
  });

  it('createAgent provisioning its system memory: a memory at <slug>-system sends the create to -2', async () => {
    await writeWinner('memory', `${org.urn}:provisioned-system`);
    const created = await M.createAgent({}, { orgRef: org.id, name: 'Provisioned' }, ctx(admin.id));
    expect(await urnOf('agent', created.id)).toBe(`${org.urn}:provisioned-2`);
  });

  it('createAgent promoting a supplied system memory: a memory at <slug>-system does not move the slug', async () => {
    await writeWinner('memory', `${org.urn}:promoted-system`);
    const target = await M.createMemory({}, { orgRef: org.id, name: 'Wizard Target' }, ctx(admin.id));
    const created = await M.createAgent({}, { orgRef: org.id, name: 'Promoted', systemMemoryRef: target.id }, ctx(admin.id));
    expect(await urnOf('agent', created.id)).toBe(`${org.urn}:promoted`);
  });
});

describe('#5300 item 1: a SUPPLIED slug is never retried and keeps the door\'s own refusal', () => {
  it('createAppMemory exposes only name-derived identifiers', () => {
    const args = buildSchema(typeDefs).getMutationType()!.getFields().createAppMemory!.args.map((arg) => arg.name);
    expect(args).toEqual(['appRef', 'name', 'shortDescription', 'description', 'tags']);
    const inAppArgs = buildSchema(typeDefs).getMutationType()!.getFields().createMemoryInApp!.args.map((arg) => arg.name);
    expect(inAppArgs).toEqual(['appRef', 'agentRef', 'memoryClass', 'name', 'shortDescription', 'description', 'data', 'tags', 'vectorIndexEnabled', 'embeddingSource', 'maxRevCount']);
  });
  // #6081: a holder committed in the pre-check/insert gap gets the same CONFLICT as an already-present holder.
  it('createMemory #6081: supplied slug taken after its pre-check is refused without a suffix', async () => {
    const findUnique = db.memory.findUnique.bind(db.memory);
    let injected = false;
    vi.spyOn(db.memory, 'findUnique').mockImplementation((async (args: any) => {
      const result = await findUnique(args);
      if (!injected && args.where?.urn === `${org.urn}:taken-memory`) {
        injected = true;
        await writeWinner('memory', `${org.urn}:taken-memory`);
      }
      return result;
    }) as any);
    await expect(M.createMemory({}, { orgRef: org.id, name: 'Anything', slug: 'taken-memory' }, ctx(admin.id)))
      .rejects.toMatchObject({ extensions: { code: 'CONFLICT' } });
    expect(injected).toBe(true);
    expect(await db.memory.count({ where: { urn: { startsWith: `${org.urn}:taken-memory-` } } })).toBe(0);
  });

  it('createApp #6081: supplied URN taken after its pre-check is refused without a suffix', async () => {
    const findFirst = db.app.findFirst.bind(db.app);
    let injected = false;
    vi.spyOn(db.app, 'findFirst').mockImplementation((async (args: any) => {
      const result = await findFirst(args);
      if (!injected && args.where?.urn === `${org.urn}:taken-app`) {
        injected = true;
        await writeWinner('app', `${org.urn}:taken-app`);
      }
      return result;
    }) as any);
    await expect(M.createApp({}, { orgRef: org.id, agentRef: source.id, name: 'Anything', urn: 'taken-app' }, ctx(admin.id)))
      .rejects.toMatchObject({ extensions: { code: 'CONFLICT' } });
    expect(injected).toBe(true);
    expect(await db.app.count({ where: { urn: { startsWith: `${org.urn}:taken-app-` } } })).toBe(0);
  });

  it('createAgent with a supplied slug that a winner takes after the pre-check answers AGENT_URN_TAKEN', async () => {
    // The supplied path has no probe to hook, so the winner is written by a spy on the pre-check read.
    const findUnique = db.agent.findUnique.bind(db.agent);
    vi.spyOn(db.agent, 'findUnique').mockImplementationOnce((async (args: any) => {
      const r = await findUnique(args);
      await writeWinner('agent', `${org.urn}:taken-slug`);
      return r;
    }) as any);
    await expect(M.createAgent({}, { orgRef: org.id, name: 'Anything', slug: 'taken-slug' }, ctx(admin.id)))
      .rejects.toMatchObject({ extensions: { code: 'AGENT_URN_TAKEN' } });
    expect(await db.agent.count({ where: { urn: { startsWith: `${org.urn}:taken-slug-` } } })).toBe(0);
  });
});

describe('#5300 item 6: createMemory\'s derived probe counts a memory holding the URN as its legacyUrn', () => {
  it('a name deriving to a URN another memory holds only as legacyUrn takes -2, so it never shadows that redirect', async () => {
    // The shape a migration or an account merge leaves: the row moved to a new URN and keeps the old one as legacyUrn.
    const moved = await db.memory.create({ data: {
      id: generateId(), organizationId: org.id, urn: `${org.urn}:moved-on`, legacyUrn: `${org.urn}:old-notes`, name: 'Moved', class: 'knowledge',
    } });
    const created = await M.createMemory({}, { orgRef: org.id, name: 'Old Notes' }, ctx(admin.id));
    expect(await urnOf('memory', created.id)).toBe(`${org.urn}:old-notes-2`);
    expect(await db.memory.findUniqueOrThrow({ where: { id: moved.id }, select: { urn: true, legacyUrn: true } }))
      .toEqual({ urn: `${org.urn}:moved-on`, legacyUrn: `${org.urn}:old-notes` });
  });
});

describe('#5300 item 7: cloneAgent with a SUPPLIED slug reclaims a deleted Agent holding it', () => {
  it('the tombstone (and its system memory) is removed and the clone takes the exact supplied URN', async () => {
    const old = await M.createAgent({}, { orgRef: org.id, name: 'Reclaimed' }, ctx(admin.id));
    expect(old.urn).toBe(`${org.urn}:reclaimed`);
    expect(await M.deleteAgent({}, { ref: old.id }, ctx(admin.id))).toBe(true);
    const clone = await M.cloneAgent({}, { source: source.id, target: org.id, name: 'Anything', slug: 'reclaimed' }, ctx(admin.id));
    expect(await urnOf('agent', clone.id)).toBe(`${org.urn}:reclaimed`);
    expect(await db.agent.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await db.memory.count({ where: { urn: `${org.urn}:reclaimed-system`, id: { not: clone.systemMemoryId } } })).toBe(0);
  });

  it('a LIVE holder of the supplied slug still refuses AGENT_URN_TAKEN, and nothing is created', async () => {
    await M.createAgent({}, { orgRef: org.id, name: 'Held' }, ctx(admin.id));
    const before = await db.agent.count();
    await expect(M.cloneAgent({}, { source: source.id, target: org.id, name: 'Anything', slug: 'held' }, ctx(admin.id)))
      .rejects.toMatchObject({ extensions: { code: 'AGENT_URN_TAKEN' } });
    expect(await db.agent.count()).toBe(before);
  });
});

describe('#5300 item 1: createAgent retries when the winner\'s SYSTEM MEMORY is what it finds', () => {
  it('a live memory at <urn>-system committed after the probe sends the create to the next slug, not AGENT_URN_TAKEN', async () => {
    let held = '';
    hooks.afterProbe = async (minted) => {
      held = `${org.urn}:${minted}-system`;
      await writeWinner('memory', held);
    };
    const created = await M.createAgent({}, { orgRef: org.id, name: 'Sysrace' }, ctx(admin.id));
    expect(held).toBe(`${org.urn}:sysrace-system`);
    expect(await urnOf('agent', created.id)).toBe(`${org.urn}:sysrace-2`);
    expect(await db.memory.count({ where: { urn: held, deletedAt: null } })).toBe(1);
  });
});
