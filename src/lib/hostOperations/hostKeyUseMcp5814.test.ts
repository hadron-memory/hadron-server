/**
 * #5814 (cor:agt:070:07), stage 2 at the unit: `recordedMcpToolCall`, the one row per MCP tool call, from the outer client.
 * The transport-level pins are in src/mcp/hostKeyUseInventory5814.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../../test/helpers.js';
import { generateId } from '../id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../middleware/auth.js';
import { joinHostForKey } from '../../test/agentTeamHost.js';
import { mcpRefusalCodeOf, recordedKeyCall, recordedMcpToolCall, recordHostKeyUse, recordHostKeyUseApart } from './hostKey.js';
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
    await recordedMcpToolCall(db, hostKey, () => recordedKeyCall(db, hostKey, 'read', async () => [1, 2, 3]));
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

  it('concurrent calls do not share a cover: each of two parallel calls records its own row', async () => {
    await Promise.all([
      recordedMcpToolCall(db, hostKey, () => recordedKeyCall(db, hostKey, 'read', async () => [1])),
      recordedMcpToolCall(db, hostKey, async () => ok),
    ]);
    expect((await rows(hostKey)).map((r) => r.action).sort()).toEqual(['mcp', 'read']);
  });
});
