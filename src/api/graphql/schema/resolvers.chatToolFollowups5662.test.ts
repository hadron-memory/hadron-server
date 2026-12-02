/**
 * #5662 — the pins and the one capture #5654's review seats deferred (the refused-create teardown, #5618):
 *
 *   - the invalid-identity arm's missing cases (the real clients over a stubbed transport): an id a live row holds,
 *     a provider mismatch on an otherwise valid identity, a failure to record;
 *   - an invalid-identity answer that names NO usable id raises ONE Sentry event carrying kind and provider only
 *     (never an id, a token or provider error text). The event only makes that case visible: the registration itself
 *     still cannot be torn down, and nothing here covers or closes it (#5629 and the tool-side listing gap);
 *   - the terminal-intent alarm: its fingerprint (tag, kind, tool id), its `extra` keys, its `kind` filter, a
 *     soft-deleted row beside a terminal intent, and a failing diagnosis query that must not mask the refusal.
 */
import {
  CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG,
  CHAT_TOOL_TEARDOWN_UNRECORDED_TAG,
  chatToolTeardownIdle,
  teardownRefusedCreate,
} from '../../../lib/chatToolTeardown.js';
import { CHAT_TOOL_NO_USABLE_ID_TAG } from '../../../lib/chatToolInvalidIdentity.js';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import * as Sentry from '@sentry/node';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { resolvers, type Context } from './resolvers.js';

vi.mock('@sentry/node', async (original) => ({ ...(await original<typeof import('@sentry/node')>()), captureMessage: vi.fn() }));
const alarm = vi.mocked(Sentry.captureMessage);
type Hint = { tags?: Record<string, string>; fingerprint?: string[]; extra?: Record<string, unknown> };

let org: { id: string };
let app: { id: string };
let admin: { id: string };

const ctxFor = (userId: string): Context => ({ db, roles: ['READER'], userId }) as Context;
const telegramAnswer = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ id: 'tool-fu-tg', provider: 'telegram', botId: '99', botUsername: 'IrisBot', displayName: 'Iris', status: 'ACTIVE', ...overrides });
const slackAnswer = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ id: 'tool-fu-sl', provider: 'slack', teamId: 'T0001', teamName: 'Acme', botUserId: 'U0BOT', botId: 'B0BOT', status: 'ACTIVE', ...overrides });

let createAnswer = '{}';
let fetchMock: ReturnType<typeof vi.fn>;
const deleteCalls = () => fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'DELETE');

