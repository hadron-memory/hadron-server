/**
 * #6153 — pins on the two approval doors (`approveNode`, `approveMemoryNodes`) and the boot-prompt and question rules
 * they apply, taken on the code as it stands before the doors move from `core` to `platform`, so the move can be shown
 * to change nothing:
 *
 * - the single door's boot-prompt refusal: its exact text, and extensions of exactly `code` and `op: 'approve'` (no
 *   `nodeRef`, unlike every other approval refusal);
 * - the conditional row lock: a placed boot-prompt gate that refuses locks the node row BEFORE the revision reconcile
 *   (so a role changed by a writer the approval waited for is judged), and a gate that is not placed, or does not
 *   refuse, takes no lock there (the approval waits only at the reconcile's own lock);
 * - the bulk receipt: `skippedBootPrompts` in JavaScript code-unit order, `skippedQuestions` in the database's `loc`
 *   order, each capped at 50 while the counts stay whole;
 * - a skipped placeholder still gets its reconcile revision in bulk (a skipped boot prompt gets none: 2043 pins that);
 * - the writer with no question gate: a question log and a question are refused with their own texts, the log first.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { approveNodeInTransaction, NodeApprovalRefusal } from '../../../../core/lib/nodeApproval.js';
import { nodeApprovalJudges } from '../../../lib/nodeApprovalJudges.js';
import type { BootPromptApprovalGate } from '../../../lib/bootPromptApproval.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

const WORKER_SESSION_TEXT =
  'BOOT_PROMPT_WORKER_SESSION_REFUSED: a worker session approves a boot prompt only under a signed batch grant naming that compiled node; otherwise its manager does it as themselves.';

let orgId: string;
let admin: { id: string };
let writer: { id: string };
let agentMemId: string;
let groupId: string;
let workerId: string;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'ad-org', urn: 'ad6153' } })).id;
  admin = await db.user.create({ data: { id: generateId(), name: 'admin', handle: `ad-admin-${generateId().slice(-6)}` } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin.id, role: 'ADMIN' } });
  writer = await db.user.create({ data: { id: generateId(), name: 'writer', handle: `ad-writer-${generateId().slice(-6)}` } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: writer.id, role: 'CONTRIBUTOR' } });
  agentMemId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'agent-sys', urn: 'ad6153:agent-sys', organizationId: orgId } })).id;
  const agent = await db.agent.create({ data: { id: generateId(), name: 'Agent', urn: 'ad6153:agent', organizationId: orgId, systemMemoryId: agentMemId } });
  const { app } = await createDbAppWithKey(db, 'ad-app', orgId);
  await createDbAppAgent(db, app.id, agent.id);
  workerId = (await db.worker.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, name: 'Iris', slug: 'iris', signature: '', trailer: '' } })).id;
  groupId = (await db.memory.create({ data: { id: generateId(), class: 'group', visibility: 'GROUP', name: 'group', urn: 'ad6153:group', organizationId: orgId } })).id;
  await db.memoryMember.create({ data: { memoryId: groupId, userId: writer.id, role: 'writer' } });
});

const ctxOf = (userId: string) => ({ db, userId, roles: [], clientId: `user:${userId}` }) as unknown as Context;
const asWorker = <T>(fn: () => Promise<T>) => runAsActor({ workerId, agentId: null }, fn);
const node = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: `text of ${loc}`, ...extra } });
const bootSource = (memoryId: string, loc: string) => node(memoryId, loc, { role: 'boot-prompt' });
const approve = (nodeId: string, ctx: Context) => M.approveNode(null, { nodeRef: nodeId }, ctx);
const bulk = (memoryId: string, ctx: Context) => M.approveMemoryNodes(null, { memoryRef: memoryId }, ctx);
const errorOf = async (p: Promise<unknown>): Promise<unknown> => {
  try { await p; } catch (e) { return e; }
  throw new Error('expected a refusal');
};
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message; }
};

describe('the single door\'s boot-prompt refusal (#2043 mapping)', () => {
  it('BOOT_PROMPT_WORKER_SESSION_REFUSED: the gate\'s text, extensions of exactly code and op, no nodeRef', async () => {
    const n = await bootSource(agentMemId, 'boot:source');
    const e = await asWorker(() => errorOf(approve(n.id, ctxOf(admin.id))));
    expect(e).toBeInstanceOf(GraphQLError);
    const g = e as GraphQLError;
    expect(g.message).toBe(WORKER_SESSION_TEXT);
    expect(g.extensions).toEqual({ code: 'BOOT_PROMPT_WORKER_SESSION_REFUSED', op: 'approve' });
    expect('nodeRef' in g.extensions).toBe(false);
  });

  it('every other approval refusal carries the nodeRef it was asked about (the contrast the boot mapping departs from)', async () => {
    const n = await node(groupId, 'notes:placeholder', { isPlaceholder: true });
    const e = (await errorOf(approve(n.id, ctxOf(writer.id)))) as GraphQLError;
    expect(e.extensions).toEqual({ code: 'NODE_IS_PLACEHOLDER', nodeRef: n.id });
  });
});

/** Hold the node row under FOR UPDATE until released; `edit` runs under the lock first. */
async function holdRow(id: string, edit?: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const done = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${id} FOR UPDATE`;
    if (edit) await edit(tx);
    locked();
    await gate;
  }, { timeout: 20_000 });
  await isLocked;
  return { release, done };
}

/** The statement the (one) backend of this database blocked on a lock is running. */
async function waitingStatement(timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await db.$queryRaw<Array<{ query: string }>>`
      SELECT query FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
    if (rows.length > 0) {
      expect(rows).toHaveLength(1);
      return rows[0]!.query.replace(/\s+/g, ' ').trim();
    }
    if (Date.now() > deadline) throw new Error('no backend blocked on a lock');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const GATE_LOCK = /^SELECT id, memory_id, loc, role, node_type FROM nodes WHERE id = \$1 AND memory_id = \$2 AND deleted_at IS NULL FOR UPDATE$/;
const RECONCILE_LOCK = /^SELECT "id" FROM "nodes" WHERE "id" = \$1 FOR UPDATE$/;

describe('the boot-prompt gate\'s conditional row lock (#2043: judged on the locked row)', () => {
  it('placed and refused: the approval waits at the gate\'s own lock, and judges the role a writer set meanwhile', async () => {
    const n = await node(agentMemId, 'notes:soon-a-prompt');
    const held = await holdRow(n.id, (tx) => tx.node.update({ where: { id: n.id }, data: { role: 'boot-prompt' } }));
    const approving = asWorker(() => codeOf(approve(n.id, ctxOf(admin.id))));
    const waiting = await waitingStatement().finally(() => held.release());
    await held.done;
    expect(await approving).toBe('BOOT_PROMPT_WORKER_SESSION_REFUSED');
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).approvedAt).toBeNull();
    expect(waiting).toMatch(GATE_LOCK);
  });

  it('not placed: no lock at that point; the approval waits only at the reconcile\'s lock', async () => {
    const n = await bootSource(groupId, 'boot:plain-here');
    const held = await holdRow(n.id);
    const approving = codeOf(approve(n.id, ctxOf(writer.id)));
    const waiting = await waitingStatement().finally(() => held.release());
    await held.done;
    expect(await approving).toBe('NO_ERROR');
    expect(waiting).toMatch(RECONCILE_LOCK);
  });

  it('placed but not refused (the manager as themselves): no lock at that point either', async () => {
    const n = await bootSource(agentMemId, 'boot:source');
    const held = await holdRow(n.id);
    const approving = codeOf(approve(n.id, ctxOf(admin.id)));
    const waiting = await waitingStatement().finally(() => held.release());
    await held.done;
    expect(await approving).toBe('NO_ERROR');
    expect(waiting).toMatch(RECONCILE_LOCK);
  });
});

