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
 */
import { chatToolTeardownIdle } from '../../../lib/chatToolTeardown.js';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { createTelegramToolConnection, deleteTelegramToolConnection } from '../../../lib/telegramClient.js';
import { createSlackToolConnection, deleteSlackToolConnection, type SlackToolConnectionIdentity } from '../../../lib/slackClient.js';
import { resolvers, type Context } from './resolvers.js';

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
    const intent = await db.chatToolTeardownIntent.findUnique({ where: { kind_toolConnectionId: { kind: 'telegram', toolConnectionId: 'tool-mid-tg' } } });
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
    // The tool did not confirm (the mock answers undefined): the intent stays PENDING, claimed once, for the sweep to retry.
    const intent = await db.chatToolTeardownIntent.findUnique({ where: { kind_toolConnectionId: { kind: 'telegram', toolConnectionId: 'tool-mid-tg2' } } });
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
    const intent = await db.chatToolTeardownIntent.findUnique({ where: { kind_toolConnectionId: { kind: 'slack', toolConnectionId: 'tool-mid-sl' } } });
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
    const intent = await db.chatToolTeardownIntent.findUnique({ where: { kind_toolConnectionId: { kind: 'slack', toolConnectionId: 'tool-mid-sl2' } } });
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
});
