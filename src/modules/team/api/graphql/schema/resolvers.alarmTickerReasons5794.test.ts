/**
 * #5794 — an alarm kind as a ticker reason, WRITE and READ half (delivery is src/lib/tickers/alarmTickerReasons5794.test.ts).
 *
 * The grammar is `alarm:<event-type>` over every emitted type in ALARM_EVENT_TYPES except `team.dark`. The closed
 * `TickerReason` enum and its `reasons` field keep the three existing values; the alarm kinds travel in a separate
 * `alarmReasons` field on Ticker and AgentTickerTemplate (inputs and outputs), GraphQL and MCP. A ticker needs at least
 * one reason across both fields (cor:agt:080:01).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { teamChatMutations } from '../../../../platform/api/graphql/schema/resolvers.teamChat.js';
import { mcpTickerInput } from '../../../mcp/tickerTools.js';
import { ALARM_EVENT_TYPES } from '../../../../proj/lib/agentTasks/events.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const F = resolvers as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function expectBadInputOrCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ extensions: { code } });
}
async function expectBadInput(p: Promise<unknown>, text?: RegExp) {
  try {
    await p;
    expect.fail('expected BAD_USER_INPUT');
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
    if (text) expect((e as GraphQLError).message).toMatch(text);
  }
}

let org: { id: string; urn: string };
let admin: { id: string };
let teamAgent: { id: string };
let app: { id: string };
let post: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'at-org', urn: `at-org-${suffix}.com` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 5_794_000 + Math.floor(Math.random() * 100_000), githubUsername: `at-${suffix}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  teamAgent = { id: (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id };
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  post = vi.spyOn(teamChatMutations, 'createTeamChatMessage').mockResolvedValue({} as never);
});
afterEach(() => post.mockRestore());

const createTicker = (input: Record<string, unknown> = {}) =>
  M.createTicker({}, { appRef: app.id, input: { name: `T ${generateId().slice(-5)}`, cadenceSeconds: 600, ...input } }, ctx(admin.id));
const updateTicker = (ref: string, input: Record<string, unknown>) => M.updateTicker({}, { ref, input }, ctx(admin.id));
const stored = async (id: string) => (await db.ticker.findUniqueOrThrow({ where: { id } })).reasons;
const KINDS = ALARM_EVENT_TYPES.filter((t) => t !== 'team.dark');

describe('the grammar: alarm:<event-type> over every emitted alarm type except team.dark', () => {
  it('every emitted kind is accepted, including lead cadence and saturation, stored canonically after the existing three', async () => {
    const t = await createTicker({ reasons: ['EVERY_TICK'], alarmReasons: KINDS.map((k) => `alarm:${k}`).reverse() });
    expect(await stored(t.id)).toEqual(['every-tick', ...KINDS.map((k) => `alarm:${k}`)]);
    expect(KINDS).toContain('alarm.lead-cadence');
    expect(KINDS).toContain('alarm.saturation');
  });

  it.each([
    ['team.dark (wakes nobody, cor:agt:050:34)', 'alarm:team.dark'],
    ['the legacy cadence spelling (history only)', 'alarm:alarm.coordinator-cadence'],
    ['a kind that does not exist', 'alarm:stall.nonsense'],
    ['a bare event type with no prefix', 'stall.not-started'],
    ['a non-alarm event code (QBC is open)', 'alarm:task.assigned'],
    ['an existing reason smuggled into the alarm field', 'every-tick'],
    ['an empty kind', 'alarm:'],
    ['upper case', 'ALARM:STALL.NOT-STARTED'],
    ['padding', ' alarm:stall.not-started'],
  ])('refuses %s', async (_label, bad) => {
    await expectBadInput(createTicker({ alarmReasons: [bad] }), /alarmReasons/);
    expect(await db.ticker.count({ where: { appId: app.id } })).toBe(0);
  });

  it('refuses a non-list and a non-string element', async () => {
    await expectBadInput(createTicker({ alarmReasons: 'alarm:stall.not-started' }));
    await expectBadInput(createTicker({ alarmReasons: [7] }));
  });

  it('a duplicate is stored once', async () => {
    const t = await createTicker({ alarmReasons: ['alarm:stall.no-progress', 'alarm:stall.no-progress'] });
    expect((await stored(t.id)).filter((r) => r === 'alarm:stall.no-progress')).toHaveLength(1);
  });
});

describe('create: the combined set', () => {
  it('existing clients are unchanged: reasons only, or nothing, behaves as before', async () => {
    expect(await stored((await createTicker()).id)).toEqual(['read-team-channel']);
    expect(await stored((await createTicker({ reasons: ['LIVE_CHECK'] })).id)).toEqual(['live-check']);
    await expectBadInput(createTicker({ reasons: [] }), /at least one reason/);
  });

  it('alarmReasons alone makes an alarm-only ticker (the default read-team-channel applies only when neither field names a reason)', async () => {
    expect(await stored((await createTicker({ alarmReasons: ['alarm:alarm.post-limit'] })).id)).toEqual(['alarm:alarm.post-limit']);
  });

  it('both fields combine; an empty combined set is refused', async () => {
    expect(await stored((await createTicker({ reasons: ['READ_TEAM_CHANNEL'], alarmReasons: ['alarm:stall.finish-by'] })).id)).toEqual(['read-team-channel', 'alarm:stall.finish-by']);
    await expectBadInput(createTicker({ reasons: [], alarmReasons: [] }), /at least one reason/);
  });
});

describe('read: the partition', () => {
  it('Ticker.reasons never carries an alarm string; Ticker.alarmReasons carries only them, canonical', async () => {
    const t = await createTicker({ reasons: ['EVERY_TICK'], alarmReasons: ['alarm:stall.no-progress'] });
    const row = await db.ticker.findUniqueOrThrow({ where: { id: t.id } });
    expect(F.Ticker.reasons(row)).toEqual(['EVERY_TICK']);
    expect(F.Ticker.alarmReasons(row)).toEqual(['alarm:stall.no-progress']);
  });

  it('an alarm-only ticker reads an empty enum list, and a stored kind that was retired since still reads back', async () => {
    const t = await createTicker({ alarmReasons: ['alarm:stall.no-progress'] });
    await db.$executeRaw`UPDATE tickers SET reasons = ARRAY['alarm:stall.retired-kind']::text[] WHERE id = ${t.id}`;
    const row = await db.ticker.findUniqueOrThrow({ where: { id: t.id } });
    expect(F.Ticker.reasons(row)).toEqual([]);
    expect(F.Ticker.alarmReasons(row)).toEqual(['alarm:stall.retired-kind']);
  });
});

describe('update: partial updates preserve the other partition', () => {
  it('omitting alarmReasons keeps them; omitting reasons keeps those', async () => {
    const t = await createTicker({ reasons: ['EVERY_TICK'], alarmReasons: ['alarm:stall.no-progress'] });
    await updateTicker(t.id, { reasons: ['LIVE_CHECK'] });
    expect(await stored(t.id)).toEqual(['live-check', 'alarm:stall.no-progress']);
    await updateTicker(t.id, { alarmReasons: ['alarm:stall.not-started'] });
    expect(await stored(t.id)).toEqual(['live-check', 'alarm:stall.not-started']);
    await updateTicker(t.id, { name: 'Renamed' });
    expect(await stored(t.id)).toEqual(['live-check', 'alarm:stall.not-started']);
  });

  it('an explicit empty alarmReasons removes the alarm reasons; an update that would leave none is refused and writes nothing', async () => {
    const t = await createTicker({ reasons: ['EVERY_TICK'], alarmReasons: ['alarm:stall.no-progress'] });
    await updateTicker(t.id, { alarmReasons: [] });
    expect(await stored(t.id)).toEqual(['every-tick']);
    await expectBadInput(updateTicker(t.id, { reasons: [] }), /at least one reason/);
    expect(await stored(t.id)).toEqual(['every-tick']);
  });

  it('an invalid kind on update refuses and leaves the ticker as it was', async () => {
    const t = await createTicker({ alarmReasons: ['alarm:stall.no-progress'] });
    await expectBadInput(updateTicker(t.id, { alarmReasons: ['alarm:team.dark'] }), /alarmReasons/);
    expect(await stored(t.id)).toEqual(['alarm:stall.no-progress']);
  });
});

describe('adding an alarm reason is a wider edit (cor:agt:080:20; Rook SEC10 P3-2 on #5836)', () => {
  it('a non-manager owner cannot add an alarm reason to a ticker another holder\'s worker is subscribed to', async () => {
    const mkUser = (n: number) => db.user.create({ data: { id: generateId(), githubId: 5_794_500 + n + Math.floor(Math.random() * 1000), githubUsername: `w-${n}-${generateId().slice(-6)}`, roles: ['READER'] }, select: { id: true } });
    const [owner, other] = [await mkUser(1), await mkUser(2)];
    await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'member' } });
    await db.appMember.create({ data: { appId: app.id, userId: other.id, role: 'member' } });
    const worker = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: teamAgent.id, name: 'Liam', slug: 'liam', heldByUserId: other.id, heldAt: new Date() },
    });
    const t = await M.createTicker({}, { appRef: app.id, input: { name: 'Shared', cadenceSeconds: 600 } }, ctx(owner.id));
    await db.tickerSubscription.create({ data: { id: generateId(), tickerId: t.id, workerId: worker.id, createdBy: other.id } });
    await expectBadInputOrCode(M.updateTicker({}, { ref: t.id, input: { alarmReasons: ['alarm:alarm.post-limit'] } }, ctx(owner.id)), 'TICKER_CADENCE_NEEDS_CONSENT');
    expect(await stored(t.id)).toEqual(['read-team-channel']);
    // A manager passes.
    await expect(updateTicker(t.id, { alarmReasons: ['alarm:alarm.post-limit'] })).resolves.toBeTruthy();
  });
});

describe('Agent ticker templates', () => {
  const createT = (input: Record<string, unknown>) =>
    M.createAgentTickerTemplate({}, { agentRef: teamAgent.id, input: { name: `Tpl ${generateId().slice(-5)}`, cadenceSeconds: 600, ...input } }, ctx(admin.id));
  const updateT = (t: { id: string; revision: number }, input: Record<string, unknown>) =>
    M.updateAgentTickerTemplate({}, { id: t.id, expectedRevision: t.revision, input }, ctx(admin.id));

  it('create, read and partial update follow the same rules as a ticker', async () => {
    const t = await createT({ reasons: ['EVERY_TICK'], alarmReasons: ['alarm:alarm.lead-cadence'] });
    expect(t.reasons).toEqual(['every-tick', 'alarm:alarm.lead-cadence']);
    expect(F.AgentTickerTemplate.reasons(t)).toEqual(['EVERY_TICK']);
    expect(F.AgentTickerTemplate.alarmReasons(t)).toEqual(['alarm:alarm.lead-cadence']);
    const u = await updateT(t, { alarmReasons: [] });
    expect(u.reasons).toEqual(['every-tick']);
    await expectBadInput(updateT(u, { reasons: [] }), /at least one reason/);
    await expectBadInput(updateT(u, { alarmReasons: ['alarm:team.dark'] }), /alarmReasons/);
  });

  it('the database constraint admits exactly the closed set: an alarm kind, and nothing else', async () => {
    const t = await createT({ alarmReasons: ['alarm:stall.finish-by'] });
    await expect(db.$executeRaw`UPDATE agent_ticker_templates SET reasons = ARRAY['alarm:team.dark']::text[] WHERE id = ${t.id}`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE agent_ticker_templates SET reasons = ARRAY['alarm:nonsense']::text[] WHERE id = ${t.id}`).rejects.toThrow();
    await expect(db.$executeRaw`UPDATE agent_ticker_templates SET reasons = ARRAY[]::text[] WHERE id = ${t.id}`).rejects.toThrow();
    await db.$executeRaw`UPDATE agent_ticker_templates SET reasons = ARRAY['every-tick', 'alarm:alarm.saturation']::text[] WHERE id = ${t.id}`;
  });

  it('a cast plans its tickers with the alarm reasons', async () => {
    const t = await createT({ reasons: ['EVERY_TICK'], alarmReasons: ['alarm:stall.no-progress'] });
    const plans = await db.$transaction((tx) => import('../../../lib/tickers/agentTickerTemplates.js').then((m) => m.planGeneratedTickers(tx, { appId: app.id, agentId: teamAgent.id, workerName: 'Liam' })));
    expect(plans.map((p) => p.reasons)).toEqual([['every-tick', 'alarm:stall.no-progress']]);
    expect(t.id).toBeTruthy();
  });
});

describe('the SQL carriers stay one source with the TypeScript set', () => {
  const read = (rel: string) => readFileSync(new URL(`../../../../../../prisma/${rel}`, import.meta.url), 'utf8');
  it('the template invariants list every writable alarm reason, and no other', () => {
    const sql = read('agent-ticker-template-invariants.sql');
    const listed = [...sql.matchAll(/'alarm:([a-z.\-]+)'/g)].map((m) => m[1]).sort();
    expect(listed).toEqual([...KINDS].sort());
    expect(sql).not.toContain('alarm:team.dark');
    expect(sql).not.toContain('coordinator-cadence');
  });
});

describe('MCP parity: the tools take alarmReasons and pass them to the same resolvers', () => {
  it('the input the create and update handlers hand to the resolver keeps alarmReasons (only channelIds is renamed)', () => {
    expect(mcpTickerInput({ name: 'T', alarmReasons: ['alarm:alarm.post-limit'], channelIds: ['c1'] })).toEqual({ name: 'T', alarmReasons: ['alarm:alarm.post-limit'], channelRefs: ['c1'] });
    expect(mcpTickerInput({ alarmReasons: [] })).toEqual({ alarmReasons: [] });
  });

  it('hadron_ticker_create / _update and the template tools declare alarmReasons', () => {
    const src = readFileSync(new URL('../../../mcp/tickerTools.ts', import.meta.url), 'utf8');
    for (const shape of ['SHAPE_HADRON_TICKER_CREATE', 'SHAPE_HADRON_TICKER_UPDATE', 'SHAPE_HADRON_AGENT_TICKER_TEMPLATE_CREATE', 'SHAPE_HADRON_AGENT_TICKER_TEMPLATE_UPDATE']) {
      const body = src.slice(src.indexOf(`const ${shape} = {`));
      expect(body.slice(0, body.indexOf('\n};'))).toContain('alarmReasons');
    }
  });
});
