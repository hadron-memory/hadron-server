/**
 * #5412 section 5, condition 5 of the gate ruling (issuecomment-7238581276): a table-driven fail-closed pin over every read door
 * other than the three node surfaces a branch admits (point read, listing, search).
 *
 * Three parts:
 *   1. EVERY GraphQL Query field and EVERY MCP tool is classified, enumerated from the built schema and the live tool registry, so a
 *      door added later fails here until someone decides it. ADMITTED doors honour a branch; every other door is CLOSED: it never
 *      consults the branch map, and a branch-only memory is not in any per-memory reach set (condition 1 of issuecomment-7238580841),
 *      so it answers as for an unreadable memory.
 *   2. Only the admitted surfaces (and the Node field guard, which only EMPTIES fields) call the branch helpers, by file and count.
 *      A new caller fails here until it is classified: it is the only way a closed door could start honouring a branch.
 *   3. Runtime: the named closed doors (the memory record, edges, revisions, comments, export, assets, graph view, loc segments,
 *      batch read, URN resolution, global search; MCP memory list, search, comments, next node, recovery) give a branch-only caller
 *      nothing of the memory, while the same door gives a whole-memory grantee the data, so each probe is a real door.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { buildSchema } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { upsertPlatformActions } from './actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from './grantFixtures3668.js';
import { createMcpServerInstance, createTestableMcpServer } from '../../../../composition/mcp/server.js';
import { emitNodeUrnV2 } from '../../../../shared/lib/urnEmit.js';

// ── 1. Classification ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The doors that honour a branch (gate ruling, section 5). Everything else is CLOSED. */
const ADMITTED_QUERY = ['findNodes', 'node'];
const ADMITTED_TOOLS = ['hadron_find_nodes', 'hadron_get_node', 'hadron_get_nodes', 'hadron_list_nodes'];

/**
 * Every other Query field: CLOSED. None consults the branch map (part 2), and a branch-only memory is in no per-memory reach set,
 * so each answers as for an unreadable memory (or, for a field that reads no memory, is unaffected). Adding a name here is the
 * decision that a new field stays closed; honouring a branch on it means moving it to ADMITTED_QUERY with pins of its own.
 */
