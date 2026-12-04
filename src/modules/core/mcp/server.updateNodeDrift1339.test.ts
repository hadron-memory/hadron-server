/**
 * PR #1339 review — hadron_update_node takes the row lock BEFORE its
 * authoritative read and reconciles unrevisioned drift as its own revision
 * (@codex P1). The abstract fingerprint deliberately still binds to the
 * content the CALLER read, so a concurrent content change leaves the
 * staleness marker armed (#1127/#1139, pinned in
 * server.nodeAbstractStaleness.test.ts) — recomputing it from the locked row
 * would certify an abstract against content nobody reviewed.
 *
 * The race is made deterministic: a raw write lands after the tool read the
 * node and immediately before its write transaction starts — the window a
 * writer that does not take the address lock can hit.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let admin: { id: string };
let memory: { id: string; urn: string };
const auth = (): AuthContext => ({ userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}` });

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'mcpdr-org', urn: 'mcpdr-org' } });
  admin = await db.user.create({ data: { githubId: 13391, githubUsername: 'mcpdr-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'drift' }, {
    db, roles: ['ADMIN'], userId: admin.id,
  } as Context);
});

const seed = (loc: string, over: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: memory.id, loc, name: loc, content: 'A', ...over } });

/** Run `raw` once, right before the next interactive transaction begins. */
function writeJustBeforeNextTransaction(raw: () => Promise<unknown>) {
  const original = db.$transaction.bind(db);
  let fired = false;
  vi.spyOn(db, '$transaction').mockImplementation((async (arg: unknown, opts?: unknown) => {
    if (!fired && typeof arg === 'function') {
      fired = true;
      await raw();
    }
    return (original as any)(arg, opts);
  }) as never);
}

describe('#1339 review — hadron_update_node reads under the row lock', () => {
  it('a raw write in the read→transaction window is reconciled, never folded or hidden', async () => {
    const node = await seed('drift:window');
    writeJustBeforeNextTransaction(() => db.node.update({ where: { id: node.id }, data: { content: 'B' } }));
    await createTestableMcpServer(auth()).callToolText('hadron_update_node', {
      urn: `hrn:node:${memory.urn}:${node.loc}`,
      name: 'renamed',
    });
    const after = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    // Two transitions happened (A→B by the raw writer, then the rename), so
    // two revisions: the reconcile (of B, the prior bytes are gone) and the edit.
    expect(after.revSeq).toBe(3);
    const history = await db.nodeRevision.findMany({ where: { nodeId: node.id }, orderBy: { revNo: 'asc' } });
    expect(history.map((r) => r.revNo)).toEqual([1, 2]);
    expect(history[0]!.revLabel).toMatch(/Reconciled state changed outside a revisioned writer/);
    expect(history[1]!.content).toBe('B');
    expect(after.content).toBe('B');
  });
});

describe('#1339 review — hadron_create_parent_node re-save is a revisioned write', () => {
  it('re-saving a live section snapshots its real predecessor; a later read mints nothing', async () => {
    const node = await seed('section:docs', { description: 'old description' });
    await createTestableMcpServer(auth()).callToolText('hadron_create_parent_node', {
      urn: `hrn:node:${memory.urn}:${node.loc}`,
      description: 'new description',
    });
    const after = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    expect(after.description).toBe('new description');
    expect(after.revSeq).toBe(2);
    const history = await db.nodeRevision.findMany({ where: { nodeId: node.id } });
    expect(history).toHaveLength(1);
    expect(history[0]!.description).toBe('old description');
    expect(history[0]!.editedBy).toBe(admin.id);
    // The fingerprint was refreshed, so an exposed read has nothing to reconcile.
    const ctx = { db, roles: ['ADMIN'], userId: admin.id } as Context;
    expect(await resolvers.Node.revision(after as never, {}, ctx)).toBe(2);
    expect(await db.nodeRevision.count({ where: { nodeId: node.id } })).toBe(1);
  });
});

describe('#1339 review — hadron_create_node over a drifted tombstone', () => {
  it('reconciles the drift as its own revision before snapshotting the overwritten tombstone', async () => {
    const node = await seed('drift:tombstone', { deletedAt: new Date() });
    await db.node.update({ where: { id: node.id }, data: { content: 'changed by a raw writer' } });
    await createTestableMcpServer(auth()).callToolText('hadron_create_node', {
      urn: `hrn:node:${memory.urn}:${node.loc}`,
      name: 'resurrected',
      content: 'new',
    });
    const history = await db.nodeRevision.findMany({ where: { nodeId: node.id }, orderBy: { revNo: 'asc' } });
    expect(history.map((r) => r.revNo)).toEqual([1, 2]);
    expect(history[0]!.revLabel).toMatch(/Reconciled state changed outside a revisioned writer/);
    expect(history[1]!.content).toBe('changed by a raw writer');
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).revSeq).toBe(3);
  });
});

describe('#1339 review — hadron_move_node same-slot rename over drift', () => {
  it('reconciles the drift before snapshotting the rename', async () => {
    const node = await seed('drift:rename-me', { name: 'Old Name' });
    await db.node.update({ where: { id: node.id }, data: { content: 'changed by a raw writer' } });
    const urn = `hrn:node:${memory.urn}:${node.loc}`;
    await createTestableMcpServer(auth()).callToolText('hadron_move_node', {
      urn, targetUrn: urn, renameToLeaf: true,
    });
    const after = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    expect(after.name).toBe('rename-me');
    const history = await db.nodeRevision.findMany({ where: { nodeId: node.id }, orderBy: { revNo: 'asc' } });
    expect(history.map((r) => r.revNo)).toEqual([1, 2]);
    expect(history[0]!.revLabel).toMatch(/Reconciled state changed outside a revisioned writer/);
    expect(history[1]!.name).toBe('Old Name');
    expect(after.revSeq).toBe(3);
  });
});

describe('#1339 review — hadron_update_node re-checks the address after its row lock', () => {
  it('a row moved in the read→lock window is refused, not written by id', async () => {
    const node = await seed('drift:about-to-move');
    writeJustBeforeNextTransaction(() => db.node.update({ where: { id: node.id }, data: { loc: 'drift:elsewhere' } }));
    const text = await createTestableMcpServer(auth()).callToolText('hadron_update_node', {
      urn: `hrn:node:${memory.urn}:${node.loc}`,
      content: 'must not land',
    });
    expect(text).toMatch(/\[write_conflict\]/);
    const after = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    expect(after.loc).toBe('drift:elsewhere');
    expect(after.content).toBe('A');
    expect(await db.nodeRevision.count({ where: { nodeId: node.id } })).toBe(0);
  });
});

describe('#1339 review round 5 — MCP reads never reconcile into another memory', () => {
  it('hadron_get_node on a row relocated in its window writes nothing and reads as not found', async () => {
    const other = await resolvers.Mutation.createMemory({}, { orgRef: (await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).organizationId!, name: 'other-tenant' }, {
      db, roles: ['ADMIN'], userId: admin.id,
    } as Context);
    const node = await seed('drift:read-leaver');
    writeJustBeforeNextTransaction(() =>
      db.node.update({ where: { id: node.id }, data: { memoryId: other.id, content: 'drifted elsewhere' } }),
    );
    const text = await createTestableMcpServer(auth()).callToolText('hadron_get_node', {
      urn: `hrn:node:${memory.urn}:${node.loc}`,
    });
    expect(text).not.toContain('drifted elsewhere');
    expect(await db.nodeRevision.count({ where: { nodeId: node.id } })).toBe(0);
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).revSeq).toBe(1);
  });
});

