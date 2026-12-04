/**
 * #5814 (cor:agt:070:07), stage 2 at the unit: `recordedMcpToolCall`, the one row per MCP tool call, from the outer client.
 * The transport-level pins are in src/mcp/hostKeyUseInventory5814.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../test/agentTeamHost.js';
import { countListOrOne, mcpRefusalCodeOf, recordedKeyCall, recordedMcpToolCall, recordHostKeyUse, recordHostKeyUseApart } from './hostKey.js';
import { GraphQLError } from 'graphql';

let appId: string;
let hostKey: { appKeyId: string; appId: string };
let plainKey: { appKeyId: string; appId: string };

async function mkKey(label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const row = await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
  return { appKeyId: row.id, appId };
}
const rows = (k: { appKeyId: string }) => db.hostKeyUse.findMany({ where: { appKeyId: k.appKeyId }, orderBy: { usedAt: 'asc' } });
const shape = async (k: { appKeyId: string }) => (await rows(k)).map((r) => [r.action, r.refusedCode, r.count]);
const ok = { content: [{ type: 'text', text: 'fine' }] };

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'u5814', urn: `u5814-${n}` } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'T', urn: `${org.id}:t` } });
  appId = app.id;
  hostKey = await mkKey('host');
  plainKey = await mkKey('plain');
  await joinHostForKey(db, hostKey.appKeyId, 'orca1');
  const granter = await db.user.create({ data: { githubId: 85_814_000 + Math.floor(Math.random() * 1000), githubUsername: `g-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.appKeyScope.create({ data: { id: generateId(), appKeyId: hostKey.appKeyId, scope: 'host:operate', hostId: 'orca1', grantedByUserId: granter.id } });
});
afterAll(() => vi.restoreAllMocks());

describe('recordedMcpToolCall', () => {
  it('an answered call: one mcp row, no code, count null', async () => {
    await recordedMcpToolCall(db, hostKey, async () => ok);
    expect(await shape(hostKey)).toEqual([['mcp', null, null]]);
  });

  it('a tool refusal result records its leading [code] upper-cased', async () => {
    await recordedMcpToolCall(db, hostKey, async () => ({ isError: true, content: [{ type: 'text', text: '[bad_user_input] nope' }] }));
    expect(await shape(hostKey)).toEqual([['mcp', 'BAD_USER_INPUT', null]]);
  });

  it('a refusal with no leading code records the fixed TOOL_REFUSED', async () => {
    await recordedMcpToolCall(db, hostKey, async () => ({ isError: true, content: [{ type: 'text', text: 'Forbidden: x' }] }));
    expect(await shape(hostKey)).toEqual([['mcp', 'TOOL_REFUSED', null]]);
    expect(mcpRefusalCodeOf({ isError: true, content: [] })).toBe('TOOL_REFUSED');
  });

  it('a thrown GraphQL refusal records its code and is rethrown unchanged; any other throw records INTERNAL_SERVER_ERROR', async () => {
    const refusal = new GraphQLError('no', { extensions: { code: 'FORBIDDEN' } });
    await expect(recordedMcpToolCall(db, hostKey, async () => { throw refusal; })).rejects.toBe(refusal);
    const plain = new Error('boom');
    await expect(recordedMcpToolCall(db, hostKey, async () => { throw plain; })).rejects.toBe(plain);
    expect(await shape(hostKey)).toEqual([['mcp', 'FORBIDDEN', null], ['mcp', 'INTERNAL_SERVER_ERROR', null]]);
  });

  it('one call, one row: a door that recorded in a write of its own (recordedKeyCall, recordHostKeyUseApart) adds no mcp row', async () => {
    await recordedMcpToolCall(db, hostKey, () => recordedKeyCall(db, hostKey, 'read', async () => [1, 2, 3], countListOrOne));
    await recordedMcpToolCall(db, hostKey, async () => { await recordHostKeyUseApart(db, hostKey, 'session', { refusedCode: 'FORBIDDEN' }); return { isError: true, content: [] }; });
    expect(await shape(hostKey)).toEqual([['read', null, 3], ['session', 'FORBIDDEN', null]]);
  });

  it('an admitted call whose door recorded in the call\'s own transaction is that row, with no mcp row beside it', async () => {
    await recordedMcpToolCall(db, hostKey, async () => {
      await db.$transaction((tx) => recordHostKeyUse(tx, { ...hostKey, hostId: 'orca1' }, 'deliver', { count: 1 }));
      return ok;
    });
    expect((await rows(hostKey)).map((r) => r.action)).toEqual(['deliver']);
  });

  it('ROLLBACK: a refusal whose door recorded only inside a transaction that rolled back still leaves one mcp row', async () => {
    await recordedMcpToolCall(db, hostKey, async () => {
      await db.$transaction(async (tx) => {
        await recordHostKeyUse(tx, { ...hostKey, hostId: 'orca1' }, 'deliver', { count: 1 });
        throw new Error('roll back');
      }).catch(() => undefined);
      return { isError: true, content: [{ type: 'text', text: '[forbidden] refused' }] };
    });
    expect(await shape(hostKey)).toEqual([['mcp', 'FORBIDDEN', null]]);
  });

  it('rolled back, then ANSWERED (blind P2): the call is still a use, one mcp row, because the in-transaction row never committed', async () => {
    await recordedMcpToolCall(db, hostKey, async () => {
      await db.$transaction(async (tx) => {
        await recordHostKeyUse(tx, { ...hostKey, hostId: 'orca1' }, 'deliver', { count: 1 });
        throw new Error('roll back');
      }).catch(() => undefined);
      return ok;
    });
    expect(await shape(hostKey)).toEqual([['mcp', null, null]]);
  });

  it('a door recorded its ADMITTED row, then the tool refused (blind P2 1; local P3 1): the refusal is recorded too, never lost', async () => {
    await recordedMcpToolCall(db, hostKey, async () => {
      await recordedKeyCall(db, hostKey, 'read', async () => [1], countListOrOne);
      return { isError: true, content: [{ type: 'text', text: '[forbidden] later step refused' }] };
    });
    await recordedMcpToolCall(db, hostKey, async () => {
      await db.$transaction((tx) => recordHostKeyUse(tx, { ...hostKey, hostId: 'orca1' }, 'deliver', { count: 1 }));
      return { isError: true, content: [{ type: 'text', text: '[forbidden] after commit' }] };
    });
    expect(await shape(hostKey)).toEqual([['read', null, 1], ['mcp', 'FORBIDDEN', null], ['deliver', null, 1], ['mcp', 'FORBIDDEN', null]]);
  });

  it('a refusal row a door recorded (separately or committed in the transaction) is the call\'s refusal: no second row', async () => {
    await recordedMcpToolCall(db, hostKey, async () => {
      await db.$transaction((tx) => recordHostKeyUse(tx, { ...hostKey, hostId: 'orca1' }, 'session', { refusedCode: 'FORBIDDEN' }));
      return { isError: true, content: [{ type: 'text', text: '[forbidden] x' }] };
    });
    expect(await shape(hostKey)).toEqual([['session', 'FORBIDDEN', null]]);
  });

  it('an internal fault result is recorded under the structured INTERNAL_SERVER_ERROR code, not TOOL_REFUSED', async () => {
    const fault = { isError: true, content: [{ type: 'text', text: 'Internal server error. Request id: abc' }], structuredContent: { error: { code: 'INTERNAL_SERVER_ERROR' } } };
    expect(mcpRefusalCodeOf(fault)).toBe('INTERNAL_SERVER_ERROR');
    await recordedMcpToolCall(db, hostKey, async () => fault);
    expect(await shape(hostKey)).toEqual([['mcp', 'INTERNAL_SERVER_ERROR', null]]);
  });

  it('a failed INSERT (not only a failed host lookup) is logged and the answer stands', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = new Proxy(db, { get: (t, k) => (k === 'hostKeyUse' ? { create: async () => { throw new Error('insert failed'); }, findMany: async () => [] } : (t as any)[k]) }) as never;
    await expect(recordedMcpToolCall(broken, hostKey, async () => ok)).resolves.toBe(ok);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    expect(await rows(hostKey)).toHaveLength(0);
  });

  it('the CHECK refuses an mcp row that carries a count (blind P3), and accepts the one the boundary writes', async () => {
    await expect(db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKey.appKeyId, appId, hostId: 'orca1', action: 'mcp', count: 3 } })).rejects.toThrow();
    await expect(db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKey.appKeyId, appId, hostId: 'orca1', action: 'mcp', refusedCode: 'FORBIDDEN' } })).resolves.toBeTruthy();
  });

  it('a key that never held host:operate records nothing, answered or refused', async () => {
    await recordedMcpToolCall(db, plainKey, async () => ok);
    await recordedMcpToolCall(db, plainKey, async () => ({ isError: true, content: [{ type: 'text', text: '[x] y' }] }));
    await expect(recordedMcpToolCall(db, plainKey, async () => { throw new Error('z'); })).rejects.toThrow('z');
    expect(await rows(plainKey)).toHaveLength(0);
  });

  it('a failed record is logged and the call\'s answer stands', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = { appKeyScope: { findFirst: async () => { throw new Error('db down'); } } } as never;
    await expect(recordedMcpToolCall(broken, hostKey, async () => ok)).resolves.toBe(ok);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('concurrent calls do not share a cover: the call that recorded a read separately does not hide its sibling, forced to overlap', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let siblingRunning!: () => void;
    const started = new Promise<void>((r) => { siblingRunning = r; });
    const recorded = recordedMcpToolCall(db, hostKey, async () => { await started; await recordedKeyCall(db, hostKey, 'read', async () => [1], countListOrOne); release(); return ok; });
    const sibling = recordedMcpToolCall(db, hostKey, async () => { siblingRunning(); await gate; return ok; });
    await Promise.all([recorded, sibling]);
    expect((await rows(hostKey)).map((r) => r.action).sort()).toEqual(['mcp', 'read']);
  });
});
