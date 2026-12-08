/**
 * #1892 — an Agent's task list and process list on the MCP surface
 * (cor:dmo:050:15, :16): `hadron_agent_tasks` and `hadron_agent_processes`.
 *
 * Both are thin renders of the same lists GraphQL's `agentTaskList` /
 * `agentProcessList` serve (src/lib/agentDefinitionLists.ts): the gate, the
 * chain walk, the dedupe and the triggers are computed once, so the two
 * surfaces return the same list (050:15 S3, 050:16 S4). Nothing here
 * re-checks or re-derives any of them.
 *
 * #1936 — and the two writes: `hadron_agent_set_base` and
 * `hadron_agent_set_index_refs`, which call GraphQL's `setAgentBase` /
 * `setAgentIndexRefs` as they are. The gate (whoever manages the child), the
 * refusals and their order, the concealment and the in-transaction
 * re-authorization all stay the resolver's; a refusal comes back with the
 * code and message GraphQL's formatter gives it. Nothing is validated here beyond the
 * arguments' shape.
 */
import { z } from 'zod';
import { toolErrorResult } from '../../../composition/mcp/toolError.js';
import { GraphQLError } from 'graphql';
import type { HadronMcpServer as McpServer } from '../../../composition/mcp/hadronMcpServer.js';
import { mcpDelegatedPrincipal } from '../../auth/mcp/requestSession.js';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { formatGraphQLError } from '../../../composition/api/graphql/formatError.js';
import { canReadMemory, EXPLICIT_REF } from '../../core/mcp/access-control.js';
import { resolveAgentRef } from '../lib/entityRef/agentRef.js';
import { assertAgentTaskSearch, listAgentProcesses, listAgentTasks, type ListedNode } from '../lib/agentDefinitionLists.js';
import { MAX_QUERY_CHARS } from '../../core/lib/retrieval/tsquery.js';
import { MAX_ATOM_LEN } from '../../../shared/lib/urn.js';
import { emitEntityUrnV2, safeNodeUrnV2 } from '../../../shared/lib/urnEmit.js';
import { currentActor } from '../../../shared/lib/requestActor.js';

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function errorResult(e: unknown) {
  return toolErrorResult(e, () => (e instanceof Error ? e.message : String(e)), 'agent_definition');
}

/**
 * #1936 — a write's refusal as `[<code>] <message>`, exactly as GraphQL sends
 * it: the error goes through `formatGraphQLError`, the server's own formatter,
 * so every code it assigns (a not-found's, URN_NOT_QUALIFIED, the ambiguous
 * legacy alias, and any it gains later) is classified once, there, and the
 * code is written as it is on the wire (Andi's P2 on #1943). An error the
 * formatter leaves untyped, or types INTERNAL_SERVER_ERROR, is a server fault:
 * rethrown to the shared tool error boundary, which redacts a database one.
 */
function refusalResult(e: unknown) {
  const wire = formatGraphQLError(
    { message: e instanceof Error ? e.message : String(e), extensions: e instanceof GraphQLError ? e.extensions : {} },
    e,
  );
  const code = wire.extensions?.code;
  if (typeof code !== 'string' || code === 'INTERNAL_SERVER_ERROR') throw e;
  return { isError: true as const, content: [{ type: 'text' as const, text: `[${code}] ${wire.message}` }] };
}

/** #5284: one served task of an agentInstructions answer, as the resolver returns it. */
type InstructionsEntry = { node: ListedNode; score?: number | null };
type InstructionsAnswer = {
  state: 'MATCHED' | 'NO_MATCH';
  route: 'REGISTER' | 'SEARCH' | null;
  register: { code: string; state: string } | null;
  candidates: InstructionsEntry[];
  instructions: string | null;
  nearest: InstructionsEntry[];
  fallback: InstructionsEntry | null;
};

