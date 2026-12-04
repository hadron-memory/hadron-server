/**
 * #5610 — the create doors re-judge the caller's authority AFTER the tool call, at the write.
 *
 * The tool call is a wait (a live HTTP round-trip to hadrontool-telegram / hadrontool-slack). A caller whose admin
 * authority ends during it — the membership revoked (soft-deleted), or the org soft-deleted — must not get an org-owned
 * connection row holding the bot tokens. On refusal:
 *   - no row is written, and the refusal is the SAME one the first role check gives a non-admin (no distinct
 *     "revoked during the call" answer);
 *   - ONE teardown intent is recorded (`chat_tool_teardown_intents`, cor:int:030:03: no live core row will point at the
 *     registration, and a lost in-line delete must leave no orphan) and the delete is attempted at once;
 *   - a registration whose id a LIVE core row already holds is NOT torn down (the winner keeps its bot).
 *
 * The revocation lands inside the mocked tool call, exactly the issue's reproduction.
 *
 * #5616 review pins: an operational fault at the re-judge propagates as itself (never masked as Forbidden) with the
 * teardown still attempted; a failure to RECORD the intent never masks the refusal and raises the orphan alarm; a repeat
 * refusal keeps ONE intent (ON CONFLICT) with no second dispatch; the happy path records no intent; and at delete time
 * (`attemptChatToolTeardown`) an intent whose id a LIVE core row now holds is CANCELLED, never deleted past the winner.
 */
import { chatToolTeardownIdle, attemptChatToolTeardown, recordChatToolTeardown, recordRefusedCreateTeardown } from '../../../lib/chatToolTeardown.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as Sentry from '@sentry/node';
import { db } from '../../../../../shared/integrations/db/client.js';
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
let admin: { id: string };
let member: { id: string };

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
  const user = await db.user.create({ data: { id: generateId(), email: `${name}@rj.test`, name } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: user.id, role } });
  return user;
}

async function revokeAdmin(): Promise<void> {
  await db.orgMember.updateMany({ where: { organizationId: org.id, userId: admin.id, deletedAt: null }, data: { deletedAt: new Date() } });
}

async function softDeleteOrg(): Promise<void> {
  await db.organization.update({ where: { id: org.id }, data: { deletedAt: new Date() } });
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
  org = await db.organization.create({ data: { id: generateId(), name: 'rj-org', urn: 'rj-org' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'rj-app', urn: 'rj-org::rj-app' } });
  admin = await createUser('admin', org.id, 'ADMIN');
  member = await createUser('member', org.id, 'READER');
});

const createTelegram = (ctx?: Context, appRef = app.id) =>
  resolvers.Mutation.createTelegramConnection({}, { appRef, botToken: '123456:SECRET' }, ctx ?? ctxFor(admin.id));

const createSlack = (ctx?: Context) =>
  resolvers.Mutation.createSlackConnection({}, { orgRef: org.id, appRef: app.id, botToken: 'xoxb-s', appToken: 'xapp-s' }, ctx ?? ctxFor(admin.id));

describe('createTelegramConnection: authority re-judged after the tool call (#5610)', () => {
  it('a membership revocation landing during the tool call refuses the create, writes no row, records one teardown intent and attempts the delete at once', async () => {
    vi.mocked(deleteTelegramToolConnection).mockResolvedValue(true); // the tool answers success: the at-once attempt confirms
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      return telegramIdentity();
    });
    const refusal = await refusalOf(() => createTelegram());
    // The SAME refusal the first role check gives a non-admin — no distinct "revoked during the call" answer.
    expect(refusal).toBe(await refusalOf(() => createTelegram(ctxFor(member.id))));
    expect(refusal).toBe('Forbidden|FORBIDDEN');
    expect(await db.telegramConnection.count()).toBe(0);
    await chatToolTeardownIdle(); // the at-once attempt is claimed in the database before the tool is asked
    expect(deleteTelegramToolConnection).toHaveBeenCalledWith('telegram', 'tool-mid-tg');
    // One intent for the registration, no core row to name (connection_id NULL), confirmed by the at-once attempt.
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-mid-tg' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'CONFIRMED', connectionId: null });
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
  });

  it('an org deletion landing during the tool call refuses the same way, and a LOST delete leaves the intent PENDING for the sweep', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await softDeleteOrg();
      return telegramIdentity({ id: 'tool-mid-tg2' });
    });
    await expect(createTelegram()).rejects.toThrow('Forbidden');
    expect(await db.telegramConnection.count()).toBe(0);
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).toHaveBeenCalledWith('telegram', 'tool-mid-tg2');
    // The tool did not confirm (the mock resolves false, as beforeEach sets): the intent stays PENDING, claimed once, for the sweep to retry.
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-mid-tg2' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'PENDING', attempts: 1, connectionId: null });
  });

  it('a registration whose id a LIVE core row already holds is NOT torn down by the refused create (the winner keeps its bot)', async () => {
    const app2 = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'rj-app2', urn: 'rj-org::rj-app2' } });
    await db.telegramConnection.create({
      data: { organizationId: org.id, appId: app2.id, toolConnectionId: 'tool-held-tg', botId: '99', botUsername: 'W', displayName: 'W' },
    });
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      return telegramIdentity({ id: 'tool-held-tg' }); // the tool re-issues the id the winner's live row holds
    });
    await expect(createTelegram()).rejects.toThrow('Forbidden');
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).not.toHaveBeenCalledWith('telegram', 'tool-held-tg');
    expect(await db.chatToolTeardownIntent.count({ where: { toolConnectionId: 'tool-held-tg' } })).toBe(0);
    expect(await db.telegramConnection.count({ where: { deletedAt: null } })).toBe(1);
  });
});

