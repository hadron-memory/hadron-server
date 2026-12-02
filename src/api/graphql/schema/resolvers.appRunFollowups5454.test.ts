/**
 * hadron-server#5454: the optional review P3s from #5441 (#5077 F3a-2, cor:dmo:050:12), per the CHECKED gate (T1, text and
 * tests only, no gate or refusal changes).
 *
 * - Items 1 and 2 (SDL text): `cancelAppRun`'s description states what a platform admin's masked cancel returns (register is
 *   an empty list, entryNodeUrn the empty string, every other withheld field null) and scopes "FORBIDDEN" to an
 *   organization's run. Red on main: the description says "every other field is null" and "a non-admin keeps FORBIDDEN".
 * - Item 3 (MCP): `hadron_run_task` hands `runTask` the request session `mcpRequestSessionContext` picks: a user transport
 *   keeps its initialization binding, an App-key transport takes the request's own header session.
 * - Item 4: the refused-binding passthrough also carries `sessionId` (the helper's two keys).
 * - Item 7: a subscriber of the App's Agent reads only their own run of a person's App, on GraphQL and MCP.
 * - Item 8: `importNode(taskRef:)` on a person's App with the switch off answers main's refusal to the owner, and FORBIDDEN
 *   to anyone else first (the switch-on pins live in resolvers.appRun.personalDoor5077.test.ts).
 * - Item 9: cancelling a run that already finished writes nothing and answers the run as it stands (the owner in full, a
 *   platform admin masked).
 * Item 5 (real MCP auth produces the refused flag) is src/mcp/server.refusedBindingRun5454.test.ts; item 6 is the
 * 0.57.0 note in src/mcp/deploymentInfo.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../integrations/objectstore/index.js', () => ({
  putObject: vi.fn().mockResolvedValue(undefined),
  deleteObject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

import { buildSchema } from 'graphql';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { mintAppRun } from '../../../jobs/appRuns.js';
import { createTestableMcpServer } from '../../../mcp/server.js';
import { typeDefs } from './typeDefs.js';
import { resolvers, type Context } from './resolvers.js';
import type { AuthContext } from '../../../middleware/auth.js';

const ON = 'PERSONAL_APP_RUNS_ENABLED';
let saved: string | undefined;
beforeEach(async () => {
  saved = process.env[ON];
  process.env[ON] = 'true';
  vi.restoreAllMocks();
  await cleanDb(db);
});
afterEach(() => {
  if (saved === undefined) delete process.env[ON]; else process.env[ON] = saved;
  vi.restoreAllMocks();
});

const Q = resolvers.Query as Record<string, (...a: unknown[]) => Promise<any>>;
const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;

type Person = { user: { id: string }; app: { id: string }; agent: { id: string }; memory: { id: string }; entryUrn: string; entryId: string };

/** A person with their own App, Agent and the App's own memory, and a runnable entry in it (personalDoor5077's fixture). */
async function person(handle: string): Promise<Person> {
  const user = await db.user.create({ data: { handle } });
  const app = await db.app.create({ data: { name: `${handle} app`, urn: `${handle}:app`, ownerUserId: user.id } });
  const agent = await db.agent.create({ data: { name: `${handle} agent`, urn: `${handle}:agent`, ownerUserId: user.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  const memory = await db.memory.create({ data: { name: `${handle} flow`, urn: `${handle}:flow`, class: 'app', appId: app.id, ownerUserId: user.id } });
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: memory.id, role: 'read-write' } });
  const entry = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, nodeType: 'task', content: 'Say ok.' } });
  return { user, app, agent, memory, entryUrn: `hrn:node:${handle}:flow:entry`, entryId: entry.id };
}

