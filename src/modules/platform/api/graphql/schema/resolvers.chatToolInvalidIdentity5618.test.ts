/**
 * #5618 — the chat-tool clients' INVALID-IDENTITY arms (the tool answered 2xx but the identity it derived cannot be
 * used) tear the fresh registration down through the GUARANTEED path (cor:int:030:03 clauses 1-2):
 *
 *   - Telegram's arm did a bare fire-and-forget delete (no intent, so a lost delete stranded the registration);
 *   - Slack's arm tore NOTHING down at all;
 *   - now the client reports the unusable identity as a typed error naming the tool connection id when one is usable
 *     (an instance field, never extensions: the wire error is byte-identical), and the RESOLVER records ONE teardown
 *     intent for it and attempts the delete at once — the sweep retries a lost one;
 *   - an answer with no usable id cannot name an intent (the tool-side listing gap, cor:int:030:03's stated limit);
 *     the client logs it loudly instead of skipping silently;
 *   - the refusal text and code are unchanged, and no token or secret reaches the intent row or the wire error.
 *
 * The clients are NOT module-mocked here: the tool transport (global fetch) is stubbed, so the real client runs end
 * to end — the same shape resolvers.chatToolCreateFailure5618.test.ts pins for the write-failure arms with the
 * clients mocked.
 */
import { chatToolTeardownIdle, chatToolTeardownSweepTick } from '../../../lib/chatToolTeardown.js';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import * as Sentry from '@sentry/node';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const TELEGRAM_URL_ENV = 'TELEGRAM_TOOL_URL';
const SLACK_URL_ENV = 'SLACK_TOOL_URL';

vi.mock('@sentry/node', async (original) => ({ ...(await original<typeof import('@sentry/node')>()), captureMessage: vi.fn() }));
const alarm = vi.mocked(Sentry.captureMessage);

let org: { id: string };
let app: { id: string };
let admin: { id: string };
// Juniper's blind F7: the env vars are RESTORED, not deleted — a value a developer's environment carried before this
// suite must survive it (deleting changed the process for every test that runs after this file in the same worker).
let priorTelegramUrl: string | undefined;
let priorSlackUrl: string | undefined;

const ctxFor = (userId: string): Context => ({ db, roles: ['READER'], userId }) as Context;

/** The tool's registration answer; tests override the identity fields that make it invalid. */
const telegramAnswer = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ id: 'tool-inv-tg', provider: 'telegram', botId: '99', botUsername: 'IrisBot', displayName: 'Iris', status: 'ACTIVE', ...overrides });
const slackAnswer = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ id: 'tool-inv-sl', provider: 'slack', teamId: 'T0001', teamName: 'Acme', botUserId: 'U0BOT', botId: 'B0BOT', status: 'ACTIVE', ...overrides });

interface FetchPlan { createAnswer: string; deleteStatus: number; deleteAnswer: string }
let plan: FetchPlan;
let fetchMock: ReturnType<typeof vi.fn>;

