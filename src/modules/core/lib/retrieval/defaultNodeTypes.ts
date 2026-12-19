import { asksForInstructions } from '../instructionRoles.js';
import { effectiveContentScope, type ContentScope } from '../comments/scope.js';

/**
 * #5452 (cor:api:090:02, Holger 2026-11-28: "By default, the search should only include `info`") — the node types an
 * UNQUALIFIED search (no `nodeType`, no `nodeTypes`, no `allNodeTypes`) includes. Every other type (`record`, `task`,
 * `parent`, `system`, `chat-message` and any free-form one) is reached by naming it.
 */
const DEFAULT_INCLUDED_NODE_TYPES: readonly string[] = Object.freeze(['info']);

/**
 * #5485 — a filter that asks for instructions (`isRunnable: true`, or a `role` in an instruction family) is an explicit
 * ask for that content class, whatever its type: it keeps every type but `chat-message`, exactly as before #5452. A
 * runnable `info` node, a `system` task and an old `task`-typed node all stay reachable by it.
 */
const INSTRUCTION_ASK_EXCLUDED_NODE_TYPES: readonly string[] = Object.freeze(['chat-message']);

/** The node-type clause of an unqualified read: the types it includes, or the types it leaves out. Prisma's `nodeType` shape. */
export type DefaultNodeTypeClause = { in: string[] } | { notIn: string[] };

/**
 * The node-type default of a filter with NO explicit `nodeType` / `nodeTypes` and no `allNodeTypes` (#5452, #5485).
 *
 * It decides the node-type default ONLY: the memory-class SYSTEM default, access, soft-deleted rows, comments and
 * inheritance are other clauses and never read this. `allNodeTypes` (#5637) is judged by the caller before this and lifts
 * the whole default.
 *
 * The ONE function both findNodes default sites call: the SQL filter clause (`retrieval/postgres.ts`: the lexical, regex,
 * browse and vector statements) and the Prisma `structuredWhere` (the hydration and list paths), so the two cannot
 * disagree on what an unqualified read returns. No other code keeps a list of default types.
 */
export function defaultNodeTypeClause(
  filter?: { isRunnable?: unknown; role?: unknown; contentScope?: ContentScope | null; nodeType?: string | null } | null,
): DefaultNodeTypeClause {
  if (asksForInstructions(filter)) return { notIn: [...INSTRUCTION_ASK_EXCLUDED_NODE_TYPES] };
  // cor:dmo:110:08: a Comments or All content scope asks for comments, which are their own node type; the scope predicate
  // (`contentScopeSql`) keeps CONTENT and COMMENTS exact, so the default only has to let the comments through.
  const scope = effectiveContentScope(filter);
  return { in: scope === 'CONTENT' ? [...DEFAULT_INCLUDED_NODE_TYPES] : [...DEFAULT_INCLUDED_NODE_TYPES, 'comment'] };
}
