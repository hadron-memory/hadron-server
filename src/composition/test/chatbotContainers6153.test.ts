/**
 * #6153 — what `core`'s node write doors write when the node is a chatbot Agent's conversation, stage or prompt: the
 * empty container parents (`conversations`, `prompts`, `prompts:<name>`) the write adds above it (#5390).
 *
 * The rule is the chatbot side's (`chatbot/lib/chatbotAncestors.ts`: which locs gain parents, only in a plaintext Agent
 * system memory that is not an install memory, never over a loc the effective memory provides or any row of this memory,
 * never at a protected loc). `core`'s writer (`writeNodeCore` in `resolvers.mutation.node.ts`) called it directly: one
 * of `core`'s upward imports. It asks under the ancestor keys, only for a fresh insert or a revive, and the owner-limit
 * check counts the parents with the node.
 *
 * The golden file beside this one (`chatbotContainers6153.golden.json`) was recorded in the commit that added this file,
 * on the code as it was. Each case runs at three doors that reach the writer: GraphQL `createNode`, `cloneNode` (a copy
 * of a plain node to the case's loc) and `updateNode` (by memory and loc). Each door gets a fresh organization and
 * memory of its own, so a parent one door adds is never another door's. Each answer is what the memory holds after the
 * write (every live loc, with the type and name of each node the write did not name) and how many rows it added, or the
 * refusal (its code and message) with the row counts checked unchanged. Ids in a text are written as the name of what
 * they identify.
 *
 * Since the writer asks `core`'s slot `containerParents` (`core/needs.ts`), and `chatbot` fills it, the tests below the
 * table hold what the slot's contract states: who fills it, that the writer asks it only for a fresh insert or a revive,
 * that what it answers is what is written and counted at the owner limit, what a fault does, and what a server composed
 * without the chatbot side writes: the node alone, no parent added and nothing refused (Holger, 2026-12-14, turn 207:
 * "yes").
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { NeedsNotComposedError, NeedsSlotTakenError, uncomposeNeedsForTests, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { coreNeeds, NO_CONTAINER_PARENTS, type ContainerParents } from '../../modules/core/needs.js';
import { missingContainerParents } from '../../modules/core/lib/containerParents.js';
import { chatbotContainerParents } from '../../modules/chatbot/lib/containerParents.js';
import { provideCoreNeeds } from '../hooks.js';
import { writeNodeCore } from '../../modules/core/api/graphql/schema/resolvers.mutation.node.js';
import { attestedAuthoring } from '../../modules/core/lib/authoringAttestation.js';

/** The answers as recorded on the code before the parents moved behind a slot: `chatbotContainers6153.golden.json`. */
const GOLDEN = new URL('./chatbotContainers6153.golden.json', import.meta.url);
const RECORDED = JSON.parse(readFileSync(fileURLToPath(GOLDEN), 'utf8')) as Record<string, unknown>;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

type Door = 'createNode' | 'cloneNode' | 'updateNode';
const DOORS: Door[] = ['createNode', 'cloneNode', 'updateNode'];

/** The memory a case writes in: an Agent's system memory, an install memory, a knowledge memory, an encrypted system memory, a derived Agent's. */
type Mem = 'sys' | 'install' | 'know' | 'enc' | 'derived';
interface Case {
  mem?: Mem;
  loc: string;
  /** Rows put in the memory before the write. */
  setup?: (memoryId: string) => Promise<void>;
  /** An owner limit on the case's organization: its live node count before the write, plus this. */
  headroom?: number;
}

const tombstone = (loc: string) => async (memoryId: string) => {
  await db.node.create({ data: { id: generateId(), memoryId, loc, name: 'gone', content: 'old', deletedAt: new Date() } });
};
const live = (loc: string, name = 'mine') => async (memoryId: string) => {
  await db.node.create({ data: { id: generateId(), memoryId, loc, name, content: 'mine' } });
};

