/**
 * #1561 — `hadron_get_run`: the MCP read of an app run, the counterpart of
 * hadron_run_task. Delegates to GraphQL `appRun(ref:)`, so its gate is that
 * resolver's: platform admin, org READER, the run's own App key, or a user
 * with a live App relationship for a run on their behalf or a MANUAL run they
 * started (`mayReadAppRunWithoutOrgRole`). A run the caller cannot read
 * answers exactly like a missing one.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { testRunAgentId } from '../test/runAgent.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

let org: { id: string; urn: string };
let reader: { id: string };
let outsider: { id: string };
let app: { id: string };

const auth = (userId: string): AuthContext => ({ userId, roles: ['READER'], clientId: `user:${userId}` });
const getRun = (userId: string, ref: string) =>
  createTestableMcpServer(auth(userId)).callToolText('hadron_get_run', { ref });

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'gr', urn: `gr-${t}` } });
  const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'gr-o', urn: `gr-o-${t}` } });
  reader = await db.user.create({ data: { id: generateId(), githubId: 15610, githubUsername: `gr-r-${t}`, handle: `gr-r-${t}` } });
  outsider = await db.user.create({ data: { id: generateId(), githubId: 15611, githubUsername: `gr-x-${t}`, handle: `gr-x-${t}` } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: reader.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: otherOrg.id, userId: outsider.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Flow', urn: `${org.urn}:flow` } });
});

async function run(extra: Record<string, unknown> = {}) {
  return db.appRun.create({
    data: {
      id: generateId(), organizationId: org.id, appId: app.id, agentId: await testRunAgentId(db, org.id, app.id), triggerKind: 'MANUAL',
      entryNodeUrn: `hrn:node:${org.urn}:flows:check`, status: 'COMPLETED', ...extra,
    } as never,
  });
}

describe('#1561 — hadron_get_run', () => {
  it('returns status, current node, failure, the run envelope and the hop trail', async () => {
    const r = await run({
      status: 'FAILED',
      curNodeUrn: `hrn:node:${org.urn}:flows:notify`,
      failure: { code: 'TOOL_ERROR', message: 'smtp refused' },
      data: { price: 42, changed: true },
      hops: [
        { node: `hrn:node:${org.urn}:flows:check`, edgeOut: 'changed', tokensSpent: 120 },
        { node: `hrn:node:${org.urn}:flows:summarize`, edgeOut: 'notify', tokensSpent: 300 },
      ],
      tokensSpent: 420,
    });
    const text = await getRun(reader.id, r.id);
    expect(text).toContain(`Run ${r.id}`);
    expect(text).toContain('Status: FAILED');
    expect(text).toContain(`Current node: hrn:node:${org.urn}:flows:notify`);
    expect(text).toContain('"code": "TOOL_ERROR"');
    expect(text).toContain('"price": 42');
    expect(text).toMatch(/Hops \(2 completed\)/);
    expect(text).toContain('"edgeOut": "notify"');
  });

  it("a run you may not read answers exactly like a run that doesn't exist (no oracle)", async () => {
    const r = await run();
    const denied = await getRun(outsider.id, r.id);
    const missing = await getRun(outsider.id, generateId());
    expect(denied).toBe('Run not found.');
    expect(missing).toBe('Run not found.'); // #5168: the ref is not quoted back
  });

  it('caps a huge envelope with an honest truncation note instead of blowing the result ceiling', async () => {
    const r = await run({ data: { blob: 'x'.repeat(50_000) } });
    const text = await getRun(reader.id, r.id);
    expect(text).toMatch(/Data \(run envelope\) \(truncated to 20000 of \d+ characters; read it in full via GraphQL appRun\(ref:\)\)/);
    expect(text.length).toBeLessThan(30_000);
  });

  it('refuses a blank ref with the remedy', async () => {
    expect(await getRun(reader.id, '   ')).toMatch(/Pass the run id/);
  });
});

describe('#1565 review — run starters read their own run; foreign runs stay masked (Codex-worker P1)', () => {
  let member: { id: string };
  let otherMember: { id: string };
  beforeEach(async () => {
    const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
    member = await db.user.create({ data: { id: generateId(), githubId: 15612, githubUsername: `gr-m-${t}`, handle: `gr-m-${t}` } });
    otherMember = await db.user.create({ data: { id: generateId(), githubId: 15613, githubUsername: `gr-o2-${t}`, handle: `gr-o2-${t}` } });
    // App members with NO org membership: the launch gate admits them, the org-READER gate alone did not.
    await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
    await db.appMember.create({ data: { appId: app.id, userId: otherMember.id, role: 'member' } });
  });

  it('an App member reads the run they started', async () => {
    const r = await run({ createdBy: member.id });
    expect(await getRun(member.id, r.id)).toContain(`Run ${r.id}`);
  });

  it("another member's run reads as not found", async () => {
    const r = await run({ createdBy: otherMember.id });
    expect(await getRun(member.id, r.id)).toBe('Run not found.');
  });

  it('a starter whose App membership was revoked can no longer read it', async () => {
    const r = await run({ createdBy: member.id });
    await db.appMember.deleteMany({ where: { appId: app.id, userId: member.id } });
    expect(await getRun(member.id, r.id)).toBe('Run not found.');
  });

  it("another App's key cannot read this App's run (Cody's cross-App-key control)", async () => {
    // The widened gate admits an App key ONLY for its own App's runs; an
    // any-key-reads-anything gate must fail here.
    const otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
    const r = await run({ createdBy: null });
    const foreignKey = createTestableMcpServer({ appId: otherApp.id, roles: [], clientId: `app:${otherApp.id}` } as AuthContext);
    expect(await foreignKey.callToolText('hadron_get_run', { ref: r.id })).toBe('Run not found.');
  });

  it("a pure App key reads its own App's run; a user's App SELECTION is not that credential", async () => {
    const r = await run({ createdBy: null });
    const appKey = createTestableMcpServer({ appId: app.id, roles: [], clientId: `app:${app.id}` } as AuthContext);
    expect(await appKey.callToolText('hadron_get_run', { ref: r.id })).toContain(`Run ${r.id}`);
    const selecting = createTestableMcpServer({ userId: outsider.id, appId: app.id, roles: ['READER'], clientId: `user:${outsider.id}` } as AuthContext);
    expect(await selecting.callToolText('hadron_get_run', { ref: r.id })).toBe('Run not found.');
  });
});

describe('#1565 review — Liam P3, Copilot and Jane P2 cases', () => {
  let member: { id: string };
  let subscriber: { id: string };
  beforeEach(async () => {
    const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
    member = await db.user.create({ data: { id: generateId(), githubId: 15614, githubUsername: `gr-m3-${t}`, handle: `gr-m3-${t}` } });
    subscriber = await db.user.create({ data: { id: generateId(), githubId: 15615, githubUsername: `gr-s-${t}`, handle: `gr-s-${t}` } });
    await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'a', urn: `${org.urn}:agent-${t}`, visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    await db.agentSubscription.create({ data: { agentId: agent.id, userId: subscriber.id, activatedAt: new Date() } as never });
  });

  it('a run on your behalf is readable even when someone else started it (on-behalf-of leg)', async () => {
    const r = await run({ userId: member.id, createdBy: reader.id });
    expect(await getRun(member.id, r.id)).toContain(`Run ${r.id}`);
  });

  it('an active subscriber (no AppMember, no org row) reads the manual run they started', async () => {
    const r = await run({ createdBy: subscriber.id });
    expect(await getRun(subscriber.id, r.id)).toContain(`Run ${r.id}`);
  });

  it('createdBy on a scheduled or webhook run is the trigger config\'s creator, not a starter: not readable (Copilot)', async () => {
    for (const triggerKind of ['SCHEDULE', 'WEBHOOK'] as const) {
      const r = await run({ triggerKind, createdBy: member.id });
      expect(await getRun(member.id, r.id), triggerKind).toBe('Run not found.');
    }
  });

  it('the registered description advertises the real read rule, not org-READER-only (Jane P2)', () => {
    const description = createTestableMcpServer(auth(reader.id)).toolDescription('hadron_get_run');
    expect(description).toMatch(/READER in its organization/);
    expect(description).toMatch(/on your behalf or you started it manually, while you keep a live relationship with its App/);
    expect(description).toMatch(/App's own key/);
    expect(description).not.toMatch(/you need READ on the run's organization/);
  });
});

describe('#1565 review — spend is reported against the initial budget (Codex-worker P2)', () => {
  it('a legacy run with no initial budget reports the budget as unknown, never the remaining balance (Copilot)', async () => {
    const r = await run({ tokensSpent: 10, budgetTokens: 90, budgetTokensInitial: null, actionsSpent: 1, budgetActions: 4, budgetActionsInitial: null });
    expect(await getRun(reader.id, r.id)).toContain('Spent: 10 tokens of unknown · 1 actions of unknown');
  });

  it('uses the initial budgets as denominators, and a null spend reads as unknown', async () => {
    const spent = await run({ tokensSpent: 420, budgetTokens: 99580, budgetTokensInitial: 100000, actionsSpent: 3, budgetActions: 47, budgetActionsInitial: 50 });
    expect(await getRun(reader.id, spent.id)).toContain('Spent: 420 tokens of 100000 · 3 actions of 50');
    const legacy = await run({ tokensSpent: null, actionsSpent: null, budgetTokensInitial: 100000, budgetActionsInitial: 50 });
    expect(await getRun(reader.id, legacy.id)).toContain('Spent: unknown tokens of 100000 · unknown actions of 50');
  });
});

/**
 * #5077 F3a-2 (Jill's blind P2 on #5441): `hadron_get_run` and `hadron_run_task` now pass the session's impersonation to
 * the GraphQL gates they delegate to. Before, MCP dropped it, so an impersonated MCP session was judged as the target
 * user unbounded, wider than GraphQL judges the same session. On an organization's run the change only removes that
 * drift: each case answers on MCP exactly as GraphQL does with the same principal. Red with the passthrough removed.
 */