const as = (userId: string, extra: Record<string, unknown> = {}) => ({ db, userId, roles: [], clientId: `user:${userId}`, ...extra }) as unknown as Context;
const admin = async () => {
  const u = await db.user.create({ data: { handle: `adm${generateId().slice(-6).toLowerCase()}`, roles: ['ADMIN'] as never } });
  return { ...as(u.id), roles: ['ADMIN'] } as unknown as Context;
};
const code = (e: unknown) => (e as { extensions?: { code?: string } }).extensions?.code;
const mint = (p: Person, extra: Partial<Parameters<typeof mintAppRun>[1]> = {}) => mintAppRun(db, {
  owner: { userId: p.user.id }, appId: p.app.id, agentId: p.agent.id, triggerKind: 'MANUAL', entryNodeUrn: p.entryUrn, publish: false, ...extra,
});
const mcpAs = (auth: Record<string, unknown>) => createTestableMcpServer(auth as unknown as AuthContext);

describe('#5454 items 1 and 2: cancelAppRun\'s description says what is returned, and scopes FORBIDDEN', () => {
  const description = () =>
    (buildSchema(typeDefs as string).getMutationType()!.getFields().cancelAppRun!.description ?? '').replace(/\s+/g, ' ');

  it('item 1: a masked cancel returns register as an empty list and entryNodeUrn as the empty string, not "every other field is null"', () => {
    const d = description();
    expect(d).toMatch(/every other field is null, except entryNodeUrn, which is the empty string, and register, which is an empty list/);
    expect(d).not.toMatch(/every other field is null and entryNodeUrn/);
  });

  it('item 2: FORBIDDEN is stated for an organization\'s run, not as a general rule', () => {
    const d = description();
    expect(d).not.toMatch(/a non-admin keeps FORBIDDEN/);
    expect(d).toMatch(/A run of an App an organization owns is cancelled by an ADMIN of that organization or a platform admin: a caller who may read the run but is neither gets FORBIDDEN, and anyone who may not read it gets NOT_FOUND/);
  });
});

describe('#5454 item 3: hadron_run_task hands runTask the request session mcpRequestSessionContext picks', () => {
  it('a user transport keeps its initialization binding; an App-key transport takes its request header session', async () => {
    const a = await person('rs5454');
    const initSession = (await db.session.create({ data: { id: generateId(), userId: a.user.id }, select: { id: true } })).id;
    const otherUserSession = (await db.session.create({ data: { id: generateId(), userId: a.user.id }, select: { id: true } })).id;
    const keyInit = (await db.session.create({ data: { id: generateId(), appId: a.app.id }, select: { id: true } })).id;
    const keyRequest = (await db.session.create({ data: { id: generateId(), appId: a.app.id }, select: { id: true } })).id;
    const spy = vi.spyOn(resolvers.Mutation as Record<string, (...x: unknown[]) => unknown>, 'runTask');
    const seen = () => {
      const ctx = spy.mock.calls.at(-1)![2] as Context;
      return { sessionId: ctx.sessionId, sessionBindingRefused: ctx.sessionBindingRefused };
    };

    // User transport: the initialization binding is the floor; a later request header does not replace it.
    const user = { userId: a.user.id, roles: ['READER'], clientId: `user:${a.user.id}`, sessionId: initSession };
    expect(await mcpAs({ ...user, requestSession: { sessionId: otherUserSession, refused: false } })
      .callToolText('hadron_run_task', { urn: a.entryUrn, appRef: a.app.id })).toMatch(/^Run started: /);
    expect(seen()).toEqual({ sessionId: initSession, sessionBindingRefused: false });

    // App-key transport: the request's own header session wins over the initialization's (N5 is request-local, #1749).
    const key = { appId: a.app.id, roles: [], clientId: `app:${a.app.id}`, sessionId: keyInit };
    expect(await mcpAs({ ...key, requestSession: { sessionId: keyRequest, refused: false } })
      .callToolText('hadron_run_task', { urn: a.entryUrn, appRef: a.app.id })).toMatch(/^Run started: /);
    expect(seen()).toEqual({ sessionId: keyRequest, sessionBindingRefused: false });

    // App-key transport, this request with no header: no session, whatever the initialization carried.
    expect(await mcpAs({ ...key, requestSession: { sessionId: undefined, refused: false } })
      .callToolText('hadron_run_task', { urn: a.entryUrn, appRef: a.app.id })).toMatch(/^Run started: /);
    expect(seen()).toEqual({ sessionId: undefined, sessionBindingRefused: false });
    expect(await db.appRun.count()).toBe(3);
  });

  it('item 4: a refused binding reaches runTask with both keys of the helper (the flag set, no session)', async () => {
    const a = await person('rs5454');
    const spy = vi.spyOn(resolvers.Mutation as Record<string, (...x: unknown[]) => unknown>, 'runTask');
    const text = await mcpAs({ userId: a.user.id, roles: ['READER'], clientId: `user:${a.user.id}`, sessionBindingRefused: true })
      .callToolText('hadron_run_task', { urn: a.entryUrn, appRef: a.app.id });
    expect(text).toBe('Could not start run: Forbidden');
    const ctx = spy.mock.calls.at(-1)![2] as Context;
    expect(ctx.sessionBindingRefused).toBe(true);
    expect('sessionId' in ctx && ctx.sessionId === undefined).toBe(true);
    expect(await db.appRun.count()).toBe(0);
  });
});