const CASES: Record<string, Case> = {
  'system memory: a conversation': { loc: 'conversations:x' },
  'system memory: a stage': { loc: 'conversations:x:y' },
  'system memory: a conversation\'s prompts parent': { loc: 'prompts:x' },
  'system memory: a stage prompt': { loc: 'prompts:x:y' },
  'system memory: a loc of no family (control)': { loc: 'notes:x:y' },
  'system memory: a family root itself': { loc: 'prompts' },
  'system memory: deeper than a stage': { loc: 'conversations:x:y:z' },
  'install memory: a stage prompt': { mem: 'install', loc: 'prompts:x:y' },
  'knowledge memory: a stage prompt': { mem: 'know', loc: 'prompts:x:y' },
  'knowledge memory: a conversation': { mem: 'know', loc: 'conversations:x' },
  'encrypted system memory: a stage prompt': { mem: 'enc', loc: 'prompts:x:y' },
  'derived Agent, its base provides the root: a stage prompt': { mem: 'derived', loc: 'prompts:x:y' },
  'a tombstone at the root: a stage prompt': { loc: 'prompts:x:y', setup: tombstone('prompts') },
  'a live root of the caller\'s: a stage prompt': { loc: 'prompts:x:y', setup: live('prompts') },
  'a tombstone at the loc itself: a stage prompt': { loc: 'prompts:x:y', setup: tombstone('prompts:x:y') },
  'a live node at the loc itself: a stage prompt': { loc: 'prompts:x:y', setup: live('prompts:x:y', 'old') },
  'owner limit, room for the node only: a stage prompt': { loc: 'prompts:x:y', headroom: 1 },
  'owner limit, room for the node and its parents: a stage prompt': { loc: 'prompts:x:y', headroom: 3 },
  'owner limit, room for the node only: a loc of no family': { loc: 'notes:x:y', headroom: 1 },
  'owner limit, room for the node only: a tombstone at the loc itself': { loc: 'prompts:x:y', setup: tombstone('prompts:x:y'), headroom: 1 },
};

let adminId: string;
let srcOrg: { id: string; urn: string };
let sourceNodeId: string;
const ctx = (): Context => ({ db, userId: adminId, roles: [], clientId: `user:${adminId}` }) as unknown as Context;

/** The case's own organization and memory for one door. */
interface Place { orgId: string; orgUrn: string; memoryId: string; memUrn: string }

async function place(c: Case, tag: string): Promise<Place> {
  const orgUrn = `cp-${tag}`;
  const orgId = (await db.organization.create({ data: { id: generateId(), name: orgUrn, urn: orgUrn } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'OWNER' } });
  const kind = c.mem ?? 'sys';
  const sysMemory = async (name: string, extra: Record<string, unknown> = {}) => db.memory.create({
    data: { id: generateId(), organizationId: orgId, urn: `${orgUrn}:${name}`, name, class: 'system', acceptsUploads: false, vectorIndexEnabled: false, ...extra },
    select: { id: true, urn: true },
  });
  const agentOf = async (name: string, memoryId: string, extendsAgentId?: string) => db.agent.create({
    data: { organizationId: orgId, name, urn: `${orgUrn}:${name}`, systemMemoryId: memoryId, visibility: 'ORGANIZATION', ...(extendsAgentId ? { extendsAgentId } : {}) },
    select: { id: true },
  });
  let mem: { id: string; urn: string };
  if (kind === 'know') {
    mem = await db.memory.create({
      data: { id: generateId(), organizationId: orgId, urn: `${orgUrn}:know`, name: 'know', class: 'knowledge', visibility: 'ORGANIZATION', vectorIndexEnabled: false },
      select: { id: true, urn: true },
    });
  } else if (kind === 'install') {
    const base = await sysMemory('agent-sys');
    const agent = await agentOf('agent', base.id);
    const app = await db.app.create({ data: { id: generateId(), name: 'app', urn: `${orgUrn}:app`, organizationId: orgId } });
    mem = await sysMemory('install', { isInstallMemory: true, appId: app.id, installOfAgentId: agent.id });
  } else if (kind === 'derived') {
    const baseMem = await sysMemory('base-sys');
    const base = await agentOf('base', baseMem.id);
    await db.node.create({ data: { id: generateId(), memoryId: baseMem.id, loc: 'prompts', name: 'Prompts' } });
    mem = await sysMemory('child-sys');
    await agentOf('child', mem.id, base.id);
  } else {
    mem = await sysMemory('agent-sys', kind === 'enc' ? { isEncrypted: true } : {});
    await agentOf('agent', mem.id);
  }
  await c.setup?.(mem.id);
  if (c.headroom != null) {
    const count = await db.node.count({ where: { memory: { organizationId: orgId }, deletedAt: null } });
    await db.ownerLimit.create({ data: {
      id: generateId(), organizationId: orgId, key: 'nodes', limitValue: BigInt(count + c.headroom), sourceType: 'test', sourceId: tag, note: '#6153 pin',
    } });
  }
  return { orgId, orgUrn, memoryId: mem.id, memUrn: mem.urn };
}