describe('#5077 an impersonated MCP session on an organization run answers as GraphQL does', () => {
  let otherOrg: { id: string };
  let member: { id: string };
  let orgAdmin: { id: string };
  const imp = (orgId: string) => ({ sessionId: generateId(), actorUserId: generateId(), orgId, expiresAt: new Date(Date.now() + 3_600_000) });
  const mcpAs = (userId: string, impersonation?: ReturnType<typeof imp>) =>
    createTestableMcpServer({ userId, roles: ['READER'], clientId: `user:${userId}`, ...(impersonation ? { impersonation } : {}) } as AuthContext);
  const gqlCtx = (userId: string, impersonation?: ReturnType<typeof imp>) =>
    ({ db, userId, roles: ['READER'], clientId: `user:${userId}`, ...(impersonation ? { impersonation } : {}) }) as unknown as Context;
  const gqlRead = (userId: string, ref: string, impersonation?: ReturnType<typeof imp>) =>
    (resolvers.Query as Record<string, (...a: unknown[]) => Promise<unknown>>).appRun({}, { ref }, gqlCtx(userId, impersonation));

  beforeEach(async () => {
    const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
    otherOrg = await db.organization.create({ data: { id: generateId(), name: 'gr-i', urn: `gr-i-${t}` } });
    member = await db.user.create({ data: { id: generateId(), githubId: 15616, githubUsername: `gr-im-${t}`, handle: `gr-im-${t}` } });
    orgAdmin = await db.user.create({ data: { id: generateId(), githubId: 15617, githubUsername: `gr-ia-${t}`, handle: `gr-ia-${t}` } });
    await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
  });

  it('a member reading the run they started: readable as themself, not found under impersonation, on both surfaces', async () => {
    const r = await run({ createdBy: member.id });
    expect(await getRun(member.id, r.id)).toContain(`Run ${r.id}`);
    expect(await gqlRead(member.id, r.id)).toMatchObject({ id: r.id });
    expect(await mcpAs(member.id, imp(org.id)).callToolText('hadron_get_run', { ref: r.id })).toBe('Run not found.');
    expect(await gqlRead(member.id, r.id, imp(org.id))).toBeNull();
  });

  it('an org READER under impersonation reads inside the session\'s organization and nowhere else, on both surfaces', async () => {
    const r = await run();
    expect(await mcpAs(reader.id, imp(org.id)).callToolText('hadron_get_run', { ref: r.id })).toContain(`Run ${r.id}`);
    expect(await gqlRead(reader.id, r.id, imp(org.id))).toMatchObject({ id: r.id });
    expect(await mcpAs(reader.id, imp(otherOrg.id)).callToolText('hadron_get_run', { ref: r.id })).toBe('Run not found.');
    expect(await gqlRead(reader.id, r.id, imp(otherOrg.id))).toBeNull();
  });

  it('launch: an org ADMIN impersonated into another organization starts no run on either surface; as themself, MCP starts one', async () => {
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'Runner', urn: `${org.urn}:runner`, visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
    const memory = await db.memory.create({ data: { id: generateId(), name: 'flows', urn: `${org.urn}:flows`, class: 'knowledge', organizationId: org.id, visibility: 'ORGANIZATION' } as never });
    await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'check', name: 'Check', isRunnable: true, nodeType: 'task', content: 'Say ok.' } });
    const input = { appRef: app.id, entryNodeUrn: `hrn:node:${org.urn}:flows:check` };
    const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const gqlErr = await M.triggerAppRun({}, { input }, gqlCtx(orgAdmin.id, imp(otherOrg.id))).catch((e: unknown) => e) as { extensions?: { code?: string } };
    expect(gqlErr.extensions?.code).toBe('FORBIDDEN');
    const text = await mcpAs(orgAdmin.id, imp(otherOrg.id)).callToolText('hadron_run_task', { urn: input.entryNodeUrn, appRef: app.id });
    expect(text).toBe('Could not start run: Forbidden');
    expect(await db.appRun.count()).toBe(0);
    expect(await mcpAs(orgAdmin.id).callToolText('hadron_run_task', { urn: input.entryNodeUrn, appRef: app.id })).toMatch(/^Run started/);
    expect(await db.appRun.count()).toBe(1);
  });
});
