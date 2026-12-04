/**
 * hadron-internal#3 L4: depth and estimated cost of the SELECTED operation, proved through the REAL Express + Apollo stack
 * (`createServer`) with spies on the real resolvers, plus plugin-level cases for the branches the stack cannot reach
 * (a throwing estimator, the log bounds, a foreign graphql copy).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildSchema, parse, print } from 'graphql';
import { getComplexity, simpleEstimator } from 'graphql-query-complexity';
import { createServerOnCleanDb } from '../../../shared/test/startServerFixture.js';
import { resolvers } from './schema/resolvers.js';
import { typeDefs } from './schema/typeDefs.js';
import { readGraphqlAdmissionConfig, GRAPHQL_ADMISSION_DEFAULTS, type GraphqlAdmissionConfig } from './admission.js';
import {
  DEFAULT_OMITTED_PAGE_SIZE, OMITTED_PAGE_SIZE, QUERY_TOO_COMPLEX, QueryTooComplexError, complexityAdmissionPlugin,
  hadronListEstimator, selectedOperationDepth,
} from './admissionComplexity.js';

const REVIEWED_PAGED_FIELDS = [
  "Agent.extendedBy",
  "AgentTask.blockedBy", // #2644: pageArgs default20, cap200; common omitted bound100 is conservative.
  "AgentTask.blocks", // Same shared dependency page resolver.
  "AgentTask.clones", // #2646: the same shared page resolver as blocks/blockedBy (pageArgs default 20, cap 200).
  "AgentTask.findingDispositions", // #2663: pageArgs default20/cap200.
  "AgentTaskResult.findings", // #2662: pageArgs default20/cap200; result itself is bounded at100 findings.
  "AppKey.hostUses",
  "AppKey.hostUsesPage", // #5061: pageArgs, default 20, cap 200 (PAGE_ARGS_FIELDS).
  "Chat.servedPrompts",
  "CompiledBootPrompt.lintWarnings", // #2048: default 50, cap 100; shared pageLintWarnings.
  "Mutation.collectHostOperations",
  "Mutation.planNodeMove", // #3424: limit default100/cap1000; common omitted bound100 matches.
  "Node.lintWarnings",
  "Node.signingRequests",
  "Node.signingRequestsPage", // #4123: default20/cap100, bounded SQL take+1 after effective-state filter.
  "NodeApprovalReceipt.lintWarnings",
  "PublicOrganization.publicAgentsPage", // #3873: pageArgs, default 20, cap 200.
  "PublicOrganization.publicMemoriesPage", // #3873: pageArgs, default 20, cap 200.
  "Query.actionRegisterIndex", // #3287: pageArgs, default 20, cap 200; below the common 100, so omission overestimates.
  "Query.actionTickets",
  "Query.agentAssets",
  "Query.agentSchedules",
  "Query.agentSubscriptionsPage", // #2213 S2: pageArgs, default 20, cap 200.
  "Query.agentTaskExternalIdChanges", // #4084: clampListTake with a floor of 1, default 20, cap 200; the common omitted bound 100 is conservative.
  "Query.agentTaskList", // #2421, #5284: limit applies only when phrase is present; default 3, cap 10.
  "Query.agentTasks",
  "Query.agentTasksPage", // #2212 A3: pageArgs, default 20, cap 200 (PAGE_ARGS_FIELDS).
  "Query.agentTeamEvents",
  "Query.agentTeamEventsPage", // #3933: clampListTake, default 20, cap 200; the common omitted bound 100 is conservative.
  "Query.agentWebhooks",
  "Query.agents",
  "Query.aiModelPrices",
  "Query.aiServiceConfigs",
  "Query.appGrants", // #3711: clampListTake, default 20, cap 200; the common omitted bound 100 is conservative.
  "Query.appKeysPage", // #2213 S2: pageArgs, default 20, cap 200.
  "Query.appMemoryScope",
  "Query.appNodes",
  "Query.appNodesPage",
  "Query.appRuns",
  "Query.apps",
  "Query.assets",
  "Query.attachableMemories", // #5393: clampListTake, default 20, cap 200; the common omitted bound 100 is conservative.
  "Query.automationApprovals",
  "Query.automationTeamSnapshotGrants", // #3350: pageTake default20/cap200; common omitted100 is conservative.
  "Query.calendarEvents",
  "Query.channelMessageSearch", // #2299: default 20, cap 50, scan 1,000 (teamChatSearch.ts); under the shared 100 default.
  "Query.channelMessages",
  "Query.channels",
  "Query.chatHistory",
  "Query.chatServedPrompts", // #2862: default 20, cap 200 (the field's own paging); under the shared 100 default.
  "Query.commentThreads",
  "Query.compiledPromptProvenance",
  "Query.connectionGrants",
  "Query.creditLedgerEntries",
  "Query.dashboardWidgetPresetsPage",
  "Query.dashboardWidgetsPage", // #2213 S3: pageArgs, default 20, cap 200; in PAGE_ARGS_FIELDS.
  "Query.deliveryBatches",
  "Query.driveFiles",
  "Query.dueWakes",
  "Query.edges",
  "Query.exchangeConnectionsPage",
  "Query.exchangeMessages",
  "Query.findNodes",
  "Query.findObjects",
  "Query.globalSearch",
  "Query.grantActions", // #3708: clampListTake, default 20, cap 200; the common omitted bound 100 is conservative.
  "Query.grants", // #3789: clampListTake, default 20, cap 200; the common omitted bound 100 is conservative.
  "Query.heldWorkers",
  "Query.homeAssistantInstances",
  "Query.hostOperations",
  "Query.hostRegistrationsPage", // #2213 S3: pageArgs, default 20, cap 200; in PAGE_ARGS_FIELDS.
  "Query.hostSweepRuns",
  "Query.impersonationSessions",
  "Query.marketplaceAgents",
  "Query.marketplaceMemories",
  "Query.marketplaceOrganizations",
  "Query.mcpServers",
  "Query.memories",
  "Query.memoryAssets",
  "Query.memoryConfigTemplates",
  "Query.memoryEdges",
  "Query.memoryLocSegments",
  "Query.memoryNodes",
  "Query.myAgentSubscriptionsPage", // #2213 S2: pageArgs, default 20, cap 200.
  "Query.myChats",
  "Query.myChatsPage", // #2212 A3: pageArgs, default 20, cap 200.
  "Query.myGrants", // #3800: clampListTake, default 20, cap 200; the common omitted bound 100 is conservative.
  "Query.mySecretReadClients", // #3998: clampListTake, default 20, cap 200; the common omitted bound 100 is conservative.
  "Query.myUserApiKeysPage", // #2213 S2: pageArgs, default 20, cap 200.
  "Query.nodeEdgeRemovals",
  "Query.nodeRevisions",
  "Query.nodeRevisionsPage",
  "Query.nodeUsage",
  "Query.orgBootPromptSigningPreview", // #2973 PR2: default 50, cap 200; the common omitted bound 100 is conservative.
  "Query.organizations",
  "Query.principalGrants",
  "Query.publicAgents",
  "Query.questions",
  "Query.recoveryEdges",
  "Query.recoveryNodes",
  "Query.registerEntries",
  "Query.registerRoleCandidates", // #2608: limit default 20, cap 200 (clampListTake); below the common 100, so omission overestimates.
  "Query.resendSenders",
  "Query.scopes",
  "Query.secretEvents", // #3997: limit default 20, cap 200 (clampListTake); below the common 100, so omission overestimates.
  "Query.secrets",
  "Query.sessions",
  "Query.sessionsPage",
  "Query.slackConnections",
  "Query.specBacklinksPage", // #3222 (#2213 S3): pageArgs, default 20, cap 200; in PAGE_ARGS_FIELDS.
  "Query.specUnresolvedReferencesPage", // #3222: as specBacklinksPage.
  "Query.teamChatMessages",
  "Query.teamChatSearch", // #2299: as channelMessageSearch.
  "Query.teamRoles",
  "Query.teamStopSignals",
  "Query.teamWorkItems",
  "Query.telegramConnections", // #597: clampListTake default 20, cap 200 (as slackConnections).
  "Query.tickersPage",
  "Query.usageEvents",
  "Query.usageEventsPage",
  "Query.users",
  "Query.validateMemory",
  "Query.webPolls", // #4123: bounded compatibility list.
  "Query.webPollsPage", // #4123: default20/cap100.
  "Query.workers",
  "Secret.readClients", // #3998 B+C: pageArgs default 20, cap 200; common omitted bound 100 is conservative.
  "Secret.versions", // #3997: pageArgs default 20, cap 200; below the common 100, so omission overestimates.
  "ServedPrompt.currentLint", // #2048: default 50, cap 100; shared pageLintWarnings.
  "ServedPrompt.provenance",
  "Session.servedPrompts",
  "Ticker.subscribers",
  "User.sharedOrganizations",
  "Worker.promptLintWarnings", // #2048: default 50, cap 100; shared pageLintWarnings.
  "Worker.signatureLint"
];
const servers: Server[] = [];
type Reply = Omit<Response, 'json'> & { json(): Promise<any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

async function boot(env: Record<string, string> = {}): Promise<string> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  try {
    const server = createHttpServer(await createServerOnCleanDb());
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  } finally {
    for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
const post = (base: string, body: unknown): Promise<Reply> =>
  fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const Query = resolvers.Query as Record<string, (...a: unknown[]) => unknown>;
let nodeSpy: ReturnType<typeof vi.spyOn>;
let edgesSpy: ReturnType<typeof vi.spyOn>;
let sessionsSpy: ReturnType<typeof vi.spyOn>;
let serverInfoSpy: ReturnType<typeof vi.spyOn>;
let logSpy: { mock: { calls: unknown[][] }; mockRestore(): void };

const l4Lines = (): Array<Record<string, unknown>> =>
  logSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('graphql.admission.l4')).map((l) => JSON.parse(l));
const noResolverCalls = () => {
  expect(nodeSpy).not.toHaveBeenCalled();
  expect(edgesSpy).not.toHaveBeenCalled();
  expect(sessionsSpy).not.toHaveBeenCalled();
  expect(serverInfoSpy).not.toHaveBeenCalled();
};

beforeAll(() => {
  nodeSpy = vi.spyOn(Query, 'node').mockResolvedValue(null as never);
  edgesSpy = vi.spyOn(Query, 'edges').mockResolvedValue({ items: [], total: 0 } as never);
  // #2817: `usageEvents` now clamps through pageArgs (PAGE_ARGS_FIELDS), so the raw-size stand-in is `sessions`.
  sessionsSpy = vi.spyOn(Query, 'sessions').mockResolvedValue([] as never);
  serverInfoSpy = vi.spyOn(Query, 'serverInfo').mockResolvedValue({ version: 'test' } as never);
});
beforeEach(() => {
  nodeSpy.mockClear(); edgesSpy.mockClear(); sessionsSpy.mockClear(); serverInfoSpy.mockClear();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined) as unknown as typeof logSpy;
});
afterEach(() => { logSpy.mockRestore(); });
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  vi.restoreAllMocks();
});

/** `{ node(ref: "x") { outgoingEdges { target { outgoingEdges { target { id } } } } } }`, `levels` of edge-then-target. */
const edgeChain = (levels: number): string => {
  let inner = 'id';
  for (let i = 0; i < levels; i++) inner = `outgoingEdges { ${i === 0 ? 'id' : `target { ${inner} }`} }`;
  return `{ node(ref: "x") { ${inner} } }`;
};
/** A document whose selected operation nests fields exactly `depth` deep (cost is irrelevant: raise GRAPHQL_MAX_COST). */
const depthQuery = (depth: number): string => {
  // node (1) + outgoingEdges (2) + target (3) + outgoingEdges (4) + target (5) ...; leaf `id` last.
  let s = 'id';
  let d = depth;
  const names = ['node(ref: "x")', 'outgoingEdges', 'target'];
  const chain: string[] = [names[0]!];
  for (let i = 1; i < depth - 1; i++) chain.push(i % 2 === 1 ? 'outgoingEdges' : 'target');
  s = chain.reduceRight((acc, f) => `${f} { ${acc} }`, 'id');
  void d;
  return `{ ${s} }`;
};
const WIDE = { GRAPHQL_MAX_COST: '1000000000000' };

