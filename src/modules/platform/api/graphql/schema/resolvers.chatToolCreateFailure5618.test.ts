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
 *   - a refused create whose tool id a TERMINAL intent already names (CONFIRMED/CAPPED — a re-issued id, #5629) records a
 *     FRESH intent beside it and attempts the delete; the terminal row stays as history;
 *   - the happy path and the #4847 delete doors are unchanged.
 *
 * The invalid-identity arms (real clients) are pinned in resolvers.chatToolInvalidIdentity5618.test.ts; the
 * refused-AUTHORITY arms (#5610/#5616) in resolvers.chatToolRejudge5610.test.ts.
 */
import {
  chatToolTeardownIdle,
  chatToolTeardownSweepTick,
  recordChatToolTeardown,
  recordRefusedCreateTeardown,
  requeueCappedChatToolTeardowns,
  teardownRefusedCreate,
} from '../../../lib/chatToolTeardown.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as Sentry from '@sentry/node';
import { db } from '../../../../../shared/integrations/db/client.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { createTelegramToolConnection, deleteTelegramToolConnection } from '../../../lib/telegramClient.js';
import { createSlackToolConnection, deleteSlackToolConnection, type SlackToolConnectionIdentity } from '../../../lib/slackClient.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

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
  db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId }, orderBy: { createdAt: 'desc' } });