describe('the bulk receipt (approveMemoryNodes)', () => {
  it('skippedBootPrompts sorts by code unit; skippedQuestions keeps the database\'s loc order', async () => {
    for (const loc of ['boot:b', 'boot:B', 'boot:a']) await bootSource(agentMemId, loc);
    for (const loc of ['q:b', 'q:B', 'q:a']) await node(agentMemId, loc, { role: 'question' });
    const r = await asWorker(() => bulk(agentMemId, ctxOf(admin.id)));
    expect(r.skippedBootPrompts).toEqual(['boot:B', 'boot:a', 'boot:b']);
    expect(r.skippedBootPromptCount).toBe(3);
    const dbOrder = (await db.node.findMany({ where: { memoryId: agentMemId, role: 'question' }, orderBy: { loc: 'asc' }, select: { loc: true } })).map((x) => x.loc);
    expect(r.skippedQuestions).toEqual(dbOrder);
    // On a C-collation cluster the two orders coincide, so only the equalities can be shown there.
    const codeUnitOrder = [...dbOrder].sort();
    if (dbOrder.join('\n') !== codeUnitOrder.join('\n')) expect(r.skippedQuestions).not.toEqual(codeUnitOrder);
    expect(r.skippedQuestionCount).toBe(3);
  });

  it('caps both lists at 50 and keeps both counts whole', async () => {
    const pad = (i: number) => String(i).padStart(2, '0');
    for (let i = 0; i < 51; i++) await bootSource(agentMemId, `boot:p${pad(i)}`);
    for (let i = 0; i < 51; i++) await node(agentMemId, `q:p${pad(i)}`, { role: i === 0 ? 'question.log' : 'question' });
    const r = await asWorker(() => bulk(agentMemId, ctxOf(admin.id)));
    expect(r.skippedBootPromptCount).toBe(51);
    expect(r.skippedBootPrompts).toEqual(Array.from({ length: 50 }, (_, i) => `boot:p${pad(i)}`));
    expect(r.skippedQuestionCount).toBe(51);
    expect(r.skippedQuestions).toEqual(Array.from({ length: 50 }, (_, i) => `q:p${pad(i)}`));
    expect(r.approvedCount).toBe(0);
  }, 60_000);

  it('a skipped placeholder whose text drifted gets its reconcile revision (the gate\'s refusal comes before the reconcile, the placeholder\'s after)', async () => {
    const p = await node(groupId, 'notes:placeholder', { isPlaceholder: true });
    await db.$executeRaw`UPDATE nodes SET content = 'drifted outside the writer' WHERE id = ${p.id}`;
    const before = await db.node.findUniqueOrThrow({ where: { id: p.id } });
    const revisions = await db.nodeRevision.count({ where: { nodeId: p.id } });
    const r = await bulk(groupId, ctxOf(writer.id));
    expect(r.skippedPlaceholders).toEqual(['notes:placeholder']);
    const after = await db.node.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.revSeq).toBe(before.revSeq + 1);
    expect(await db.nodeRevision.count({ where: { nodeId: p.id } })).toBe(revisions + 1);
  });
});

