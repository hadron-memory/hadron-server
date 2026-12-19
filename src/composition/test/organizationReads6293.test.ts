/**
 * #6293 — the organizations list and `agent(ref:)` answer without one lookup per row.
 */
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { writeFileSync } from 'node:fs';
import { ApolloServer } from '@apollo/server';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { appInstallationWhere, listAppInstallationCandidates } from '../../modules/platform/lib/appInstallations.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';
import {
  AGENT_DOCUMENT, CALLERS, ORGANIZATIONS_DOCUMENT, USERS, agentId, appId, orgId, seedOrganizations, type Caller,
} from './organizationReads6293.fixture.js';

const measured = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
let statements: string[] = [];
measured.$on('query', (e) => statements.push(e.query));
const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });

// These tests ask many documents each; on a loaded host they pass the 5 s default.
const SLOW_MS = 120_000;

async function ask(caller: Caller, query: string, variables: Record<string, unknown>) {
  statements = [];
  const response = await server.executeOperation(
    { query, variables },
    { contextValue: { ...caller, db: measured as unknown as typeof db } },
  );
  if (response.body.kind !== 'single') throw new Error('incremental response');
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Plain JSON: what the client receives.
  const answer = JSON.parse(JSON.stringify({
    data: response.body.singleResult.data ?? null,
    errors: (response.body.singleResult.errors ?? []).map((e) => ({ message: e.message, path: e.path, code: e.extensions?.code })),
  }));
  return { answer, count: statements.length };
}

afterAll(async () => {
  await measured.$disconnect();
  await server.stop();
});