/** Ids and the case's own addresses written as names, so a text recorded once compares on every run. */
function named(text: string, p: Place): string {
  const names = new Map<string, string>([[p.memoryId, '<memory>'], [p.orgId, '<org>'], [adminId, '<admin>'], [sourceNodeId, '<source>'], [srcOrg.id, '<source org>']]);
  return text
    .replace(/\b[0-9a-f]{32}\b/g, (id) => names.get(id) ?? '<id>')
    .replace(/\bcp-c\d+[a-z]+(r\d+)?\b/g, 'cp-<case>');
}

const totals = async () => ({ nodes: await db.node.count(), edges: await db.edge.count() });

/** What the memory holds: every live loc, with the type and name of each node at a loc other than the written one. */
async function held(memoryId: string, written: string): Promise<string[]> {
  const rows = await db.node.findMany({ where: { memoryId, deletedAt: null }, select: { loc: true, nodeType: true, name: true, content: true, role: true } });
  return rows
    .map((r) => (r.loc === written ? r.loc : `${r.loc} (${r.nodeType}, ${JSON.stringify(r.name)}, content ${JSON.stringify(r.content)}, role ${r.role})`))
    .sort();
}

function refusalOf(e: unknown, p: Place): { code: string; message: string } {
  if (e instanceof GraphQLError) return { code: String(e.extensions?.code ?? 'NO_CODE'), message: named(e.message, p) };
  return { code: `THROWN ${(e as Error).name}`, message: named((e as Error).message, p) };
}

async function run(door: Door, c: Case, p: Place): Promise<unknown> {
  const before = await totals();
  try {
    if (door === 'createNode') {
      await M.createNode!({}, { input: { memoryRef: p.memoryId, loc: c.loc, name: 'written', content: 'body' } }, ctx());
    } else if (door === 'cloneNode') {
      await M.cloneNode!({}, { sourceRef: sourceNodeId, targetUrn: `hrn:node:${p.memUrn}:${c.loc}` }, ctx());
    } else {
      await M.updateNode!({}, { input: { memoryRef: p.memoryId, loc: c.loc, content: 'body' } }, ctx());
    }
    const after = await totals();
    return { wrote: { added: after.nodes - before.nodes, holds: await held(p.memoryId, c.loc) } };
  } catch (e) {
    expect(await totals()).toEqual(before);
    return { refused: refusalOf(e, p) };
  }
}

beforeAll(async () => {
  await cleanDb(db);
  adminId = (await db.user.create({ data: { id: generateId(), handle: 'cp-admin', email: 'cp-admin@example.test', roles: [] } })).id;
  srcOrg = await db.organization.create({ data: { id: generateId(), name: 'cp-src', urn: 'cp-src' }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: srcOrg.id, userId: adminId, role: 'OWNER' } });
  const src = await db.memory.create({ data: { id: generateId(), organizationId: srcOrg.id, urn: 'cp-src:src', name: 'src', class: 'knowledge', visibility: 'ORGANIZATION', vectorIndexEnabled: false } });
  sourceNodeId = (await db.node.create({ data: { id: generateId(), memoryId: src.id, loc: 'source', name: 'source', content: 'copied' } })).id;
}, 120_000);
afterAll(async () => { await cleanDb(db); });

/** How many passes `askAll` has made in this file: each pass after the first uses organizations of its own. */
let passes = 0;

/** What every door answers for every case (or for the cases named). Each door of each case writes in a place of its own. */
async function askAll(names: string[] = Object.keys(CASES)): Promise<Record<string, Record<Door, unknown>>> {
  const seen: Record<string, Record<Door, unknown>> = {};
  const pass = passes === 0 ? '' : `r${passes}`;
  for (const name of names) {
    const c = CASES[name]!;
    const n = Object.keys(CASES).indexOf(name);
    const answers = {} as Record<Door, unknown>;
    for (const door of DOORS) {
      const tag = `c${n}${door.slice(0, -4).toLowerCase()}${pass}`;
      answers[door] = await run(door, c, await place(c, tag));
    }
    seen[name] = answers;
  }
  passes += 1;
  return seen;
}