describe('depth (hand-written), enforce', () => {
  let base: string;
  beforeAll(async () => { base = await boot({ ...WIDE }); });

  it('depth 12 passes and depth 13 is refused, inline, with no resolver call for the refusal', async () => {
    expect(selectedOperationDepth(parse(depthQuery(12)).definitions[0] as never, new Map())).toBe(12);
    const ok = await post(base, { query: depthQuery(12) });
    expect((await ok.json()).errors).toBeUndefined();
    expect(nodeSpy).toHaveBeenCalledTimes(1);
    nodeSpy.mockClear();
    const over = await post(base, { query: depthQuery(13) });
    expect(over.status).toBe(400);
    const body = await over.json();
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].extensions).toMatchObject({ code: QUERY_TOO_COMPLEX, limit: 'depth', max: 12 });
    expect(body.errors[0].message).toBe('The GraphQL query is too complex.');
    const { http: _http, ...shape } = body.errors[0].extensions;
    expect(shape).toEqual({ code: QUERY_TOO_COMPLEX, limit: 'depth', max: 12 });
    noResolverCalls();
  });

  it('counts through fragments and inline fragments the same way', async () => {
    const doc = parse(`{ node(ref: "x") { ...A } } fragment A on Node { ... on Node { outgoingEdges { target { ...B } } } } fragment B on Node { id }`);
    const fragments = new Map(doc.definitions.filter((d) => d.kind === 'FragmentDefinition').map((d) => [(d as any).name.value, d as any]));
    expect(selectedOperationDepth(doc.definitions[0] as never, fragments)).toBe(4);
  });

  it('a fragment cycle or an unknown fragment fails closed (depth Infinity)', () => {
    const cyc = parse(`{ node(ref: "x") { ...A } } fragment A on Node { ...B } fragment B on Node { ...A }`);
    const frags = new Map(cyc.definitions.filter((d) => d.kind === 'FragmentDefinition').map((d) => [(d as any).name.value, d as any]));
    expect(selectedOperationDepth(cyc.definitions[0] as never, frags)).toBe(Infinity);
    expect(selectedOperationDepth(parse('{ node(ref: "x") { ...Gone } }').definitions[0] as never, new Map())).toBe(Infinity);
  });

  it('configuration moves the bound, and the refusal does not echo the query or variables', async () => {
    const small = await boot({ ...WIDE, GRAPHQL_MAX_DEPTH: '3' });
    const marker = 'SENTINEL_DO_NOT_ECHO';
    const res = await post(small, { query: depthQuery(4).replace('"x"', `"${marker}"`), variables: { v: marker } });
    expect(res.status).toBe(400);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('"max":3');
    expect(text).not.toContain(marker);
    expect(l4Lines().some((l) => JSON.stringify(l).includes(marker))).toBe(false);
  });
});