describe('#6293 statements of the organizations list and agent(ref:)', () => {
  const counts: Record<string, number> = {};
  const answers: Record<string, unknown> = {};

  beforeAll(async () => {
    await cleanDb(db);
    await seedOrganizations(db, 12);
    for (const [name, caller] of Object.entries(CALLERS)) {
      for (const limit of [3, 12]) {
        const list = await ask(caller, ORGANIZATIONS_DOCUMENT, { limit, offset: 0 });
        counts[`${name} list ${limit}`] = list.count;
        answers[`${name} list ${limit}`] = list.answer;
      }
      for (const j of [0, 1, 2, 3]) {
        const one = await ask(caller, AGENT_DOCUMENT, { ref: agentId(0, j) });
        counts[`${name} agent ${j}`] = one.count;
        answers[`${name} agent ${j}`] = one.answer;
      }
    }
    if (process.env.DUMP_6293) writeFileSync(process.env.DUMP_6293, JSON.stringify({ counts, answers }, null, 1));
  }, 240_000);

  it('the fixture answers rows, so the budgets below measure real work', () => {
    const list = answers['admin list 12'] as { data: { organizations: { items: Array<{ agents: unknown[]; apps: unknown[] }> } } };
    expect(list.data.organizations.items).toHaveLength(12);
    expect(list.data.organizations.items[0]!.agents.length).toBeGreaterThan(0);
    expect(list.data.organizations.items[0]!.apps.length).toBeGreaterThan(0);
  });

  it.each(['admin', 'owner', 'reader'])('%s: the statements of the list do not grow with the organizations', (name) => {
    expect(counts[`${name} list 12`]).toBe(counts[`${name} list 3`]);
    // 48, was 45: appCount now judges each install's licence (#3464 Q2). Still the same for 3 organizations and 12.
    expect(counts[`${name} list 12`]).toBeLessThanOrEqual(48);
  });

  it.each(['admin', 'owner', 'reader'])('%s: agent(ref:) stays within its ceiling', (name) => {
    // 19, was 12. appCount was one COUNT; it now reads the candidate Apps, their installations (several statements: App,
    // organization, rows, agents, import edges), organization liveness and the licences (#3464 Q2). 19 is the highest
    // measured over these callers.
    for (const j of [0, 1, 2]) expect(counts[`${name} agent ${j}`]).toBeLessThanOrEqual(19);
  });

  it('the membership memo changes no answer: every caller reads the same with and without it', async () => {
    // The reader holds different roles in different organizations, so "a member somewhere" never passes for "of this one".
    await db.orgMember.updateMany({ where: { userId: USERS.reader, organizationId: orgId(2) }, data: { role: 'ADMIN' } });
    const bare = new ApolloServer<Context>({ typeDefs, resolvers });
    onTestFinished(async () => {
      await bare.stop();
      await db.orgMember.updateMany({ where: { userId: USERS.reader, organizationId: orgId(2) }, data: { role: 'READER' } });
    });
    const documents: Array<[string, Record<string, unknown>]> = [
      [ORGANIZATIONS_DOCUMENT, { limit: 12, offset: 0 }],
      // org 01 is outside the reader's organizations: the negative side of every per-organization gate.
      ...[agentId(0, 0), agentId(1, 0), agentId(1, 1), agentId(1, 2)].map((ref) => [AGENT_DOCUMENT, { ref }] as [string, Record<string, unknown>]),
    ];
    for (const [name, caller] of Object.entries(CALLERS)) {
      for (const [query, variables] of documents) {
        const [plain, memoed] = await Promise.all([bare, server].map(async (s) => {
          const response = await s.executeOperation({ query, variables }, { contextValue: { ...caller, db } });
          if (response.body.kind !== 'single') throw new Error('incremental response');
          return JSON.parse(JSON.stringify(response.body.singleResult)) as unknown;
        }));
        expect(memoed, `${name} ${JSON.stringify(variables)}`).toEqual(plain);
      }
    }
  }, SLOW_MS);

  it('a batch never serves one caller what only another may read', async () => {
    const names = ['admin', 'owner', 'reader', 'outsider', 'appKey', 'impersonatedReader'];
    const together = await Promise.all(names.map((name) =>
      server.executeOperation(
        { query: ORGANIZATIONS_DOCUMENT, variables: { limit: 12, offset: 0 } },
        { contextValue: { ...CALLERS[name]!, db } },
      )));
    for (const [i, name] of names.entries()) {
      const body = together[i]!.body;
      if (body.kind !== 'single') throw new Error('incremental response');
      expect(JSON.parse(JSON.stringify(body.singleResult.data ?? null)), name)
        .toEqual((answers[`${name} list 12`] as { data: unknown }).data);
    }
  }, SLOW_MS);

  it('each gate answers per caller on the batched rows', () => {
    type Agent = { name: string; appCount: number; imports: Array<{ importedAgent: { id: string } | null }> };
    type List = { data: { organizations: { items: Array<{ agents: Agent[] }> } } };
    const first = (name: string) => (answers[`${name} list 12`] as List).data.organizations.items[0]?.agents ?? [];
    // Exact lists: the deleted `agent 3` is served to nobody, and the owner's PERSONAL `agent 2` only to its creator.
    const names = (caller: string) => first(caller).map((a) => a.name);
    expect(names('owner')).toEqual(['agent 0', 'agent 1', 'agent 2']);
    expect(names('reader')).toEqual(['agent 0', 'agent 1']);
    expect(names('appKey')).toEqual(['agent 0', 'agent 1']);
    // Org 00's first agent imports two agents of org 01, which the reader does not belong to: the organization-visible
    // one is null for the reader and served to the owner.
    const imported = (name: string) => first(name).find((a) => a.name === 'agent 0')!.imports.map((i) => i.importedAgent?.id ?? null);
    expect(imported('owner')).toEqual([agentId(1, 2), agentId(1, 0)]);
    expect(imported('reader')).toEqual([null, null]);
    for (const name of ['revoked', 'outsider', 'anonymous']) expect(first(name), name).toEqual([]);
  });

  it('under impersonation the target\'s PERSONAL draft stays hidden', async () => {
    const caller = { ...CALLERS.impersonatedReader!, userId: USERS.owner };
    const { answer } = await ask(caller, ORGANIZATIONS_DOCUMENT, { limit: 12, offset: 0 });
    const list = answer as { data: { organizations: { items: Array<{ agents: Array<{ name: string }> }> } } };
    expect(list.data.organizations.items[0]!.agents.map((a) => a.name)).toEqual(['agent 0', 'agent 1']);
  }, SLOW_MS);

  it('appCount\'s candidates are the Apps of appInstallationWhere, derived installs included', async () => {
    // Every arm appInstallationWhere leaves out of the derived half: an uninstalled App, a deleted organization, a
    // user-owned App and a deleted parent, each holding an importer of an Agent the fixture already counts.
    const imported = agentId(1, 0);
    const host = async (id: string, app: Record<string, unknown>, parent: string) =>
      db.app.create({ data: { id, name: id, urn: `${id}.example:app`, ...app, appAgents: { create: { agentId: parent } } } });
    await db.organization.create({ data: { id: 'o6293-gone', name: 'gone', urn: 'org6293-gone.example', deletedAt: new Date() } });
    await host('p6293-uninstalled', { organizationId: orgId(0), uninstalledAt: new Date() }, agentId(0, 0));
    await host('p6293-goneorg', { organizationId: 'o6293-gone' }, agentId(0, 0));
    await host('p6293-personal', { ownerUserId: USERS.owner }, agentId(0, 0));
    await db.agentOrgGrant.create({ data: { orgId: orgId(2), agentId: imported } });
    await db.agentImport.create({ data: { parentAgentId: agentId(2, 3), importedAgentId: imported, position: 100, agentOrgGrantOrgId: orgId(2), agentOrgGrantAgentId: imported } });
    const agents = await db.agent.findMany({ select: { id: true } });
    const candidates = await listAppInstallationCandidates(db, agents.map((a) => a.id));
    const batched = new Map([...candidates].map(([id, set]) => [id, set.size]));
    const single = new Map(await Promise.all(agents.map(async ({ id }) =>
      [id, await db.app.count({ where: { ...appInstallationWhere(id), deletedAt: null } })] as const)));
    expect(batched).toEqual(single);
    expect([...single.values()].some((n) => n > 1)).toBe(true); // the fixture does reach an Agent through two Apps
  }, SLOW_MS);

  it('a membership revoked between two requests no longer answers the next one', async () => {
    const before = await ask(CALLERS.reader!, ORGANIZATIONS_DOCUMENT, { limit: 12, offset: 0 });
    await db.orgMember.updateMany({ where: { userId: USERS.reader }, data: { deletedAt: new Date() } });
    onTestFinished(async () => {
      await db.orgMember.updateMany({ where: { userId: USERS.reader }, data: { deletedAt: null } });
    });
    const after = await ask(CALLERS.reader!, ORGANIZATIONS_DOCUMENT, { limit: 12, offset: 0 });
    const total = (r: typeof before) => (r.answer as { data: { organizations: { total: number } } }).data.organizations.total;
    expect(total(before)).toBe(6);
    expect(total(after)).toBe(0);
  }, SLOW_MS);

  it('cor:acl:110:02 S4: the list leaves out the entry of an App the caller cannot read', async () => {
    // Org 00's first Agent, installed in org 00's App and also in one of org 01, which the reader does not belong to.
    const helper = agentId(0, 0);
    await db.appAgent.create({ data: { appId: appId(1, 0), agentId: helper } });
    onTestFinished(async () => {
      await db.appAgent.delete({ where: { appId_agentId: { appId: appId(1, 0), agentId: helper } } });
    });
    const apps = async (caller: Caller) => {
      const { answer } = await ask(caller, 'query($ref: ID!) { agent(ref: $ref) { appAgents { app { id } } } }', { ref: helper });
      const { data, errors } = answer as { data: { agent: { appAgents: Array<{ app: { id: string } }> } }; errors: unknown[] };
      expect(errors).toEqual([]);
      return data.agent.appAgents.map((entry) => entry.app.id);
    };
    const owner = await apps(CALLERS.owner!);
    const reader = await apps(CALLERS.reader!);
    expect(owner).toEqual(expect.arrayContaining([appId(0, 0), appId(1, 0)]));
    expect(reader).toContain(appId(0, 0));
    expect(reader).not.toContain(appId(1, 0));
  }, SLOW_MS);

  // Last: the mutation writes to the fixture.
  // cor:acl:110:02 S1-S3: org 00's App runs its own Agent and, derived, a private Agent of org 01.
  it('cor:acl:110:02 S1-S3: a batched install names an unreadable Agent to nobody, in a query or a mutation answer', async () => {
    const fields = 'agentId agent { id } agents { id } appAgents { installMethod agent { id name } }';
    type App = { agentId: string; agents: Array<{ id: string }>; appAgents: Array<{ agent: { id: string } | null }> };
    const appOf = (key: string) => (answers[key] as { data: { organizations: { items: Array<{ apps: App[] }> } } })
      .data.organizations.items[0]!.apps[0]!;
    const installed = (app: App) => app.appAgents.map((entry) => entry.agent?.id ?? null);
    // Exact lists: org 00's App also imports agentId(1, 2), whose grant is revoked, so no caller gets that entry.
    expect(installed(appOf('owner list 12'))).toEqual([agentId(0, 0), agentId(1, 0)]);
    expect(installed(appOf('reader list 12'))).toEqual([agentId(0, 0), null]);
    expect(JSON.stringify(appOf('reader list 12'))).not.toContain(agentId(1, 0));

    await db.orgMember.updateMany({ where: { userId: USERS.reader, organizationId: orgId(0) }, data: { role: 'ADMIN' } });
    const mutation = await ask(CALLERS.reader!, `mutation($ref: ID!) { updateApp(ref: $ref, description: "s3") { ${fields} } }`, { ref: 'hrn:app:org6293-00.example:app0' });
    const query = await ask(CALLERS.reader!, `query($ref: ID!) { app(ref: $ref) { ${fields} } }`, { ref: 'hrn:app:org6293-00.example:app0' });
    await db.orgMember.updateMany({ where: { userId: USERS.reader, organizationId: orgId(0) }, data: { role: 'READER' } });
    const answerOf = (r: typeof query, field: string) => (r.answer as { data: Record<string, App> }).data[field]!;
    expect((mutation.answer as { errors: unknown[] }).errors).toEqual([]);
    expect(answerOf(mutation, 'updateApp')).toEqual(answerOf(query, 'app'));
    expect(installed(answerOf(mutation, 'updateApp'))).toContain(null);
    expect(JSON.stringify(mutation.answer)).not.toContain(agentId(1, 0));
  }, SLOW_MS);
});