describe('#5454 item 7: a subscriber of the App\'s Agent reads only their own run of a person\'s App', () => {
  async function subscriber(p: Person, handle: string) {
    const u = await db.user.create({ data: { handle } });
    await db.agentSubscription.create({ data: { userId: u.id, agentId: p.agent.id, activatedAt: new Date() } as never });
    return u;
  }

  it('reads a run on their behalf and a MANUAL run they started, never another\'s, on appRun(ref:) and hadron_get_run', async () => {
    const a = await person('rs5454');
    const s = await subscriber(a, 'sub5454');
    const mine = await mint(a, { userId: s.id });
    const started = await mint(a, { createdBy: s.id });
    const other = await mint(a);
    const mcp = mcpAs({ userId: s.id, roles: ['READER'], clientId: `user:${s.id}` });
    for (const run of [mine, started]) {
      expect(await Q.appRun({}, { ref: run.id }, as(s.id))).toMatchObject({ id: run.id });
      expect(await mcp.callToolText('hadron_get_run', { ref: run.id })).toContain(`Run ${run.id}`);
    }
    expect(await Q.appRun({}, { ref: other.id }, as(s.id))).toBeNull();
    expect(await mcp.callToolText('hadron_get_run', { ref: other.id })).toBe('Run not found.');
  });

  it('a scheduled run whose trigger the subscriber made is not "started" by them: createdBy counts on MANUAL runs only', async () => {
    const a = await person('rs5454');
    const s = await subscriber(a, 'sub5454');
    // Minted MANUAL, then re-kinded: a scheduled run copies its trigger's creator into createdBy (scheduler.ts).
    const run = await mint(a, { createdBy: s.id });
    await db.appRun.update({ where: { id: run.id }, data: { triggerKind: 'SCHEDULE' } });
    expect(await Q.appRun({}, { ref: run.id }, as(s.id))).toBeNull();
    await db.appRun.update({ where: { id: run.id }, data: { triggerKind: 'MANUAL' } });
    expect(await Q.appRun({}, { ref: run.id }, as(s.id))).toMatchObject({ id: run.id });
  });

  it('a subscription that is no longer active reads nothing, even of their own run', async () => {
    const a = await person('rs5454');
    const s = await subscriber(a, 'sub5454');
    const mine = await mint(a, { userId: s.id, createdBy: s.id });
    expect(await Q.appRun({}, { ref: mine.id }, as(s.id))).toMatchObject({ id: mine.id });
    await db.agentSubscription.deleteMany({ where: { userId: s.id, agentId: a.agent.id } });
    expect(await Q.appRun({}, { ref: mine.id }, as(s.id))).toBeNull();
    expect(await mcpAs({ userId: s.id, roles: ['READER'], clientId: `user:${s.id}` }).callToolText('hadron_get_run', { ref: mine.id }))
      .toBe('Run not found.');
  });
});

