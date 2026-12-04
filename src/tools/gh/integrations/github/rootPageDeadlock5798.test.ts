/**
 * #5798 item 1 (cor:int:010:01, the #5640 root-page flag): a root-page delete must not surface a deadlock (40P01).
 *
 * The capture trigger (`hadron_root_page_removal_capture`, prisma/git-mirror-obligation-invariants.sql) runs
 * `UPDATE memories` when the root page's own row is deleted or soft-deleted. Both delete doors already hold the memory
 * row FOR SHARE, so that UPDATE upgrades the lock and waits on any other share holder. A writer that holds the memory
 * row FOR SHARE and then wants the root node's row closes a cycle: the door waits on the holder's share lock, the
 * holder waits on the door's node-row lock, and Postgres aborts one side.
 *
 * The cycle is forced, not hoped for: holder B (its own connection) takes the memory row FOR SHARE and keeps its
 * transaction open; the real door A runs and reaches the capture's UPDATE, which waits on B (observed through
 * pg_blocking_pids, never a sleep); then B updates the root node row, which waits on A. A began waiting first, so A's
 * deadlock check fires first and A is the side Postgres aborts. The door must retry its transaction (retryOnDeadlock)
 * rather than hand the 40P01 to the caller; B's update then completes, B commits, and the retried delete wins.
 * The run takes at least one deadlock_timeout (1 s). If B's own wait outlived A's by a stall over deadlock_timeout,
 * Postgres would abort B instead and the holder leg fails loud: that is a test-timing failure, not the door's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../composition/mcp/server.js';
import type { AuthContext } from '../../../../modules/auth/middleware/auth.js';
import * as pendingEdges from '../../../../modules/core/lib/pendingEdgePromotion.js';

vi.mock('./writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<unknown>>;
const ORG = 'o5798';
const SLUG = 'm5798';

let memoryId: string;
let memoryUrn: string;
let rootId: string;
let adminId: string;
const opened: Client[] = [];

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: ORG, graphName: SLUG });
  memoryId = graph.id;
  memoryUrn = graph.urn;
  const admin = await db.user.create({ data: { id: generateId(), handle: `a5798-${generateId().slice(-6)}`, roles: ['READER'] } });
  adminId = admin.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  rootId = (await createDbNode(db, { id: generateId(), loc: SLUG, memoryId, name: 'root' })).id;
});

afterEach(async () => {
  for (const c of opened.splice(0)) { await c.query('ROLLBACK').catch(() => undefined); await c.end().catch(() => undefined); }
});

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

/** Wait until some backend is blocked by `holderPid` (the door reaching the capture's UPDATE), never a sleep. */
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

/**
 * Close the cycle: once the door waits on B's share lock, B updates the root node row (waiting on the door's row lock),
 * then commits as soon as that update is granted. Returns B's settlement.
 */
async function closeCycle(b: { client: Client; pid: number }): Promise<void> {
  await waitUntilBlockedBy(b.pid);
  await b.client.query('UPDATE nodes SET name = $1 WHERE id = $2', ['renamed-by-b', rootId]);
  await b.client.query('COMMIT');
}

const flagOf = async () =>
  (await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { rootPageRemovedAt: true } })).rootPageRemovedAt;

describe('#5798 item 1: a root-page delete against a memory share holder does not surface 40P01', () => {
  it('GraphQL deleteNode: both writers complete, the root page ends deleted and the flag set', async () => {
    const b = await holdMemoryForShare();
    const ctx = { db, userId: adminId, roles: ['READER'] } as Context;
    const [door, holder] = await Promise.allSettled([
      M.deleteNode!({}, { nodeRef: rootId }, ctx),
      closeCycle(b),
    ]);
    expect(holder.status).toBe('fulfilled');
    expect(door).toMatchObject({ status: 'fulfilled', value: true });
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).not.toBeNull();
    expect(await flagOf()).not.toBeNull();
  });

  it('MCP hadron_delete_node: both writers complete, the root page ends deleted and the flag set', async () => {
    const b = await holdMemoryForShare();
    const auth = { userId: adminId, roles: ['READER'], clientId: `user:${adminId}` } as AuthContext;
    const server = createTestableMcpServer(auth, { sessionId: `s-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
    const [door, holder] = await Promise.allSettled([
      server.callTool('hadron_delete_node', { urn: `${memoryUrn}:${SLUG}` }),
      closeCycle(b),
    ]);
    expect(holder.status).toBe('fulfilled');
    expect(door.status).toBe('fulfilled');
    const answer = (door as PromiseFulfilledResult<{ isError?: boolean }>).value;
    expect(answer.isError).toBeFalsy();
    expect((await db.node.findUniqueOrThrow({ where: { id: rootId } })).deletedAt).not.toBeNull();
    expect(await flagOf()).not.toBeNull();
  });

  // GraphQL assigns this list on every successful hard attempt and throws before reconciliation on refusal.
  it('MCP discards a deadlocked hard-delete attempt’s pending memories when the retry refuses access', async () => {
    const source = await createDbNode(db, { loc: 'source5798', memoryId, name: 'source' });
    await db.pendingEdge.create({ data: { sourceId: source.id, targetId: rootId } });
    const reconcile = vi.spyOn(pendingEdges, 'reconcilePendingEdgeCounts');
    const b = await holdMemoryForShare();
    const auth = { userId: adminId, roles: ['READER'], clientId: `user:${adminId}` } as AuthContext;
    const server = createTestableMcpServer(auth, { sessionId: `s-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
    try {
      const [door, holder] = await Promise.allSettled([
        server.callTool('hadron_delete_node', { urn: `${memoryUrn}:${SLUG}`, hard: true }),
        (async () => {
          await waitUntilBlockedBy(b.pid);
          await b.client.query('UPDATE nodes SET name = $1 WHERE id = $2', ['renamed-by-b', rootId]);
          await b.client.query('DELETE FROM org_members WHERE user_id = $1', [adminId]);
          await b.client.query('COMMIT');
        })(),
      ]);
      expect(holder.status).toBe('fulfilled');
      expect(door.status).toBe('fulfilled');
      expect((door as PromiseFulfilledResult<{ isError?: boolean }>).value.isError).toBe(true);
      expect(JSON.stringify((door as PromiseFulfilledResult<unknown>).value)).toContain('Node not found.');
      expect(await db.pendingEdge.count({ where: { sourceId: source.id, targetId: rootId } })).toBe(1);
      expect(reconcile).toHaveBeenCalledOnce();
      expect(reconcile.mock.calls[0]![1]).toEqual([]);
    } finally {
      reconcile.mockRestore();
    }
  });
});