describe('the approval writer\'s own refusals for the families (texts and details)', () => {
  const direct = (nodeId: string, memoryId: string, bootPromptGate: BootPromptApprovalGate = { placed: false }) =>
    db.$transaction((tx) => approveNodeInTransaction(tx, nodeId, {
      memoryId, approver: { userId: writer.id }, key: null, judges: nodeApprovalJudges({ bootPromptGate }),
    }));
  const refusalOf = async (p: Promise<unknown>) => {
    const e = await errorOf(p);
    expect(e).toBeInstanceOf(NodeApprovalRefusal);
    const r = e as NodeApprovalRefusal;
    return { code: r.code, message: r.message, details: r.details };
  };

  it('refuses a question log first, then a question, each with its own text; nothing is stamped', async () => {
    const log = await node(groupId, 'q', { role: 'question.log' });
    const q = await node(groupId, 'q:QA', { role: 'question' });
    expect(await refusalOf(direct(log.id, groupId))).toEqual({
      code: 'QUESTION_LOG_NOT_APPROVABLE', message: 'A question log holds settings, not a question; it is never approved.', details: {},
    });
    expect(await refusalOf(direct(q.id, groupId))).toEqual({
      code: 'QUESTION_NOT_APPROVABLE', message: 'A question is approved one at a time, by one of its deciders.', details: {},
    });
    expect(await db.node.count({ where: { id: { in: [log.id, q.id] }, approvedAt: { not: null } } })).toBe(0);
  });

  // BOOT_PROMPT_APPROVAL_FORBIDDEN is not reachable through the door today (no principal but the manager may write a placed
  // memory, so the write gate refuses first: 2043's "the gate decides on its own"), so its text is pinned here.
  it('a placed gate\'s refusal on a boot prompt: the gate\'s code, its text and op approve; nothing is stamped', async () => {
    const n = await bootSource(agentMemId, 'boot:source');
    expect(await refusalOf(direct(n.id, agentMemId, { placed: true, refusal: 'BOOT_PROMPT_APPROVAL_FORBIDDEN' }))).toEqual({
      code: 'BOOT_PROMPT_APPROVAL_FORBIDDEN',
      message: 'BOOT_PROMPT_APPROVAL_FORBIDDEN: a boot prompt here is approved only by whoever manages its Agent or App, as themselves.',
      details: { op: 'approve' },
    });
    expect(await refusalOf(direct(n.id, agentMemId, { placed: true, refusal: 'BOOT_PROMPT_WORKER_SESSION_REFUSED' }))).toEqual({
      code: 'BOOT_PROMPT_WORKER_SESSION_REFUSED', message: WORKER_SESSION_TEXT, details: { op: 'approve' },
    });
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).approvedAt).toBeNull();
  });

  it('a placed gate\'s refusal does not reach a node outside the boot-prompt family', async () => {
    const n = await node(agentMemId, 'notes:plain');
    const { node: approved } = await direct(n.id, agentMemId, { placed: true, refusal: 'BOOT_PROMPT_APPROVAL_FORBIDDEN' });
    expect(approved.approvedBy).toBe(writer.id);
  });
});