const slackIntentFor = (toolConnectionId: string) =>
  db.chatToolTeardownIntent.findFirst({ where: { kind: 'slack', toolConnectionId }, orderBy: { createdAt: 'desc' } });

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
    expect(await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-unheld-tg' }, orderBy: { createdAt: 'desc' } }))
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
    expect(await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-soft-tg' }, orderBy: { createdAt: 'desc' } }))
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

describe('a refused create whose tool id a TERMINAL intent already names records a FRESH intent (#5629)', () => {
  // The gap (#5618 review F1, Juniper): the unique key spanned every row, so a surviving CONFIRMED/CAPPED intent made a later
  // refused create for a re-issued id a no-op: no intent, no delete, the registration unobserved. The key is now per PENDING
  // row (cor:int:030:03 clause 4: the terminal row stays as history, never reset in place), so a fresh intent is recorded.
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
  const intentsFor = (kind: string, toolConnectionId: string) =>
    db.chatToolTeardownIntent.findMany({ where: { kind, toolConnectionId }, orderBy: { state: 'asc' } });

  it.each(['CAPPED', 'CONFIRMED'] as const)('a Telegram write failure over a %s intent for the same id: the refusal is unchanged and a fresh intent is recorded and attempted', async (state) => {
    const old = await seedTerminalIntent('telegram', 'tool-mid-tg', state);
    const createSpy = vi.spyOn(db.telegramConnection, 'create').mockRejectedValueOnce(new Error('connection write fault'));
    try {
      await expect(createTelegram()).rejects.toThrow('connection write fault'); // the caller's original error, unchanged
      await chatToolTeardownIdle();
      expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(1);
      expect(deleteTelegramToolConnection).toHaveBeenCalledWith('telegram', 'tool-mid-tg');
      const rows = await intentsFor('telegram', 'tool-mid-tg');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ id: old.id, state, attempts: state === 'CAPPED' ? 10 : 1 }); // the terminal row is history, untouched
      expect(rows[1]).toMatchObject({ state: 'PENDING', attempts: 1, connectionId: null }); // the new obligation, one attempt made
      expect(alarm).not.toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
    }
  });

  it.each(['CAPPED', 'CONFIRMED'] as const)('a Slack write failure over a %s intent for the same id: a fresh intent is recorded and attempted', async (state) => {
    const old = await seedTerminalIntent('slack', 'tool-mid-sl', state);
    const createSpy = vi.spyOn(db.slackConnection, 'create').mockRejectedValueOnce(new Error('slack write fault'));
    try {
      await expect(createSlack()).rejects.toThrow('slack write fault');
      await chatToolTeardownIdle();
      expect(deleteSlackToolConnection).toHaveBeenCalledWith('slack', 'tool-mid-sl');
      const rows = await intentsFor('slack', 'tool-mid-sl');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ id: old.id, state });
      expect(rows[1]).toMatchObject({ state: 'PENDING', attempts: 1 });
    } finally {
      createSpy.mockRestore();
    }
  });

  it('a repeat refusal over the same id does not double the fresh intent (the PENDING key still holds), and a live core row still keeps its registration', async () => {
    await seedTerminalIntent('telegram', 'tool-rep-tg', 'CONFIRMED');
    await teardownRefusedCreate(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-rep-tg' });
    await teardownRefusedCreate(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-rep-tg' });
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(1); // the second refusal found the PENDING intent: no second dispatch
    await seedTerminalIntent('slack', 'tool-rep-sl', 'CONFIRMED');
    await teardownRefusedCreate(db, { kind: 'slack', provider: 'slack', toolConnectionId: 'tool-rep-sl' });
    await teardownRefusedCreate(db, { kind: 'slack', provider: 'slack', toolConnectionId: 'tool-rep-sl' });
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).toHaveBeenCalledTimes(1);
    expect(await intentsFor('slack', 'tool-rep-sl')).toHaveLength(2);
    expect(await intentsFor('telegram', 'tool-rep-tg')).toHaveLength(2); // the terminal row plus ONE pending
    await db.telegramConnection.create({
      data: { organizationId: org.id, appId: app.id, toolConnectionId: 'tool-live-conf-tg', botId: '33', botUsername: 'LiveConf', displayName: 'LC' },
    });
    await seedTerminalIntent('telegram', 'tool-live-conf-tg', 'CONFIRMED');
    await teardownRefusedCreate(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-live-conf-tg' });
    await chatToolTeardownIdle();
    expect(await intentsFor('telegram', 'tool-live-conf-tg')).toHaveLength(1); // the live holder wins: no fresh intent
  });

  it('the delete-time recorder (recordChatToolTeardown, the door helper): a row holding an id a CAPPED refused-create intent names records its own intent', async () => {
    await seedTerminalIntent('telegram', 'tool-del-tg', 'CAPPED');
    const row = await db.telegramConnection.create({
      data: { organizationId: org.id, appId: app.id, toolConnectionId: 'tool-del-tg', botId: '34', botUsername: 'DelBot', displayName: 'D' },
    });
    const recorded = await recordChatToolTeardown(db, { kind: 'telegram', id: row.id, provider: 'telegram', toolConnectionId: 'tool-del-tg' });
    expect(recorded).not.toBeNull();
    expect(await intentsFor('telegram', 'tool-del-tg')).toHaveLength(2);
  });

  it('requeueing a CAPPED intent leaves it capped while a fresh PENDING intent already names the id, and requeues it otherwise', async () => {
    const capped = await seedTerminalIntent('telegram', 'tool-rq-tg', 'CAPPED');
    await db.chatToolTeardownIntent.create({ data: { id: generateId(), kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-rq-tg', connectionId: null, state: 'PENDING', attempts: 0 } });
    expect(await requeueCappedChatToolTeardowns(db, { id: capped.id })).toBe(0);
    expect((await db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id: capped.id } })).state).toBe('CAPPED');
    await db.chatToolTeardownIntent.deleteMany({ where: { kind: 'telegram', toolConnectionId: 'tool-rq-tg', state: 'PENDING' } });
    expect(await requeueCappedChatToolTeardowns(db, { id: capped.id })).toBe(1);
  });

  it('requeue-all with two CAPPED rows for one key requeues only the newest and does not fault (LOCAL P2, #6078)', async () => {
    const older = await seedTerminalIntent('telegram', 'tool-two-tg', 'CAPPED');
    await db.chatToolTeardownIntent.update({ where: { id: older.id }, data: { createdAt: new Date(Date.now() - 60_000) } });
    const newer = await seedTerminalIntent('telegram', 'tool-two-tg', 'CAPPED');
    const unrelated = await seedTerminalIntent('slack', 'tool-other-sl', 'CAPPED'); // an unrelated key in the same batch must still requeue
    expect(await requeueCappedChatToolTeardowns(db, { all: true })).toBe(2);
    expect((await db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id: unrelated.id } })).state).toBe('PENDING');
    expect((await db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id: newer.id } })).state).toBe('PENDING');
    expect((await db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id: older.id } })).state).toBe('CAPPED');
  });

  it('a PENDING intent committing for one key between the candidate read and its update skips that key; every other key still requeues (LOCAL delta P2, #6078)', async () => {
    const racing = await seedTerminalIntent('telegram', 'tool-race2-tg', 'CAPPED');
    const other = await seedTerminalIntent('slack', 'tool-race2-sl', 'CAPPED');
    const original = db.$queryRaw.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let reads = 0;
    const spy = vi.spyOn(db, '$queryRaw').mockImplementation((async (...args: unknown[]) => {
      const out = await original(...args);
      if (++reads === 1) { // right after the candidate read: a refused create's fresh PENDING intent commits for the telegram key
        await db.chatToolTeardownIntent.create({ data: { id: generateId(), kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-race2-tg', connectionId: null, state: 'PENDING', attempts: 0 } });
      }
      return out;
    }) as never);
    try {
      expect(await requeueCappedChatToolTeardowns(db, { all: true })).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect((await db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id: racing.id } })).state).toBe('CAPPED');
    expect((await db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id: other.id } })).state).toBe('PENDING');
  });

  it('the unique violation of the PENDING key skips ONLY that row (a concurrent uncommitted insert surfaces it at the update), any other fault is rethrown', async () => {
    const a = await seedTerminalIntent('telegram', 'tool-viol-tg', 'CAPPED');
    const b = await seedTerminalIntent('slack', 'tool-viol-sl', 'CAPPED');
    const original = db.$queryRaw.bind(db) as (...args: unknown[]) => Promise<unknown>;
    const failWith = (error: Error) => {
      let calls = 0;
      return vi.spyOn(db, '$queryRaw').mockImplementation((async (...args: unknown[]) => {
        if (++calls === 2) throw error; // the first per-row UPDATE (call 1 is the candidate read)
        return original(...args);
      }) as never);
    };
    const violation = new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2010', clientVersion: 'test', meta: { code: '23505' } });
    const spy = failWith(violation);
    try {
      expect(await requeueCappedChatToolTeardowns(db, { all: true })).toBe(1); // one key skipped, the other requeued
    } finally { spy.mockRestore(); }
    const states = [(await db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id: a.id } })).state, (await db.chatToolTeardownIntent.findUniqueOrThrow({ where: { id: b.id } })).state].sort();
    expect(states).toEqual(['CAPPED', 'PENDING']);
    const other = failWith(new Error('some other database fault'));
    try {
      await expect(requeueCappedChatToolTeardowns(db, { all: true })).rejects.toThrow('some other database fault');
    } finally { other.mockRestore(); }
  });
});

// SEC10 delta pin (restored from main; it lived in the terminal-alarm describe this change replaced).
describe('the intent row and the refusal carry no secret', () => {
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
