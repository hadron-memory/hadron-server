/**
 * #6153: pins for the fence `core`'s write doors ask through the register of access rules (`core/needs.ts`,
 * `writeAuthorityLocks`) and for the one fenced member of `installedRow`, which the decision table cannot see (it
 * decides on the request's client, where nothing is locked) and whose omission most other tests survive (the in-gate
 * fence re-takes the same locks later, so dropping the first call changes only the ORDER of the locks).
 *
 * - Each door below asks the fence inside its own transaction, with the memories it writes: the node restore (the
 *   recovery door, `recoveryMutations.restoreNode`), a task update that merges its properties and `updateNodeProperties`
 *   (`updateNodePropertiesWith`) (`first`), the edge doors, the node delete, the clone, the two revision doors, the
 *   search and replace, the node merge, the node move and the retired replaceSubtree (`allFirst`), and the content
 *   validation report asks for the anchors it passes to its own ordered acquisition (`anchors`). The move's planning
 *   call (`planNodeMove`) asks nothing: a plan reserves nothing.
 * - `platform`'s `anchors` names the App, its Agent, its organization and the caller for an install memory.
 * - `platform`'s `installedRow.fencedAudience`, on a transaction client, holds the App row `FOR SHARE` until that
 *   transaction ends: another connection cannot lock it for update meanwhile.
 *
 * No module is mocked; the register is swapped for a recording copy of `platform`'s record and restored after each test.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { coreNeeds, type MemoryAccessRules } from '../../modules/core/needs.js';
import { withoutRequestCaches, type Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { platformMemoryAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';

const tag = `walpin6153-${generateId().slice(-8).toLowerCase()}`;
const w: Record<string, string> = {};
const M = resolvers.Mutation as unknown as Record<string, (parent: unknown, args: unknown, ctx: Context) => Promise<any>>;
const ctxOf = (userId: string, roles: string[] = ['READER']) => ({ db, userId, roles, clientId: `user:${userId}` }) as unknown as Context;
const writer = () => ctxOf(w.writer!);

type Call = { member: string; inTx: boolean; ids: string[] };
let calls: Call[] = [];
let restore: (() => void) | null = null;

/** `platform`'s record, recording every ask of the fence: which member, on a transaction client or not, for which memories. */
function recording(anchorsFault?: Error): MemoryAccessRules {
  const p = platformMemoryAccessRules.writeAuthorityLocks;
  const inTx = (client: unknown) => typeof (client as { $transaction?: unknown }).$transaction !== 'function';
  return {
    ...platformMemoryAccessRules,
    writeAuthorityLocks: {
      first: (ask) => { calls.push({ member: 'first', inTx: inTx(ask.tx), ids: [ask.memoryId] }); return p.first(ask); },
      allFirst: (ask) => { calls.push({ member: 'allFirst', inTx: inTx(ask.tx), ids: [...ask.memoryIds] }); return p.allFirst(ask); },
      anchors: (ask) => {
        calls.push({ member: 'anchors', inTx: inTx(ask.db), ids: [ask.memoryId] });
        return anchorsFault ? Promise.reject(anchorsFault) : p.anchors(ask);
      },
    },
  };
}
function swap(rules: MemoryAccessRules) {
  const was = coreNeeds.use('memoryAccessRules');
  coreNeeds.provide('memoryAccessRules', 'platform', () => rules);
  restore = () => coreNeeds.provide('memoryAccessRules', 'platform', was);
}
const asked = (member: string, ids: string[]) =>
  calls.some((c) => c.member === member && c.inTx && [...c.ids].sort().join() === [...ids].sort().join());

async function node(loc: string, extra: Record<string, unknown> = {}): Promise<string> {
  const id = generateId();
  await db.node.create({ data: { id, memoryId: w.memory!, loc, name: loc, content: loc, ...extra } as never });
  return id;
}

beforeAll(async () => {
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } });
  w.org = org.id;
  for (const [name, role] of [['writer', 'CONTRIBUTOR'], ['admin', 'ADMIN']] as const) {
    w[name] = (await db.user.create({ data: { handle: `${tag}-${name}` } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: w[name]!, role } });
  }
  w.memory = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, class: 'knowledge', visibility: 'ORGANIZATION', name: 'k', urn: `${tag}-o:k` } })).id;
  w.agent = (await db.agent.create({ data: { id: generateId(), name: 'a', urn: `${tag}-o:a`, organizationId: org.id } })).id;
  w.app = (await db.app.create({ data: { id: generateId(), name: `${tag}-app`, urn: `${tag}-o:app`, organizationId: org.id } })).id;
  await db.appAgent.create({ data: { appId: w.app, agentId: w.agent } });
  w.install = (await db.memory.create({ data: {
    id: generateId(), organizationId: org.id, class: 'system', appId: w.app, installOfAgentId: w.agent, isInstallMemory: true,
    name: 'install', urn: `${tag}-o:install`,
  } as never })).id;
  w.validation = await node('validate-task', { isRunnable: true });
}, 120_000);

