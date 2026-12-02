/**
 * #5618 — the create doors' WRITE-FAILURE arms tear the fresh registration down through the GUARANTEED path
 * (cor:int:030:03 clauses 1-2): record an intent the sweep retries, never a bare fire-and-forget delete that leaves
 * nothing behind:
 *
 *   - a failed core-row write (the P2002 duplicate race, or any other fault) records ONE `chat_tool_teardown_intents`
 *     row — so a lost or unconfirmed delete is retried by the sweep — and attempts the delete at once; the refusal
 *     texts and codes are unchanged;
 *   - the old separate liveness lookup is GONE: it failed open (a lookup fault silently skipped the teardown
 *     entirely), and the record's own `WHERE NOT EXISTS` liveness judgment is atomic with the insert. A registration
 *     whose tool id a LIVE core row holds (the race's winner, or a #4829 idempotent re-issue) records nothing and is
 *     never deleted;
 *   - a fault RECORDING the intent alarms (chat_tool_teardown.refused_create_unrecorded) and never masks the original
 *     error;
 *   - a refused create whose tool id a TERMINAL intent already names (CONFIRMED/CAPPED — a re-issued id, #5629's gap)
 *     records nothing, dispatches nothing, and ALARMS (chat_tool_teardown.refused_create_terminal_intent, the #5654 fix
 *     head): the fresh-intent fix is #5629, until then the skip is loud, not silent; a PENDING conflict stays quiet (the
 *     sweep retries it) and a live core row stays quiet (the winner keeps its registration);
 *   - the happy path and the #4847 delete doors are unchanged.
 *
 * The invalid-identity arms (real clients) are pinned in resolvers.chatToolInvalidIdentity5618.test.ts; the
 * refused-AUTHORITY arms (#5610/#5616) in resolvers.chatToolRejudge5610.test.ts.
 */
import {
  CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG,
  chatToolTeardownIdle,
  chatToolTeardownSweepTick,
  recordRefusedCreateTeardown,
  teardownRefusedCreate,
} from '../../../lib/chatToolTeardown.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as Sentry from '@sentry/node';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { createTelegramToolConnection, deleteTelegramToolConnection } from '../../../lib/telegramClient.js';
import { createSlackToolConnection, deleteSlackToolConnection, type SlackToolConnectionIdentity } from '../../../lib/slackClient.js';
import { resolvers, type Context } from './resolvers.js';

vi.mock('@sentry/node', async (original) => ({ ...(await original<typeof import('@sentry/node')>()), captureMessage: vi.fn() }));
vi.mock('../../../lib/telegramClient.js', () => ({
  createTelegramToolConnection: vi.fn(),
  deleteTelegramToolConnection: vi.fn().mockResolvedValue(undefined),
  runTelegramOperation: vi.fn().mockResolvedValue({ ok: true }),
}));
vi.mock('../../../lib/slackClient.js', () => ({
  createSlackToolConnection: vi.fn(),
  deleteSlackToolConnection: vi.fn().mockResolvedValue(undefined),
  runSlackOperation: vi.fn().mockResolvedValue({ ok: true }),
}));

const alarm = vi.mocked(Sentry.captureMessage);

let org: { id: string };
let app: { id: string };
let app2: { id: string };
let admin: { id: string };

const telegramIdentity = (overrides: Record<string, unknown> = {}) => ({
  id: 'tool-mid-tg',
  provider: 'telegram',
  botId: '99',
  botUsername: 'IrisBot',
  displayName: 'Iris',
  status: 'ACTIVE',
  ...overrides,
});

function slackIdentity(overrides: Partial<SlackToolConnectionIdentity> = {}): SlackToolConnectionIdentity {
  return {
    id: 'tool-mid-sl',
    provider: 'slack',
    teamId: 'T0001',
    teamName: 'Acme',
    botUserId: 'U0BOT',
    botId: 'B0BOT',
    status: 'ACTIVE',
    ...overrides,
  };
}

