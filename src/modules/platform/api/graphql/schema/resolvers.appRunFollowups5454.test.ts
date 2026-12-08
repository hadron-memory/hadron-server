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
 *
 * #5955 strengthens these pins (the #5939 blind P3s): F1 the masked cancel's resolved `register` is `[]` while the
 * owner's is not; F2 every inactive subscription state (pending, expired, revoked, removed) and a second subscriber's run;
 * F3 "nothing is written" covers every run row, the event tables and a bus spy; F4 the comments on item 8; F5 typed
 * fixtures and the shared `personalApp` fixture; F8 the clause-level description pins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../core/integrations/objectstore/index.js', () => ({
  putObject: vi.fn().mockResolvedValue(undefined),
  deleteObject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

import { buildSchema } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { personalApp, type PersonalApp } from '../../../test/personalAppFixture.js';
import { mintAppRun } from '../../../jobs/appRuns.js';
import { getBusClient, type BusClient } from '../../../../../shared/lib/bus/index.js';
import { Prisma, Role } from '../../../../../generated/prisma/index.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';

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
  // Item 9 swaps in a bus spy; every other test runs with no bus (vitest 4's restoreAllMocks leaves vi.fn mocks alone).
  vi.mocked(getBusClient).mockImplementation(async () => null);
});

const query = resolvers.Query as Record<string, (...a: unknown[]) => Promise<any>>;
const mutation = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;

type Person = PersonalApp;
/** A person with their own App, Agent and the App's own memory, and a runnable entry in it (the shared #5077 fixture). */
const person = (handle: string): Promise<Person> => personalApp(db, handle);

/** A GraphQL context for `userId` as themself. */
const ctxFor = (userId: string, extra: Record<string, unknown> = {}) => ({ db, userId, roles: [], clientId: `user:${userId}`, ...extra }) as unknown as Context;
const admin = async () => {
  const u = await db.user.create({ data: { handle: `adm${generateId().slice(-6).toLowerCase()}`, roles: [Role.ADMIN] } });
  return { ...ctxFor(u.id), roles: ['ADMIN'] } as unknown as Context;
};
const code = (e: unknown) => (e as { extensions?: { code?: string } }).extensions?.code;
const mintRun = (p: Person, extra: Partial<Parameters<typeof mintAppRun>[1]> = {}) => mintAppRun(db, {
  owner: { userId: p.user.id }, appId: p.app.id, agentId: p.agent.id, triggerKind: 'MANUAL', entryNodeUrn: p.entryUrn, publish: false, ...extra,
});
const mcpAs = (auth: Record<string, unknown>) => createTestableMcpServer(auth as unknown as AuthContext);