afterEach(() => { restore?.(); restore = null; calls = []; });

afterAll(async () => {
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.appAgent.deleteMany({ where: { appId: w.app } });
  await db.app.deleteMany({ where: { id: w.app } });
  await db.agent.deleteMany({ where: { id: w.agent } });
  await db.orgMember.deleteMany({ where: { organizationId: w.org } });
  await db.organization.deleteMany({ where: { id: w.org } });
  await db.user.deleteMany({ where: { handle: { startsWith: tag } } });
});

describe('each door asks the fence inside its own transaction, for the memories it writes', () => {
  it('the node restore asks `first`', async () => {
    const retained = await node('retained', { deletedAt: new Date('2026-01-01') });
    swap(recording());
    expect(await M.restoreNode!({}, { nodeRef: retained }, writer())).toMatchObject({ deletedAt: null });
    expect(asked('first', [w.memory!])).toBe(true);
  });

  it('createEdge, updateEdge and deleteEdge ask `allFirst`', async () => {
    const [a, b] = [await node('edge-a'), await node('edge-b')];
    swap(recording());
    const edge = await M.createEdge!({}, { sourceRef: a, targetRef: b, name: 'related' }, writer());
    expect(asked('allFirst', [w.memory!, w.memory!])).toBe(true);
    calls = [];
    await M.updateEdge!({}, { edgeRef: edge.id, description: 'changed' }, writer());
    expect(asked('allFirst', [w.memory!])).toBe(true);
    calls = [];
    expect(await M.deleteEdge!({}, { edgeRef: edge.id }, writer())).toBe(true);
    expect(asked('allFirst', [w.memory!])).toBe(true);
  });

  it('deleteNode asks `allFirst`, and so does a repeated delete of a node already deleted', async () => {
    const gone = await node('gone');
    swap(recording());
    expect(await M.deleteNode!({}, { nodeRef: gone }, writer())).toBe(true);
    expect(asked('allFirst', [w.memory!])).toBe(true);
    calls = [];
    expect(await M.deleteNode!({}, { nodeRef: gone }, writer())).toBe(true);
    expect(asked('allFirst', [w.memory!])).toBe(true);
  });

  it('cloneNode asks `allFirst` for its source and destination memories', async () => {
    const source = await node('clone-source');
    swap(recording());
    await M.cloneNode!({}, { sourceRef: source, targetUrn: `${tag}-o:k:clone-copy` }, writer());
    expect(asked('allFirst', [w.memory!, w.memory!])).toBe(true);
  });

  it('restoreNodeRevision and deleteNodeRevision ask `allFirst`', async () => {
    const id = await node('history');
    const revision = async (revNo: number) => (await db.nodeRevision.create({ data: {
      nodeId: id, memoryId: w.memory, loc: 'history', name: 'history', content: `older ${revNo}`, revNo, tags: [],
    } as never })).id;
    const [first, second] = [await revision(101), await revision(102)];
    swap(recording());
    await M.restoreNodeRevision!({}, { nodeRevRef: first }, writer());
    expect(asked('allFirst', [w.memory!, w.memory!])).toBe(true);
    calls = [];
    expect(await M.deleteNodeRevision!({}, { nodeRevRef: second }, writer())).toBe(true);
    expect(asked('allFirst', [w.memory!])).toBe(true);
  });

  it('a task update that merges its properties asks `first` in the transaction that reads the stored bag', async () => {
    const task = await M.createTaskNode!({}, {
      input: { memoryRef: w.memory, loc: 'tasks:merge', name: 'Merge', isRunnable: true, properties: { keep: 'me' } },
    }, writer());
    swap(recording());
    await M.updateTaskNode!({}, { input: { ref: task.id, properties: { added: 1 } }, mergeExports: true }, writer());
    expect((await db.node.findUniqueOrThrow({ where: { id: task.id } })).properties).toMatchObject({ keep: 'me', added: 1 });
    expect(asked('first', [w.memory!])).toBe(true);
  });

  it('searchReplaceInNodes asks `allFirst` when it applies', async () => {
    const id = await node('replace', { content: 'needle6153 in a haystack' });
    swap(recording());
    await M.searchReplaceInNodes!({}, {
      input: { nodeRefs: [id], fields: ['content'], oldText: 'needle6153', newText: 'pin', dryRun: false },
    }, writer());
    expect((await db.node.findUniqueOrThrow({ where: { id } })).content).toBe('pin in a haystack');
    expect(asked('allFirst', [w.memory!])).toBe(true);
  });

  it('mergeNodes asks `allFirst` for the memories of its source and target', async () => {
    const [source, target] = [await node('merge-source'), await node('merge-target')];
    swap(recording());
    await M.mergeNodes!({}, { input: { source, target } }, writer());
    expect(asked('allFirst', [w.memory!])).toBe(true);
  });

  it('replaceSubtree asks `allFirst` before it refuses as retired', async () => {
    swap(recording());
    await expect(M.replaceSubtree!({}, { memoryId: w.memory }, writer())).rejects.toMatchObject({ extensions: { code: 'REPLACE_SUBTREE_RETIRED' } });
    expect(asked('allFirst', [w.memory!])).toBe(true);
  });

  // #6153 follow-up (BLIND's P3 on #6351: fence sites with no pin).
  it('moveNode asks `allFirst` for its source and destination memories; planNodeMove, the planning call, asks nothing', async () => {
    const source = await node('move-source');
    swap(recording());
    const plan = await M.planNodeMove!({}, { sourceRef: source, targetUrn: `${tag}-o:k:move-planned` }, writer());
    expect(plan).toBeTruthy();
    expect(calls).toEqual([]);
    expect((await db.node.findUniqueOrThrow({ where: { id: source } })).loc).toBe('move-source');
    await M.moveNode!({}, { sourceRef: source, targetUrn: `${tag}-o:k:move-moved` }, writer());
    expect((await db.node.findUniqueOrThrow({ where: { id: source } })).loc).toBe('move-moved');
    expect(asked('allFirst', [w.memory!, w.memory!])).toBe(true);
  });

  it('updateNodeProperties (updateNodePropertiesWith) asks `first` in the transaction that reads the stored bag', async () => {
    const id = await node('props', { properties: { keep: 'me' } });
    swap(recording());
    await M.updateNodeProperties!({}, { nodeRef: id, properties: { added: 1 } }, writer());
    expect((await db.node.findUniqueOrThrow({ where: { id } })).properties).toMatchObject({ keep: 'me', added: 1 });
    expect(calls).toEqual([{ member: 'first', inTx: true, ids: [w.memory] }]);
  });

  it('the content validation report asks `anchors` on the request\'s client, and what it throws reaches the caller', async () => {
    const doc = await node('doc');
    const fault = new Error('anchors asked');
    swap(recording(fault));
    await expect(M.recordNodeContentValidationReport!({}, {
      nodeRef: doc, nodeRevision: 1, validationTaskRef: w.validation, validationTaskRevision: 1, outcome: 'PASS',
    }, writer())).rejects.toBe(fault);
    expect(calls).toEqual([{ member: 'anchors', inTx: false, ids: [w.memory] }]);
  });
});

