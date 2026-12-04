/**
 * #3941 (hrn:node:hadronmemory.com:specs:cor:urn:010:01, the App event row; Holger 2026-11-11, R3): one entry of an App's
 * event stream is addressed as `hrn:appevent:<root>:<app-slug>:<event-id>`, COMPUTED at read time from the App's current
 * urn plus the event id (no column). `resolveUrn` resolves it through the App's reference (the rename alias map), then the
 * gate `agentTeamEvents` applies (`withReadableApp`: an App participant or the App's own key, cor:agt:050:21, :23), then the
 * event scoped to THAT App. Every refusal is the one null (cor:api:180:01): a caller outside the App, an event of another
 * App under this App's slug, a malformed body, a leaf that is not an event id and a nonexistent event are indistinguishable.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { runContext } from '../../../jobs/appRunDeps.js';
import { testRunAgentId } from '../../../test/runAgent.js';
import { settledTeamEventQueries, useTeamEventHorizonTimeout } from '../../../../../shared/test/teamEventHorizon.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

afterEach(() => { vi.restoreAllMocks(); });
// The oldest-first agentTeamEvents read serves only rows below the cluster-wide snapshot xmin (#4098), so another
// transaction open anywhere on the instance can briefly hide a fresh fixture; wait for the horizon before each read.
useTeamEventHorizonTimeout();

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let alice: { id: string }; // member of X and Y
let bob: { id: string };   // member of X only
let eve: { id: string };   // a member of the org, but of no App
let zed: { id: string };   // another org entirely
let appX: { id: string; urn: string };
let appY: { id: string; urn: string };
let keyX: { id: string };
let keyY: { id: string };

const as = (u: { id: string }): Context => ({ db, userId: u.id, roles: ['READER'] });
const keyCtx = (app: { id: string }, key: { id: string }): Context => ({ db, appId: app.id, appKeyId: key.id, roles: [] });
const user = (githubId: number) => db.user.create({ data: { id: generateId(), githubId, githubUsername: `u${githubId}-${generateId().slice(0, 6)}`, roles: ['READER'] }, select: { id: true } });

let server: ApolloServer<Context>;
async function gql(query: string, variables: Record<string, unknown>, c: Context) {
  const res = await server.executeOperation({ query, variables }, { contextValue: c });
  if (res.body.kind !== 'single') throw new Error('expected a single result');
  return res.body.singleResult;
}
const RESOLVE = 'query($urn: String!) { resolveUrn(urn: $urn) { kind id organizationId fragment } }';
const resolve = (urn: string, c: Context) => gql(RESOLVE, { urn }, c);
const EVENTS = 'query($app: ID!) { agentTeamEvents(appRef: $app, limit: 200) { id type urn } }';
async function eventsOf(app: { id: string }, c: Context): Promise<{ id: string; type: string; urn: string | null }[]> {
  const r = await gql(EVENTS, { app: app.id }, c);
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  return (r.data as any).agentTeamEvents;
}
const urnOfEvent = async (app: { id: string }, eventId: string) => {
  const row = (await eventsOf(app, as(alice))).find((e) => e.id === eventId);
  expect(row, `event ${eventId} is in the App's stream`).toBeDefined();
  return row!.urn;
};

beforeEach(async () => {
  await cleanDb(db);
  server = new ApolloServer<Context>({ typeDefs, resolvers: { ...resolvers, Query: settledTeamEventQueries(resolvers.Query as Record<string, any>, db) } as never, includeStacktraceInErrorResponses: false });
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'e-org', urn: `e-org-${suffix}.com` } });
  const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'z-org', urn: `z-org-${suffix}.com` } });
  alice = await user(39_411);
  bob = await user(39_412);
  eve = await user(39_413);
  zed = await user(39_414);
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: alice.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: eve.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: otherOrg.id, userId: zed.id, role: 'ADMIN' } });
  appX = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'X', urn: `${org.urn}:x` } });
  appY = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Y', urn: `${org.urn}:y` } });
  await db.appMember.create({ data: { appId: appX.id, userId: alice.id, role: 'member' } });
  await db.appMember.create({ data: { appId: appY.id, userId: alice.id, role: 'member' } });
  await db.appMember.create({ data: { appId: appX.id, userId: bob.id, role: 'member' } });
  keyX = await db.appKey.create({ data: { id: generateId(), appId: appX.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd' }, select: { id: true } });
  keyY = await db.appKey.create({ data: { id: generateId(), appId: appY.id, keyHash: `h-${generateId()}`, keyPreview: 'efgh' }, select: { id: true } });
});

/** Every kind of row the stream holds: a task event (written by createAgentTask), an alarm, availability and a host event. */
async function seed() {
  const task: any = await M.createAgentTask({}, { input: { appRef: appX.id, title: 'loose' } }, as(alice));
  const taskEvent = await db.agentTeamEvent.findFirstOrThrow({ where: { appId: appX.id, type: 'task.created', taskId: task.id } });
  const alarm = await db.agentTeamEvent.create({ data: { appId: appX.id, type: 'stall.no-progress', taskId: task.id, severity: 'alarm', chain: [], episodeStart: new Date() } });
  const availability = await db.agentTeamEvent.create({ data: { appId: appX.id, type: 'availability.changed', payload: { state: 'available' } } });
  const host = await db.agentTeamEvent.create({ data: { appId: appX.id, type: 'host.registered', payload: {} } });
  await M.createAgentTask({}, { input: { appRef: appY.id, title: 'on Y' } }, as(alice));
  const onY = await db.agentTeamEvent.findFirstOrThrow({ where: { appId: appY.id, type: 'task.created' } });
  return { task, taskEvent, alarm, availability, host, onY };
}

