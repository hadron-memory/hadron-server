/**
 * #5855 (cor:int:010:01, the #5640 root-page flag): the write doors that reach a root-page trigger answer a deadlock
 * (40P01) as their typed conflict or retry it; none hands the caller an internal error.
 *
 * #5833 (#5798) found that a deadlock raised INSIDE a typed query (an update whose trigger's `UPDATE memories` waits)
 * reaches Prisma as `PrismaClientUnknownRequestError` carrying `PostgresError { code: "40P01"`, not as P2010 or P2034, and
 * fixed the delete doors. This file pins the other doors that write `nodes.deleted_at` or `nodes.loc` on a slug-loc row:
 *
 *   GraphQL (map to the existing typed conflict):  createNode reviving a tombstone, mergeNodes deleting its source,
 *                                                  moveNode onto the slug loc, restoreNode.
 *   MCP (retry the whole transaction):             hadron_move_node overwriting the root page, hadron_create_node reviving it.
 *
 * The cycle is #5798's, forced, not hoped for: holder B (its own connection) takes the memory row FOR SHARE and keeps
 * its transaction open; the door writes the slug-loc row and its trigger's `UPDATE memories` waits on B (observed through
 * pg_blocking_pids, never a sleep); then B updates that same node row, which waits on the door. The door began waiting
 * first, so Postgres aborts the door. Each setup makes the trigger change the flag (the trigger functions update
 * `memories` only when it changes): the flag is set for a clear, unset for a capture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../modules/auth/middleware/auth.js';

vi.mock('./writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<unknown>>;
const ORG = 'o5855';
const SLUG = 'm5855';

let memoryId: string;
let memoryUrn: string;
let adminId: string;
const opened: Client[] = [];

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: ORG, graphName: SLUG });
  memoryId = graph.id;
  memoryUrn = graph.urn;
  const admin = await db.user.create({ data: { id: generateId(), handle: `a5855-${generateId().slice(-6)}`, roles: ['READER'] } });
  adminId = admin.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
});

afterEach(async () => {
  for (const c of opened.splice(0)) { await c.query('ROLLBACK').catch(() => undefined); await c.end().catch(() => undefined); }
});

const ctx = () => ({ db, userId: adminId, roles: ['READER'] } as Context);
const mcp = () => createTestableMcpServer(
  { userId: adminId, roles: ['READER'], clientId: `user:${adminId}` } as AuthContext,
  { sessionId: `s-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } },
);

const flagOf = async () =>
  (await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { rootPageRemovedAt: true } })).rootPageRemovedAt;

/** A live root page at the slug loc; the flag is unset (a capture will change it). */
async function liveRoot(): Promise<string> {
  const id = (await createDbNode(db, { id: generateId(), loc: SLUG, memoryId, name: 'root' })).id;
  expect(await flagOf()).toBeNull();
  return id;
}

/** A soft-deleted root page at the slug loc; the capture trigger has set the flag (a clear will change it). */
async function tombstonedRoot(): Promise<string> {
  const id = await liveRoot();
  await db.node.update({ where: { id }, data: { deletedAt: new Date(), deletedBy: adminId } });
  expect(await flagOf()).not.toBeNull();
  return id;
}

/** Holder B: its own connection (the per-worker URL, never TEST_DATABASE_URL), the memory row held FOR SHARE. */
async function holdMemoryForShare(): Promise<{ client: Client; pid: number }> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  opened.push(client);
  await client.query('BEGIN');
  await client.query('SELECT id FROM memories WHERE id = $1 FOR SHARE', [memoryId]);
  const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  return { client, pid };
}

/** Wait until some backend is blocked by `holderPid` (the door reaching the trigger's UPDATE), never a sleep. */
async function waitUntilBlockedBy(holderPid: number): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const [row] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity a
      WHERE a.datname = current_database() AND ${holderPid}::int = ANY(pg_blocking_pids(a.pid))`;
    if (Number(row!.n) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no backend was ever blocked by holder pid ${holderPid}`);
}

/** Close the cycle: once the door waits on B's share lock, B updates the node row the door holds, then commits. */
async function closeCycle(b: { client: Client; pid: number }, nodeId: string): Promise<void> {
  await waitUntilBlockedBy(b.pid);
  await b.client.query('UPDATE nodes SET description = $1 WHERE id = $2', ['touched-by-b', nodeId]);
  await b.client.query('COMMIT');
}

/** Run the door against the cycle on `nodeId`; the holder must complete (the door, not B, is the victim). */
async function raceDoor<T>(nodeId: string, door: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  const b = await holdMemoryForShare();
  const [answer, holder] = await Promise.allSettled([door(), closeCycle(b, nodeId)]);
  expect(holder.status).toBe('fulfilled');
  return answer;
}