/** Route the stubbed transport: POST /connections answers the plan's identity; DELETE answers deleteStatus. */
function stubFetch(): void {
  fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/connections') && init?.method === 'POST') return new Response(plan.createAnswer, { status: 200, headers: { 'content-type': 'application/json' } });
    if (init?.method === 'DELETE') return new Response(plan.deleteAnswer, { status: plan.deleteStatus });
    throw new Error(`unexpected transport call: ${init?.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
}

const deleteCalls = (base: string): string[] =>
  fetchMock.mock.calls
    .map((c) => String(c[0]))
    .filter((url) => url.startsWith(base) && url.includes('/connections/'));

beforeEach(async () => {
  await cleanDb(db);
  alarm.mockReset();
  priorTelegramUrl = process.env[TELEGRAM_URL_ENV];
  priorSlackUrl = process.env[SLACK_URL_ENV];
  process.env[TELEGRAM_URL_ENV] = 'http://telegram-tool.test:8080';
  process.env[SLACK_URL_ENV] = 'http://slack-tool.test:8080';
  plan = { createAnswer: '{}', deleteStatus: 500, deleteAnswer: '{"error":"tool down"}' }; // the delete does NOT confirm by default
  stubFetch();
  org = await db.organization.create({ data: { id: generateId(), name: 'iv-org', urn: 'iv-org' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'iv-app', urn: 'iv-org::iv-app' } });
  admin = await db.user.create({ data: { id: generateId(), email: 'admin@iv.test', name: 'admin' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (priorTelegramUrl === undefined) delete process.env[TELEGRAM_URL_ENV]; else process.env[TELEGRAM_URL_ENV] = priorTelegramUrl;
  if (priorSlackUrl === undefined) delete process.env[SLACK_URL_ENV]; else process.env[SLACK_URL_ENV] = priorSlackUrl;
});

const createTelegram = () => resolvers.Mutation.createTelegramConnection({}, { appRef: app.id, botToken: '123456:SECRET-TG' }, ctxFor(admin.id));
const createSlack = () =>
  resolvers.Mutation.createSlackConnection({}, { orgRef: org.id, appRef: app.id, botToken: 'xoxb-SECRET-SL', appToken: 'xapp-SECRET-SL' }, ctxFor(admin.id));

/** The refusal's message + wire code, for byte-identity comparisons. */
async function refusalOf(action: () => Promise<unknown>): Promise<string> {
  return action().then(
    () => 'RESOLVED',
    (e: Error & { extensions?: Record<string, unknown> }) => `${e.message}|${String(e.extensions?.code)}`,
  );
}

describe('createTelegramConnection: the invalid-identity arm (#5618)', () => {
  it('an unusable identity with an id: the refusal is unchanged, ONE intent is recorded and the delete is attempted at once — and the sweep retries it', async () => {
    plan.createAnswer = telegramAnswer({ botUsername: '' }); // shape-invalid: the tool registered under 'tool-inv-tg'
    const refusal = await refusalOf(() => createTelegram());
    expect(refusal).toBe('Telegram service returned an invalid connection identity.|TELEGRAM_TOOL_ERROR');
    expect(await db.telegramConnection.count()).toBe(0);
    await chatToolTeardownIdle();
    expect(deleteCalls('http://telegram-tool.test:8080')).toEqual(['http://telegram-tool.test:8080/connections/tool-inv-tg']);
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-inv-tg' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'PENDING', attempts: 1, connectionId: null, kind: 'telegram', provider: 'telegram' });
    // The sweep retries (clock past the first wait) once the tool answers success — the acceptance's retry path.
    plan.deleteStatus = 200;
    plan.deleteAnswer = '{"deleted":true}';
    const tick = await chatToolTeardownSweepTick(db, new Date(Date.now() + 6 * 60_000));
    expect(tick.confirmed).toBe(1);
    expect((await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-inv-tg' }, orderBy: { createdAt: 'desc' } }))!).toMatchObject({ state: 'CONFIRMED' });
  });

  it('an unusable identity with NO usable id names no intent: the client logs it loudly, the refusal is unchanged, nothing is deleted', async () => {
    plan.createAnswer = telegramAnswer({ id: '' }); // no id core could ever name
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refusal = await refusalOf(() => createTelegram());
      expect(refusal).toBe('Telegram service returned an invalid connection identity.|TELEGRAM_TOOL_ERROR');
      await chatToolTeardownIdle();
      expect(fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'DELETE')).toEqual([]); // nothing to delete
      expect(await db.chatToolTeardownIntent.count()).toBe(0); // nothing recordable — but never silent:
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('no usable connection id'));
      // The refused_create_unrecorded alarm is NOT raised: nothing was attempted, so the alarm (whose text names a
      // registration id) would report a phantom. The no-usable-id event (#5662; kind and provider only) is the one capture.
      expect(alarm.mock.calls.map((c) => (c[1] as { tags?: Record<string, string> }).tags?.['chat_tool_teardown.refused_create_unrecorded'])).toEqual([undefined]);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('a VALID identity is unchanged: the row is written and no intent exists', async () => {
    plan.createAnswer = telegramAnswer();
    plan.deleteStatus = 200;
    plan.deleteAnswer = '{"deleted":true}';
    const row = await createTelegram();
    expect(row).toMatchObject({ toolConnectionId: 'tool-inv-tg', botUsername: 'IrisBot' });
    await chatToolTeardownIdle();
    expect(deleteCalls('http://telegram-tool.test:8080')).toEqual([]); // no teardown on the happy path
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(await db.telegramConnection.count()).toBe(1);
  });
});

describe('createSlackConnection: the invalid-identity arm (#5618)', () => {
  it('an unusable identity with an id: the refusal is unchanged, ONE intent is recorded and the delete is attempted at once — and the sweep retries it', async () => {
    plan.createAnswer = slackAnswer({ botId: '' }); // shape-invalid: the tool registered under 'tool-inv-sl'
    const refusal = await refusalOf(() => createSlack());
    expect(refusal).toBe('Slack service returned an invalid connection identity.|SLACK_TOOL_ERROR');
    expect(await db.slackConnection.count()).toBe(0);
    await chatToolTeardownIdle();
    expect(deleteCalls('http://slack-tool.test:8080')).toEqual(['http://slack-tool.test:8080/connections/tool-inv-sl']);
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'slack', toolConnectionId: 'tool-inv-sl' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'PENDING', attempts: 1, connectionId: null, kind: 'slack', provider: 'slack' });
    plan.deleteStatus = 200;
    plan.deleteAnswer = '{"deleted":true}';
    const tick = await chatToolTeardownSweepTick(db, new Date(Date.now() + 6 * 60_000));
    expect(tick.confirmed).toBe(1);
    expect((await db.chatToolTeardownIntent.findFirst({ where: { kind: 'slack', toolConnectionId: 'tool-inv-sl' }, orderBy: { createdAt: 'desc' } }))!).toMatchObject({ state: 'CONFIRMED' });
  });

  it('an unusable identity with NO usable id names no intent: the client logs it loudly, the refusal is unchanged, nothing is deleted', async () => {
    plan.createAnswer = slackAnswer({ id: '' });
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refusal = await refusalOf(() => createSlack());
      expect(refusal).toBe('Slack service returned an invalid connection identity.|SLACK_TOOL_ERROR');
      await chatToolTeardownIdle();
      expect(fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'DELETE')).toEqual([]);
      expect(await db.chatToolTeardownIntent.count()).toBe(0);
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('no usable connection id'));
      expect(alarm.mock.calls.map((c) => (c[1] as { tags?: Record<string, string> }).tags?.['chat_tool_teardown.refused_create_unrecorded'])).toEqual([undefined]); // only the no-usable-id event (#5662), never refused_create_unrecorded
    } finally {
      errorLog.mockRestore();
    }
  });

  it('a VALID identity is unchanged: the row is written and no intent exists', async () => {
    plan.createAnswer = slackAnswer();
    plan.deleteStatus = 200;
    plan.deleteAnswer = '{"deleted":true}';
    const row = await createSlack();
    expect(row).toMatchObject({ toolConnectionId: 'tool-inv-sl', teamId: 'T0001' });
    await chatToolTeardownIdle();
    expect(deleteCalls('http://slack-tool.test:8080')).toEqual([]);
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(await db.slackConnection.count()).toBe(1);
  });
});

describe('#5618 security posture: no secret reaches the intent row or the wire error', () => {
  it('the intent row and the refusal of an invalid-identity create carry no token, no app token and no registration key', async () => {
    plan.createAnswer = slackAnswer({ teamId: '' }); // shape-invalid; the tokens stay in the request body only
    const refusal = await refusalOf(() => createSlack());
    await chatToolTeardownIdle();
    const intents = await db.chatToolTeardownIntent.findMany();
    expect(intents).toHaveLength(1);
    const serialized = JSON.stringify(intents[0]);
    for (const secret of ['xoxb-SECRET-SL', 'xapp-SECRET-SL']) {
      expect(serialized).not.toContain(secret);
      expect(refusal).not.toContain(secret);
    }
    // The registration key is derived from the tokens — it must not appear either.
    expect(serialized).not.toMatch(/[0-9a-f]{64}/); // no 64-hex registration key or key material in the row
    const intent = intents[0]!;
    expect(Object.keys(intent).sort()).toEqual(['attempts', 'cappedAt', 'confirmedAt', 'connectionId', 'createdAt', 'id', 'kind', 'lastAttemptAt', 'provider', 'state', 'toolConnectionId']);
    expect(intent).toMatchObject({ kind: 'slack', provider: 'slack', toolConnectionId: 'tool-inv-sl', connectionId: null, state: 'PENDING' });
  });

  // Rodolfo's SEC10 P3: the explicit loop covered the Slack arm only — the same loop over a TELEGRAM invalid-identity
  // create (its bot token is a different secret shape, and the client runs for real over the stubbed transport).
  it('the intent row and the refusal of a TELEGRAM invalid-identity create carry no bot token, no registration key', async () => {
    plan.createAnswer = telegramAnswer({ botUsername: '' }); // shape-invalid; the token stays in the request body only
    const refusal = await refusalOf(() => createTelegram());
    await chatToolTeardownIdle();
    const intents = await db.chatToolTeardownIntent.findMany();
    expect(intents).toHaveLength(1);
    const serialized = JSON.stringify(intents[0]);
    expect(serialized).not.toContain('123456:SECRET-TG');
    expect(refusal).not.toContain('123456:SECRET-TG');
    expect(serialized).not.toMatch(/[0-9a-f]{64}/); // no 64-hex registration key or key material in the row
    const intent = intents[0]!;
    expect(Object.keys(intent).sort()).toEqual(['attempts', 'cappedAt', 'confirmedAt', 'connectionId', 'createdAt', 'id', 'kind', 'lastAttemptAt', 'provider', 'state', 'toolConnectionId']);
    expect(intent).toMatchObject({ kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-inv-tg', connectionId: null, state: 'PENDING' });
  });
});