const ctxFor = (userId: string): Context => ({ db, roles: ['READER'], userId }) as Context;

async function createUser(name: string, orgId: string, role: 'ADMIN' | 'READER') {
  const user = await db.user.create({ data: { id: generateId(), email: `${name}@cf.test`, name } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: user.id, role } });
  return user;
}

/** The refusal's message + wire code, for byte-identity comparisons. */
async function refusalOf(action: () => Promise<unknown>): Promise<string> {
  return action().then(
    () => 'RESOLVED',
    (e: Error & { extensions?: Record<string, unknown> }) => `${e.message}|${String(e.extensions?.code)}`,
  );
}

beforeEach(async () => {
  await cleanDb(db);
  alarm.mockReset();
  vi.mocked(createTelegramToolConnection).mockReset();
  vi.mocked(createTelegramToolConnection).mockResolvedValue(telegramIdentity());
  vi.mocked(deleteTelegramToolConnection).mockClear();
  vi.mocked(deleteTelegramToolConnection).mockResolvedValue(false); // the tool does not confirm: the intent stays PENDING
  vi.mocked(createSlackToolConnection).mockReset();
  vi.mocked(createSlackToolConnection).mockResolvedValue(slackIdentity());
  vi.mocked(deleteSlackToolConnection).mockClear();
  vi.mocked(deleteSlackToolConnection).mockResolvedValue(false);
  org = await db.organization.create({ data: { id: generateId(), name: 'cf-org', urn: 'cf-org' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'cf-app', urn: 'cf-org::cf-app' } });
  // A second App of the same org: where a race's WINNER row lives (so the loser's write meets a unique, not the winner).
  app2 = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'cf-app2', urn: 'cf-org::cf-app2' } });
  admin = await createUser('admin', org.id, 'ADMIN');
});

const createTelegram = (ctx?: Context, appRef = app.id) =>
  resolvers.Mutation.createTelegramConnection({}, { appRef, botToken: '123456:SECRET' }, ctx ?? ctxFor(admin.id));

const createSlack = (ctx?: Context) =>
  resolvers.Mutation.createSlackConnection({}, { orgRef: org.id, appRef: app.id, botToken: 'xoxb-s', appToken: 'xapp-s' }, ctx ?? ctxFor(admin.id));

const telegramIntentFor = (toolConnectionId: string) =>
  db.chatToolTeardownIntent.findUnique({ where: { kind_toolConnectionId: { kind: 'telegram', toolConnectionId } } });
const slackIntentFor = (toolConnectionId: string) =>
  db.chatToolTeardownIntent.findUnique({ where: { kind_toolConnectionId: { kind: 'slack', toolConnectionId } } });