describe('createSlackConnection: authority re-judged after the tool call (#5610)', () => {
  it('a membership revocation landing during the tool call refuses the create, writes no row, records one teardown intent and attempts the delete at once', async () => {
    vi.mocked(deleteSlackToolConnection).mockResolvedValue(true);
    vi.mocked(createSlackToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      return slackIdentity();
    });
    const refusal = await refusalOf(() => createSlack());
    expect(refusal).toBe(await refusalOf(() => createSlack(ctxFor(member.id))));
    expect(refusal).toBe('Forbidden|FORBIDDEN');
    expect(await db.slackConnection.count()).toBe(0);
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).toHaveBeenCalledWith('slack', 'tool-mid-sl');
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'slack', toolConnectionId: 'tool-mid-sl' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'CONFIRMED', connectionId: null });
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
  });

  it('an org deletion landing during the tool call refuses the same way, and a LOST delete leaves the intent PENDING for the sweep', async () => {
    vi.mocked(createSlackToolConnection).mockImplementationOnce(async () => {
      await softDeleteOrg();
      return slackIdentity({ id: 'tool-mid-sl2' });
    });
    await expect(createSlack()).rejects.toThrow('Forbidden');
    expect(await db.slackConnection.count()).toBe(0);
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).toHaveBeenCalledWith('slack', 'tool-mid-sl2');
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'slack', toolConnectionId: 'tool-mid-sl2' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'PENDING', attempts: 1, connectionId: null });
  });

  it('a registration whose id a LIVE core row already holds is NOT torn down by the refused create (the winner keeps its workspace)', async () => {
    await db.slackConnection.create({
      data: { organizationId: org.id, defaultAppId: app.id, toolConnectionId: 'tool-held-sl', teamId: 'T0009', teamName: 'Held', botUserId: 'U9', botId: 'B9' },
    });
    vi.mocked(createSlackToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      return slackIdentity({ id: 'tool-held-sl', teamId: 'T0002' }); // a different workspace, but the winner's tool id
    });
    await expect(createSlack()).rejects.toThrow('Forbidden');
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).not.toHaveBeenCalledWith('slack', 'tool-held-sl');
    expect(await db.chatToolTeardownIntent.count({ where: { toolConnectionId: 'tool-held-sl' } })).toBe(0);
    expect(await db.slackConnection.count({ where: { deletedAt: null } })).toBe(1);
  });

  it('a PENDING refused-create intent never deletes a registration a LATER create wrote under the same id (per door: slack)', async () => {
    vi.mocked(createSlackToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      return slackIdentity({ id: 'tool-later-sl' });
    });
    await expect(createSlack()).rejects.toThrow('Forbidden'); // step 1: refused, intent PENDING, one unconfirmed attempt
    await chatToolTeardownIdle();
    expect(deleteSlackToolConnection).toHaveBeenCalledTimes(1);
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'slack', toolConnectionId: 'tool-later-sl' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'PENDING' });
    // Step 2: the membership is restored and a later create gets the SAME id back (#4829 registrationKey idempotency);
    // this admin's authority holds, so the row is WRITTEN under that id.
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: admin.id }, data: { deletedAt: null } });
    vi.mocked(createSlackToolConnection).mockImplementationOnce(async () => slackIdentity({ id: 'tool-later-sl' }));
    const row = await createSlack();
    expect(row).toMatchObject({ toolConnectionId: 'tool-later-sl' });
    expect(await db.slackConnection.count({ where: { deletedAt: null } })).toBe(1);
    // Step 3: the sweep's next due attempt on the stale intent is CANCELLED at delete time — no second delete, intent closed.
    expect(await attemptChatToolTeardown(db, intent!.id, new Date(Date.now() + 6 * 60_000))).toBe('skipped');
    expect(deleteSlackToolConnection).toHaveBeenCalledTimes(1);
    expect(await db.slackConnection.count({ where: { deletedAt: null } })).toBe(1);
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
  });
});