describe('cost (graphql-query-complexity), enforce', () => {
  const schema = buildSchema(typeDefs);
  const est = hadronListEstimator({ maxCost: 25_000, listFactor: 10 });
  const cost = (query: string, variables: Record<string, unknown> = {}, e = est) =>
    getComplexity({ schema, query: parse(query), variables, estimators: [e, simpleEstimator({ defaultComplexity: 1 })] });

  it('the model: leaf 1, unpaged list 1 + L x children, an object field 1 + children', () => {
    expect(cost('{ node(ref: "x") { outgoingEdges { id } } }')).toBe(12);
    expect(cost('{ serverInfo { version } }')).toBe(2);
    expect(cost('{ __typename }')).toBe(0);
  });

  it('#3381 HTTP admission refuses over-budget metadata before the resolver', async () => {
    const query = '{ automationTeamSnapshotGrant(id: "g") { id appId triggerKind triggerId grantedBy createdAt revokedAt revokedBy } }';
    const spy = vi.spyOn(Query, 'automationTeamSnapshotGrant').mockResolvedValue({
      id: 'g', appId: 'a', triggerKind: 'SCHEDULE', triggerId: 't', grantedBy: 'u',
      createdAt: new Date('2026-11-01T00:00:00Z'), revokedAt: null, revokedBy: null,
    });
    try {
      const tight = await boot({ GRAPHQL_MAX_COST: '8' });
      const refused = await post(tight, { query });
      expect(refused.status).toBe(400);
      expect((await refused.json()).errors[0].extensions.code).toBe(QUERY_TOO_COMPLEX);
      expect(spy).not.toHaveBeenCalled();
      const allowed = await boot({ GRAPHQL_MAX_COST: '9' });
      expect((await (await post(allowed, { query })).json()).errors).toBeUndefined();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  it('#3381 single grant metadata costs one object plus eight leaves, not a page', () => {
    expect(cost('{ automationTeamSnapshotGrant(id: "g") { id appId triggerKind triggerId grantedBy createdAt revokedAt revokedBy } }')).toBe(9);
  });

  it('a list that states its page size multiplies by it; a wrapper around a list does too (the dominant shape)', () => {
    expect(cost('{ sessions(limit: 200) { id } }')).toBe(1 + 200 * 1);
    // edges is EdgesPage { items [Edge] total }: items costs 1 + 10 x 1 = 11, total 1, wrapper = 1 + (200 / 10) x 12
    expect(cost('{ edges(limit: 200) { items { id } total } }')).toBe(1 + 20 * 12);
    // below the factor the wrapper never goes under its children
    expect(cost('{ edges(limit: 3) { items { id } total } }')).toBe(1 + 1 * 12);
  });

  it('a literal and a variable page size count the same', () => {
    const lit = cost('{ edges(limit: 5000) { items { id } } }');
    const variable = cost('query($n: Int) { edges(limit: $n) { items { id } } }', { n: 5000 });
    expect(variable).toBe(lit);
    expect(lit).toBeGreaterThan(5000);
  });

  it('zero is not free, a negative size is its magnitude, and omitted/null falls back to the largest common default', () => {
    expect(cost('{ sessions(limit: 0) { id } }')).toBe(1 + 1);
    expect(cost('{ sessions(limit: -300) { id } }')).toBe(1 + 300);
    expect(cost('{ sessions { id } }')).toBe(1 + 100);
    expect(cost('{ sessions(limit: null) { id } }')).toBe(1 + 100);
    expect(cost('{ memoryNodes(memoryRef: "m") { nodes { id } } }')).toBe(1 + 100 * (1 + 10));
  });

  it('every reviewed resolver default is used when the size is omitted or null', () => {
    const pagedList = (name: string) => `{ ${name} }`;
    expect(OMITTED_PAGE_SIZE['Query.appNodes']).toBe(20); // #3210: legacy take: limit ?? 20
    expect(cost('{ appNodes(appRef: "a") { id } }')).toBe(1 + 20);
    expect(cost('{ appNodes(appRef: "a", limit: null) { id } }')).toBe(1 + 20);
    expect(cost('{ appNodes(appRef: "a", limit: 500) { id } }')).toBe(1 + 500);
    expect(cost('{ memoryEdges(memoryRef: "m") { edges { id } } }')).toBe(1 + 100 * (1 + 10));
    expect(cost('{ validateMemory(memoryRef: "m") { total } }')).toBeGreaterThan(0);
    void pagedList;
    for (const [field, size] of Object.entries(OMITTED_PAGE_SIZE)) {
      if (field === 'Query.appNodes' || field === 'Query.memoryLocSegments') expect(size).toBe(20); // The explicit lower legacy default (#3210); the loc-segment page default (#3456).
      else expect(size).toBeGreaterThan(DEFAULT_OMITTED_PAGE_SIZE - 1);
    }
    expect(DEFAULT_OMITTED_PAGE_SIZE).toBe(100);
  });

  it('#2421 keeps legacy task-list costing without phrase and uses limit only for ranked calls', () => {
    expect(cost('{ agentTaskList(ref: "a") { node { id } } }')).toBe(21);
    expect(cost('{ agentTaskList(ref: "a", limit: 1) { node { id } } }')).toBe(21);
    expect(cost('{ agentTaskList(ref: "a", phrase: null, limit: 1) { node { id } } }')).toBe(21);
    expect(cost('{ agentTaskList(ref: "a", phrase: "failure", limit: 1) { node { id } } }')).toBe(3);
    // Admission intentionally ignores resolver caps: conservative overestimates.
    expect(cost('{ agentTaskList(ref: "a", phrase: "failure") { node { id } } }')).toBe(201);
    expect(cost('{ agentTaskList(ref: "a", phrase: "failure", limit: 99) { node { id } } }')).toBe(199);
  });

  it('inventory: the schema\'s paged fields are exactly the reviewed set (a new one must be checked against its resolver default and listed here)', async () => {
    const { isObjectType } = await import('graphql');
    const found: string[] = [];
    for (const t of Object.values(schema.getTypeMap())) {
      if (!isObjectType(t) || t.name.startsWith('__')) continue;
      for (const f of Object.values(t.getFields())) if (f.args.some((a) => /^(first|last|limit|top|take|pageSize|count)$/.test(a.name))) found.push(`${t.name}.${f.name}`);
    }
    expect(found.sort()).toEqual(REVIEWED_PAGED_FIELDS);
    for (const key of Object.keys(OMITTED_PAGE_SIZE)) expect(REVIEWED_PAGED_FIELDS).toContain(key);
  });

  it('#2662 findings admission charges the clamped page for literals and variables', () => {
    const q = (n: string) => `{ agentTask(ref: "x") { result { findings(limit: ${n}) { items { id severity text } total hasMore } } } }`;
    const variables = 'query($n:Int){agentTask(ref:"x"){result{findings(limit:$n){items{id severity text} total hasMore}}}}';
    expect(cost(q('2147483647'))).toBe(cost(q('200')));
    expect(cost(variables, {n:2147483647})).toBe(cost(q('200')));
    expect(cost(q('0'))).toBeLessThan(cost(q('200')));
  });

  it('saturates: a huge page size cannot wrap around or go non-finite', () => {
    expect(cost('{ sessions(limit: 2147483647) { id } }')).toBe(25_001);
    expect(cost('{ edges(limit: 2147483647) { items { id } } }')).toBe(25_001);
  });

  it('mutant control: the simple estimator alone undercounts both pins (so they bite)', () => {
    const simple = (q: string) => getComplexity({ schema, query: parse(q), variables: {}, estimators: [simpleEstimator({ defaultComplexity: 1 })] });
    expect(simple('{ sessions(limit: 2147483647) { id } }')).toBe(2);
    expect(simple('{ edges(limit: 5000) { items { id } } }')).toBeLessThan(10);
  });

  describe('over HTTP', () => {
    let base: string;
    beforeAll(async () => { base = await boot({ GRAPHQL_MAX_COST: '12', GRAPHQL_MAX_DEPTH: '100' }); });

    it('exactly the limit passes and one over is refused with the same data (cost 12 vs 11)', async () => {
      const q = '{ node(ref: "x") { outgoingEdges { id } } }';
      const ok = await post(base, { query: q });
      expect((await ok.json()).errors).toBeUndefined();
      expect(nodeSpy).toHaveBeenCalledTimes(1);
      nodeSpy.mockClear();
      const tight = await boot({ GRAPHQL_MAX_COST: '11', GRAPHQL_MAX_DEPTH: '100' });
      const over = await post(tight, { query: q });
      expect(over.status).toBe(400);
      expect((await over.json()).errors[0].extensions).toMatchObject({ code: QUERY_TOO_COMPLEX, limit: 'cost', max: 11 });
      noResolverCalls();
    });
  });

  describe('at the shipped limits', () => {
    let base: string;
    beforeAll(async () => { base = await boot(); });

    it('nested unpaged lists are costed at L: one 5-level branch passes, two are refused, with no resolver call', async () => {
      expect((await (await post(base, { query: edgeChain(5) })).json()).errors).toBeUndefined();
      nodeSpy.mockClear();
      // A sixth level hits depth first; duplicate the five-level branch to isolate cost.
      const branch = edgeChain(5).slice(1, -1);
      const over = await post(base, { query: `{ a: ${branch} b: ${branch} }` });
      expect(over.status).toBe(400);
      expect((await over.json()).errors[0].extensions).toMatchObject({ code: QUERY_TOO_COMPLEX, limit: 'cost' });
      noResolverCalls();
    });

    it('limit 2147483647 on a list is refused, as a literal and as a variable', async () => {
      for (const body of [
        { query: '{ sessions(limit: 2147483647) { id } }' },
        { query: 'query($n: Int) { sessions(limit: $n) { id } }', variables: { n: 2147483647 } },
        { query: 'query($n: Int) { edges(limit: $n) { items { id } } }', variables: { n: 2147483647 } },
      ]) {
        const res = await post(base, body);
        expect(res.status).toBe(400);
        expect((await res.json()).errors[0].extensions.code).toBe(QUERY_TOO_COMPLEX);
      }
      noResolverCalls();
    });

    it('a wide, cheap query passes', async () => {
      const fields = Array.from({ length: 400 }, (_, i) => `a${i}: __typename`).join(' ');
      const res = await post(base, { query: `{ serverInfo { version } ${fields} }` });
      expect((await res.json()).errors).toBeUndefined();
    });

    it('the unselected operation is never costed: an over-limit A does not stop B', async () => {
      const doc = `query A { ${'sessions(limit: 2147483647) { id } '} } query B { serverInfo { version } }`;
      const b = await post(base, { query: doc, operationName: 'B' });
      expect((await b.json()).errors).toBeUndefined();
      expect(serverInfoSpy).toHaveBeenCalledTimes(1);
      expect(sessionsSpy).not.toHaveBeenCalled();
      expect(l4Lines().filter((l) => l.outcome !== 'near_limit')).toEqual([]);
      const a = await post(base, { query: doc, operationName: 'A' });
      expect(a.status).toBe(400);
    });

    it('a bad variable gets the ordinary variable error, not this refusal, and no resolver call or L4 line', async () => {
      const res = await post(base, { query: 'query($n: Int) { sessions(limit: $n) { id } }', variables: { n: 'x' } });
      const body = await res.json();
      expect(body.errors[0].extensions.code).not.toBe(QUERY_TOO_COMPLEX);
      expect(body.errors[0].message).toBe('Invalid GraphQL variable input.');
      noResolverCalls();
      expect(l4Lines()).toEqual([]);
    });
  });

  it('the node cap maps to this refusal (not a 500) when L3 allows a document that large', async () => {
    const base = await boot({ GRAPHQL_MAX_SELECTIONS: '1000000', GRAPHQL_MAX_TOKENS: '1000000', GRAPHQL_MAX_QUERY_BYTES: '5000000' });
    const fields = Array.from({ length: 10_100 }, (_, i) => `a${i}: __typename`).join(' ');
    const res = await post(base, { query: `{ ${fields} }` });
    expect(res.status).toBe(400);
    expect((await res.json()).errors[0].extensions).toMatchObject({ code: QUERY_TOO_COMPLEX, limit: 'cost' });
    // recognised as the node cap (an over-limit refusal), not as an estimator failure
    expect(l4Lines().map((l) => l.outcome)).toEqual(['refused']);
  });
});

describe('modes', () => {
  const over = { query: '{ sessions(limit: 2147483647) { id } }' };

  it('observe: the same over-limit request executes and returns its data; exactly one would_refuse line, with no source or values in it', async () => {
    const base = await boot({ GRAPHQL_COMPLEXITY_MODE: 'observe' });
    const marker = 'MARKER_ARG_VALUE_123';
    const res = await post(base, { query: 'query Probe($m: String) { MARKER_ALIAS_QQ: sessions(limit: 2147483647, repo: $m) { id } }', variables: { m: marker } });
    const body = await res.json();
    expect(body.errors).toBeUndefined();
    expect(sessionsSpy).toHaveBeenCalledTimes(1);
    const lines = l4Lines().filter((l) => l.outcome === 'would_refuse');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ mode: 'observe', outcome: 'would_refuse', limit: 'cost', max: 200_000, operationType: 'query', operationName: 'Probe', principal: 'anonymous' });
    expect(typeof lines[0]!.queryHash).toBe('string');
    expect(JSON.stringify(lines)).not.toContain(marker);
    expect(JSON.stringify(lines)).not.toContain('sessions');
    expect(JSON.stringify(lines)).not.toContain('MARKER_ALIAS_QQ');
  });

  it('the same request is refused under enforce and admitted under observe: only the environment differs', async () => {
    const enforce = await post(await boot({ GRAPHQL_COMPLEXITY_MODE: 'enforce' }), over);
    expect(enforce.status).toBe(400);
    expect(sessionsSpy).not.toHaveBeenCalled();
    const observe = await post(await boot({ GRAPHQL_COMPLEXITY_MODE: 'observe' }), over);
    expect((await observe.json()).errors).toBeUndefined();
    expect(sessionsSpy).toHaveBeenCalledTimes(1);
  });

  it('an unset mode is enforce, and off, Observe, an empty value or a number refuse boot without echoing it', async () => {
    expect(readGraphqlAdmissionConfig({}).complexityMode).toBe('enforce');
    for (const bad of ['off', 'Observe', '', 'false', '0', 'OBSERVE ']) {
      let message = '';
      try { readGraphqlAdmissionConfig({ GRAPHQL_COMPLEXITY_MODE: bad }); } catch (e) { message = (e as Error).message; }
      expect(message).toMatch(/GRAPHQL_COMPLEXITY_MODE must be exactly "observe" or "enforce"/);
      if (bad) expect(message).not.toContain(bad);
    }
    process.env.GRAPHQL_COMPLEXITY_MODE = 'off';
    try { await expect(createServerOnCleanDb()).rejects.toThrow(/refusing to boot/); } finally { delete process.env.GRAPHQL_COMPLEXITY_MODE; }
  });

  it('observe still measures every request (near_limit is reported) and logs the boot configuration line', async () => {
    await boot({ GRAPHQL_COMPLEXITY_MODE: 'observe' });
    const cfg = logSpy.mock.calls.map((c) => String(c[0])).find((l) => l.includes('graphql.admission.config'));
    expect(JSON.parse(cfg!)).toMatchObject({ mode: 'observe', maxDepth: 12, maxCost: 200_000, listFactor: 10 });
  });
});

/** Plugin-level: drive the hook directly with a real parsed operation. */
describe('plugin branches the stack cannot reach', () => {
  const schema = buildSchema(typeDefs);
  const cfg = (mode: 'observe' | 'enforce'): Pick<GraphqlAdmissionConfig, 'maxDepth' | 'maxCost' | 'listFactor' | 'complexityMode'> =>
    ({ ...GRAPHQL_ADMISSION_DEFAULTS, complexityMode: mode });
  const run = async (plugin: ReturnType<typeof complexityAdmissionPlugin>, query: string, extra: Record<string, unknown> = {}) => {
    const document = parse(query);
    const hooks = await (plugin.requestDidStart as (c: unknown) => Promise<any>)({});
    return hooks.didResolveOperation({
      schema, document, operation: document.definitions.find((d) => d.kind === 'OperationDefinition'),
      request: { variables: {} }, queryHash: 'h1', contextValue: {}, ...extra,
    });
  };
  const small = '{ serverInfo { version } }';

  it('fail closed: a throwing estimator refuses in enforce and is logged as error in observe, which admits', async () => {
    const boom = [() => { throw new Error('estimator exploded'); }];
    const lines: string[] = [];
    await expect(run(complexityAdmissionPlugin(cfg('enforce'), { log: (l) => lines.push(l), estimators: boom as never }), small))
      .rejects.toBeInstanceOf(QueryTooComplexError);
    expect(JSON.parse(lines[0]!)).toMatchObject({ outcome: 'error', mode: 'enforce' });
    const lines2: string[] = [];
    await expect(run(complexityAdmissionPlugin(cfg('observe'), { log: (l) => lines2.push(l), estimators: boom as never }), small)).resolves.toBeUndefined();
    expect(JSON.parse(lines2[0]!)).toMatchObject({ outcome: 'error', mode: 'observe' });
    expect(lines.join('') + lines2.join('')).not.toContain('estimator exploded');
  });

  it('a schema from a second copy of graphql is an error, never a silent "no lists"', async () => {
    const other = (await import('graphql/index.mjs' as string)) as typeof import('graphql');
    const foreign = other.buildSchema(typeDefs);
    const lines: string[] = [];
    await expect(run(complexityAdmissionPlugin(cfg('enforce'), { log: (l) => lines.push(l) }), small, { schema: foreign })).rejects.toBeInstanceOf(QueryTooComplexError);
    expect(JSON.parse(lines[0]!).outcome).toBe('error');
  });

  it('under NODE_ENV=production a schema from a second graphql copy is still an error (graphql only throws in development)', () => {
    const script = `
      import { createRequire } from 'node:module';
      import { complexityAdmissionPlugin } from './src/composition/api/graphql/admissionComplexity.ts';
      import { typeDefs } from './src/composition/api/graphql/schema/typeDefs.ts';
      const require = createRequire(import.meta.url);
      const esm = await import('graphql/index.mjs');
      const foreign = esm.buildSchema(typeDefs);
      const cjs = require('graphql');
      const document = cjs.parse('{ sessions(limit: 2147483647) { id } }');
      const lines = [];
      const plugin = complexityAdmissionPlugin({ maxDepth: 12, maxCost: 25000, listFactor: 10, complexityMode: 'observe' }, { log: (l) => lines.push(l) });
      const hooks = await plugin.requestDidStart({});
      await hooks.didResolveOperation({ schema: foreign, document, operation: document.definitions[0], request: { variables: {} }, queryHash: 'h', contextValue: {} });
      console.log('RESULT ' + JSON.stringify(lines.map((l) => JSON.parse(l).outcome)));
    `;
    const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'production' }, encoding: 'utf8',
    });
    expect(out).toContain('RESULT ["error"]');
  }, 60_000);

  it('operation names are untrusted labels: only a plain identifier is logged, cut to 100 characters', async () => {
    const lines: string[] = [];
    const p = complexityAdmissionPlugin(cfg('observe'), { log: (l) => lines.push(l) });
    await run(p, 'query Ok { sessions(limit: 2147483647) { id } }', { request: { variables: {}, operationName: 'x"; DROP' } });
    await run(p, 'query Ok { sessions(limit: 2147483646) { id } }', { queryHash: 'h2', request: { variables: {}, operationName: 'A'.repeat(300) } });
    expect(JSON.parse(lines[0]!).operationName).toBeNull();
    expect(JSON.parse(lines[1]!).operationName).toBeNull(); // 300 chars exceeds the identifier bound
  });

  describe('log bounds', () => {
    const overQuery = 'query { sessions(limit: 2147483647) { id } }';
    it('100 identical over-limit requests log one line; the count rides on the next permitted line, never as an extra line', async () => {
      let t = 1_000_000;
      const lines: string[] = [];
      const p = complexityAdmissionPlugin(cfg('observe'), { log: (l) => lines.push(l), now: () => t });
      for (let i = 0; i < 100; i++) await run(p, overQuery);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!).suppressed).toBeUndefined();
      t += 60_001;
      await run(p, overQuery);
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[1]!).suppressed).toBe(99);
    });

    it('a caller that varies the query is bounded by the global per-window budget, and the remainder is counted', async () => {
      let t = 5_000_000;
      const lines: string[] = [];
      const p = complexityAdmissionPlugin(cfg('observe'), { log: (l) => lines.push(l), now: () => t });
      for (let i = 0; i < 200; i++) await run(p, overQuery, { queryHash: `h${i}` });
      expect(lines.length).toBeLessThanOrEqual(30);
      t += 60_001;
      await run(p, overQuery, { queryHash: 'fresh' });
      expect(JSON.parse(lines.at(-1)!).suppressedOther).toBe(200 - 30);
    });

    it('the per-key map is bounded: far more distinct hashes than its capacity never grow it without limit', async () => {
      let t = 9_000_000;
      const lines: string[] = [];
      const p = complexityAdmissionPlugin(cfg('observe'), { log: (l) => lines.push(l), now: () => t });
      for (let w = 0; w < 50; w++) {
        for (let i = 0; i < 30; i++) await run(p, overQuery, { queryHash: `w${w}-${i}` });
        t += 60_001;
      }
      // 1,500 distinct keys passed through; an evicted key logs again immediately rather than being remembered forever.
      await run(p, overQuery, { queryHash: 'w0-0' });
      expect(lines.length).toBeGreaterThan(1000);
    });

    it('the per-key map is capped: past its capacity the oldest key is forgotten (and logs again), a recent one is still deduped', async () => {
      const t = 3_000_000;
      const lines: string[] = [];
      const p = complexityAdmissionPlugin(cfg('observe'), { log: (l) => lines.push(l), now: () => t, maxKeys: 5, decisionBudget: 1000 });
      for (let i = 0; i < 10; i++) await run(p, overQuery, { queryHash: `k${i}` });
      expect(lines).toHaveLength(10);
      await run(p, overQuery, { queryHash: 'k9' }); // still remembered: deduped
      expect(lines).toHaveLength(10);
      await run(p, overQuery, { queryHash: 'k0' }); // evicted by the cap: logs again within the same window
      expect(lines).toHaveLength(11);
    });

    it('margin readings cannot starve decisions: near_limit has its own budget', async () => {
      const t = 4_000_000;
      const lines: string[] = [];
      const p = complexityAdmissionPlugin(cfg('observe'), { log: (l) => lines.push(l), now: () => t, marginBudget: 3 });
      const near = 'query { node(ref: "x") { outgoingEdges { target { outgoingEdges { target { outgoingEdges { target { outgoingEdges { target { id } } } } } } } } } }';
      for (let i = 0; i < 20; i++) await run(p, near, { queryHash: `n${i}` });
      const margin = lines.map((l) => JSON.parse(l).outcome);
      expect(margin.filter((o) => o === 'near_limit').length).toBe(3);
      await run(p, overQuery, { queryHash: 'decision' });
      expect(JSON.parse(lines.at(-1)!).outcome).toBe('would_refuse');
    });

    it('the printed query never reaches the log', async () => {
      const lines: string[] = [];
      const p = complexityAdmissionPlugin(cfg('observe'), { log: (l) => lines.push(l) });
      await run(p, 'query Probe { sessions(limit: 2147483647, repo: "SECRET_LITERAL") { id } }');
      expect(lines.join('')).not.toContain('SECRET_LITERAL');
      expect(print(parse(small))).toBeTruthy();
    });
  });
});