describe('createTelegramConnection: a failed core write tears the registration down through the guaranteed path (#5618)', () => {
  it('the duplicate race (the winner takes the bot during the tool call): the refusal is unchanged, ONE intent is recorded for the loser’s registration and the delete is attempted at once', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      // The winner lands during the tool call: same bot (bot_id), another App — the loser's write meets
      // telegram_connections_bot_active_uniq. The winner's tool id differs: the loser's registration is unheld.
      await db.telegramConnection.create({
        data: { organizationId: org.id, appId: app2.id, toolConnectionId: 'tool-winner-tg', botId: '99', botUsername: 'WinnerBot', displayName: 'W' },
      });
      return telegramIdentity();
    });
    const refusal = await refusalOf(() => createTelegram());
    expect(refusal).toBe('This bot is already connected.|BAD_USER_INPUT'); // the P2002 refusal is unchanged
    expect(await db.telegramConnection.count({ where: { deletedAt: null } })).toBe(1); // only the winner
    await chatToolTeardownIdle(); // the at-once attempt is claimed in the database before the tool is asked
    expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(1);
    expect(deleteTelegramToolConnection).toHaveBeenCalledWith('telegram', 'tool-mid-tg');
    // One intent for the loser's registration, no core row to name it (connection_id NULL), left PENDING by the unconfirmed attempt.
    const intent = await telegramIntentFor('tool-mid-tg');
    expect(intent).toMatchObject({ state: 'PENDING', attempts: 1, connectionId: null, kind: 'telegram', provider: 'telegram' });
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
  });

  it('the sweep RETRIES the unconfirmed intent the failed write left behind (the acceptance: a failed create must not leave zero intents and zero retries)', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await db.telegramConnection.create({
        data: { organizationId: org.id, appId: app2.id, toolConnectionId: 'tool-winner-tg2', botId: '99', botUsername: 'WinnerBot', displayName: 'W' },
      });
      return telegramIdentity({ id: 'tool-mid-tg2' });
    });
    await expect(createTelegram()).rejects.toThrow('This bot is already connected.');
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(1); // the unconfirmed at-once attempt
    expect((await telegramIntentFor('tool-mid-tg2'))!).toMatchObject({ state: 'PENDING', attempts: 1 });
    // The sweep's next pass (clock past the first 5-minute wait): the tool now answers success — the intent CONFIRMS.
    vi.mocked(deleteTelegramToolConnection).mockResolvedValue(true);
    const tick = await chatToolTeardownSweepTick(db, new Date(Date.now() + 6 * 60_000));
    expect(tick.confirmed).toBe(1);
    expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(2);
    expect((await telegramIntentFor('tool-mid-tg2'))!).toMatchObject({ state: 'CONFIRMED' });
  });

  it('a non-P2002 write fault propagates AS ITSELF (never a friendly refusal, never masked by the teardown) and still records the intent', async () => {
    vi.mocked(deleteTelegramToolConnection).mockResolvedValue(true); // the at-once attempt confirms
    const createSpy = vi.spyOn(db.telegramConnection, 'create').mockRejectedValueOnce(new Error('connection write fault'));
    try {
      await expect(createTelegram()).rejects.toThrow('connection write fault');
      expect(await db.telegramConnection.count()).toBe(0);
      await chatToolTeardownIdle();
      expect(deleteTelegramToolConnection).toHaveBeenCalledWith('telegram', 'tool-mid-tg');
      expect((await telegramIntentFor('tool-mid-tg'))!).toMatchObject({ state: 'CONFIRMED', connectionId: null });
    } finally {
      createSpy.mockRestore();
    }
  });

  it('a failed write whose registration a LIVE core row already holds records NOTHING and deletes NOTHING (the winner keeps its bot)', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      // #4829 idempotency: the tool hands the SAME tool id back; the winner's row (another App, same bot) lands during
      // the call. The loser's write meets the bot unique — and the liveness judgment must protect the winner.
      await db.telegramConnection.create({
        data: { organizationId: org.id, appId: app2.id, toolConnectionId: 'tool-same-tg', botId: '98', botUsername: 'SameBot', displayName: 'W' },
      });
      return telegramIdentity({ id: 'tool-same-tg', botId: '98', botUsername: 'SameBot' });
    });
    const refusal = await refusalOf(() => createTelegram());
    expect(refusal).toBe('This bot is already connected.|BAD_USER_INPUT');
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).not.toHaveBeenCalled();
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(await db.telegramConnection.count({ where: { deletedAt: null } })).toBe(1); // the winner's row, untouched
  });

  it('a fault in the liveness LOOKUP no longer skips the teardown: the intent is still recorded and the delete still attempted', async () => {
    const countSpy = vi.spyOn(db.telegramConnection, 'count').mockRejectedValue(new Error('liveness lookup fault'));
    const createSpy = vi.spyOn(db.telegramConnection, 'create').mockRejectedValueOnce(new Error('connection write fault'));
    try {
      // Main: the lookup's failure arm read as "held" and skipped the teardown entirely (zero intents, zero deletes).
      await expect(createTelegram()).rejects.toThrow('connection write fault');
      await chatToolTeardownIdle();
      expect(deleteTelegramToolConnection).toHaveBeenCalledWith('telegram', 'tool-mid-tg');
      expect((await telegramIntentFor('tool-mid-tg'))!).toMatchObject({ state: 'PENDING', connectionId: null });
    } finally {
      countSpy.mockRestore();
      createSpy.mockRestore();
    }
  });

  it('a fault RECORDING the intent alarms and never masks the refusal (the orphan is visible, not silent)', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await db.telegramConnection.create({
        data: { organizationId: org.id, appId: app2.id, toolConnectionId: 'tool-winner-tg3', botId: '99', botUsername: 'WinnerBot', displayName: 'W' },
      });
      return telegramIdentity({ id: 'tool-orphan-tg' });
    });
    vi.spyOn(db, '$queryRaw').mockRejectedValue(new Error('intent insert fault')); // the record's insert fails
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refusal = await refusalOf(() => createTelegram());
      expect(refusal).toBe('This bot is already connected.|BAD_USER_INPUT'); // the caller gets the original refusal
      expect(await db.chatToolTeardownIntent.count()).toBe(0); // nothing recorded: this is the orphan
      await chatToolTeardownIdle();
      expect(deleteTelegramToolConnection).not.toHaveBeenCalled(); // no intent, so no at-once attempt
      // The alarm: ids only, one Sentry event, and the console line names the registration an operator must clean.
      expect(alarm).toHaveBeenCalledTimes(1);
      const [message, hint] = alarm.mock.calls[0]! as [string, { tags?: Record<string, string> }];
      expect(message).toContain('not recorded');
      expect(hint?.tags?.kind).toBe('telegram');
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('tool-orphan-tg'), expect.any(Error));
    } finally {
      errorLog.mockRestore();
      vi.mocked(db.$queryRaw).mockRestore();
    }
  });

  it('the happy path is unchanged: a clean write leaves no intent and calls the tool’s delete never', async () => {
    const row = await createTelegram();
    expect(row).toMatchObject({ toolConnectionId: 'tool-mid-tg' });
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).not.toHaveBeenCalled();
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(await db.telegramConnection.count()).toBe(1);
  });
});