describe('createTelegramConnection: the fault and repeat arms (#5616 review pins)', () => {
  it('an admin who STAYS admin creates with no teardown intent and no delete call (the happy path is unchanged)', async () => {
    const row = await createTelegram();
    expect(row).toMatchObject({ toolConnectionId: 'tool-mid-tg' });
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).not.toHaveBeenCalled();
    expect(await db.telegramConnection.count()).toBe(1);
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
  });

  it('an OPERATIONAL fault at the re-judge propagates as itself (never masked as Forbidden) and still tears the registration down', async () => {
    vi.mocked(deleteTelegramToolConnection).mockResolvedValue(true); // the at-once attempt confirms
    let memberRead: { mockRestore(): void } | undefined;
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      // The re-judge's own membership read fails (an operational fault, not a denial); the FIRST door check already ran.
      memberRead = vi.spyOn(db.orgMember, 'findFirst').mockRejectedValue(new Error('rejudge db fault'));
      return telegramIdentity({ id: 'tool-fault-tg' });
    });
    try {
      await expect(createTelegram()).rejects.toThrow('rejudge db fault'); // the fault itself, NOT 'Forbidden'
      expect(await db.telegramConnection.count()).toBe(0);
      await chatToolTeardownIdle();
      expect(deleteTelegramToolConnection).toHaveBeenCalledWith('telegram', 'tool-fault-tg');
      const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-fault-tg' }, orderBy: { createdAt: 'desc' } });
      expect(intent).toMatchObject({ state: 'CONFIRMED', connectionId: null });
    } finally {
      memberRead?.mockRestore();
    }
  });

  it('a failure to RECORD the intent never masks the refusal — and the orphan it leaves is ALARMED, not swallowed', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      vi.spyOn(db, '$queryRaw').mockRejectedValue(new Error('intent insert fault')); // the insert fails after the refusal
      return telegramIdentity({ id: 'tool-orphan-tg' });
    });
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refusal = await refusalOf(() => createTelegram());
      expect(refusal).toBe('Forbidden|FORBIDDEN'); // the original refusal is what the caller gets
      expect(await db.telegramConnection.count()).toBe(0);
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

  it('a PENDING refused-create intent never deletes a registration a LATER create wrote under the same id (per door: telegram)', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      return telegramIdentity({ id: 'tool-later-tg' });
    });
    await expect(createTelegram()).rejects.toThrow('Forbidden'); // step 1: refused, intent PENDING, one unconfirmed attempt
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(1);
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-later-tg' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'PENDING' });
    // Step 2: the membership is restored and a later create of the same App and token gets the SAME id back
    // (#4829 registrationKey idempotency) — this admin's authority holds, so the row is WRITTEN under that id.
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: admin.id }, data: { deletedAt: null } });
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => telegramIdentity({ id: 'tool-later-tg' }));
    const row = await createTelegram();
    expect(row).toMatchObject({ toolConnectionId: 'tool-later-tg' });
    expect(await db.telegramConnection.count({ where: { deletedAt: null } })).toBe(1);
    // Step 3: the sweep's next due attempt on the stale intent is CANCELLED at delete time — no second delete, intent closed.
    // (Clock past the 5-minute wait: the refusal's at-once attempt already stamped last_attempt_at.)
    expect(await attemptChatToolTeardown(db, intent!.id, new Date(Date.now() + 6 * 60_000))).toBe('skipped');
    expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(1); // only the first refusal's unconfirmed at-once attempt
    expect(await db.telegramConnection.count({ where: { deletedAt: null } })).toBe(1); // the live registration survives
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
  });

  it('a REPEAT refusal of the same registration keeps ONE intent (ON CONFLICT) and dispatches no second attempt', async () => {
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      return telegramIdentity({ id: 'tool-repeat-tg' });
    });
    await expect(createTelegram()).rejects.toThrow('Forbidden'); // first refusal: intent recorded, delete attempted, not confirmed
    await chatToolTeardownIdle();
    expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(1);
    // The admin's membership is restored, then ends again inside the second tool call — same registration id.
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: admin.id }, data: { deletedAt: null } });
    vi.mocked(createTelegramToolConnection).mockImplementationOnce(async () => {
      await revokeAdmin();
      return telegramIdentity({ id: 'tool-repeat-tg' });
    });
    await expect(createTelegram()).rejects.toThrow('Forbidden');
    await chatToolTeardownIdle();
    // ON CONFLICT DO NOTHING: the second insert records nothing and dispatches nothing — ONE intent, still one attempt.
    expect(await db.chatToolTeardownIntent.count()).toBe(1);
    const intent = await db.chatToolTeardownIntent.findFirst({ where: { kind: 'telegram', toolConnectionId: 'tool-repeat-tg' }, orderBy: { createdAt: 'desc' } });
    expect(intent).toMatchObject({ state: 'PENDING', attempts: 1, connectionId: null });
    expect(deleteTelegramToolConnection).toHaveBeenCalledTimes(1);
  });
});

