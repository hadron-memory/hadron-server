/**
 * #1885 slice 2 — the effective system memory set (cor:dmo:050:14), computed
 * at the database: the chain, nearest-wins by loc, boot prompts never passed
 * down, read live. The read surfaces and their gate are pinned separately.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { descendantMemoriesInheriting, effectiveScope, findEffectiveNodeIdsByLoc, inheritedNodeIds, resolveInheritedEdges, retainEffective, systemMemoryChain } from './effectiveSystemMemory.js';

let n: number;
let org: { id: string; urn: string };

type Ag = { id: string; urn: string; mem: string };

async function agent(slug: string, base?: Ag): Promise<Ag> {
  const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: `${slug} system`, urn: `${org.urn}:${slug}-system` } });
  const a = await db.agent.create({
    data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: base?.id ?? null },
  });
  return { id: a.id, urn: a.urn, mem: mem.id };
}

async function node(a: Ag, loc: string, data: { role?: string; deleted?: boolean; nodeType?: string } = {}): Promise<string> {
  const row = await db.node.create({
    data: { memoryId: a.mem, loc, name: loc, content: `${a.urn} ${loc}`, role: data.role ?? null, deletedAt: data.deleted ? new Date() : null, ...(data.nodeType ? { nodeType: data.nodeType } : {}) },
  });
  return row.id;
}

const inherited = async (a: Ag) => {
  const map = await inheritedNodeIds(db, await systemMemoryChain(db, a.mem));
  return new Map([...map].map(([id, link]) => [id, link.agentId]));
};

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Eff', urn: `eff-${n}.example` }, select: { id: true, urn: true } });
});

describe('the chain', () => {
  it('is the memory\'s own Agent, then its bases, nearest first', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const go = await agent('go-engineer', backend);
    const chain = await systemMemoryChain(db, go.mem);
    expect(chain.map((l) => l.agentId)).toEqual([go.id, backend.id, engineer.id]);
    expect(chain.map((l) => l.memoryId)).toEqual([go.mem, backend.mem, engineer.mem]);
  });

  it('is just the memory itself for an Agent that extends nothing, and empty for a memory no Agent owns', async () => {
    const engineer = await agent('engineer');
    expect((await systemMemoryChain(db, engineer.mem)).map((l) => l.agentId)).toEqual([engineer.id]);
    const loose = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'loose', urn: `${org.urn}:loose` } });
    expect(await systemMemoryChain(db, loose.id)).toEqual([]);
  });
});

describe('S1 — a child\'s own node replaces the base\'s at the same loc; the rest comes through', () => {
  it('backend-engineer inherits engineer\'s release process, never engineer\'s tasks:open-pr', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const baseTask = await node(engineer, 'tasks:open-pr');
    const release = await node(engineer, 'processes:release', { role: 'process.release' });
    await node(backend, 'tasks:open-pr');
    const got = await inherited(backend);
    expect(got.get(release)).toBe(engineer.id);
    expect(got.has(baseTask)).toBe(false);
    expect(await descendantMemoriesInheriting(db, { id: release, memoryId: engineer.mem, loc: 'processes:release', role: 'process.release' })).toEqual([backend.mem]);
    expect(await descendantMemoriesInheriting(db, { id: baseTask, memoryId: engineer.mem, loc: 'tasks:open-pr', role: null })).toEqual([]);
  });
});

describe('S2 — read live', () => {
  it('a base\'s new node, or a child deleting its override, shows on the next read', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const baseTask = await node(engineer, 'tasks:open-pr');
    const own = await node(backend, 'tasks:open-pr');
    expect((await inherited(backend)).has(baseTask)).toBe(false);
    await db.node.update({ where: { id: own }, data: { deletedAt: new Date() } });
    expect((await inherited(backend)).get(baseTask)).toBe(engineer.id);
    const later = await node(engineer, 'tasks:later');
    expect((await inherited(backend)).get(later)).toBe(engineer.id);
  });
});

describe('S3 — the nearest Agent wins', () => {
  it('go-engineer gets backend-engineer\'s tasks:review, not engineer\'s', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const go = await agent('go-engineer', backend);
    const far = await node(engineer, 'tasks:review');
    const near = await node(backend, 'tasks:review');
    const got = await inherited(go);
    expect(got.get(near)).toBe(backend.id);
    expect(got.has(far)).toBe(false);
    // Through the middle Agent, the far one is overridden by its own node.
    expect(await descendantMemoriesInheriting(db, { id: far, memoryId: engineer.mem, loc: 'tasks:review', role: null })).toEqual([]);
    expect(await descendantMemoriesInheriting(db, { id: near, memoryId: backend.mem, loc: 'tasks:review', role: null })).toEqual([go.mem]);
  });
});

describe('boot prompts are never inherited (ruling 2)', () => {
  it('a base\'s boot prompt is not passed down and hides nothing; a child\'s own boot prompt is its own', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const go = await agent('go-engineer', backend);
    const farPrompt = await node(engineer, 'prompts:boot', { role: 'boot-prompt' });
    const midPrompt = await node(backend, 'prompts:boot', { role: 'prompt.boot.compiled', nodeType: 'system' });
    const farOther = await node(engineer, 'notes:x');
    await node(backend, 'notes:x', { role: 'boot-prompt' });
    const got = await inherited(go);
    expect(got.has(farPrompt)).toBe(false);
    expect(got.has(midPrompt)).toBe(false);
    // backend's boot-prompt node at notes:x isn't a candidate, so engineer's notes:x comes through.
    expect(got.get(farOther)).toBe(engineer.id);
    expect(await descendantMemoriesInheriting(db, { id: farPrompt, memoryId: engineer.mem, loc: 'prompts:boot', role: 'boot-prompt' })).toEqual([]);
    expect((await descendantMemoriesInheriting(db, { id: farOther, memoryId: engineer.mem, loc: 'notes:x', role: null })).sort()).toEqual([go.mem]);
  });

  // #5453: a rule joined the boot-prompt family and is still inherited, as it was under `boot-prompt-rule`.
  // "Never inherited" means the boot prompt itself: a source, a compiled node, the bare role, an unknown sub-kind.
  it('#5453: a base\'s rule (prompt.boot.rule) IS passed down, by every read of the effective memory', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const go = await agent('go-engineer', backend);
    const rule = await node(engineer, 'boot:rules:core', { role: 'prompt.boot.rule', nodeType: 'system' });
    const source = await node(engineer, 'boot:source', { role: 'prompt.boot.source', nodeType: 'system' });
    const unknown = await node(engineer, 'boot:coordinator', { role: 'boot-prompt.coordinator' });
    const got = await inherited(go);
    expect(got.get(rule)).toBe(engineer.id);
    expect(got.has(source)).toBe(false);
    expect(got.has(unknown)).toBe(false);
    expect((await descendantMemoriesInheriting(db, { id: rule, memoryId: engineer.mem, loc: 'boot:rules:core', role: 'prompt.boot.rule' })).sort())
      .toEqual([backend.mem, go.mem].sort());
    expect(await descendantMemoriesInheriting(db, { id: source, memoryId: engineer.mem, loc: 'boot:source', role: 'prompt.boot.source' })).toEqual([]);
    // The batch lookup, the re-check a listing runs on rows it already fetched, and the single-row re-check agree.
    const batch = await findEffectiveNodeIdsByLoc(db, [{ memoryId: go.mem, inheritRoot: false }], 'boot:rules:core');
    expect(batch.get(`${go.mem}:false`)?.id).toBe(rule);
    expect((await findEffectiveNodeIdsByLoc(db, [{ memoryId: go.mem, inheritRoot: false }], 'boot:source')).get(`${go.mem}:false`)).toBeNull();
    const scope = await effectiveScope(db, [go.mem]);
    const kept = await retainEffective(db, [
      { id: rule, memoryId: engineer.mem, role: 'prompt.boot.rule' },
      { id: source, memoryId: engineer.mem, role: 'prompt.boot.source' },
    ], scope);
    expect(kept.map((r) => r.id)).toEqual([rule]);
    // A nearer Agent's own rule at the same loc wins: it is a candidate, so it overrides the base's for everyone below it.
    const nearRule = await node(backend, 'boot:rules:core', { role: 'prompt.boot.rule', nodeType: 'system' });
    const again = await inherited(go);
    expect(again.get(nearRule)).toBe(backend.id);
    expect(again.has(rule)).toBe(false);
    expect(await descendantMemoriesInheriting(db, { id: rule, memoryId: engineer.mem, loc: 'boot:rules:core', role: 'prompt.boot.rule' })).toEqual([]);
  });

  it.each([['prompt.boot.rule.house'], ['boot-prompt-rule'], ['boot-prompt-rule.house'], ['boot-prompt.rule']])(
    '#5461 Jonas part-3 P2-2 / #5464 Gustav P2: a base\'s rule sub-kind or legacy rule spelling (%s) IS passed down, in SQL and in TypeScript', async (role) => {
    const engineer = await agent('engineer');
    const go = await agent('go-engineer', engineer);
    const rule = await node(engineer, 'boot:rules:house', { role, nodeType: 'system' });
    const sub = await node(engineer, 'boot:worker', { role: 'prompt.boot.worker', nodeType: 'system' });
    const got = await inherited(go);
    expect(got.get(rule)).toBe(engineer.id);
    expect(got.has(sub)).toBe(false);
    const scope = await effectiveScope(db, [go.mem]);
    const kept = await retainEffective(db, [
      { id: rule, memoryId: engineer.mem, role },
      { id: sub, memoryId: engineer.mem, role: 'prompt.boot.worker' },
    ], scope);
    expect(kept.map((r) => r.id)).toEqual([rule]);
  });

  it('a child\'s own node at a base boot prompt\'s loc is simply the child\'s', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    await node(engineer, 'prompts:boot', { role: 'boot-prompt' });
    await node(backend, 'prompts:boot', { role: 'boot-prompt' });
    expect((await inherited(backend)).size).toBe(0);
  });
});

describe('what never comes through', () => {
  it('deleted base nodes, a retired base, and a cleared base', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const gone = await node(engineer, 'tasks:gone', { deleted: true });
    const live = await node(engineer, 'tasks:live');
    expect((await inherited(backend)).has(gone)).toBe(false);
    expect((await inherited(backend)).has(live)).toBe(true);
    await db.agent.update({ where: { id: backend.id }, data: { extendsAgentId: null } });
    expect((await inherited(backend)).size).toBe(0);
    expect(await descendantMemoriesInheriting(db, { id: live, memoryId: engineer.mem, loc: 'tasks:live', role: null })).toEqual([]);
  });

  it('a retired child inherits nothing and is no audience', async () => {
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const live = await node(engineer, 'tasks:live');
    await db.agent.update({ where: { id: backend.id }, data: { deletedAt: new Date() } });
    expect(await systemMemoryChain(db, backend.mem)).toEqual([]);
    expect(await descendantMemoriesInheriting(db, { id: live, memoryId: engineer.mem, loc: 'tasks:live', role: null })).toEqual([]);
  });
});

// #2801: pin actual row shape, rather than relying on a compile-only promise.
describe('inherited edge endpoint projection shapes', () => {
  const projections = [
    { name: 'bounded identity', identityOnly: true as const, maxResults: 4 },
    { name: 'bounded metadata', endpointMetadataOnly: true as const, maxResults: 4 },
    { name: 'unbounded metadata', endpointMetadataOnly: true as const },
    { name: 'bounded full', maxResults: 4 },
    { name: 'unbounded full' },
  ];
  it.each(projections.flatMap(projection => (['out', 'in'] as const).flatMap(direction =>
    [false, true].map(outside => ({ ...projection, direction, outside })),
  )))('$name $direction outside=$outside', async ({ name, direction, outside, ...projection }) => {
    const base = await agent('base');
    const child = await agent('child', base);
    const other = outside ? await agent('outside') : base;
    const anchor = await node(base, 'anchor');
    const endpointId = await node(other, 'endpoint');
    await db.edge.create({ data: {
      memoryId: base.mem, loc: 'projection-edge',
      sourceId: direction === 'out' ? anchor : endpointId,
      targetId: direction === 'out' ? endpointId : anchor,
    } });
    const rows = await resolveInheritedEdges(db, {
      nodeId: anchor, via: child.mem, direction, canReadMemory: async () => true,
      ...projection,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.endpoint.id).toBe(endpointId);
    const endpoint = rows[0]!.endpoint;
    if (name.includes('identity')) {
      expect(endpoint).not.toHaveProperty('name');
      expect(endpoint).not.toHaveProperty('content');
    } else if (name.includes('metadata')) {
      expect(endpoint).toHaveProperty('name', 'endpoint');
      expect(endpoint).not.toHaveProperty('content');
    } else {
      expect(endpoint).toHaveProperty('content', `${other.urn} endpoint`);
    }
  });
});