describe('#6153 the container parents of a conversation, stage or prompt node: what each door writes', () => {
  // About sixty writes, each with its own organization: far more than vitest's 5 s on a slow runner.
  it('createNode, cloneNode and updateNode write every case as recorded', async () => {
    const seen = await askAll();
    if (process.env.HADRON_6153_RECORD === '1' && !process.env.CI) {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(fileURLToPath(GOLDEN), `${JSON.stringify(seen, null, 2)}\n`);
    }
    expect(seen).toEqual(RECORDED);
  }, 300_000);

  it('the table holds the cases that tell the rule apart: parents added, none added, and the owner limit counting them', () => {
    const create = (name: string) => (RECORDED[name] as Record<Door, { wrote?: { added: number }; refused?: { code: string } }>).createNode;
    // A stage prompt in an Agent's system memory gains two parents; a loc of no family gains none.
    expect(create('system memory: a stage prompt').wrote?.added).toBe(3);
    expect(create('system memory: a loc of no family (control)').wrote?.added).toBe(1);
    // Nothing in a knowledge memory, nothing a derived Agent's base provides; a revive adds them too.
    expect(create('knowledge memory: a stage prompt').wrote?.added).toBe(1);
    expect(create('derived Agent, its base provides the root: a stage prompt').wrote?.added).toBe(2);
    expect(create('a tombstone at the loc itself: a stage prompt').wrote?.added).toBe(2);
    // The owner limit counts the parents: room for one refuses, room for three admits.
    expect(create('owner limit, room for the node only: a stage prompt').refused?.code).toBe('OWNER_LIMIT_REACHED');
    expect(create('owner limit, room for the node only: a tombstone at the loc itself').refused?.code).toBe('OWNER_LIMIT_REACHED');
    expect(create('owner limit, room for the node and its parents: a stage prompt').wrote?.added).toBe(3);
    expect(create('owner limit, room for the node only: a loc of no family').wrote?.added).toBe(1);
  });
});

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

/**
 * Put a record in the slot for one test, with every other slot filled as the composition fills it. The register lets
 * the provider that holds a slot provide again, so the stand-in goes in under the composition's name.
 */
function fillWith(parents: ContainerParents): void {
  restore?.(); // a second stand-in in one test replaces the first; the fillers of the setup come back after the test
  restore = coreNeeds.clearForTests();
  provideCoreNeeds();
  coreNeeds.provide('containerParents', 'chatbot', () => parents);
}

/** A stand-in that records every ask (the memory as asked, and the locs) and answers the chatbot record's answer, or what `answer` says. */
function recording(answer: Partial<ContainerParents> = {}): { asked: Array<[string, string, readonly string[]]>; parents: ContainerParents } {
  const asked: Array<[string, string, readonly string[]]> = [];
  return {
    asked,
    parents: {
      missing: async (tx, memoryId, locs) => { asked.push(['missing', memoryId, [...locs]]); return (answer.missing ?? chatbotContainerParents.missing)(tx, memoryId, locs); },
      create: async (tx, memoryId, locs, createdBy) => { asked.push(['create', memoryId, [...locs]]); return (answer.create ?? chatbotContainerParents.create)(tx, memoryId, locs, createdBy); },
      seed: async (tx, memoryId, createdBy) => { asked.push(['seed', memoryId, []]); return (answer.seed ?? chatbotContainerParents.seed)(tx, memoryId, createdBy); },
    },
  };
}

describe('#6153 who answers which parents a write adds', () => {
  it('the composition names `chatbot` and its record, and fills the slot again after it was emptied', () => {
    expect(coreNeeds.providers().containerParents).toEqual(['chatbot']);
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().containerParents).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().containerParents).toEqual(['chatbot']);
    expect(coreNeeds.use('containerParents')()).toBe(chatbotContainerParents);
  });

  it('is one module: a second module that provides is refused, so load order never decides who answers', () => {
    expect(() => coreNeeds.provide('containerParents', 'another', () => NO_CONTAINER_PARENTS)).toThrow(NeedsSlotTakenError);
  });
});