const CLOSED_QUERY = `
  accountLogins accountUsageAccounts accountUsageProjection action actionRegisterIndex actionTickets agent agentAssets
  agentInstructions agentModelGroups agentProcessList agentRevisions agentSchedules agentServedBootPrompt agentSubscriptions
  agentSubscriptionsPage agentTask agentTaskExternalIdChanges agentTaskLint agentTaskList agentTaskStallSchedule agentTaskTree agentTasks
  agentTasksPage agentTeamEvents agentTeamEventsPage agentTeamHost agentTeamHosts agentTickerSubscriptions agentTickerTemplates agentWebhooks agents
  aiModelPrice aiModelPrices aiProviderEndpoints aiServiceConfig aiServiceConfigs aiSpend app appDeliverySettings
  appGrants appKeyScopeCatalogue appKeys appKeysPage appMemoryScope appNodes appNodesPage appPiiAccessList appRoleLists appRun
  appRuns appSecurityReviewers appTickerSettings apps assetDownloadUrl assets attachableMemories attendeeRegister authContext authenticationStatus
  automationApproval automationApprovals automationTeamSnapshotGrant automationTeamSnapshotGrants calendarEvent
  calendarEvents calendarSchedule calendars castWorkerPreview channel channelMessageSearch channelMessages channelReadState channels
  chatAiConfigChoices chatEffectiveToolChoice checkNodeSchema chatHistory chatServedPrompts chatToolChoiceFor chatTurnLimitMaximums comment commentThreads
  compiledPromptProvenance connectionFlow connectionGrant connectionGrants contextReset creditBalance creditLedgerEntries
  dashboardWidgetData dashboardWidgetPresets dashboardWidgetPresetsPage dashboardWidgets dashboardWidgetsPage deletedAppsWithPiiAccessRecord deleteWorkerPreview
  deliveryBatches driveFile driveFileExport driveFiles dueWakes edge edges effectiveAccess effectiveActionPolicy effectiveModelGroups
  exchangeConnections exchangeConnectionsPage exchangeFolders exchangeMessages externalTasksReport findObjects globalSearch grant
  grantActions grantSigningRequest grantSigningSelection grants heldWorkers homeAssistantInstance homeAssistantInstanceOps
  homeAssistantInstances hostDesiredState hostOperations hostRegistrations hostRegistrationsPage hostSetup hostSweepRuns hostWorkerView
  impersonationSession impersonationSessions installMemory invitation latestAppRun marketplaceAgents marketplaceMemories
  marketplaceOrganizations matchPaths mcpServer mcpServerTools mcpServers me memories memory memoryAssets memoryConfig memoryConfigTemplate
  memoryConfigTemplates memoryEdges memoryLocSegments memoryMembers memoryNodes memoryUsageSummary mergeUsersPreview myAgentSubscriptions myAgentSubscriptionsPage
  myApp myChats myChatsPage myGrants myPasskeys mySecretReadClients myUserApiKeys myUserApiKeysPage nextNode nodeAuthoringCheck
  nodeBatch nodeEdgeRemovals nodeExport nodeRevision nodeRevisions nodeRevisionsPage nodeUsage object orgBootPromptSigning
  orgBootPromptSigningPreview organization organizations ownerLimits piiAccessRecords previewAgentSchedule previewAgentTaskMatch previewAutomation principalGrant
  principalGrants publicAgents publicOrganization pullRequestReadiness question questionLog questionLogs questions quotaCounters
  rateLimitPolicies recoveryEdges recoveryNode recoveryNodes registerEntries registerEntry registerRoleCandidates registerRolePick
  renderRunNode resendSender resendSenders resolveAIConfig resolveAiServiceConfigs resolveUrn reviewQualityReport
  saturationAlarmWakeRoles scope scopeExplain scopes secret secretChangeRequest secretChangeRequests secretEvents secrets selectedSkillFilePlan serverInfo
  session sessionBootPrompt sessions sessionsPage signingRequest skillPlan slackConnection slackConnections specBacklinksPage
  specDocument specUnresolvedReferencesPage teamAvailability teamChatMessages teamChatSearch
  teamComposition teamHealth teamMetrics teamRoles teamRoster teamSpecSchema teamStopSignals teamUtilization teamWorkItems teamWorkerLoad
  telegramConnection telegramConnections ticker tickers tickersPage usageActivity usageEvents usageEventsPage user users
  validateMemory verifyMemoryNodes verifyNode verifyQuestion webPolls webPollsPage worker workerHistoryCounts workerWakeSettings workers
`.split(/\s+/).filter(Boolean);

/** Every other MCP tool: CLOSED, for the same reason (the MCP principal access never holds a branch-only memory). */
const CLOSED_TOOLS = `
  hadron_agent_boot_prompt hadron_agent_processes hadron_agent_set_base hadron_agent_set_index_refs hadron_agent_task_lint hadron_agent_tasks
  hadron_agent_ticker_subscription_add hadron_agent_ticker_subscription_list hadron_agent_ticker_subscription_remove
  hadron_amend_question hadron_answer_question hadron_ask_question hadron_check_node_schema hadron_create_app_memory hadron_create_comment hadron_create_edge
  hadron_create_memory hadron_create_node hadron_create_object hadron_create_parent_node hadron_create_review hadron_create_scope
  hadron_create_task hadron_delete_comment hadron_delete_edge hadron_delete_node hadron_delete_object hadron_delete_scope
  hadron_edit_comment hadron_end_session hadron_find_objects hadron_get_automation_team_snapshot_grant hadron_get_comment
  hadron_get_instructions hadron_get_next_node hadron_get_object hadron_get_question hadron_get_recovery_node hadron_get_run
  hadron_get_secret hadron_list_apps hadron_list_automation_team_snapshot_grants
  hadron_list_comments hadron_list_memories hadron_list_question_logs hadron_list_questions hadron_list_recovery_edges
  hadron_list_recovery_nodes hadron_list_scopes hadron_list_secrets hadron_lock_memory hadron_match_paths hadron_move_node hadron_preview_automation
  hadron_re_adopt_automation hadron_record_content_validation hadron_reopen_comment_thread hadron_replace_text
  hadron_reply_to_comment hadron_resolve_comment_thread hadron_restore_node hadron_retire_spec hadron_retract_question_answer
  hadron_revoke_automation_team_snapshot_grant hadron_run_action hadron_run_task
  hadron_scope_explain hadron_search hadron_server_info hadron_set_active_app hadron_set_active_memory hadron_set_active_org
  hadron_set_active_scope hadron_set_asset_public_link hadron_set_automation_team_snapshot_grant
  hadron_start_session hadron_sync_graph hadron_unlock_memory hadron_update_edge hadron_update_node hadron_update_node_data hadron_update_nodes
  hadron_update_object hadron_update_review hadron_update_scope hadron_update_task hadron_validate hadron_web_poll_cancel
  hadron_web_poll_list hadron_whoami hadron_withdraw_question hadron_withdraw_signing_request hadron_request_signature
  hadron_get_signing_request hadron_create_grant
`.split(/\s+/).filter(Boolean);