describe('attemptChatToolTeardown: liveness re-judged at DELETE time (#5616 winner/loser race)', () => {
  it('cancels a refused-create intent whose id a LIVE core row landed on after the recording, and asks the tool nothing', async () => {
    // The loser's state after its refusal: an intent recorded while NO live row held the id.
    const recorded = await recordRefusedCreateTeardown(db, { kind: 'telegram', provider: 'telegram', toolConnectionId: 'tool-raced-tg' });
    expect(recorded).not.toBeNull();
    // The winner's row lands between the loser's recording and the attempt (#4829 idempotency handed both callers one id).
    await db.telegramConnection.create({
      data: { organizationId: org.id, appId: app.id, toolConnectionId: 'tool-raced-tg', botId: '7', botUsername: 'W', displayName: 'W' },
    });
    expect(await attemptChatToolTeardown(db, recorded!.id)).toBe('skipped');
    expect(deleteTelegramToolConnection).not.toHaveBeenCalled();
    expect(await db.chatToolTeardownIntent.count()).toBe(0); // cancelled outright, not left to spin against a live row
    expect(await db.telegramConnection.count({ where: { deletedAt: null } })).toBe(1); // the winner keeps its registration
  });

  it('the slack arm cancels the same way', async () => {
    const recorded = await recordRefusedCreateTeardown(db, { kind: 'slack', provider: 'slack', toolConnectionId: 'tool-raced-sl' });
    expect(recorded).not.toBeNull();
    await db.slackConnection.create({
      data: { organizationId: org.id, defaultAppId: app.id, toolConnectionId: 'tool-raced-sl', teamId: 'T0010', teamName: 'Raced', botUserId: 'U10', botId: 'B10' },
    });
    expect(await attemptChatToolTeardown(db, recorded!.id)).toBe('skipped');
    expect(deleteSlackToolConnection).not.toHaveBeenCalled();
    expect(await db.chatToolTeardownIntent.count()).toBe(0);
  });

  it('a DOOR intent (its row soft-deleted in the same transaction that recorded it) is NOT cancelled: the tool is asked', async () => {
    const row = await db.telegramConnection.create({
      data: { organizationId: org.id, appId: app.id, toolConnectionId: 'tool-door-tg', botId: '8', botUsername: 'D', displayName: 'D' },
    });
    await db.telegramConnection.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
    const recorded = await recordChatToolTeardown(db, { kind: 'telegram', id: row.id, provider: 'telegram', toolConnectionId: 'tool-door-tg' });
    expect(recorded).not.toBeNull();
    expect(await attemptChatToolTeardown(db, recorded!.id)).toBe('failed'); // the mock does not confirm — but the tool WAS asked
    expect(deleteTelegramToolConnection).toHaveBeenCalledWith('telegram', 'tool-door-tg');
    expect(await db.chatToolTeardownIntent.count()).toBe(1); // still PENDING for the sweep
  });
});