describe('#6153 the writer asks the slot, only for a fresh insert or a revive, and writes and counts what it answers', () => {
  it('through the slot every case writes as recorded; a new node asks `missing` with its loc, then `create` with that answer', async () => {
    const r = recording();
    fillWith(r.parents);
    expect(await askAll()).toEqual(RECORDED);
    // Every ask names one loc of a case, and every `create` follows a `missing` that answered exactly its locs.
    for (const [i, [member, , locs]] of r.asked.entries()) {
      if (member === 'missing') expect(locs).toHaveLength(1);
      else expect(r.asked[i - 1]![0]).toBe('missing');
    }
    expect(r.asked.filter(([m]) => m === 'create').map(([, , locs]) => locs)).toContainEqual(['prompts', 'prompts:x']);
  }, 300_000);

  it('asks nothing for an update of a live node, or a create refused at the loc a live node holds', async () => {
    const r = recording();
    fillWith(r.parents);
    const name = 'a live node at the loc itself: a stage prompt';
    expect(await askAll([name])).toEqual({ [name]: RECORDED[name] });
    expect(r.asked).toEqual([]);
  }, 60_000);

  it('asks nothing for an upsert onto a live node (the mode the platform\'s run tools write in)', async () => {
    const r = recording();
    fillWith(r.parents);
    const c: Case = { loc: 'prompts:x:y', setup: live('prompts:x:y', 'old') };
    const p = await place(c, 'upsertlive');
    await writeNodeCore({ memoryId: p.memoryId, loc: c.loc, name: 'written', content: 'body' } as never, ctx(), 'upsert',
      { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(null) });
    expect(r.asked).toEqual([]);
    expect(await held(p.memoryId, c.loc)).toEqual(['prompts:x:y']);
  }, 60_000);

  it('the parents carry the author the writer stamps on its node', async () => {
    const c: Case = { loc: 'prompts:x:y' };
    const p = await place(c, 'author');
    await M.createNode!({}, { input: { memoryRef: p.memoryId, loc: c.loc, name: 'written', content: 'body' } }, ctx());
    const rows = await db.node.findMany({ where: { memoryId: p.memoryId }, select: { loc: true, createdBy: true }, orderBy: { loc: 'asc' } });
    const node = rows.find((r) => r.loc === c.loc)!;
    expect(node.createdBy).not.toBeNull();
    expect(rows.map((r) => [r.loc, r.createdBy])).toEqual([['prompts', node.createdBy], ['prompts:x', node.createdBy], ['prompts:x:y', node.createdBy]]);
  }, 60_000);

  it('asks for a revive of a tombstone at the loc', async () => {
    const r = recording();
    fillWith(r.parents);
    const name = 'a tombstone at the loc itself: a stage prompt';
    expect(await askAll([name])).toEqual({ [name]: RECORDED[name] });
    expect(r.asked.map(([m, , locs]) => [m, locs])).toEqual([
      ['missing', ['prompts:x:y']], ['create', ['prompts', 'prompts:x']],
      ['missing', ['prompts:x:y']], ['create', ['prompts', 'prompts:x']],
    ]);
  }, 60_000);

  it('the parents the slot answers are what is written, and the owner limit counts them', async () => {
    const answered: ContainerParents = {
      missing: async (_tx, _memoryId, locs) => (locs[0] === 'notes:x:y' ? ['notes', 'notes:x'] : []),
      create: async (tx, memoryId, locs) => {
        await tx.node.createMany({ data: locs.map((loc) => ({ id: generateId(), memoryId, loc, name: `stand-in ${loc}`, nodeType: 'system' })) });
      },
      seed: async () => [],
    };
    fillWith(answered);
    const c: Case = { mem: 'know', loc: 'notes:x:y' };
    const wrote = await run('createNode', c, await place(c, 'answered'));
    expect(wrote).toEqual({ wrote: { added: 3, holds: [
      'notes (system, "stand-in notes", content null, role null)', 'notes:x (system, "stand-in notes:x", content null, role null)', 'notes:x:y',
    ] } });
    const tight: Case = { ...c, headroom: 2 };
    const refused = await run('createNode', tight, await place(tight, 'answeredtight'));
    expect(refused).toEqual({ refused: { code: 'OWNER_LIMIT_REACHED', message: 'This organization has reached its limit of 2 nodes.' } });
  }, 60_000);

  it('a fault either member throws reaches the caller, and nothing is written', async () => {
    const fault = new TypeError('a fault, not an answer');
    for (const member of ['missing', 'create'] as const) {
      fillWith(recording({ [member]: async () => { throw fault; } }).parents);
      const c: Case = { loc: 'prompts:x:y' };
      const p = await place(c, `fault${member}`);
      const before = await totals();
      await expect(M.createNode!({}, { input: { memoryRef: p.memoryId, loc: c.loc, name: 'f', content: 'b' } }, ctx())).rejects.toBe(fault);
      expect(await totals()).toEqual(before);
    }
  }, 60_000);
});