describe('platform\'s fence', () => {
  it('names the App, its Agent, its organization and the caller as the anchors of an install memory', async () => {
    const anchors = await platformMemoryAccessRules.writeAuthorityLocks.anchors({ db, caller: { userId: w.admin! }, memoryId: w.install! });
    expect(anchors).toEqual([
      { kind: 'app', id: w.app }, { kind: 'agent', id: w.agent }, { kind: 'org', id: w.org }, { kind: 'user', id: w.admin },
    ]);
    expect(await platformMemoryAccessRules.writeAuthorityLocks.anchors({ db, caller: { userId: w.admin! }, memoryId: w.memory! })).toEqual([]);
  });

  it('installedRow.fencedAudience on a transaction client holds the App row until the transaction ends', async () => {
    const row = await db.memory.findUniqueOrThrow({ where: { id: w.install! } });
    const rollback = new Error('rollback');
    let blocked: unknown = null;
    await expect(db.$transaction(async (tx) => {
      const audience = await platformMemoryAccessRules.installedRow.fencedAudience({ ctx: withoutRequestCaches(ctxOf(w.admin!), tx), row });
      expect(audience).toMatchObject({ write: true, delete: true });
      // Another connection: the App row is held FOR SHARE by this transaction, so a lock for update cannot be had now.
      blocked = await db.$transaction(async (other) => {
        await other.$executeRaw`SET LOCAL lock_timeout = '200ms'`;
        await other.$queryRaw`SELECT id FROM apps WHERE id = ${w.app} FOR UPDATE`;
      }).then(() => null, (e: unknown) => e);
      throw rollback;
    }, { timeout: 60_000 })).rejects.toBe(rollback);
    expect(String((blocked as Error | null)?.message ?? blocked)).toMatch(/lock timeout|55P03/i);
    // After the transaction, the row is free again.
    await db.$transaction(async (other) => { await other.$queryRaw`SELECT id FROM apps WHERE id = ${w.app} FOR UPDATE`; });
  });
});