type AgentRow = { id: string; urn: string; extendsAgentId: string | null; tasksIndexRef: string | null; processesIndexRef: string | null };
type Resolver<A> = (parent: unknown, args: A, ctx: Context) => Promise<AgentRow>;
type ServedRead = { decision: { pointerLevel: string; compiledNodeId: string; servedRevSeq: number }; text: string };
const Q = resolvers.Query as unknown as {
  agentTaskLint: (parent: unknown, args: { ref: string }, ctx: Context) => Promise<{ taskCount: number; errorCount: number; findings: Array<{ severity: string; rule: string; taskUrns: string[]; quote: string | null; message: string }> }>;
  agentInstructions: (parent: unknown, args: { agentRef: string | null; appRef: string | null; phrase: string | null; eventCode: string | null }, ctx: Context) => Promise<InstructionsAnswer>;
  agentServedBootPrompt: (parent: unknown, args: { agentRef: string; appRef?: string | null; llmModel?: string | null }, ctx: Context) => Promise<ServedRead>;
};
const M = resolvers.Mutation as unknown as {
  setAgentBase: Resolver<{ ref: string; baseRef: string | null }>;
  setAgentIndexRefs: Resolver<{ ref: string; tasksIndexRef?: string | null; processesIndexRef?: string | null }>;
};

/** The GraphQL Context for the connection's principal, as the other delegating tools build it. */
function contextOf(db: PrismaClient, auth: AuthContext): Context {
  return {
    db,
    transport: 'mcp',
    clientId: auth.clientId ?? undefined,
    userId: auth.userId ?? undefined,
    apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId,
    appId: auth.appId ?? undefined,
    appKeyId: auth.appKeyId ?? undefined,
    sessionId: auth.sessionId ?? undefined,
    roles: auth.roles as Context['roles'],
    organizationId: auth.organizationId ?? undefined,
    impersonation: auth.impersonation,
    ...mcpDelegatedPrincipal(auth),
  };
}

/** Each listed node's URN, from its memory's URN: one memory query per list. */
async function nodeUrns(db: PrismaClient, nodes: ListedNode[]): Promise<Map<string, string>> {
  const memories = await db.memory.findMany({
    where: { id: { in: [...new Set(nodes.map((n) => n.memoryId))] } },
    select: { id: true, urn: true },
  });
  const memUrn = new Map(memories.map((m) => [m.id, m.urn]));
  return new Map(nodes.map((n) => [n.id, safeNodeUrnV2(memUrn.get(n.memoryId)!, n.loc)]));
}

/**
 * One entry's lines: name and URN, then whatever of trigger, kind and base it
 * has. An inherited entry also says where to read it: at its loc in the
 * Agent's own system memory, which reads through to the base (#1891). Its
 * base URN may be closed to a reader of the child only (ruling (B), #10968;
 * Anne's P3 on #1896).
 */
function entryLines(node: ListedNode, urn: string, extra: string[], childMemoryUrn: string | null): string[] {
  const lines = [`- ${node.name} — ${urn}`, ...extra.map((l) => `  ${l}`)];
  if (node.inheritedFrom) {
    lines.push(`  Inherited from: ${emitEntityUrnV2('agent', node.inheritedFrom.agentUrn)}`);
    if (childMemoryUrn) lines.push(`  Read through: ${safeNodeUrnV2(childMemoryUrn, node.loc)}`);
  }
  return lines;
}

/** The bare URN of the Agent's system memory, for the Read through line. */
async function systemMemoryUrn(db: PrismaClient, agentId: string): Promise<string | null> {
  const agent = await db.agent.findUnique({ where: { id: agentId }, select: { systemMemoryId: true } });
  if (!agent?.systemMemoryId) return null;
  return (await db.memory.findUnique({ where: { id: agent.systemMemoryId }, select: { urn: true } }))?.urn ?? null;
}