describe('#5454 item 8: importNode(taskRef:) on a person\'s App with the switch off', () => {
  async function importTask(p: Person, ctx: Context) {
    let memoryRef = p.memory.id;
    const uid = (ctx as { userId?: string }).userId;
    if (uid && uid !== p.user.id) {
      memoryRef = (await db.memory.create({ data: { name: `clips ${uid}`, urn: `imp${generateId().slice(-12).toLowerCase()}:clips`, class: 'knowledge', ownerUserId: uid } })).id;
    }
    return M.importNode({}, { input: {
      memoryRef, loc: `clips:${generateId()}`, content: '# Imported', contentType: 'text/markdown', taskRef: p.entryId, appRef: p.app.id,
    } }, ctx);
  }

  it('the owner gets main\'s refusal and no run or node; anyone else gets FORBIDDEN first, for every off value', async () => {
    const a = await person('rs5454');
    const outsider = await db.user.create({ data: { handle: 'out5454' } });
    const nodesBefore = await db.node.count();
    for (const value of [undefined, 'TRUE', '1', ' true']) {
      if (value === undefined) delete process.env[ON]; else process.env[ON] = value;
      const err = await importTask(a, as(a.user.id)).catch((e: unknown) => e) as { message: string; extensions: { code: string } };
      expect(err.message, `off=${String(value)}`).toBe('Manual runs are not supported for user-owned Apps yet.');
      expect(err.extensions.code).toBe('BAD_USER_INPUT');
      expect(code(await importTask(a, as(outsider.id)).catch((e: unknown) => e)), `off=${String(value)}`).toBe('FORBIDDEN');
    }
    expect(await db.appRun.count()).toBe(0);
    // The outsider's own clips memory is the only new row; no node was imported anywhere.
    expect(await db.node.count()).toBe(nodesBefore);
  });

  it('with the switch on, the owner launches and the outsider is still FORBIDDEN (the two arms side by side)', async () => {
    const a = await person('rs5454');
    const outsider = await db.user.create({ data: { handle: 'out5454' } });
    const imported = await importTask(a, as(a.user.id));
    expect(await db.appRun.findUniqueOrThrow({ where: { id: imported.jobId } })).toMatchObject({ organizationId: null, ownerUserId: a.user.id });
    expect(code(await importTask(a, as(outsider.id)).catch((e: unknown) => e))).toBe('FORBIDDEN');
    expect(await db.appRun.count()).toBe(1);
  });
});

describe('#5454 item 9: cancelling a run that already finished', () => {
  for (const status of ['COMPLETED', 'FAILED', 'CANCELLED'] as const) {
    it(`${status}: the owner gets the run as it stands and a platform admin gets it masked; nothing is written`, async () => {
      const a = await person('rs5454');
      const run = await mint(a, { eventData: { k: 'v' } });
      const finishedAt = new Date('2026-11-01T00:00:00.000Z');
      const failure = status === 'COMPLETED' ? undefined : { code: status === 'CANCELLED' ? 'CANCELLED' : 'BOOM' };
      await db.appRun.update({ where: { id: run.id }, data: { status, finishedAt, ...(failure ? { failure } : {}) } as never });
      const before = await db.appRun.findUniqueOrThrow({ where: { id: run.id } });

      const owner = await M.cancelAppRun({}, { ref: run.id }, as(a.user.id)) as Record<string, unknown>;
      expect(owner).toMatchObject({ id: run.id, status, finishedAt, entryNodeUrn: a.entryUrn, eventData: { k: 'v' } });
      expect(owner.failure ?? null).toEqual(failure ?? null);

      const masked = await M.cancelAppRun({}, { ref: run.id }, await admin()) as Record<string, unknown>;
      expect(masked).toMatchObject({ id: run.id, status, finishedAt, entryNodeUrn: '' });
      expect(masked.eventData ?? null).toBeNull();
      expect(masked.failure ?? null).toBeNull();

      expect(await db.appRun.findUniqueOrThrow({ where: { id: run.id } })).toEqual(before);
    });
  }
});