describe('#6153 the parents are written in the write\'s own transaction', () => {
  // SECURITY P3-1 on #6432 (Rook): the fault test above throws before anything is written, so a filler that wrote the
  // parents outside the write's transaction failed no test. Here `create` writes through the real filler, then throws:
  // the write must roll back the parents with it.
  it('a fault after the parents were written rolls them back with the node', async () => {
    const fault = new TypeError('a fault after the parents were written');
    fillWith({
      missing: chatbotContainerParents.missing,
      create: async (tx, memoryId, locs, createdBy) => { await chatbotContainerParents.create(tx, memoryId, locs, createdBy); throw fault; },
      seed: chatbotContainerParents.seed,
    });
    const c: Case = { loc: 'prompts:x:y' };
    const p = await place(c, 'txfault');
    const before = await totals();
    await expect(M.createNode!({}, { input: { memoryRef: p.memoryId, loc: c.loc, name: 'f', content: 'b' } }, ctx())).rejects.toBe(fault);
    expect(await totals()).toEqual(before);
    expect(await held(p.memoryId, c.loc)).toEqual([]);
  }, 60_000);
});

describe('#6153 with nothing filling the slot', () => {
  it('the server still starts, and the slot answers its stated default: no parent', async () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).not.toContain('core.containerParents');
    expect(coreNeeds.use('containerParents')()).toBe(NO_CONTAINER_PARENTS);
    expect(await NO_CONTAINER_PARENTS.missing(db, 'any', ['prompts:x:y'])).toEqual([]);
  });

  it('a process that did not load the composition is refused at the ask', async () => {
    restore = uncomposeNeedsForTests();
    await expect(missingContainerParents(db, 'any', ['prompts:x:y'])).rejects.toThrow(NeedsNotComposedError);
    await expect(missingContainerParents(db, 'any', ['prompts:x:y'])).rejects.toThrow(/core\.containerParents/);
  });
});

/** A writer-added parent as `held` writes it: an empty `system` node with no role. A row a case put there has content. */
const ADDED_PARENT = / \(system, ".*", content null, role null\)$/;

describe('#6153 a server composed without the chatbot side', () => {
  it('writes the node alone: no parent added, nothing refused for the parents, every other answer as recorded', async () => {
    fillWith(NO_CONTAINER_PARENTS);
    const got = await askAll();
    const expected = JSON.parse(JSON.stringify(RECORDED)) as Record<string, Record<Door, any>>;
    for (const answers of Object.values(expected)) {
      for (const a of Object.values(answers)) {
        if (!a.wrote) continue;
        const kept = (a.wrote.holds as string[]).filter((h) => !ADDED_PARENT.test(h));
        a.wrote.added -= a.wrote.holds.length - kept.length;
        a.wrote.holds = kept;
      }
    }
    // The two cases the owner limit refused for the parents' sake: with none to add, the node fits.
    for (const door of ['createNode', 'cloneNode'] as const) {
      expect(expected['owner limit, room for the node only: a stage prompt']![door].refused.code).toBe('OWNER_LIMIT_REACHED');
      expected['owner limit, room for the node only: a stage prompt']![door] = { wrote: { added: 1, holds: ['prompts:x:y'] } };
      expect(expected['owner limit, room for the node only: a tombstone at the loc itself']![door].refused.code).toBe('OWNER_LIMIT_REACHED');
      expected['owner limit, room for the node only: a tombstone at the loc itself']![door] = { wrote: { added: 0, holds: ['prompts:x:y'] } };
    }
    expect(got).toEqual(expected);
    // And the difference is real: the recording added parents in an Agent's system memory.
    expect(expected['system memory: a stage prompt']!.createNode).toEqual({ wrote: { added: 1, holds: ['prompts:x:y'] } });
  }, 300_000);
});