describe('#5454 items 1 and 2: cancelAppRun\'s description says what is returned, and scopes FORBIDDEN', () => {
  const description = () =>
    (buildSchema(typeDefs as string).getMutationType()!.getFields().cancelAppRun!.description ?? '').replace(/\s+/g, ' ');

  // #5955 F8: each pin names the clause it holds, not the whole sentence around it, so a reflow or a rewording elsewhere
  // in the description leaves it green.
  it('item 1: a masked cancel returns register as an empty list and entryNodeUrn as the empty string, not "every other field is null"', () => {
    const d = description();
    expect(d).toMatch(/every other field is null, except entryNodeUrn, which is the empty string, and register, which is an empty list/);
    expect(d).not.toMatch(/every other field is null and entryNodeUrn/);
  });

  it('item 2: FORBIDDEN is stated for an organization\'s run, not as a general rule', () => {
    const d = description();
    expect(d).not.toMatch(/a non-admin keeps FORBIDDEN/);
    expect(d).toMatch(/A run of an App an organization owns is cancelled by an ADMIN of that organization or a platform admin/);
    expect(d).toMatch(/who may read the run but is neither gets FORBIDDEN/);
  });

  it('#5955 F8: every clause the gate condition lists is still stated, and "as for a missing run" once, for both arms', () => {
    const d = description();
    expect(d).toMatch(/A ref that cannot name a run is BAD_USER_INPUT/);
    expect(d).toMatch(/An unknown run answers NOT_FOUND "Run not found\."/);
    expect(d).toMatch(/A run of an App a person owns .* is cancelled by whoever manages that App as themself \(its owner or an owner-role member\), with the full run returned/);
    expect(d).toMatch(/a platform admin, who gets the run with its content withheld: identity, owner, status, timestamps, budgets and spend are kept/);
    expect(d).toMatch(/who may read the run but not cancel it \(the App's own key, a member for their own run\) gets FORBIDDEN/);
    expect(d.match(/as for a missing run/g)).toHaveLength(1);
    expect(d).toMatch(/On either kind of App, any other caller who may not read the run gets NOT_FOUND, as for a missing run\./);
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
    const data: Prisma.AgentSubscriptionUncheckedCreateInput = { userId: u.id, agentId: p.agent.id, activatedAt: new Date() };
    await db.agentSubscription.create({ data });
    return u;
  }
  const readsOnMcp = (userId: string, runId: string) =>
    mcpAs({ userId, roles: ['READER'], clientId: `user:${userId}` }).callToolText('hadron_get_run', { ref: runId });

  it('reads a run on their behalf and a MANUAL run they started, never another\'s, on appRun(ref:) and hadron_get_run', async () => {
    const a = await person('rs5454');
    const s = await subscriber(a, 'sub5454');
    // #5955 F2: a second subscriber's runs, on their behalf and started by them, are as closed to s as the owner's.
    const s2 = await subscriber(a, 'subb5454');
    const mine = await mintRun(a, { userId: s.id });
    const started = await mintRun(a, { createdBy: s.id });
    const ownersRun = await mintRun(a);
    const s2OnBehalf = await mintRun(a, { userId: s2.id });
    const s2Started = await mintRun(a, { createdBy: s2.id });
    for (const run of [mine, started]) {
      expect(await query.appRun({}, { ref: run.id }, ctxFor(s.id))).toMatchObject({ id: run.id });
      expect(await readsOnMcp(s.id, run.id)).toContain(`Run ${run.id}`);
    }
    for (const run of [ownersRun, s2OnBehalf, s2Started]) {
      expect(await query.appRun({}, { ref: run.id }, ctxFor(s.id))).toBeNull();
      expect(await readsOnMcp(s.id, run.id)).toBe('Run not found.');
    }
    // The second subscriber reads their own two, so the refusals above are about whose run it is, not a broken fixture.
    for (const run of [s2OnBehalf, s2Started]) {
      expect(await query.appRun({}, { ref: run.id }, ctxFor(s2.id))).toMatchObject({ id: run.id });
    }
  });

  it('a scheduled run whose trigger the subscriber made is not "started" by them: createdBy counts on MANUAL runs only', async () => {
    const a = await person('rs5454');
    const s = await subscriber(a, 'sub5454');
    // Minted MANUAL, then re-kinded: a scheduled run copies its trigger's creator into createdBy (scheduler.ts).
    const run = await mintRun(a, { createdBy: s.id });
    await db.appRun.update({ where: { id: run.id }, data: { triggerKind: 'SCHEDULE' } });
    expect(await query.appRun({}, { ref: run.id }, ctxFor(s.id))).toBeNull();
    await db.appRun.update({ where: { id: run.id }, data: { triggerKind: 'MANUAL' } });
    expect(await query.appRun({}, { ref: run.id }, ctxFor(s.id))).toMatchObject({ id: run.id });
  });

  // #5955 F2: "no longer active" is each state the relationship check refuses (hasAppRelationship: activated, not revoked,
  // not expired), not only a deleted row. Each case reads the run first, so the change of state is what closes it.
  const inactive: Array<[string, (userId: string, agentId: string) => Promise<unknown>]> = [
    ['pending (never activated)', (userId, agentId) =>
      db.agentSubscription.update({ where: { userId_agentId: { userId, agentId } }, data: { activatedAt: null } })],
    ['expired', (userId, agentId) =>
      db.agentSubscription.update({ where: { userId_agentId: { userId, agentId } }, data: { expiresAt: new Date(Date.now() - 60_000) } })],
    ['revoked', (userId, agentId) =>
      db.agentSubscription.update({ where: { userId_agentId: { userId, agentId } }, data: { revokedAt: new Date(), revokedBy: userId } })],
    ['removed', (userId, agentId) => db.agentSubscription.deleteMany({ where: { userId, agentId } })],
  ];
  for (const [state, end] of inactive) {
    it(`a subscription that is ${state} reads nothing, even of their own run`, async () => {
      const a = await person('rs5454');
      const s = await subscriber(a, 'sub5454');
      const mine = await mintRun(a, { userId: s.id, createdBy: s.id });
      expect(await query.appRun({}, { ref: mine.id }, ctxFor(s.id))).toMatchObject({ id: mine.id });
      await end(s.id, a.agent.id);
      expect(await query.appRun({}, { ref: mine.id }, ctxFor(s.id))).toBeNull();
      expect(await readsOnMcp(s.id, mine.id)).toBe('Run not found.');
    });
  }
});

describe('#5454 item 8: importNode(taskRef:) on a person\'s App with the switch off', () => {
  async function importTask(p: Person, ctx: Context) {
    let memoryRef = p.memory.id;
    const uid = (ctx as { userId?: string }).userId;
    if (uid && uid !== p.user.id) {
      memoryRef = (await db.memory.create({ data: { name: `clips ${uid}`, urn: `imp${generateId().slice(-12).toLowerCase()}:clips`, class: 'knowledge', ownerUserId: uid } })).id;
    }
    return mutation.importNode({}, { input: {
      memoryRef, loc: `clips:${generateId()}`, content: '# Imported', contentType: 'text/markdown', taskRef: p.entryId, appRef: p.app.id,
    } }, ctx);
  }

  it('the owner gets main\'s refusal and no run or node; anyone else gets FORBIDDEN first, for every off value', async () => {
    const a = await person('rs5454');
    const outsider = await db.user.create({ data: { handle: 'out5454' } });
    const nodesBefore = await db.node.count();
    // The switch is strict on purpose: only the exact value `true` turns it on (docs/engineering/environment-variables.md, PERSONAL_APP_RUNS_ENABLED; the
    // same parsing as the other deploy-window switches). `TRUE`, `1` and ` true` therefore read as off, like unset, and
    // this loop pins that, so a lenient parse cannot open the door early on an instance whose operator wrote one of them.
    for (const value of [undefined, 'TRUE', '1', ' true']) {
      if (value === undefined) delete process.env[ON]; else process.env[ON] = value;
      const err = await importTask(a, ctxFor(a.user.id)).catch((e: unknown) => e) as { message: string; extensions: { code: string } };
      expect(err.message, `off=${String(value)}`).toBe('Manual runs are not supported for user-owned Apps yet.');
      expect(err.extensions.code).toBe('BAD_USER_INPUT');
      expect(code(await importTask(a, ctxFor(outsider.id)).catch((e: unknown) => e)), `off=${String(value)}`).toBe('FORBIDDEN');
    }
    expect(await db.appRun.count()).toBe(0);
    // importTask makes a fresh clips memory for the outsider on each call (four here), and nothing else: no node was
    // imported anywhere, and no run was started.
    expect(await db.node.count()).toBe(nodesBefore);
  });

  it('with the switch on, the owner launches and the outsider is still FORBIDDEN (the two arms side by side)', async () => {
    const a = await person('rs5454');
    const outsider = await db.user.create({ data: { handle: 'out5454' } });
    const imported = await importTask(a, ctxFor(a.user.id));
    expect(await db.appRun.findUniqueOrThrow({ where: { id: imported.jobId } })).toMatchObject({ organizationId: null, ownerUserId: a.user.id });
    expect(code(await importTask(a, ctxFor(outsider.id)).catch((e: unknown) => e))).toBe('FORBIDDEN');
    expect(await db.appRun.count()).toBe(1);
  });
});

describe('#5454 item 9: cancelling a run that already finished', () => {
  /** Every row a cancel could write: every run (a spawn callback mints one), and the event tables. */
  const written = async () => ({
    runs: await db.appRun.findMany({ orderBy: { id: 'asc' } }),
    usageEvents: await db.usageEvent.count(),
    teamEvents: await db.agentTeamEvent.count(),
  });

  for (const status of ['COMPLETED', 'FAILED', 'CANCELLED'] as const) {
    it(`${status}: the owner gets the run as it stands and a platform admin gets it masked; nothing is written`, async () => {
      const a = await person('rs5454');
      // #5955 F3: the bus is a spy, so a publish (a spawn callback's run.requested) is seen instead of vanishing into null.
      const publish = vi.fn<BusClient['publish']>(async () => undefined);
      vi.mocked(getBusClient).mockImplementation(async () => ({ publish }) as unknown as BusClient);
      // The finished run is a spawn child whose parent waits on a callback: were the cancel to treat it as just cancelled,
      // handleSpawnCompletion would mint and publish the callback run and stamp the parent.
      const parent = await mintRun(a);
      await db.appRun.update({ where: { id: parent.id }, data: { status: 'RUNNING', spawn: { processItem: a.entryUrn, callback: a.entryUrn } } });
      const run = await mintRun(a, { eventData: { k: 'v' }, parentRunId: parent.id });
      // #5955 F1: a register snapshot the owner resolves to one row, so the admin's empty list is the withholding.
      const root = await db.node.create({ data: { id: generateId(), memoryId: a.memory.id, loc: 'chats:team', name: 'Team', nodeType: 'chat' } });
      const channel = await db.channel.create({ data: { memoryId: a.memory.id, loc: 'chats:team', name: 'Team', chatRootNodeId: root.id } });
      const finishedAt = new Date('2026-11-01T00:00:00.000Z');
      const failure = status === 'COMPLETED' ? undefined : { code: status === 'CANCELLED' ? 'CANCELLED' : 'BOOM' };
      const finished: Prisma.AppRunUncheckedUpdateInput = {
        status, finishedAt, ...(failure ? { failure } : {}),
        registerSnapshot: { attendee: { agentId: a.agent.id, appId: a.app.id }, rows: [{ channelId: channel.id, role: 'WATCH', mentionOnly: false }] },
      };
      await db.appRun.update({ where: { id: run.id }, data: finished });
      const before = await written();
      const register = (resolvers as unknown as { AppRun: { register: (r: unknown, x: unknown, c: Context) => Promise<unknown[]> } }).AppRun.register;

      const ownerCtx = ctxFor(a.user.id);
      const owner = await mutation.cancelAppRun({}, { ref: run.id }, ownerCtx) as Record<string, unknown>;
      expect(owner).toMatchObject({ id: run.id, status, finishedAt, entryNodeUrn: a.entryUrn, eventData: { k: 'v' } });
      expect(owner.failure ?? null).toEqual(failure ?? null);
      expect(await register(owner, {}, ownerCtx)).toHaveLength(1);

      const adminCtx = await admin();
      const masked = await mutation.cancelAppRun({}, { ref: run.id }, adminCtx) as Record<string, unknown>;
      expect(masked).toMatchObject({ id: run.id, status, finishedAt, entryNodeUrn: '' });
      expect(masked.eventData ?? null).toBeNull();
      expect(masked.failure ?? null).toBeNull();
      expect(await register(masked, {}, adminCtx)).toEqual([]);

      expect(await written()).toEqual(before);
      expect(publish).not.toHaveBeenCalled();
    });
  }
});