/** A GraphQL door's answer: rejected with exactly `code`, never INTERNAL_SERVER_ERROR or a raw 40P01. */
function expectTypedConflict(answer: PromiseSettledResult<unknown>, code: string): void {
  expect(answer.status).toBe('rejected');
  const err = (answer as PromiseRejectedResult).reason as { extensions?: { code?: string }; message?: string };
  expect(err.extensions?.code, `door answered ${err.message}`).toBe(code);
}

describe('#5855 GraphQL doors map a trigger deadlock to their typed conflict', () => {
  it('createNode reviving the root page tombstone answers MEMORY_WRITE_CONFLICT; the tombstone and flag stay', async () => {
    const rootId = await tombstonedRoot();
    const answer = await raceDoor(rootId, () =>
      M.createNode!({}, { input: { memoryRef: memoryId, loc: SLUG, name: 'root' } }, ctx()));
    expectTypedConflict(answer, 'MEMORY_WRITE_CONFLICT');
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).not.toBeNull();
    expect(await flagOf()).not.toBeNull();
  });

  it('mergeNodes hard-deleting the root page as its source answers MEMORY_WRITE_CONFLICT; nothing is deleted', async () => {
    const rootId = await liveRoot();
    const target = await createDbNode(db, { id: generateId(), loc: `${SLUG}:target`, memoryId, name: 'target' });
    const answer = await raceDoor(rootId, () =>
      M.mergeNodes!({}, { input: { source: rootId, target: target.id, deleteSource: true } }, ctx()));
    expectTypedConflict(answer, 'MEMORY_WRITE_CONFLICT');
    expect(await db.node.findUnique({ where: { id: rootId } })).not.toBeNull();
    expect(await flagOf()).toBeNull();
  });

  it('moveNode onto the slug loc answers MEMORY_WRITE_CONFLICT; the node stays where it was and the flag stays', async () => {
    const rootId = await tombstonedRoot();
    await db.node.delete({ where: { id: rootId } }); // no row at the slug loc; the flag stays set
    expect(await flagOf()).not.toBeNull();
    const mover = await createDbNode(db, { id: generateId(), loc: 'elsewhere', memoryId, name: 'elsewhere' });
    const answer = await raceDoor(mover.id, () =>
      M.moveNode!({}, { sourceRef: mover.id, targetUrn: `${memoryUrn}:${SLUG}` }, ctx()));
    expectTypedConflict(answer, 'MEMORY_WRITE_CONFLICT');
    expect((await db.node.findUniqueOrThrow({ where: { id: mover.id } })).loc).toBe('elsewhere');
    expect(await flagOf()).not.toBeNull();
  });

  it('restoreNode of the root page answers NODE_WRITE_CONFLICT; the tombstone and flag stay', async () => {
    const rootId = await tombstonedRoot();
    const answer = await raceDoor(rootId, () => M.restoreNode!({}, { nodeRef: rootId }, ctx()));
    expectTypedConflict(answer, 'NODE_WRITE_CONFLICT');
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).not.toBeNull();
    expect(await flagOf()).not.toBeNull();
  });
});

type ToolAnswer = { isError?: boolean; content?: Array<{ text?: string }> };

function expectToolSucceeded(answer: PromiseSettledResult<unknown>): void {
  expect(answer.status, String((answer as PromiseRejectedResult).reason)).toBe('fulfilled');
  const value = (answer as PromiseFulfilledResult<ToolAnswer>).value;
  expect(value.isError, JSON.stringify(value.content)).toBeFalsy();
  expect(JSON.stringify(value.content)).not.toMatch(/40P01|deadlock/i);
}

describe('#5855 MCP doors retry a trigger deadlock; both writers complete', () => {
  it('hadron_move_node overwriting the root page: the mover lands at the slug loc, the occupant is evicted, the flag ends clear', async () => {
    const rootId = await liveRoot();
    const mover = await createDbNode(db, { id: generateId(), loc: 'elsewhere', memoryId, name: 'elsewhere' });
    const answer = await raceDoor(rootId, () =>
      mcp().callTool('hadron_move_node', { urn: `${memoryUrn}:elsewhere`, targetUrn: `${memoryUrn}:${SLUG}`, overwrite: true }));
    expectToolSucceeded(answer);
    expect((await db.node.findUniqueOrThrow({ where: { id: mover.id } })).loc).toBe(SLUG);
    const evicted = await db.node.findUniqueOrThrow({ where: { id: rootId } });
    expect(evicted.deletedAt).not.toBeNull();
    expect(evicted.description).toBe('touched-by-b'); // B's write committed before the retried move
    expect(await flagOf()).toBeNull(); // captured by the eviction, cleared by the mover landing, in one transaction
  });

  it('hadron_create_node reviving the root page tombstone: the root page is live and the flag cleared', async () => {
    const rootId = await tombstonedRoot();
    const answer = await raceDoor(rootId, () =>
      mcp().callTool('hadron_create_node', { urn: `${memoryUrn}:${SLUG}`, name: 'root' }));
    expectToolSucceeded(answer);
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).toBeNull();
    expect(await flagOf()).toBeNull();
  });
});