/** Tools registered only in some deployments (feature-gated); classified, but absent from the default registry. */
const OPTIONAL_TOOLS = new Set(['hadron_create_grant', 'hadron_request_signature', 'hadron_get_signing_request', 'hadron_withdraw_signing_request']);
const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort();

describe('#5412 condition 5, part 1: every Query field and MCP tool is classified', () => {
  it('Query fields: the built schema is exactly ADMITTED_QUERY plus CLOSED_QUERY', () => {
    const fields = Object.keys(buildSchema(typeDefs.replace('#graphql', '')).getQueryType()!.getFields());
    expect(sorted(fields)).toEqual(sorted([...ADMITTED_QUERY, ...CLOSED_QUERY]));
    expect(ADMITTED_QUERY.filter((f) => CLOSED_QUERY.includes(f))).toEqual([]);
  });

  it('MCP tools: the registry is exactly ADMITTED_TOOLS plus CLOSED_TOOLS', () => {
    const server = createMcpServerInstance({ userId: 'u-guard' } as never, () => undefined, { kind: 'multi-app' });
    const tools = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
    expect(tools.length).toBeGreaterThan(50);
    const classified = [...ADMITTED_TOOLS, ...CLOSED_TOOLS].filter((t) => !OPTIONAL_TOOLS.has(t) || tools.includes(t));
    expect(sorted(tools)).toEqual(sorted(classified));
    expect(ADMITTED_TOOLS.filter((t) => CLOSED_TOOLS.includes(t))).toEqual([]);
  });
});

// ── 2. Callers of the branch helpers ─────────────────────────────────────────────────────────────────────────────────────