describe('createSlackConnection: a failed core write tears the registration down through the guaranteed path (#5618)', () => {
  it('the duplicate race (the winner takes the workspace during the tool call): the pre-check refusal is unchanged, ONE intent is recorded for the loser’s registration and the delete is attempted at once', async () => {
    vi.mocked(createSlackToolConnection).mockImplementationOnce(async () => {
      // The winner lands during the tool call: same org + workspace — the pre-check inside the try refuses the create,
      // and the catch must still tear the loser's fresh registration down (the winner's tool id differs).
      await db.slackConnection.create({
        data: { organizationId: org.id, defaultAppId: app.id, toolConnectionId: 'tool-winner-sl', teamId: 'T0001', teamName: 'Acme', botUserId: 'U0', botId: 'B0' },
      });
      return slackIdentity({ id: 'tool-mid-sl', teamId: 'T0001' });
    });
    const refusal = await refusalOf(() => createSlack());
    expect(refusal).toMatch(/^This workspace is already connected \(.+\)\.\|BAD_USER_INPUT$/); // the pre-check's own text, unchanged
    expect(await db.slackConnection.count({ where: { deletedAt: null } })).toBe(1); // only the winner
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).toHaveBeenCalledTimes(1);
    expect(deleteSlackToolConnection).toHaveBeenCalledWith('slack', 'tool-mid-sl');
    const intent = await slackIntentFor('tool-mid-sl');
    expect(intent).toMatchObject({ state: 'PENDING', attempts: 1, connectionId: null, kind: 'slack', provider: 'slack' });
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
  });

  it('a REAL P2002 at the write (the winner of another org holds the same tool id): the refusal is unchanged and the winner is protected', async () => {
    const org2 = await db.organization.create({ data: { id: generateId(), name: 'cf-org2', urn: 'cf-org2' } });
    const app2sl = await db.app.create({ data: { id: generateId(), organizationId: org2.id, name: 'cf-org2-app', urn: 'cf-org2::app' } });
    vi.mocked(createSlackToolConnection).mockImplementationOnce(async () => {
      // #4829 idempotency handed one tool id to two callers: the other org's row lands during the tool call, holds the
      // SAME tool id, and its (org, team) pair differs — the pre-check misses it, the write meets the toolConnectionId unique.
      await db.slackConnection.create({
        data: { organizationId: org2.id, defaultAppId: app2sl.id, toolConnectionId: 'tool-same-sl', teamId: 'T0002', teamName: 'Other', botUserId: 'U2', botId: 'B2' },
      });
      return slackIdentity({ id: 'tool-same-sl' });
    });
    const refusal = await refusalOf(() => createSlack());
    expect(refusal).toBe('This workspace is already connected.|BAD_USER_INPUT');
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).not.toHaveBeenCalled(); // never the winner's registration
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(await db.slackConnection.count({ where: { deletedAt: null } })).toBe(1); // the winner keeps its workspace
  });

  it('the sweep RETRIES the unconfirmed intent the failed write left behind (the acceptance: a failed create must not leave zero intents and zero retries)', async () => {
    vi.mocked(createSlackToolConnection).mockImplementationOnce(async () => {
      await db.slackConnection.create({
        data: { organizationId: org.id, defaultAppId: app.id, toolConnectionId: 'tool-winner-sl2', teamId: 'T0001', teamName: 'Acme', botUserId: 'U0', botId: 'B0' },
      });
      return slackIdentity({ id: 'tool-mid-sl2' });
    });
    await expect(createSlack()).rejects.toThrow(/This workspace is already connected/);
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).toHaveBeenCalledTimes(1); // the unconfirmed at-once attempt
    expect((await slackIntentFor('tool-mid-sl2'))!).toMatchObject({ state: 'PENDING', attempts: 1 });
    vi.mocked(deleteSlackToolConnection).mockResolvedValue(true);
    const tick = await chatToolTeardownSweepTick(db, new Date(Date.now() + 6 * 60_000));
    expect(tick.confirmed).toBe(1);
    expect(deleteSlackToolConnection).toHaveBeenCalledTimes(2);
    expect((await slackIntentFor('tool-mid-sl2'))!).toMatchObject({ state: 'CONFIRMED' });
  });

  it('a non-P2002 write fault propagates AS ITSELF and still records the intent', async () => {
    vi.mocked(deleteSlackToolConnection).mockResolvedValue(true);
    const createSpy = vi.spyOn(db.slackConnection, 'create').mockRejectedValueOnce(new Error('slack write fault'));
    try {
      await expect(createSlack()).rejects.toThrow('slack write fault');
      expect(await db.slackConnection.count()).toBe(0);
      await chatToolTeardownIdle();
      expect(deleteSlackToolConnection).toHaveBeenCalledWith('slack', 'tool-mid-sl');
      expect((await slackIntentFor('tool-mid-sl'))!).toMatchObject({ state: 'CONFIRMED', connectionId: null });
    } finally {
      createSpy.mockRestore();
    }
  });

  it('a fault in the liveness LOOKUP no longer skips the teardown: the intent is still recorded and the delete still attempted', async () => {
    const countSpy = vi.spyOn(db.slackConnection, 'count').mockRejectedValue(new Error('liveness lookup fault'));
    const createSpy = vi.spyOn(db.slackConnection, 'create').mockRejectedValueOnce(new Error('slack write fault'));
    try {
      await expect(createSlack()).rejects.toThrow('slack write fault');
      await chatToolTeardownIdle();
      expect(deleteSlackToolConnection).toHaveBeenCalledWith('slack', 'tool-mid-sl');
      expect((await slackIntentFor('tool-mid-sl'))!).toMatchObject({ state: 'PENDING', connectionId: null });
    } finally {
      countSpy.mockRestore();
      createSpy.mockRestore();
    }
  });

  it('a fault RECORDING the intent alarms and never masks the refusal (the orphan is visible, not silent)', async () => {
    const createSpy = vi.spyOn(db.slackConnection, 'create').mockRejectedValueOnce(new Error('slack write fault'));
    vi.spyOn(db, '$queryRaw').mockRejectedValue(new Error('intent insert fault'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(createSlack()).rejects.toThrow('slack write fault'); // the original fault, not the record's
      expect(await db.chatToolTeardownIntent.count()).toBe(0); // the orphan
      await chatToolTeardownIdle();
      expect(deleteSlackToolConnection).not.toHaveBeenCalled();
      expect(alarm).toHaveBeenCalledTimes(1);
      const [message, hint] = alarm.mock.calls[0]! as [string, { tags?: Record<string, string> }];
      expect(message).toContain('not recorded');
      expect(hint?.tags?.kind).toBe('slack');
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('tool-mid-sl'), expect.any(Error));
    } finally {
      createSpy.mockRestore();
      errorLog.mockRestore();
      vi.mocked(db.$queryRaw).mockRestore();
    }
  });

  it('the happy path is unchanged: a clean write leaves no intent and calls the tool’s delete never', async () => {
    const row = await createSlack();
    expect(row).toMatchObject({ toolConnectionId: 'tool-mid-sl' });
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).not.toHaveBeenCalled();
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(await db.slackConnection.count()).toBe(1);
  });
});