beforeEach(async () => {
  await cleanDb(db);
  alarm.mockReset();
  vi.stubEnv('TELEGRAM_TOOL_URL', 'http://telegram-tool.test:8080');
  vi.stubEnv('SLACK_TOOL_URL', 'http://slack-tool.test:8080');
  fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    if (String(input).endsWith('/connections') && init?.method === 'POST') return new Response(createAnswer, { status: 200, headers: { 'content-type': 'application/json' } });
    if (init?.method === 'DELETE') return new Response('{"error":"tool down"}', { status: 500 });
    throw new Error(`unexpected transport call: ${init?.method ?? 'GET'} ${String(input)}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  org = await db.organization.create({ data: { id: generateId(), name: 'fu-org', urn: 'fu-org' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'fu-app', urn: 'fu-org::fu-app' } });
  admin = await db.user.create({ data: { id: generateId(), email: 'admin@fu.test', name: 'admin' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const createTelegram = () => resolvers.Mutation.createTelegramConnection({}, { appRef: app.id, botToken: '123456:SECRET-TG' }, ctxFor(admin.id));
const createSlack = () =>
  resolvers.Mutation.createSlackConnection({}, { orgRef: org.id, appRef: app.id, botToken: 'xoxb-SECRET-SL', appToken: 'xapp-SECRET-SL' }, ctxFor(admin.id));
async function refusalOf(action: () => Promise<unknown>): Promise<string> {
  return action().then(
    () => 'RESOLVED',
    (e: Error & { extensions?: Record<string, unknown> }) => `${e.message}|${String(e.extensions?.code)}`,
  );
}
const intents = () => db.chatToolTeardownIntent.findMany();
const TG_REFUSAL = 'Telegram service returned an invalid connection identity.|TELEGRAM_TOOL_ERROR';
const SL_REFUSAL = 'Slack service returned an invalid connection identity.|SLACK_TOOL_ERROR';

describe('the invalid-identity arm: cases the first pins left out (#5662 item 1)', () => {
  it('Telegram: an invalid answer naming an id a LIVE row holds records nothing and deletes nothing', async () => {
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'fu-app2', urn: 'fu-org::fu-app2' } }); // one bot per App: the holder lives in another
    await db.telegramConnection.create({ data: { organizationId: org.id, appId: otherApp.id, toolConnectionId: 'tool-fu-tg', botId: '7', botUsername: 'Held', displayName: 'H' } });
    createAnswer = telegramAnswer({ botUsername: '' });
    expect(await refusalOf(createTelegram)).toBe(TG_REFUSAL);
    await chatToolTeardownIdle();
    expect(await intents()).toEqual([]);
    expect(deleteCalls()).toEqual([]);
    expect(await db.telegramConnection.count({ where: { toolConnectionId: 'tool-fu-tg', deletedAt: null } })).toBe(1);
    expect(alarm).not.toHaveBeenCalled();
  });

  it('Slack: an invalid answer naming an id a LIVE row holds records nothing and deletes nothing', async () => {
    await db.slackConnection.create({ data: { organizationId: org.id, defaultAppId: app.id, toolConnectionId: 'tool-fu-sl', teamId: 'T9', teamName: 'Held', botUserId: 'U9', botId: 'B9' } });
    createAnswer = slackAnswer({ botId: '' });
    expect(await refusalOf(createSlack)).toBe(SL_REFUSAL);
    await chatToolTeardownIdle();
    expect(await intents()).toEqual([]);
    expect(deleteCalls()).toEqual([]);
    expect(await db.slackConnection.count({ where: { toolConnectionId: 'tool-fu-sl', deletedAt: null } })).toBe(1);
    expect(alarm).not.toHaveBeenCalled();
  });

  it('Telegram: a provider MISMATCH on an otherwise valid identity is torn down like any invalid one', async () => {
    createAnswer = telegramAnswer({ provider: 'slack' });
    expect(await refusalOf(createTelegram)).toBe(TG_REFUSAL);
    await chatToolTeardownIdle();
    expect(await intents()).toMatchObject([{ kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-fu-tg', state: 'PENDING', attempts: 1, connectionId: null }]);
    expect(deleteCalls().map((c) => String(c[0]))).toEqual(['http://telegram-tool.test:8080/connections/tool-fu-tg']);
  });

  it('Slack: a provider MISMATCH on an otherwise valid identity is torn down like any invalid one', async () => {
    createAnswer = slackAnswer({ provider: 'telegram' });
    expect(await refusalOf(createSlack)).toBe(SL_REFUSAL);
    await chatToolTeardownIdle();
    expect(await intents()).toMatchObject([{ kind: 'slack', provider: 'slack', toolConnectionId: 'tool-fu-sl', state: 'PENDING', attempts: 1, connectionId: null }]);
    expect(deleteCalls().map((c) => String(c[0]))).toEqual(['http://slack-tool.test:8080/connections/tool-fu-sl']);
  });

  it.each([
    ['Telegram', 'telegram', () => telegramAnswer({ botUsername: '' }), createTelegram, TG_REFUSAL],
    ['Slack', 'slack', () => slackAnswer({ botId: '' }), createSlack, SL_REFUSAL],
  ] as const)('%s: a failure to RECORD the intent keeps the original refusal and raises the unrecorded alarm', async (_n, kind, answer, create, refusal) => {
    createAnswer = answer();
    vi.spyOn(db, '$queryRaw').mockRejectedValue(new Error('intent insert fault'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await refusalOf(create)).toBe(refusal);
    expect(await intents()).toEqual([]);
    expect(alarm).toHaveBeenCalledTimes(1);
    const [, hint] = alarm.mock.calls[0]! as [string, Hint];
    expect(hint.tags).toMatchObject({ [CHAT_TOOL_TEARDOWN_UNRECORDED_TAG]: 'true', kind });
  });
});

describe('an invalid-identity answer with NO usable id raises one event: kind and provider only (#5662 item 2)', () => {
  it.each([
    ['Telegram', 'telegram', () => telegramAnswer({ id: '' }), createTelegram, TG_REFUSAL],
    ['Slack', 'slack', () => slackAnswer({ id: '' }), createSlack, SL_REFUSAL],
  ] as const)('%s: one event, no id, no token, no provider error text; the refusal and the rest are unchanged', async (_n, kind, answer, create, refusal) => {
    createAnswer = answer();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await refusalOf(create)).toBe(refusal);
    await chatToolTeardownIdle();
    expect(alarm).toHaveBeenCalledTimes(1);
    const [message, hint] = alarm.mock.calls[0]! as [string, Hint];
    expect(hint.tags).toEqual({ [CHAT_TOOL_NO_USABLE_ID_TAG]: 'true', kind });
    expect(hint.extra).toEqual({ kind, provider: kind });
    expect(hint.fingerprint).toEqual([CHAT_TOOL_NO_USABLE_ID_TAG, kind]);
    const everything = JSON.stringify([message, hint]);
    for (const secret of ['SECRET', 'xoxb', 'xapp', 'tool-fu', 'IrisBot', 'Acme']) expect(everything).not.toContain(secret);
    expect(await intents()).toEqual([]); // still nothing recordable
    expect(deleteCalls()).toEqual([]);
  });

  it('an invalid answer WITH an id raises no no-usable-id event, and a non-identity error raises none either', async () => {
    createAnswer = telegramAnswer({ botUsername: '' });
    await refusalOf(createTelegram);
    await chatToolTeardownIdle();
    expect(alarm.mock.calls.filter((c) => (c[1] as Hint).tags?.[CHAT_TOOL_NO_USABLE_ID_TAG] !== undefined)).toEqual([]);
  });
});

describe('the terminal-intent alarm: fingerprint, extra, kind filter, soft-deleted row, a failing diagnosis (#5662 items 4, 5, 7, 8)', () => {
  const seedTerminal = (kind: 'telegram' | 'slack', toolConnectionId: string, state: 'CONFIRMED' | 'CAPPED' = 'CAPPED') =>
    db.chatToolTeardownIntent.create({
      data: { id: generateId(), kind, provider: kind, toolConnectionId, connectionId: null, state, attempts: 10, ...(state === 'CAPPED' ? { cappedAt: new Date() } : { confirmedAt: new Date() }) },
    });

  it('the event is fingerprinted by tag, kind AND tool id, and carries exactly kind, provider, toolConnectionId and intentState', async () => {
    await seedTerminal('slack', 'tool-term-1', 'CONFIRMED');
    await teardownRefusedCreate(db, { kind: 'slack', provider: 'slack', toolConnectionId: 'tool-term-1' });
    expect(alarm).toHaveBeenCalledTimes(1);
    const [, hint] = alarm.mock.calls[0]! as [string, Hint];
    expect(hint.fingerprint).toEqual([CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG, 'slack', 'tool-term-1']);
    expect(hint.extra).toEqual({ kind: 'slack', provider: 'slack', toolConnectionId: 'tool-term-1', intentState: 'CONFIRMED' });
  });

  it('the diagnosis reads the intent of the SAME kind only: a PENDING Telegram intent beside a CAPPED Slack one for the same id is quiet and the read does not fault', async () => {
    // The Telegram PENDING row makes the record's insert conflict, so the diagnosis runs; the Slack CAPPED row for the same
    // id must not be read as the Telegram state (without the kind filter the lookup finds two rows and faults).
    await db.chatToolTeardownIntent.create({ data: { id: generateId(), kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-shared-id', connectionId: null, state: 'PENDING', attempts: 0 } });
    await seedTerminal('slack', 'tool-shared-id');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    await teardownRefusedCreate(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-shared-id' });
    expect(alarm).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled(); // no "diagnosis failed" log either
    expect(await intents()).toHaveLength(2); // nothing added
  });

  it.each([
    ['telegram', async (id: string) => db.telegramConnection.create({ data: { organizationId: org.id, appId: app.id, toolConnectionId: id, botId: '5', botUsername: 'Gone', displayName: 'G', deletedAt: new Date() } })],
    ['slack', async (id: string) => db.slackConnection.create({ data: { organizationId: org.id, defaultAppId: app.id, toolConnectionId: id, teamId: 'T5', teamName: 'Gone', botUserId: 'U5', botId: 'B5', deletedAt: new Date() } })],
  ] as const)('%s: a SOFT-DELETED row holding the id does not silence the alarm beside a terminal intent', async (kind, seedDeletedRow) => {
    await seedDeletedRow('tool-soft-1');
    await seedTerminal(kind, 'tool-soft-1');
    await teardownRefusedCreate(db, { kind, provider: kind, toolConnectionId: 'tool-soft-1' });
    expect(alarm).toHaveBeenCalledTimes(1);
    expect((alarm.mock.calls[0]![1] as Hint).tags?.[CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG]).toBe('true');
  });

  it('a FAILING diagnosis query neither throws nor raises the terminal alarm: the caller keeps its own refusal', async () => {
    await seedTerminal('telegram', 'tool-diag-1');
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    // First statement (the record's insert) conflicts and returns nothing; the second (the diagnosis) faults.
    vi.spyOn(db, '$queryRaw').mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('diagnosis fault'));
    await expect(teardownRefusedCreate(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-diag-1' })).resolves.toBeUndefined();
    expect(alarm).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('conflict diagnosis failed'), expect.any(Error));
  });

  it('at a door: a refusal still surfaces unchanged when the diagnosis query faults', async () => {
    await seedTerminal('telegram', 'tool-diag-2');
    createAnswer = telegramAnswer({ id: 'tool-diag-2', botUsername: '' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(db, '$queryRaw').mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('diagnosis fault'));
    expect(await refusalOf(createTelegram)).toBe(TG_REFUSAL);
    expect(alarm).not.toHaveBeenCalled();
  });
});