const HELPER_CALL = /\b(nodeBranchScopes|isBranchOnlyMemory|mcpNodeBranchScopes|mcpBranchPrefixesFor|grantReadReachDetailFor|reachDetail|appReadGrantReachDetail|branchNodeWhereArms|branchRestrictionWhere|branchAwareScopeWhere|branchSqlRows|branchSqlClause|branchAdmitsLoc)\s*\(/g;
/**
 * File → the calls it makes, PER HELPER (#5982 item 1: one total per file hid a door swapped for another helper, or a helper gaining
 * one door while another lost one). A change to any helper's count in any file fails here until someone classifies it.
 * Definitions are not excluded by syntax: the defining modules are listed with their own internal uses.
 */
const HELPER_CALLERS: Record<string, { calls: Record<string, number>; because: string }> = {
  'src/modules/platform/lib/grants/readGrant.ts': { calls: { appReadGrantReachDetail: 3, grantReadReachDetailFor: 2 }, because: 'defines the detail judge; grantReadReachFor (every per-memory gate) reads `.whole` only' },
  'src/modules/core/lib/auth/locPrefix.ts': { calls: { branchAdmitsLoc: 1 }, because: 'defines branchAdmitsLoc (#6153: moved down from readGrant.ts unchanged)' },
  'src/modules/core/lib/auth/branchRead.ts': { calls: { branchNodeWhereArms: 3, branchRestrictionWhere: 1, branchAwareScopeWhere: 1, branchSqlClause: 1, branchSqlRows: 1 }, because: 'defines the shared arm (JS, Prisma, SQL)' },
  'src/modules/core/lib/retrieval/postgres.ts': { calls: { branchSqlClause: 1 }, because: 'every retrieval leg carries NodeSqlFilter.branches (search, browse, totals, vector)' },
  'src/modules/core/api/graphql/schema/resolvers.helpers.ts': { calls: { nodeBranchScopes: 2, reachDetail: 1, isBranchOnlyMemory: 1 }, because: 'defines nodeBranchScopes / isBranchOnlyMemory (#6153 S5: the detail asked through the register, readGrantReach.reachDetail)' },
  'src/modules/core/needs.ts': { calls: { reachDetail: 1 }, because: 'declares the register member readGrantReach.reachDetail (#6153 S5)' },
  'src/modules/platform/lib/auth/memoryAccessRules.ts': { calls: { grantReadReachDetailFor: 1 }, because: 'fills readGrantReach.reachDetail with the detail judge (#6153 S5)' },
  'src/modules/core/api/graphql/schema/resolvers.query.node.ts': { calls: { nodeBranchScopes: 4, branchAdmitsLoc: 2, branchAwareScopeWhere: 1, branchRestrictionWhere: 1, branchSqlRows: 1 }, because: 'ADMITTED: node(ref) and findNodes; #6509: nodeBatch asks the map only to count a branch-only memory as a read claimant of an ambiguous address' },
  'src/modules/core/api/graphql/schema/resolvers.nodeRefAccess.ts': { calls: { nodeBranchScopes: 1, branchAdmitsLoc: 1 }, because: '#6509: COUNTS ONLY: whether a moved-node claimant is read through a branch grant containing it, so an ambiguous address refuses instead of concealing. Admits no node and returns no row' },
  'src/modules/core/api/graphql/schema/branchNodeFields.ts': { calls: { isBranchOnlyMemory: 1 }, because: 'NARROWS only: empties the derived Node fields of a branch-only node' },
  'src/modules/core/mcp/urnResolution.ts': { calls: { mcpBranchPrefixesFor: 1, branchAdmitsLoc: 1 }, because: '#6509: COUNTS ONLY: the MCP twin of resolvers.nodeRefAccess.ts (a branch grant containing a moved-node claimant counts as read for the ambiguity refusal). Admits no node and returns no row' },
  'src/modules/core/mcp/branchRead.ts': { calls: { mcpNodeBranchScopes: 1, reachDetail: 2, mcpBranchPrefixesFor: 1 }, because: 'defines the MCP branch map (#6153 S5: moved down from platform/mcp/branchRead.ts; the detail asked through the register)' },
  'src/composition/mcp/server.ts': { calls: { mcpNodeBranchScopes: 3, branchAdmitsLoc: 5, mcpBranchPrefixesFor: 4, branchNodeWhereArms: 2 }, because: 'ADMITTED: hadron_get_node (incl. #5891: a branch-only claimant of an ambiguous prefix counts as read), hadron_get_nodes, hadron_list_nodes, hadron_find_nodes' },
  'src/modules/core/mcp/readProjection.ts': { calls: { mcpBranchPrefixesFor: 1 }, because: 'ADMITTED: the branch-read admission of loadCurrentReadProjection, which those tools share, moved unchanged from server.ts by hadron-server#46' },
};
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? (f === 'generated' ? [] : walk(p)) : [p];
});
const withoutComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/** Every helper call in a file's code (comments removed), by helper name. */
function helperCallsByName(src: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of withoutComments(src).matchAll(HELPER_CALL)) out[m[1]!] = (out[m[1]!] ?? 0) + 1;
  return out;
}
const describeCalls = (byName: Record<string, number>): string =>
  Object.entries(byName).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, n]) => `${k} x${n}`).join(', ') || 'none';