describe('recordRefusedCreateTeardown: the record-time liveness judgment, pinned directly (#5618)', () => {
  // The door-level pins above assert only the OUTCOME (nothing deleted, nothing left behind): with the record-time
  // judgment deleted as a mutant, the doomed intent is still recorded and then cancelled by attemptChatToolTeardown's
  // #5616 re-check before the pins look, so they stay green. This pin holds the judgment itself: the intent is never
  // even recorded for a tool connection a live core row already holds.
  it('records NOTHING for a tool connection a live core row holds (the winner keeps its registration)', async () => {
    const winner = await db.telegramConnection.create({
      data: { organizationId: org.id, appId: app.id, toolConnectionId: 'tool-live-tg', botId: '31', botUsername: 'Live', displayName: 'L' },
    });
    expect(
      await recordRefusedCreateTeardown(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: winner.toolConnectionId }),
    ).toBeNull();
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(await db.telegramConnection.count({ where: { deletedAt: null } })).toBe(1);
  });

  it('records ONE intent (connection_id NULL) for a registration no live row holds', async () => {
    const recorded = await recordRefusedCreateTeardown(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-unheld-tg' });
    expect(recorded).not.toBeNull();
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
    expect(await db.chatToolTeardownIntent.findUnique({ where: { kind_toolConnectionId: { kind: 'telegram', toolConnectionId: 'tool-unheld-tg' } } }))
      .toMatchObject({ connectionId: null, state: 'PENDING', kind: 'telegram', provider: 'telegram' });
  });

  // Jill's LOCAL F2 (a mutant removing `AND deleted_at IS NULL` kept 121/121 green): the judgment refuses a LIVE holder
  // only. A SOFT-DELETED row holding the id — the shape every #4847 delete-time intent leaves behind — must not block
  // the record: the row is gone, nothing live holds the registration.
  it('records ONE intent for an id a SOFT-DELETED row holds (the liveness judgment refuses live rows only)', async () => {
    await db.telegramConnection.create({
      data: { organizationId: org.id, appId: app.id, toolConnectionId: 'tool-soft-tg', botId: '32', botUsername: 'Gone', displayName: 'G', deletedAt: new Date() },
    });
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(
      await recordRefusedCreateTeardown(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-soft-tg' }),
    ).not.toBeNull();
    expect(await db.chatToolTeardownIntent.findUnique({ where: { kind_toolConnectionId: { kind: 'telegram', toolConnectionId: 'tool-soft-tg' } } }))
      .toMatchObject({ state: 'PENDING', connectionId: null });
  });

  // Juniper's blind F3 (the direct liveness pins were Telegram-only): the same judgment holds on the Slack table.
  it('records NOTHING for a tool connection a live SLACK row holds', async () => {
    const winner = await db.slackConnection.create({
      data: { organizationId: org.id, defaultAppId: app.id, toolConnectionId: 'tool-live-sl', teamId: 'T0009', teamName: 'Live', botUserId: 'U9', botId: 'B9' },
    });
    expect(
      await recordRefusedCreateTeardown(db, { kind: 'slack', provider: 'slack', toolConnectionId: winner.toolConnectionId }),
    ).toBeNull();
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
    expect(await db.slackConnection.count({ where: { deletedAt: null } })).toBe(1);
  });
});

describe('a refused create whose tool id a TERMINAL intent already names alarms (#5618 fix head — Juniper’s blind re-rate F1)', () => {
  // The gap: on a conflicting intent the insert records nothing, and a TERMINAL one (CONFIRMED/CAPPED) is never
  // retried by the sweep — before the fix head, a failed create for a re-issued id was a silent no-op (no intent, no
  // delete, no alarm). The fresh-intent fix is #5629; here the skip must at least be LOUD.
  const seedTerminalIntent = (kind: 'telegram' | 'slack', toolConnectionId: string, state: 'CONFIRMED' | 'CAPPED') =>
    db.chatToolTeardownIntent.create({
      data: {
        id: generateId(),
        kind,
        provider: kind,
        toolConnectionId,
        connectionId: null,
        state,
        attempts: state === 'CAPPED' ? 10 : 1,
        ...(state === 'CAPPED' ? { cappedAt: new Date() } : { confirmedAt: new Date() }),
      },
    });

  it('a Telegram write failure over a CAPPED intent for the same id: the refusal is unchanged, nothing is deleted, and the blocked teardown ALARMS', async () => {
    await seedTerminalIntent('telegram', 'tool-mid-tg', 'CAPPED');
    const createSpy = vi.spyOn(db.telegramConnection, 'create').mockRejectedValueOnce(new Error('connection write fault'));
    try {
      await expect(createTelegram()).rejects.toThrow('connection write fault'); // the caller's original error, unchanged
      await chatToolTeardownIdle();
      expect(deleteTelegramToolConnection).not.toHaveBeenCalled(); // behavior unchanged: no dispatch on a conflict
      expect(await db.chatToolTeardownIntent.count()).toBe(1); // the seeded row, not doubled
      expect(await telegramIntentFor('tool-mid-tg')).toMatchObject({ state: 'CAPPED', attempts: 10 }); // untouched, read-only diagnosis
      // The alarm: the skip is loud, ids only, once.
      expect(alarm).toHaveBeenCalledTimes(1);
      const [message, hint] = alarm.mock.calls[0]! as [string, { tags?: Record<string, string> }];
      expect(message).toContain('terminal intent');
      expect(hint?.tags?.[CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG]).toBe('true');
      expect(hint?.tags?.kind).toBe('telegram');
    } finally {
      createSpy.mockRestore();
    }
  });

  it('a Slack write failure over a CAPPED intent for the same id: the refusal is unchanged, nothing is deleted, and the blocked teardown ALARMS', async () => {
    await seedTerminalIntent('slack', 'tool-mid-sl', 'CAPPED');
    const createSpy = vi.spyOn(db.slackConnection, 'create').mockRejectedValueOnce(new Error('slack write fault'));
    try {
      await expect(createSlack()).rejects.toThrow('slack write fault');
      await chatToolTeardownIdle();
      expect(deleteSlackToolConnection).not.toHaveBeenCalled();
      expect(await db.chatToolTeardownIntent.count()).toBe(1);
      expect(await slackIntentFor('tool-mid-sl')).toMatchObject({ state: 'CAPPED', attempts: 10 });
      expect(alarm).toHaveBeenCalledTimes(1);
      const [message, hint] = alarm.mock.calls[0]! as [string, { tags?: Record<string, string> }];
      expect(message).toContain('terminal intent');
      expect(hint?.tags?.[CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG]).toBe('true');
      expect(hint?.tags?.kind).toBe('slack');
    } finally {
      createSpy.mockRestore();
    }
  });

  // Direct composer pins: the diagnosis's boundaries, beyond what a door-level pin can reach.
  it('direct: a CONFIRMED intent for the id alarms too (the tool answered this delete once; the re-issued registration is still unobserved)', async () => {
    await seedTerminalIntent('telegram', 'tool-conf-tg', 'CONFIRMED');
    await teardownRefusedCreate(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-conf-tg' });
    await chatToolTeardownIdle();
    expect(alarm).toHaveBeenCalledTimes(1);
    const [message, hint] = alarm.mock.calls[0]! as [string, { tags?: Record<string, string> }];
    expect(message).toContain('terminal intent');
    expect(hint?.tags?.kind).toBe('telegram');
    expect(deleteTelegramToolConnection).not.toHaveBeenCalled();
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
  });

  it('direct: a PENDING conflict stays QUIET (the sweep retries it) and a live core row stays QUIET (the winner keeps its registration)', async () => {
    await db.chatToolTeardownIntent.create({
      data: { id: generateId(), kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-pend-tg', connectionId: null, state: 'PENDING', attempts: 0 },
    });
    await teardownRefusedCreate(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-pend-tg' });
    // A live row AND a terminal intent at once: the re-issue-then-success shape — the live row disproves the orphan.
    await db.telegramConnection.create({
      data: { organizationId: org.id, appId: app.id, toolConnectionId: 'tool-live-conf-tg', botId: '33', botUsername: 'LiveConf', displayName: 'LC' },
    });
    await seedTerminalIntent('telegram', 'tool-live-conf-tg', 'CONFIRMED');
    await teardownRefusedCreate(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-live-conf-tg' });
    await chatToolTeardownIdle();
    expect(alarm).not.toHaveBeenCalled(); // neither the PENDING conflict nor the live holder alarms
    expect(await db.chatToolTeardownIntent.count()).toBe(2); // the two seeded rows, nothing added
    expect(deleteTelegramToolConnection).not.toHaveBeenCalled();
  });

  it('the P2002 refusal and its intent row carry no secret (SEC10 delta: the loop over a Telegram duplicate race)', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await db.telegramConnection.create({
        data: { organizationId: org.id, appId: app2.id, toolConnectionId: 'tool-winner-tg9', botId: '99', botUsername: 'WinnerBot', displayName: 'W' },
      });
      return telegramIdentity({ id: 'tool-race-tg' });
    });
    const refusal = await refusalOf(() => createTelegram());
    expect(refusal).toBe('This bot is already connected.|BAD_USER_INPUT');
    await chatToolTeardownIdle();
    const intents = await db.chatToolTeardownIntent.findMany();
    expect(intents).toHaveLength(1);
    const serialized = JSON.stringify(intents[0]);
    expect(serialized).not.toContain('123456:SECRET'); // the bot token stays in the request body only
    expect(refusal).not.toContain('123456:SECRET');
    expect(serialized).not.toMatch(/[0-9a-f]{64}/); // no registration-key material in the row
    expect(Object.keys(intents[0]!).sort()).toEqual(['attempts', 'cappedAt', 'confirmedAt', 'connectionId', 'createdAt', 'id', 'kind', 'lastAttemptAt', 'provider', 'state', 'toolConnectionId']);
    expect(intents[0]).toMatchObject({ kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-race-tg', connectionId: null, state: 'PENDING' });
  });
});