describe('#3941 AgentTeamEvent.urn: computed from the App urn and the event id', () => {
  it('the SDL declares AgentTeamEvent.urn', () => {
    const block = typeDefs.match(/type AgentTeamEvent \{[\s\S]*?\n {2}\}/)![0];
    expect(block).toMatch(/\n {4}urn: String\n/);
  });

  it('agentTeamEvents { urn } emits hrn:appevent:<root>:<app-slug>:<event-id> for every row of the stream', async () => {
    const { taskEvent, alarm, availability, host } = await seed();
    const events = await eventsOf(appX, as(alice));
    expect(events.length).toBeGreaterThanOrEqual(4);
    for (const e of events) expect(e.urn).toBe(`hrn:appevent:${org.urn}:x:${e.id}`);
    for (const row of [taskEvent, alarm, availability, host]) {
      expect(events.find((e) => e.id === row.id)?.urn).toBe(`hrn:appevent:${org.urn}:x:${row.id}`);
    }
  });

  it('a stored App urn that cannot compose gives urn null on that row, and the list still answers', async () => {
    const { taskEvent } = await seed();
    await db.app.update({ where: { id: appX.id }, data: { urn: `${org.urn}:x:extra` } });
    const r = await gql(EVENTS, { app: appX.id }, as(alice));
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    const events = (r.data as any).agentTeamEvents as { id: string; urn: string | null }[];
    expect(events.find((e) => e.id === taskEvent.id)).toBeDefined();
    for (const e of events) expect(e.urn, e.id).toBeNull();
  });

  // #5738 items 1 and 3: each stored App urn below fails a DIFFERENT guard of composeAppEventUrn (the no-colon check, the
  // composer's empty-root check, its atom grammar), so deleting any one guard turns exactly its row red.
  it.each([
    ['no colon at all (the no-colon guard)', 'nocolon'],
    ['an empty root (the composer\'s root check)', ':x'],
    ['an atom outside the grammar (the composer\'s atom check)', 'e-org.com:Bad Slug!'],
  ])('a stored App urn with %s gives urn null on every row, and the list still answers', async (_why, stored) => {
    const { taskEvent } = await seed();
    await db.app.update({ where: { id: appX.id }, data: { urn: stored } });
    const events = await eventsOf(appX, as(alice));
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events.find((e) => e.id === taskEvent.id)).toBeDefined();
    for (const e of events) expect(e.urn, e.id).toBeNull();
  });
});