describe('#5412 condition 5, part 2: only the admitted surfaces call the branch helpers', () => {
  // #5500 item 5: the intent is unchanged (a new caller of the helpers fails here until it is classified), but a failing
  // count now NAMES its caller: the file, how many calls were expected and found, and which helpers they are, so the next person
  // sees which file to classify instead of diffing an object of counts.
  it('callers by file and count; a mismatch names the file and its helper calls', () => {
    const found: Record<string, Record<string, number>> = {};
    for (const p of walk('src')) {
      if (!p.endsWith('.ts') || p.endsWith('.test.ts') || /^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//.test(p)) continue;
      const byName = helperCallsByName(readFileSync(p, 'utf8'));
      if (Object.keys(byName).length) found[p] = byName;
    }
    const problems: string[] = [];
    for (const file of sorted([...Object.keys(found), ...Object.keys(HELPER_CALLERS)])) {
      const expected = HELPER_CALLERS[file];
      const actual = found[file];
      if (!expected) {
        problems.push(`${file}: NEW caller of the branch helpers (${describeCalls(actual!)}); classify it in HELPER_CALLERS with the reason it may call them`);
      } else if (!actual) {
        problems.push(`${file}: listed with ${describeCalls(expected.calls)} (${expected.because}) but now makes none; remove or update its HELPER_CALLERS entry`);
      } else if (describeCalls(actual) !== describeCalls(expected.calls)) {
        problems.push(`${file}: expected ${describeCalls(expected.calls)}, found ${describeCalls(actual)}; ${expected.because}`);
      }
    }
    expect(problems, `branch-helper callers changed:\n${problems.join('\n')}`).toEqual([]);
  });

  it('a door swapped for another helper keeps the file total but changes the per-helper figure, so it is reported (#5982 item 1)', () => {
    const was = describeCalls({ nodeBranchScopes: 2, branchAdmitsLoc: 1 });
    expect(describeCalls(helperCallsByName('nodeBranchScopes(a); nodeBranchScopes(b); isBranchOnlyMemory(c);'))).not.toBe(was);
    expect(describeCalls(helperCallsByName('nodeBranchScopes(a); nodeBranchScopes(b); branchAdmitsLoc(c);'))).toBe(was);
  });

  it('the report names the file: a synthetic extra call is attributed to its file and helper', () => {
    expect(describeCalls(helperCallsByName('nodeBranchScopes(ctx); await isBranchOnlyMemory(ctx, id); nodeBranchScopes(ctx);'))).toBe('isBranchOnlyMemory x1, nodeBranchScopes x2');
    expect(describeCalls(helperCallsByName('// nodeBranchScopes(ctx)\n/* branchSqlClause(x) */ const a = 1;'))).toBe('none');
  });
});

// ── 3. Runtime probes ────────────────────────────────────────────────────────────────────────────────────────────────────

const server = new ApolloServer<Context>({ typeDefs, resolvers });
let alice: string;
let app: { id: string; urn: string };
let keyId: string;

const keyAuth = (): AuthContext => ({ appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext);
async function gql(query: string, variables: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, ...keyAuth() } as unknown as Context });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as { data?: Record<string, any> | null; errors?: unknown[] };
}
const call = (tool: string, args: Record<string, unknown>) => createTestableMcpServer(keyAuth()).callToolText(tool, args);

async function grantMemory(values: (memoryId: string) => Record<string, unknown>) {
  const own = await db.organization.create({ data: { id: generateId(), name: `alice-${generateId().slice(-8)}`, urn: `alice-${generateId().slice(-8)}` } });
  await db.orgMember.create({ data: { organizationId: own.id, userId: alice, role: 'OWNER' } });
  const m = await db.memory.create({
    data: { id: generateId(), name: `m-${generateId().slice(-6)}`, urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
  });
  const mk = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: `n-${loc}`, content: `zebrafish ${loc}`, properties: { appliesWhen: { changedPathGlobs: ['**/*.dart'] } } } as never });
  const inside = await mk('docs:api');
  const child = await mk('docs:api:v1');
  const outside = await mk('other');
  const edge = await db.edge.create({ data: { id: generateId(), memoryId: m.id, sourceId: inside.id, targetId: outside.id, name: 'relates_to', loc: 'e1' } as never });
  await insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
    user_id: null, grantee_app_id: app.id, issuer_user_id: alice, action: 'memory.read', action_values: values(m.id),
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
  } as never);
  return { m, inside, child, outside, edge, nodeUrn: emitNodeUrnV2(m.urn, inside.loc), memUrn: `hrn:mem:${m.urn}` };
}
type W = Awaited<ReturnType<typeof grantMemory>>;

