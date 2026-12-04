import { asksForInstructions } from '../../../platform/lib/instructionRoles.js';

/**
 * The node types an UNQUALIFIED search leaves out (cor:api:090:02).
 *
 * - `system`: the original default, orthogonal to the SYSTEM memory-class one.
 * - `chat-message` (#2836): a team chat root holds tens of thousands of these,
 *   and a search that did not ask for them should not have to page past them.
 *
 * Explicit wins: a filter naming a `nodeType` gets exactly that type, these
 * included. `record` is deliberately NOT here: run outputs are stored as
 * `record`, and hiding them would fail silently (so a chatbot chat root's
 * `record` messages stay searchable).
 *
 * The ONE list behind both findNodes default sites. Production code does not read it
 * directly: it asks `defaultExcludedNodeTypes`, below (#5485).
 */
export const UNQUALIFIED_SEARCH_EXCLUDED_NODE_TYPES: readonly string[] = Object.freeze(['system', 'chat-message']);

/** #5485 — the same list with `system` lifted, for a filter that asked for instructions. */
const EXCLUDED_FOR_INSTRUCTIONS: readonly string[] = Object.freeze(
  UNQUALIFIED_SEARCH_EXCLUDED_NODE_TYPES.filter((t) => t !== 'system'),
);

/**
 * #5485 (cor:api:090:02) — the node types a filter with NO explicit `nodeType` / `nodeTypes` and no `allNodeTypes` leaves out.
 *
 * A filter that asks for instructions (`asksForInstructions`: `isRunnable: true`, or a `role` in an instruction family) lifts
 * `system` and nothing else, exactly as naming a nodeType is an explicit ask: `chat-message` stays out on every answer. It decides
 * the node-type default ONLY: the memory-class SYSTEM default, access, soft-deleted rows, comments and inheritance are other clauses
 * and never read this. `allNodeTypes` (#5637) is judged by the caller before this, and lifts the whole default.
 *
 * The one function both findNodes default sites call: the SQL filter clause (`retrieval/postgres.ts`: the lexical, regex, browse and
 * vector statements) and the Prisma `structuredWhere` (the hydration and list paths), so the two cannot disagree on what an
 * unqualified read returns.
 */
export function defaultExcludedNodeTypes(filter?: { isRunnable?: unknown; role?: unknown } | null): readonly string[] {
  return asksForInstructions(filter) ? EXCLUDED_FOR_INSTRUCTIONS : UNQUALIFIED_SEARCH_EXCLUDED_NODE_TYPES;
}
