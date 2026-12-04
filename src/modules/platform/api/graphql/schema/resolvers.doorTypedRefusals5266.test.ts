/**
 * #5266: four doors answered a bad reference with INTERNAL_SERVER_ERROR (a raw database fault or a plain Error). Each now answers a typed
 * code that never quotes the caller's value (#5225): revokeAppKey(id) APP_KEY_NOT_FOUND (as grantAppKeyScope answers it), startSession
 * parentSessionId / prevSessionId SESSION_NOT_FOUND (the same for a missing and an unreadable session), startSession with a taken id
 * SESSION_ID_TAKEN (Proposed in cor:dmo:070:05; a repeat of the caller's OWN id is the same, no resume), node(ref) / object(ref) with a URN
 * of another kind BAD_USER_INPUT. cor:api:140:01 (a raw not-found must not leak as INTERNAL_SERVER_ERROR), 140:02, 260:01.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { GraphQLError } from 'graphql';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { answerStartSessionWriteFaults } from './resolvers.mutation.session.js';
import { hashAppKey, APP_KEY_PREFIX } from '../../../../auth/middleware/auth.js';
import { randomBytes } from 'node:crypto';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const NEEDLE = 'CANARY_5266_value';
let userId: string, otherId: string;
const ctx = (as: string = userId): Context => ({ db, userId: as, roles: ['READER'] } as unknown as Context);
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => { throw new Error('expected a refusal'); }, (err) => err);
  // A typed refusal is a GraphQLError with its own code; anything else (a raw database fault, a plain Error) is what the wire calls INTERNAL_SERVER_ERROR.
  return e instanceof GraphQLError
    ? { message: e.message, extensions: (e.extensions ?? {}) as Record<string, unknown> }
    : { message: 'Internal server error.', extensions: { code: 'INTERNAL_SERVER_ERROR' } as Record<string, unknown> };
};
const codeOf = (f: { extensions?: Record<string, unknown> }) => String(f.extensions?.code);
const quotes = (f: { message: string; extensions?: Record<string, unknown> }) => JSON.stringify({ m: f.message, x: f.extensions }).toLowerCase().includes(NEEDLE.toLowerCase());

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { email: `${generateId()}@s6.test`, handle: 'door-a' } })).id;
  otherId = (await db.user.create({ data: { email: `${generateId()}@s6.test`, handle: 'door-b' } })).id;
});

describe('#5266 revokeAppKey with an unknown key id, as a person', () => {
  it('answers APP_KEY_NOT_FOUND, not INTERNAL_SERVER_ERROR, and never quotes the id', async () => {
    const f = await refusal(M.revokeAppKey({}, { id: NEEDLE }, ctx()));
    expect(codeOf(f)).toBe('APP_KEY_NOT_FOUND');
    expect(quotes(f)).toBe(false);
  });
});

describe('#5266 revokeAppKey keeps its posture for a key that EXISTS (blind P2-1: only a missing key changed)', () => {
  it('a person who does not manage the key\'s App still gets the refusal they had, not APP_KEY_NOT_FOUND; an unknown id gets the typed not-found', async () => {
    const app = await db.app.create({ data: { ownerUserId: otherId, name: 'S6 key', urn: `${generateId().toLowerCase()}:s6k` } });
    const raw = APP_KEY_PREFIX + randomBytes(32).toString('hex');
    const key = await db.appKey.create({ data: { appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(0, 12) } });
    const foreign = await refusal(M.revokeAppKey({}, { id: key.id }, ctx()));
    const missing = await refusal(M.revokeAppKey({}, { id: generateId() }, ctx()));
    expect(codeOf(missing)).toBe('APP_KEY_NOT_FOUND');
    expect(codeOf(foreign)).toBe('FORBIDDEN'); // the refusal it had before this change, byte for byte
    expect((await db.appKey.findUniqueOrThrow({ where: { id: key.id } })).revokedAt).toBeNull();
    // and the App's own manager still revokes it
    expect(await M.revokeAppKey({}, { id: key.id }, ctx(otherId))).toBe(true);
  });
});

describe('#5266 the startSession write-fault mapping, on synthetic Prisma-shaped errors (blind P2-4, security N2)', () => {
  const fault = (code: string, meta: Record<string, unknown>) => Object.assign(new Error('db fault'), { code, meta });
  const run = (e: unknown) => answerStartSessionWriteFaults(Promise.reject(e)).then(() => 'ok', (err) => err);
  it('P2002 on the SESSION table id is SESSION_ID_TAKEN', async () => {
    expect((await run(fault('P2002', { modelName: 'Session', target: ['id'] }))).extensions.code).toBe('SESSION_ID_TAKEN');
  });
  it('P2002 on the Session table by its constraint name (the string form of the target) is SESSION_ID_TAKEN too', async () => {
    expect((await run(fault('P2002', { modelName: 'Session', target: 'sessions_pkey' }))).extensions.code).toBe('SESSION_ID_TAKEN');
  });
  it('P2002 on another table\'s id, or with no model name, passes through untouched (never answered as a taken session id)', async () => {
    for (const meta of [{ modelName: 'User', target: ['id'] }, { target: ['id'] }, { modelName: 'Session', target: ['worker_id'] }]) {
      const e = fault('P2002', meta);
      expect(await run(e)).toBe(e);
    }
  });
  it('P2003 on the parent or previous link is SESSION_NOT_FOUND (the real meta shape: modelName + constraint), on an unrelated foreign key it passes through', async () => {
    for (const constraint of ['sessions_parent_session_id_fkey', 'sessions_prev_session_id_fkey']) {
      expect((await run(fault('P2003', { modelName: 'Session', constraint }))).extensions.code, constraint).toBe('SESSION_NOT_FOUND');
    }
    expect((await run(fault('P2003', { field_name: 'sessions_parent_session_id_fkey (index)' }))).extensions.code).toBe('SESSION_NOT_FOUND'); // the older shape
    for (const meta of [{ modelName: 'Session', constraint: 'sessions_user_id_fkey' }, { modelName: 'Session', constraint: 'sessions_app_id_fkey' }]) {
      const other = fault('P2003', meta);
      expect(await run(other)).toBe(other);
    }
  });
  it('the meta shapes above are what the database really raises: a parent or previous id hard-deleted before the write', async () => {
    const real = (data: Record<string, unknown>) => answerStartSessionWriteFaults(db.session.create({ data: { id: generateId(), type: 'DEVELOPER', userId, ...data } as never })).then(() => 'ok', (err) => err);
    expect((await real({ parentSessionId: generateId() })).extensions.code).toBe('SESSION_NOT_FOUND');
    expect((await real({ prevSessionId: generateId() })).extensions.code).toBe('SESSION_NOT_FOUND');
    const e = await real({ userId: generateId() }); // a different foreign key of the same insert: not a session link
    expect(e.extensions?.code).toBeUndefined();
    const taken = generateId();
    await db.session.create({ data: { id: taken, type: 'DEVELOPER', userId } as never });
    expect((await real({ id: taken })).extensions.code).toBe('SESSION_ID_TAKEN');
  });
  it('a plain Error and a success pass through untouched', async () => {
    const plain = new Error('boom');
    expect(await run(plain)).toBe(plain);
    expect(await answerStartSessionWriteFaults(Promise.resolve(7))).toBe(7);
  });
});

describe('#5266 startSession with an unknown parent or previous session', () => {
  it.each(['parentSessionId', 'prevSessionId'])('%s: SESSION_NOT_FOUND before anything is written', async (field) => {
    const before = await db.session.count();
    const f = await refusal(M.startSession({}, { input: { id: generateId(), tool: 'vitest', [field]: NEEDLE } }, ctx()));
    expect(codeOf(f)).toBe('SESSION_NOT_FOUND');
    expect(quotes(f)).toBe(false);
    expect(await db.session.count()).toBe(before);
  });

  it.each(['parentSessionId', 'prevSessionId'])('%s: a session the caller may not read answers exactly as a missing one', async (field) => {
    const theirs = generateId();
    await M.startSession({}, { input: { id: theirs, tool: 'vitest' } }, ctx(otherId));
    const unreadable = await refusal(M.startSession({}, { input: { id: generateId(), tool: 'vitest', [field]: theirs } }, ctx()));
    const missing = await refusal(M.startSession({}, { input: { id: generateId(), tool: 'vitest', [field]: generateId() } }, ctx()));
    expect(codeOf(unreadable)).toBe('SESSION_NOT_FOUND');
    expect(unreadable.message).toBe(missing.message);
    expect(unreadable.extensions).toEqual(missing.extensions);
  });

  it('a readable parent still binds (the check is not a blanket refusal)', async () => {
    const mine = generateId();
    await M.startSession({}, { input: { id: mine, tool: 'vitest' } }, ctx());
    const child = await M.startSession({}, { input: { id: generateId(), tool: 'vitest', parentSessionId: mine } }, ctx());
    expect(child.parentSessionId).toBe(mine);
  });
});

describe('#5266 startSession with an id that is already taken', () => {
  it('answers SESSION_ID_TAKEN for the caller\'s own repeat (no resume) and for another person\'s id alike, naming nothing', async () => {
    const mine = generateId(), theirs = generateId();
    await M.startSession({}, { input: { id: mine, tool: 'vitest' } }, ctx());
    await M.startSession({}, { input: { id: theirs, tool: 'vitest' } }, ctx(otherId));
    const own = await refusal(M.startSession({}, { input: { id: mine, tool: 'vitest' } }, ctx()));
    const foreign = await refusal(M.startSession({}, { input: { id: theirs, tool: 'vitest' } }, ctx()));
    expect(codeOf(own)).toBe('SESSION_ID_TAKEN');
    expect(foreign.message).toBe(own.message);
    expect(foreign.extensions).toEqual(own.extensions);
    expect(JSON.stringify(own)).not.toContain(mine);
    expect(JSON.stringify(foreign)).not.toContain(theirs);
    expect(await db.session.count()).toBe(2);
  });
});

describe('#5266 node(ref) and object(ref) with a URN of another kind', () => {
  it.each(['node', 'object'])('%s: BAD_USER_INPUT naming the expected kind, never the value', async (door) => {
    const f = await refusal(Q[door]({}, { ref: `hrn:mem:acme.test:${NEEDLE}` }, ctx()));
    expect(codeOf(f)).toBe('BAD_USER_INPUT');
    expect(f.message).toContain('node URN');
    expect(quotes(f)).toBe(false);
  });
});