/** What a door gives away about the memory: its id or URN, any of its node or edge ids, or its content marker. */
const revealsAny = (text: string, w: W) => [w.m.id, w.m.urn, w.inside.id, w.child.id, w.outside.id, w.edge.id, 'zebrafish'].some((s) => text.includes(s));
const answered = (text: string) => !text.includes('"errors"');

/**
 * A closed door. `echoes`: what it repeats from its own arguments (masked before the leak check). `reveals`: what giving the memory
 * away looks like on this door (default {@link revealsAny}); it must be false for the branch-only caller and, as the control that
 * proves the probe reaches a real door, true for a whole-memory grantee, unless `noControl` says why that door gives a pure App
 * key nothing on any memory.
 */
type Probe = {
  name: string;
  run: (w: W) => Promise<unknown>;
  echoes?: (w: W) => string[];
  reveals?: (text: string, w: W) => boolean;
  noControl?: string;
};
const GQL_PROBES: Probe[] = [
  { name: 'memory(ref): the memory record', run: (w) => gql('query($m: ID!) { memory(ref: $m) { id name } }', { m: w.m.id }), reveals: (t) => !t.includes('"memory":null') },
  { name: 'memories: the memory list', run: () => gql('query { memories(limit: 200) { total items { id } } }', {}) },
  { name: 'edges(memoryRef)', run: (w) => gql('query($m: ID) { edges(filter: { memoryRef: $m }) { total items { id } } }', { m: w.m.id }), echoes: (w) => [w.m.id] },
  { name: 'edge(ref)', run: (w) => gql('query($e: ID!) { edge(ref: $e) { id } }', { e: w.edge.id }), echoes: (w) => [w.edge.id], reveals: (t) => !t.includes('"edge":null') },
  { name: 'nodeRevisions (a node inside the branch)', run: (w) => gql('query($n: ID!) { nodeRevisions(nodeRef: $n) { revNo } }', { n: w.inside.id }), echoes: (w) => [w.inside.id], reveals: answered, noControl: 'a pure App key reads no revisions (FORBIDDEN on any memory)' },
  { name: 'commentThreads (a node inside the branch)', run: (w) => gql('query($n: ID!) { commentThreads(targetRef: $n) { total } }', { n: w.inside.id }), echoes: (w) => [w.inside.id], reveals: answered },
  { name: 'nodeExport (a node inside the branch)', run: (w) => gql('query($n: ID!) { nodeExport(ref: $n) { filename } }', { n: w.inside.id }), echoes: (w) => [w.inside.id], reveals: answered },
  { name: 'memoryAssets', run: (w) => gql('query($m: ID!) { memoryAssets(memoryRef: $m) { total } }', { m: w.m.id }), echoes: (w) => [w.m.id], reveals: answered, noControl: 'asset reads need a signed-in user (UNAUTHENTICATED for any key)' },
  { name: 'memoryNodes (graph view)', run: (w) => gql('query($m: ID!) { memoryNodes(memoryRef: $m) { total nodes { id } } }', { m: w.m.id }), echoes: (w) => [w.m.id] },
  { name: 'memoryEdges (graph view)', run: (w) => gql('query($m: ID!) { memoryEdges(memoryRef: $m) { total edges { id } } }', { m: w.m.id }), echoes: (w) => [w.m.id] },
  { name: 'memoryLocSegments', run: (w) => gql('query($m: ID!) { memoryLocSegments(memoryRefs: [$m], parentLoc: "") { items { segment } } }', { m: w.m.id }), echoes: (w) => [w.m.id], reveals: (t) => t.includes('"segment"') },
  { name: 'nodeBatch (a node inside the branch)', run: (w) => gql('query($n: ID!) { nodeBatch(refs: [$n]) { nodes { id } unavailable } }', { n: w.inside.id }), echoes: (w) => [w.inside.id], reveals: (t) => !t.includes('"nodes":[]') },
  { name: 'resolveUrn (a node inside the branch)', run: (w) => gql('query($u: String!) { resolveUrn(urn: $u) { id memoryId } }', { u: w.nodeUrn }) },
  { name: 'matchPaths (#589)', run: (w) => gql('query($m: ID!) { matchPaths(memoryRef: $m, paths: ["a.dart"]) { matches { loc urn name } } }', { m: w.m.id }), echoes: (w) => [w.m.id], reveals: answered },
  { name: 'globalSearch', run: () => gql('query { globalSearch(query: "zebrafish") { total } }', {}), echoes: () => ['"zebrafish"'], reveals: (t) => !t.includes('"total":0'), noControl: 'global search returns no node of a grant-read memory to a pure App key' },
];
const MCP_PROBES: Probe[] = [
  { name: 'hadron_list_memories', run: () => call('hadron_list_memories', {}), noControl: 'an App key lists its own and linked memories only, never a grant-read one' },
  { name: 'hadron_match_paths (#589)', run: (w) => call('hadron_match_paths', { memoryUrn: w.memUrn, paths: ['a.dart'] }), echoes: (w) => [w.memUrn], reveals: (t) => t.includes('Found ') },
  { name: 'hadron_search (exact id, global scope)', run: (w) => call('hadron_search', { query: w.inside.id, scope: 'global' }), echoes: (w) => [w.inside.id], noControl: 'cross-entity search returns no node of a grant-read memory to a pure App key' },
  { name: 'hadron_list_comments (a node inside the branch)', run: (w) => call('hadron_list_comments', { targetRef: w.nodeUrn }), echoes: (w) => [w.nodeUrn], noControl: 'MCP comment reads refuse a pure App key on a grant-read memory (target not found)' },
  { name: 'hadron_get_next_node (a parent inside the branch)', run: (w) => call('hadron_get_next_node', { parent: w.nodeUrn }), echoes: (w) => [w.nodeUrn] },
  { name: 'hadron_list_recovery_nodes', run: (w) => call('hadron_list_recovery_nodes', { memoryRef: w.memUrn }), echoes: (w) => [w.memUrn], noControl: 'recovery needs read AND write on the memory; a read grant gives no write' },
];

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const org = (await createDbOrgAndGraph(db, { orgName: 'brg5412', graphName: 'base' })).org;
  alice = (await db.user.create({ data: { id: generateId(), handle: `alice-${generateId().slice(-6)}` } as never })).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
  keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
  await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, alice);
});

const textOf = (r: unknown, w: W, p: Probe) => {
  let text = typeof r === 'string' ? r : JSON.stringify(r);
  for (const e of p.echoes?.(w) ?? []) text = text.split(e).join('<asked>');
  return text;
};

describe('#5412 condition 5, part 3: the named closed doors give a branch-only caller nothing of the memory', () => {
  for (const p of [...GQL_PROBES, ...MCP_PROBES]) {
    it(p.name, async () => {
      const reveals = p.reveals ?? revealsAny;
      const branch = await grantMemory((id) => ({ memory: id, branch: 'docs' }));
      const b = textOf(await p.run(branch), branch, p);
      expect(reveals(b, branch), b.slice(0, 600)).toBe(false);
      expect(revealsAny(b, branch), b.slice(0, 600)).toBe(false);
      // The control: the same door gives a whole-memory grantee the data, so the probe reaches a real door.
      if (p.noControl) return;
      const whole = await grantMemory((id) => ({ memory: id }));
      const w = textOf(await p.run(whole), whole, p);
      expect(reveals(w, whole), w.slice(0, 600)).toBe(true);
    });
  }
});