describe('#3941 resolveUrn appevent arm', () => {
  it('resolves the URN to the event for a participant and for the App\'s own key', async () => {
    const { taskEvent } = await seed();
    const urn = `hrn:appevent:${org.urn}:x:${taskEvent.id}`;
    const want = { kind: 'appevent', id: taskEvent.id, organizationId: org.id, fragment: null };
    for (const c of [as(alice), as(bob), keyCtx(appX, keyX)]) {
      const r = await resolve(urn, c);
      expect(r.errors).toBeUndefined();
      expect((r.data as any).resolveUrn).toEqual(want);
    }
  });

  it('round-trips: the emitted URN of a task event, an alarm, an availability event and a host event resolves to the same event', async () => {
    const { taskEvent, alarm, availability, host } = await seed();
    for (const row of [taskEvent, alarm, availability, host]) {
      const urn = (await urnOfEvent(appX, row.id))!;
      expect(urn).not.toBeNull();
      expect((await resolve(urn, as(bob))).data).toEqual({ resolveUrn: { kind: 'appevent', id: row.id, organizationId: org.id, fragment: null } });
    }
  });

  it('a URN through the App\'s rename alias resolves to the same event', async () => {
    const { alarm } = await seed();
    const renamed = `renamed-${generateId().slice(0, 8)}.test:old`;
    await db.urnAlias.create({ data: { urn: renamed, entityType: 'APP', entityId: appX.id, reason: 'RENAME', replacedByUrn: appX.urn } });
    expect((await resolve(`hrn:appevent:${renamed}:${alarm.id}`, as(alice))).data).toEqual({
      resolveUrn: { kind: 'appevent', id: alarm.id, organizationId: org.id, fragment: null },
    });
  });

  it('existence hiding: every refusal is the same whole response as a URN that names nothing', async () => {
    const { task, taskEvent, onY } = await seed();
    const good = `hrn:appevent:${org.urn}:x:${taskEvent.id}`;
    // Positive control: the same URN resolves for a participant, so each null below is the arm refusing, not a broken arm.
    expect((await resolve(good, as(bob))).data).toEqual({ resolveUrn: { kind: 'appevent', id: taskEvent.id, organizationId: org.id, fragment: null } });
    const nothing = await resolve(`hrn:appevent:${org.urn}:x:${generateId()}`, as(alice));
    expect(nothing).toEqual({ data: { resolveUrn: null } });
    const refusals: [string, string, Context][] = [
      ['org member outside the App', good, as(eve)],
      ['another org', good, as(zed)],
      ['an App the caller cannot reach', `hrn:appevent:${org.urn}:y:${onY.id}`, as(bob)],
      ['another App\'s event under this App\'s slug', `hrn:appevent:${org.urn}:x:${onY.id}`, as(alice)],
      ['another App\'s key', good, keyCtx(appY, keyY)],
      ['no such App', `hrn:appevent:${org.urn}:nosuchapp:${taskEvent.id}`, as(alice)],
      ['wrong arity, no App slug', `hrn:appevent:${org.urn}:${taskEvent.id}`, as(alice)],
      ['wrong arity, extra segment', `hrn:appevent:${org.urn}:x:extra:${taskEvent.id}`, as(alice)],
      ['a leaf that is not an event id (a task id)', `hrn:appevent:${org.urn}:x:${task.id}`, as(alice)],
      ['a fragment', `${good}#data`, as(alice)],
    ];
    for (const [why, urn, c] of refusals) expect(await resolve(urn, c), why).toEqual(nothing);
  });

  it('a headless run answers as agentTeamEvents does: refused, so the one null', async () => {
    const { taskEvent } = await seed();
    // A REAL running run whose root automation holds a live team snapshot grant: the run arm (`allowRun`) would admit it
    // if resolveUrn passed `allowRun`, so the null below is the arm's own refusal and not a run that was never bound.
    const schedule = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId: appX.id, name: 'Snapshot automation', cron: '* * * * *', entryNodeUrn: 'hrn:node:appevent3941.example:flows:report' } });
    await db.appAutomationTeamSnapshotGrant.create({ data: { appId: appX.id, triggerKind: 'SCHEDULE', triggerId: schedule.id, grantedBy: alice.id } });
    const run = await db.appRun.create({ data: { id: generateId(), organizationId: org.id, appId: appX.id, agentId: await testRunAgentId(db, org.id, appX.id), userId: null, triggerKind: 'SCHEDULE', triggerId: schedule.id, entryNodeUrn: 'hrn:node:appevent3941.example:flows:report', status: 'RUNNING' } });
    const runCtx = runContext(db, run);
    const list = await gql(EVENTS, { app: appX.id }, runCtx);
    expect(list.errors?.[0]?.extensions?.code).toBe('APP_NOT_FOUND');
    expect(await resolve(`hrn:appevent:${org.urn}:x:${taskEvent.id}`, runCtx)).toEqual({ data: { resolveUrn: null } });
  });

  it('an App alias that names two Apps is the one null, not an error', async () => {
    const { taskEvent } = await seed();
    const old = `${org.urn}:old`;
    const viaAlias = `hrn:appevent:${old}:${taskEvent.id}`;
    await db.app.update({ where: { id: appX.id }, data: { legacyUrn: old } });
    expect((await resolve(viaAlias, as(alice))).data).toEqual({ resolveUrn: { kind: 'appevent', id: taskEvent.id, organizationId: org.id, fragment: null } });
    await db.app.update({ where: { id: appY.id }, data: { legacyUrn: old } });
    expect(await resolve(viaAlias, as(alice))).toEqual({ data: { resolveUrn: null } });
  });

  it('a database fault in the event lookup propagates; it is never concealed as not-found', async () => {
    const { taskEvent } = await seed();
    const urn = `hrn:appevent:${org.urn}:x:${taskEvent.id}`;
    const original = db.agentTeamEvent.findFirst.bind(db.agentTeamEvent);
    let injected = false;
    vi.spyOn(db.agentTeamEvent, 'findFirst').mockImplementation(((args: any) => {
      if (!injected && args?.where?.id === taskEvent.id) {
        injected = true;
        return Promise.reject(new Error('3941 event lookup outage'));
      }
      return original(args);
    }) as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await resolve(urn, as(alice));
    expect(injected, 'the fault reached the arm\'s event lookup').toBe(true);
    expect(r.errors?.length ?? 0).toBeGreaterThan(0);
    expect((r.data as any)?.resolveUrn ?? null).toBeNull();
  });
});