export function registerAgentDefinitionTools(server: McpServer, deps: { db: PrismaClient; auth: AuthContext }): void {
  const { db, auth } = deps;

  server.tool(
    'hadron_agent_tasks',
    "List an Agent's tasks (cor:dmo:050:15): every runnable node in its effective system memory, across its base chain, and every task the tasks index (Agent.tasksIndexRef) of an Agent in the chain lists, each once. A task an index lists carries that edge's name as its Trigger; a task no index lists has none. A base's task keeps its own URN and says which Agent it is inherited from. Readable by whoever may read the Agent's system memory. Returns the same list as GraphQL agentTaskList. To act on a task, follow the Trigger that matches your situation and read the task by its URN; for an inherited one, read it at its 'Read through' address (the same loc in this Agent's own system memory), since you may be able to read the Agent and not its base.",
    SHAPE_HADRON_AGENT_TASKS,
    async ({ agentRef: ref, phrase, limit }) => {
      try {
        // #5360 B7: the argument check runs BEFORE the ref is resolved (and the gate read), so bad input is
        // refused as [bad_user_input] even for an unknown Agent; listAgentTasks re-asserts it for its own callers.
        assertAgentTaskSearch({ phrase, limit });
        const { id } = await resolveAgentRef(db, ref);
        const entries = await listAgentTasks(db, auth, id, ref, { phrase, limit });
        if (entries.length === 0) return textResult(`No tasks for Agent ${ref}.`);
        const urns = await nodeUrns(db, entries.map((e) => e.node));
        const child = await systemMemoryUrn(db, id);
        const lines = [`${entries.length} task(s) for Agent ${ref}:`];
        for (const e of entries) {
          lines.push(...entryLines(e.node, urns.get(e.node.id)!, [...(e.trigger ? [`Trigger: ${e.trigger}`] : []), ...(e.matchedBy ? [`Abstract: ${e.node.abstract}`, `Matched by: ${e.matchedBy}`, ...(e.score != null ? [`Score: ${e.score.toFixed(2)}`] : [])] : [])], child));
        }
        return textResult(lines.join('\n'));
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  server.tool(
    'hadron_agent_task_lint',
    "Lint an Agent's role tasks as a set (#5170): the same tasks hadron_agent_tasks returns, read through the same gate. Reports, never fixes: same or similar triggers, near-duplicate tasks (abstract overlap), dead links in task bodies (a link into an unreadable memory looks exactly like a link to a missing node), orphans with no tasks-index edge, index edges to non-runnable nodes, enabled skill-export name collisions, stale abstracts and the template's structure. No model is called; two runs over one state give the same answer. Each finding has a severity (error, warning, info), a stable rule id, the task URN(s), the quoted text and one line saying what to do. Refusals: AGENT_NOT_FOUND (alike for unknown and unreadable), ROLE_TASK_LINT_TOO_LARGE (more than 1500 tasks; judged before any task is read). Returns the same answer as GraphQL agentTaskLint.",
    SHAPE_HADRON_AGENT_TASK_LINT,
    async ({ agentRef: ref }) => {
      try {
        const report = await Q.agentTaskLint({}, { ref }, contextOf(db, auth));
        if (report.findings.length === 0) return textResult(`${report.taskCount} task(s) for Agent ${ref}: no findings.`);
        const lines = [`${report.taskCount} task(s) for Agent ${ref}: ${report.findings.length} finding(s), ${report.errorCount} error(s).`];
        for (const f of report.findings) {
          lines.push(`- [${String(f.severity).toLowerCase()}] ${f.rule} — ${f.taskUrns.join(', ')}`, ...(f.quote ? [`  Quote: ${f.quote}`] : []), `  ${f.message}`);
        }
        return textResult(lines.join('\n'));
      } catch (e) {
        return refusalResult(e);
      }
    },
  );

  server.tool(
    'hadron_get_instructions',
    "Get the role task to follow (Proposed cor:dmo:050:24): give a phrase describing your situation, an eventCode, or both, and get the best-fit task with its full body, or a clear 'No task matches this phrase.'. With an eventCode (it needs appRef), the App's event code register answers first. Otherwise the phrase is matched against the abstracts of the Agent's tasks (hadron_agent_tasks), and only tasks scoring at or above the no-match floor (0.45 by default) count: the best is returned with its body, runners-up by name only. With no match you get no body; the nearest tasks are named for diagnosis only, and in an App the task the register maps instructions.no-match to is named as the fallback. A register entry that maps but whose task is not in the Agent's list (a stale mapping) never matches by REGISTER: with no phrase the answer is NO_MATCH with the register still MAPPED, and with a phrase the search arm decides as usual — the mapping is still reported, the task never invented. agentRef may be omitted to use your own Agent (a bound worker's); a caller with no Agent of its own must name one. Without appRef the Agent is read as hadron_agent_tasks reads it; with appRef you must take part in the App and the Agent must be installed or cast there. Refusals: BAD_USER_INPUT, APP_NOT_FOUND, AGENT_NOT_FOUND (alike for unknown and unreadable). Nothing is recorded. The same answer as GraphQL agentInstructions.",
    SHAPE_HADRON_GET_INSTRUCTIONS,
    async ({ agentRef: ref, appRef, phrase, eventCode }) => {
      try {
        const answer = await Q.agentInstructions({}, { agentRef: ref ?? null, appRef: appRef ?? null, phrase: phrase ?? null, eventCode: eventCode ?? null }, contextOf(db, auth));
        const all = [...answer.candidates, ...answer.nearest, ...(answer.fallback ? [answer.fallback] : [])];
        const urns = await nodeUrns(db, all.map((e) => e.node));
        // The asking Agent, for the Read through line: resolved after the resolver answered, so its refusals keep
        // their order. #5360 B4: the implicit branch (no agentRef) takes the actor's own Agent from the validated
        // session binding, never anything the client asserts; a null answer (nothing served, or no actor Agent)
        // means no Read through line. The annotation documents the shape; the guarantee itself is the end-to-end
        // pin in server.agentInstructionsImplicit5360.test.ts.
        const agentId: string | null = !all.length ? null : ref ? (await resolveAgentRef(db, ref)).id : currentActor().agentId;
        const child = agentId ? await systemMemoryUrn(db, agentId) : null;
        const render = (e: InstructionsEntry, extra: string[]) => entryLines(e.node, urns.get(e.node.id)!, extra, child);
        const lines: string[] = [];
        if (answer.state === 'MATCHED') {
          const [best, ...rest] = answer.candidates;
          lines.push('Follow this task:', ...render(best, answer.route === 'REGISTER' ? [`Event code: ${answer.register?.code ?? ''}`] : [`Score: ${best.score?.toFixed(2) ?? 'none'}`]), '', answer.instructions ?? '');
          if (rest.length) {
            lines.push('', 'Other candidates:');
            for (const e of rest) lines.push(...render(e, e.score != null ? [`Score: ${e.score.toFixed(2)}`] : []));
          }
        } else {
          lines.push('No task matches this phrase.');
          if (answer.register) lines.push(`Register: ${answer.register.code} is ${answer.register.state}`);
          if (answer.fallback) lines.push('', 'Fallback (the register maps instructions.no-match to it):', ...render(answer.fallback, []));
          if (answer.nearest.length) {
            lines.push('', 'Nearest, under the match floor (not instructions):');
            for (const e of answer.nearest) lines.push(...render(e, [`Score: ${e.score != null ? e.score.toFixed(2) : 'none (keyword only)'}`]));
          }
        }
        return textResult(lines.join('\n'));
      } catch (e) {
        return refusalResult(e);
      }
    },
  );

  server.tool(
    'hadron_agent_processes',
    "List an Agent's processes (cor:dmo:050:16): the ones it starts or owns, listed in its processes index (Agent.processesIndexRef) with each edge's Trigger, then the ones it's involved in, derived from stage edges (named 'stage …') to one of its tasks, which carry no trigger. Each is listed once, with its Kind. Same gate as hadron_agent_tasks; returns the same list as GraphQL agentProcessList. A base's process the Agent inherits says 'Inherited from' and gives a 'Read through' address in this Agent's own system memory.",
    SHAPE_HADRON_AGENT_PROCESSES,
    async ({ agentRef: ref }) => {
      try {
        const { id } = await resolveAgentRef(db, ref);
        const entries = await listAgentProcesses(db, auth, id, ref);
        if (entries.length === 0) return textResult(`No processes for Agent ${ref}.`);
        const urns = await nodeUrns(db, entries.map((e) => e.node));
        const child = await systemMemoryUrn(db, id);
        const lines = [`${entries.length} process(es) for Agent ${ref}:`];
        for (const e of entries) {
          const extra = [`Kind: ${e.kind === 'STARTS' ? 'starts or owns' : 'involved'}`];
          if (e.trigger) extra.push(`Trigger: ${e.trigger}`);
          lines.push(...entryLines(e.node, urns.get(e.node.id)!, extra, child));
        }
        return textResult(lines.join('\n'));
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  /** A pointer as the caller may see it: the node's URN when its memory is readable to them, else the bare id GraphQL returns. */
  const pointer = async (nodeId: string | null): Promise<string> => {
    if (!nodeId) return 'none';
    const node = await db.node.findUnique({ where: { id: nodeId }, select: { id: true, memoryId: true, loc: true, name: true } });
    if (!node || !(await canReadMemory(db, auth, node.memoryId, EXPLICIT_REF))) return nodeId;
    return (await nodeUrns(db, [node as ListedNode])).get(node.id)!;
  };

  server.tool(
    'hadron_agent_boot_prompt',
    "Read the compiled boot prompt an Agent would be served now, rendered, without binding a worker (cor:agt:040:05, :10): for an MCP-only agent reading its own prompt. Without appRef, the Agent's own prompt (for whoever may read the Agent's system memory); with appRef, what a chat in that App would be given (the install's prompt, then the Agent's), for a participant of that App where the Agent is installed and you may chat with it (an App key only for its own App). Platform variables are filled as a chat fills them: worker.name is the Agent's name, worker.role its persona role, reports-to, signature and trailer are empty, and session.llmModel is the llmModel you pass (empty if you omit it). No derived blocks are appended. A pure read: nothing is bound, no session is started or ended, nothing is recorded, and the answer is the current serve, not what your session was given. Refusals: AGENT_NOT_FOUND for an Agent that doesn't exist or that you can't see, and for an App you don't participate in, one the Agent isn't installed in, or whose licence lapsed; then the serve's own BOOT_PROMPT_NOT_SET, BOOT_PROMPT_TARGET_DELETED, BOOT_PROMPT_NOT_APPROVED or BOOT_PROMPT_NOT_SIGNED. The output is three header lines, a blank line, then the text exactly as GraphQL agentServedBootPrompt returns it.",
    SHAPE_HADRON_AGENT_BOOT_PROMPT,
    async ({ agentRef: ref, appRef, llmModel }) => {
      try {
        const read = await Q.agentServedBootPrompt({}, { agentRef: ref, appRef: appRef ?? null, llmModel: llmModel ?? null }, contextOf(db, auth));
        return textResult([
          `Served boot prompt for Agent ${ref}${appRef ? ` in App ${appRef}` : ''}: ${read.decision.pointerLevel} pointer, revision ${read.decision.servedRevSeq}.`,
          `Compiled node: ${await pointer(read.decision.compiledNodeId)}`,
          `Rendered as a chat or run would be given it: no worker, no derived blocks; session.llmModel = ${llmModel ?? ''}.`,
          '',
          read.text,
        ].join('\n'));
      } catch (e) {
        return refusalResult(e);
      }
    },
  );

  server.tool(
    'hadron_agent_set_base',
    "Set, change or clear an Agent's base (cor:dmo:050:14): the one Agent it extends and inherits from (Agent.extendsAgentId). Pass the base's ID or URN to set or change it, or null to clear it. Only whoever manages the Agent may change its base; managing the base is not enough. Refusals, in this order: for the Agent you're changing, AGENT_NOT_FOUND when it doesn't exist, is retired, or is one you can't read (an Agent you can't read is never confirmed to exist), and FORBIDDEN when you can read it but don't manage it; for the base, AGENT_NOT_FOUND when it doesn't exist, is retired, or is one you hold no licence to; then AGENT_ORG_GRANT_REQUIRED, AGENT_ORG_GRANT_INACTIVE or AGENT_SUBSCRIPTION_REQUIRED (extending another organisation's Agent needs the grant a cross-organisation include needs); then AGENT_BASE_CYCLE (an Agent can't extend itself or an Agent that extends it) and AGENT_BASE_CHAIN_TOO_LONG (at most 10 Agents in a chain, counting every Agent that already extends this one). The same mutation as GraphQL setAgentBase. Read what it now inherits with hadron_agent_tasks / hadron_agent_processes.",
    SHAPE_HADRON_AGENT_SET_BASE,
    async ({ agentRef: ref, baseRef }) => {
      try {
        const agent = await M.setAgentBase({}, { ref, baseRef }, contextOf(db, auth));
        const base = agent.extendsAgentId
          ? await db.agent.findUnique({ where: { id: agent.extendsAgentId }, select: { urn: true } })
          : null;
        return textResult([
          `Agent ${emitEntityUrnV2('agent', agent.urn)} (id: ${agent.id})`,
          `Base: ${base ? emitEntityUrnV2('agent', base.urn) : 'none'}`,
        ].join('\n'));
      } catch (e) {
        return refusalResult(e);
      }
    },
  );

  server.tool(
    'hadron_agent_set_index_refs',
    "Set or clear an Agent's tasks-index and processes-index pointers (cor:dmo:050:15, :16; Agent.tasksIndexRef and Agent.processesIndexRef). The index node's incoming edges, named for their trigger, are what hadron_agent_tasks and hadron_agent_processes list as Triggers. Each pointer has three states: omit it to leave it as it is, pass null to clear it, or pass a node's ID or URN to set it. Only whoever manages the Agent may change them. Refusals: AGENT_NOT_FOUND when the Agent doesn't exist, is retired, or is one you can't read, FORBIDDEN when you can read it but don't manage it, and NODE_NOT_FOUND for an index node that doesn't exist or that you can't read. The same mutation as GraphQL setAgentIndexRefs.",
    SHAPE_HADRON_AGENT_SET_INDEX_REFS,
    async ({ agentRef: ref, tasksIndexRef, processesIndexRef }) => {
      try {
        // Only what the caller passed: an omitted pointer stays omitted, so the
        // resolver leaves it as it is.
        const agent = await M.setAgentIndexRefs({}, {
          ref,
          ...(tasksIndexRef !== undefined ? { tasksIndexRef } : {}),
          ...(processesIndexRef !== undefined ? { processesIndexRef } : {}),
        }, contextOf(db, auth));
        return textResult([
          `Agent ${emitEntityUrnV2('agent', agent.urn)} (id: ${agent.id})`,
          `Tasks index: ${await pointer(agent.tasksIndexRef)}`,
          `Processes index: ${await pointer(agent.processesIndexRef)}`,
        ].join('\n'));
      } catch (e) {
        return refusalResult(e);
      }
    },
  );
}

const agentRef = z.string().min(1).describe('The Agent: its ID or fully-qualified URN (hrn:agent:<root>:<slug>).');

const indexRef = (which: 'tasks' | 'processes', spec: string) => z.string().min(1).nullable().optional().describe(
  `The ${which}-index node (${spec}): its ID or fully-qualified URN. Omit it to leave the pointer as it is; ` +
  'null clears it. The node must be live and readable to you, or the call is refused as NODE_NOT_FOUND.',
);

// ── #2260: parameter shapes, built ONCE per process ──────────────────────────
// A shape is pure data (no session state: moved here only because nothing in it resolves to a
// function- or block-scoped binding, so `tsc` rejects one that captures `auth` or any other
// per-session value). Every MCP session registers these same objects instead of rebuilding ~15 MB.

const SHAPE_HADRON_AGENT_TASK_LINT = { agentRef };
const SHAPE_HADRON_AGENT_TASKS = { agentRef, phrase: z.string().optional().describe('A phrase describing your situation, matched against the abstracts of the runnable effective-chain tasks; each result carries its Score. Omit it for the unchanged full list.'), limit: z.number().int().positive().optional().describe('How many ranked tasks to return: default 3, at most 10 (11 or more is refused). Ignored without a phrase.') };

const SHAPE_HADRON_GET_INSTRUCTIONS = {
  agentRef: z.string().min(1).optional().describe('The Agent: its ID or fully-qualified URN (hrn:agent:<root>:<slug>). Omit it to use your own Agent (a bound worker\'s).'),
  appRef: z.string().min(1).optional().describe('The App to ask in: its ID or fully-qualified URN (hrn:app:<root>:<slug>). Needed for an eventCode and for the instructions.no-match fallback; omit it if your Agent is in no team App.'),
  phrase: z.string().optional().describe(`Your situation in a few words, 1 to ${MAX_QUERY_CHARS} characters (the one bound every search surface shares); matched against task abstracts.`),
  eventCode: z.string().optional().describe(`An event code (cor:agt:110:01) for the App's event code register to answer first; trimmed, 1 to ${MAX_ATOM_LEN} characters (the register loc atom bound); needs appRef.`),
};

const SHAPE_HADRON_AGENT_PROCESSES = { agentRef };

const SHAPE_HADRON_AGENT_BOOT_PROMPT = {
  agentRef,
  appRef: z.string().min(1).optional().describe('The App to read the install for: its ID or fully-qualified URN (hrn:app:<root>:<slug>). Omit it to read the Agent\'s own prompt.'),
  llmModel: z.string().optional().describe('The model you are running on, as you report it; filled into session.llmModel. Rendering text only, never an identity claim. Omit it to leave the variable empty.'),
};

const SHAPE_HADRON_AGENT_SET_BASE = {
  agentRef: agentRef.describe('The Agent whose base to change (the child): its ID or fully-qualified URN (hrn:agent:<root>:<slug>).'),
  baseRef: z.string().min(1).nullable().describe('The base Agent: its ID or fully-qualified URN. null clears the base. Required, so leaving it out never clears one by accident.'),
};

const SHAPE_HADRON_AGENT_SET_INDEX_REFS = {
  agentRef,
  tasksIndexRef: indexRef('tasks', 'cor:dmo:050:15'),
  processesIndexRef: indexRef('processes', 'cor:dmo:050:16'),
};
