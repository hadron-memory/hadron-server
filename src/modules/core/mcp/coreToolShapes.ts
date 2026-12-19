import { z } from 'zod';
import { ORDINARY_NODE_TYPES_TEXT, PLATFORM_DEFINED_NODE_TYPES_TEXT } from './../lib/nodeTypes.js';
import { tagsInputSchema } from './tagsInput.js';
import { TASK_USED_REASON_MAX_LEN } from '../lib/taskUsed.js';
import { jsonObjectInput } from '../../../shared/lib/jsonObjectInput.js';

/**
 * #46 seam D — the MCP input shapes (`SHAPE_HADRON_*`) of the node, edge, object, memory, scope, recovery and validation tools, moved beside their tools out of
 * `src/composition/mcp/toolShapes.ts` with no change: every description and constraint is byte-identical, and the tool
 * golden (`__golden__/toolSurface2260.json`) pins it.
 */

/**
 * #1057 — the ONE statement of what an edge's `description` is for. `name` is
 * the label every agent read renders ("Related:" / "Referenced by:" on node
 * reads, per #721); `description` is carried for API consumers and is NOT
 * shown there. Undocumented, the field that is called "description" is where
 * an agent puts the text it wants seen, and it vanishes.
 */
export const EDGE_DESCRIPTION_DOC =
  'Longer gloss carried for API consumers (GraphQL, `hadron edge list --json`). NOT rendered on node reads: '
  + 'Related:/Referenced by: show the edge `name`, so put the label you want seen in `name`.';
const EDGE_TYPE_DOC = '#721 — the edge\'s type, a free string (trimmed, never empty); omit it for "relation". "next" is reserved for flow routing, which still routes on the name in this release.';

/** #1328 — the claim, as every MCP node writer takes it. */
export const AUTHORED_WITH_ARG = z.object({
  task: z.string().describe('The task this write followed: its node id or canonical URN, or the literal "none" with a reason.'),
  revision: z.number().int().positive().optional().describe('The current revision of that task. Required unless task is "none".'),
  reason: z.string().max(TASK_USED_REASON_MAX_LEN).optional().describe('Why (at most 500 characters). Required with task "none". Shown to readers of the node.'),
}).optional().describe('The role task this write followed; a worker session names one of its Agent\'s tasks, or "none" with a reason. Required where the node\'s role rule names an author task. The server checks and records it; it does not prove the task was followed.');

/**
 * #6360 — the claim a rename takes: `hadron_move_node` is outside the slice (it records and enforces no task, follow-up),
 * so it keeps the argument it always had, the compare-only claim of a role rule (#1328). `none` and `reason` are not
 * offered where nothing would record them.
 */
export const RENAME_AUTHORED_WITH_ARG = z.object({
  task: z.string().describe('The author task: its node id or canonical URN.'),
  revision: z.number().int().positive().describe('The current revision of that task.'),
}).optional().describe('The author task this write worked from, required on a move that changes the name (renameToLeaf) when the node\'s role rule names one. Where a rule governs, the server compares it when the move changes the name, and may mint the authored-by stamp of the node (#1328); a move that keeps the name, with or without renameToLeaf, compares nothing and carries the existing stamp. A move takes no #6360 updatedUsing claim and does not store this one there. It does not prove the task was followed.');

export const SHAPE_HADRON_SET_ACTIVE_MEMORY = {
  memoryUrn: z.string().describe('Memory URN, e.g. hrn:mem:hadronmemory.com:dev (bare hadronmemory.com:dev also accepted). Legacy hrn:memory: and :: forms still resolve.'),
};

// #2661 / #2260: immutable, principal-independent parameter schemas are shared.
export const SHAPE_HADRON_RECORD_CONTENT_VALIDATION = {
  nodeRef: z.string().min(1).describe('The node reported on: its id or fully-qualified node URN.'),
  nodeRevision: z.number().int().min(1).describe('The node revision the validation task ran on.'),
  validationTaskRef: z.string().min(1).describe("The validation task the node's role rule names now: its id or node URN."),
  validationTaskRevision: z.number().int().min(1).describe('The task revision that ran.'),
  outcome: z.enum(['PASS', 'FAIL', 'ERROR']).describe('PASS, FAIL, or ERROR when the task could not be run to a verdict.'),
  runId: z.string().min(1).max(200).optional().describe('Your own label for this run (1-200 characters); makes a retry idempotent. Never an identity.'),
  // #1332 (Xanthos FIT 6670593797, Xavier #81384): the recorder owns its session argument, so a
  // refused session is judged after the not-found and writer refusals (cor:dmo:160:01), not by
  // the #1701 gate before them.
  session: z.string().optional().describe('Your worker session id, to record the report as that worker. A session that is not one of your open sessions is refused [session_not_bound] after the read and write checks; nothing is written.'),
};

export const SHAPE_HADRON_CREATE_MEMORY = {
  name: z.string().min(1).describe('Memory name; its slug becomes the URN tail (e.g. "My Notes" -> my-notes). A name that yields no slug uses "untitled". When another memory holds that slug, live or deleted, the next free one is taken (my-notes-2, my-notes-3); a deleted holder is never taken over.'),
  memoryClass: z
    .enum(['knowledge', 'group', 'personal', 'private'])
    .optional()
    .describe("Memory class (default 'knowledge'). personal/private are owner-only; knowledge/group are organization-shared and need `org`."),
  org: z
    .string()
    .optional()
    .describe('Organization URN or id to create it in. Omit for a user-owned personal/private memory in your own namespace.'),
  shortDescription: z.string().optional().describe('One-line description.'),
  description: z.string().optional().describe('Longer description.'),
  tags: z.array(z.string()).optional().describe('Tags.'),
  visibility: z
    .enum(['PUBLIC', 'ORGANIZATION', 'GROUP'])
    .optional()
    .describe("Knowledge memories: PUBLIC or ORGANIZATION (default). A group memory is always GROUP. personal/private take none."),
};

export const SHAPE_HADRON_GET_RECOVERY_NODE = { nodeRef: z.string().describe('Stable node ID or qualified node URN.') };

export const SHAPE_HADRON_RESTORE_NODE = { nodeRef: z.string().describe('Stable node ID or qualified node URN.') };

export const SHAPE_HADRON_MATCH_PATHS = {
  memoryUrn: z.string().describe('Fully qualified URN of the memory to search.'),
  paths: z.array(z.string()).describe('1 to 1000 file paths relative to the repository root, "/"-separated, each at most 1024 characters.'),
  parentRel: z.string().optional().describe('Search only this node and its subtree: a loc, or the node\'s full URN.'),
};

export const SHAPE_HADRON_LIST_SCOPES = {
  app: z.string().optional().describe('App URN or id whose context to list. Defaults to the active App.'),
  ownerType: z.enum(['ORGANIZATION', 'AGENT', 'APP']).optional().describe('With ownerRef: list one owner\'s scopes instead of an App context.'),
  ownerRef: z.string().optional().describe('URN or id of the owner (with ownerType).'),
  name: z.string().optional().describe('Only scopes with exactly this name.'),
  limit: z.number().int().optional().describe('Page size (default 20, cap 200).'),
  offset: z.number().int().optional().describe('Page offset.'),
};

export const SHAPE_HADRON_CREATE_SCOPE = {
  name: z.string().describe('The scope name.'),
  memoryUrns: z.array(z.string()).min(1).describe('The ORDERED memory list — fully-qualified memory URNs (hrn:mem:<root>:<slug>) or ids.'),
  description: z.string().optional().describe('What this lens is for — shown wherever the scope is shown.'),
  organizationRef: z.string().optional().describe('Own it by this organization (URN or id).'),
  agentRef: z.string().optional().describe('Own it by this Agent (URN or id) — travels with the Agent\'s installs.'),
  appRef: z.string().optional().describe('Own it by this App (URN or id). Default when no owner is passed: the active App.'),
};

export const SHAPE_HADRON_UPDATE_SCOPE = {
  scope: z.string().describe('The scope id (from hadron_list_scopes).'),
  name: z.string().optional(),
  description: z.string().optional(),
  memoryUrns: z.array(z.string()).min(1).optional().describe('The NEW ordered list — replaces, never merges.'),
};

export const SHAPE_HADRON_DELETE_SCOPE = { scope: z.string().describe('The scope id.') };

export const SHAPE_HADRON_SCOPE_EXPLAIN = {
  scope: z.string().optional().describe('The scope id. Or pass name.'),
  name: z.string().optional().describe('A scope NAME, resolved in the App\'s context.'),
  app: z.string().optional().describe('The App context for a name (URN or id). Defaults to the active App.'),
  loc: z.string().optional().describe('An address: report which memory in the scope would win for it.'),
};

export const SHAPE_HADRON_SET_ACTIVE_SCOPE = {
  scope: z.string().optional().describe('A scope id, or a scope NAME resolved in the active App\'s context (App › Agent › organization). See hadron_list_scopes.'),
  clear: z.boolean().optional().describe('true = drop the selection; the ladder falls through to the active App / organization.'),
};

export const SHAPE_HADRON_CREATE_PARENT_NODE = {
  authoredWith: AUTHORED_WITH_ARG,
  urn: z.string().describe('Fully-qualified node URN for the new section, e.g. "hrn:node:acme.com:mmdata:services" or "hrn:node:acme.com:mmdata:services:db-helpers"'),
  name: z.string().optional().describe('Display name (defaults to the last loc atom)'),
  description: z.string().optional().describe('What this section contains'),
  tags: tagsInputSchema.optional(),
};

export const SHAPE_HADRON_FIND_NODES = {
  query: z.string().describe('For mode:keyword (default) / mode:hybrid — a full-text query: stemmed terms ranked by relevance, with boolean operators `(a OR b) AND c`, quoted phrases, and `-term` / `NOT`. For mode:vector / mode:hybrid — also embedded and matched semantically against the memory\'s vector index. For mode:regex — a POSIX regular expression of at most 200 characters, without backreferences (\\1-\\9 are refused), at most 10 searches a minute and one at a time per caller (RATE_LIMITED with retryAfterSeconds). Use "*" or "" to list all nodes (survey mode; rejected for mode:vector / mode:hybrid).'),
  mode: z.enum(['keyword', 'vector', 'hybrid', 'regex']).optional().describe('keyword (default): full-text search — stemmed, relevance-ranked, boolean operators, body + abstract indexed. vector: semantic search over the memory\'s vector index (requires vectorIndexEnabled). hybrid: keyword + vector fused by reciprocal-rank fusion (RRF, k=60). regex: POSIX regular-expression match over node text. On a non-indexed memory, mode:hybrid degrades to keyword-only and emits a [degraded:no_vector_index] note. Spec 033 + cor:api:090.'),
  parentRel: z.string().optional().describe('Scope search to this subtree'),
  memoryUrn: z.string().optional().describe('Scope search to a single memory (fully-qualified URN). Omit to search all memories you can read — see allMemories.'),
  memoryUrns: z.array(z.string()).min(1).optional().describe('Scope search to this SET of memories (each a fully-qualified memory URN, hrn:mem:<root>:<slug>) — a targeted multi-memory search. Must be non-empty (for "everything", use allMemories). Mutually exclusive with memoryUrn and allMemories.'),
  allMemories: z.boolean().optional().describe('Search across ALL memories you can read — the org-wide "does anyone know about X?" probe (stemmed + relevance-ranked in keyword mode). The explicit, self-documenting form of omitting a memory scope. Mutually exclusive with memoryUrn / memoryUrns.'),
  hasOpenThreads: z.boolean().optional().describe('#3494 — NodeFilter.hasOpenThreads: true selects nodes with live open root comments, false selects nodes with none, omitted leaves the filter off. Applies before ranking/paging in every mode, with existing access and content scope. Deleted stubs do not count. Inherited projections have zero summary. Timestamp is GraphQL-only; hit output is unchanged.'),
  isRunnable: z.boolean().optional().describe('Filter by runnable status (applies in every mode). true = only task nodes (Node.isRunnable=true) — the canonical "tasks I can run" predicate hadron_run_task gates on. false = only nodes explicitly marked non-runnable (most nodes leave it NULL, so false does NOT include them). Omit to ignore runnable status. true is also an explicit ask for instructions: tasks are type system in an Agent memory, and naming it lifts the system default (chat-message nodes and the memory-class default stay). Spec cor:api:060.'),
  role: z.string().optional().describe('Filter by Node.role family in every mode. Segment-boundary prefix semantics: "spec" matches "spec" and dotted descendants such as "spec.rule", but never "special" or "specification" (#1322). Node.role remains an open string; this is a query filter, not role validation. A role in an instruction family (task, process, prompt, chatbot, and their dotted descendants) is an explicit ask for instructions and lifts the system default, exactly as naming a nodeType does (chat-message nodes and the memory-class default stay).'),
  nodeType: z.string().optional().describe('#331 — exact-match node-type facet (free-form, e.g. "task" / "parent" / "info"): only nodes whose nodeType equals this. Applies in every mode; with query "*" it lists all nodes of one type. Orthogonal to objectType. Without it, system and chat-message nodes stay excluded (isRunnable: true or an instruction role lifts system; name "chat-message" to search chat messages; record nodes are never excluded); "comment" searches comments as the engine documents. Negation and multi-value are not supported here; use nodeTypes for a list of types.'),
  objectType: z.string().optional().describe('#725 — collection facet: only nodes whose objectType equals this (the domain-object discriminator, e.g. "competitor" / "insight"). Orthogonal to nodeType. Composes with query/mode + where.'),
  nodeTypes: z.array(z.string()).nullish().describe('#3113 — an explicit LIST of node types (GraphQL: NodeFilter.nodeTypes; null is the same as omitted), a union: only nodes whose nodeType is one of them. Applies in every mode. It narrows, ANDs the other filters and, being explicit, replaces the default that leaves out system and chat-message nodes; it never lifts the memory-class default, access, deleted rows or inheritance. Values are exact and case-sensitive; an unknown value matches nothing. Refused: an empty list, nodeType together with nodeTypes, more than 20 entries (counted before duplicates are dropped), and a list containing "comment" (search comments with nodeType or nodeKind). Vector and hybrid have no candidate cap (cor:api:090:04): the filters run inside the vector query, so an offset is a true page up to an offset+limit window of 20000 rows, past which the search reports stopped_early.'),
  nodeKind: z.enum(['CONTENT', 'COMMENTS', 'ALL']).optional().describe('#1608/#1678 — which KIND of node to search (GraphQL: NodeFilter.contentScope). CONTENT (default): content nodes only. COMMENTS: comment nodes only (feedback about other nodes), found exhaustively in every mode before ranking and limits. ALL: both. A comment hit is labelled COMMENT and is never content of, or verified fact about, its target. Not hadron_get_node\'s contentScope, which picks the parts of one node to return.'),
  childrenOf: z.string().optional().describe('#2832 — list only the DIRECT children of this loc (GraphQL: NodeFilter.childrenOf). A direct child is a node whose loc is exactly this loc plus one more segment (no further colon); "" means the top-level nodes. It reads loc strings only (not edges, not parentRel), so a loc whose parent has no node of its own is still listed. Applies in every mode, with the same access and default exclusions as the rest of the search, and pairs with memoryUrn (loc is per memory). With no query and no sort the order is the sibling order (positioned nodes first, then by loc). Unlike parentRel, which scopes the WHOLE subtree.'),
  locs: z.array(z.string()).nullish().describe('#5556 — an explicit LIST of locs (GraphQL: NodeFilter.locs; null is the same as omitted), a union of exact loc equality: only nodes whose loc is one of them (never a prefix or a child). Built to read the node data behind one hadron_list_nodes segment page and join on (memory, loc). Applies in every mode and ANDs every other filter, under the same access and defaults (soft-deleted, system, chat-message and comment nodes left out; naming nodeTypes steps outside that). A loc can match one node per memory in scope, so pair it with memoryUrn or page. Refused: an empty list, more than 200 entries (counted before duplicates are dropped), and an entry that is not a well-formed loc; a refusal never echoes a value.'),
  scope: z.string().optional().describe('Spec 049: search under a named scope — a scope id, a scope NAME (resolved in the active App\'s context), "app" (the active App\'s attached memories), or "global" (your active organization\'s view). Omitted with no memory selector: the ladder applies (active scope › active App › active organization), and the result says which. An explicit memoryUrn / memoryUrns / allMemories outranks the ambient scope but still intersects with one named here.'),
  brief: z.boolean().optional().describe('Return index info only: name, description, edges'),
  limit: z.number().int().optional().describe('Max primary results: integer clamped to 1–200 (default 10 for a query; 20 for survey mode "*"/""). Expansion neighbors are additional.'),
  offset: z.number().max(2147483647).optional().describe('#7217 (cor:api:120:04, cor:api:090:04) — skip this many primary results: the page to read. Truncated to an integer and floored at 0, as on GraphQL; at most 2147483647, the GraphQL Int bound (a larger offset is refused); a page past the end is an empty page, not an error. Send the offset a [has_more] or [has_more_unknown] note names to read the next page. Default 0.'),
  minScore: z.number().optional().describe('Absolute relevance floor: drop hits scoring below this. Scores are NOT comparable across modes — keyword ranks run roughly 0..a-few, vector cosine similarity is 0..1, hybrid is a small RRF fraction — so read the (score …) values in a first unfiltered call, then set a floor for the mode in use. Prefer this (or a narrower query) over reading a long tail of weak hits. Returns fewer hits, never weaker ones; does not apply to survey mode.'),
  expand: z.number().int().min(0).max(3).optional().describe('Append undirected graph neighbors (all edge types) within depth N AFTER the ranked hits, unscored. Default 0 (no expansion). Max 3. Useful for context-stuffing — the ranked nodes plus their immediate graph context in one tool call. Spec 033 FR-020.'),
  granularity: z.enum(['node', 'chunk']).optional().describe('node (default): one entry per matching node, ranked by best-chunk similarity for content-chunk indexes. chunk: return matching passages (span text + character offsets + chunk index + parent node URN), useful for RAG context-stuffing; an encrypted memory returns the locators with no text (none is stored for it), so read the node with its key and take the span. **chunk requires mode:vector** — hybrid + chunk is out of v1 (the design call for how RRF fuses with passage-level results was deferred). Spec 033 US2 FR-022.'),
  where: z.record(z.string(), z.unknown()).optional().describe('Structured predicate over a node\'s `properties`/`data` JSONB (#719) — filters, then the chosen mode ranks the survivors (composes with keyword/vector/hybrid/regex and survey/browse). A node is EITHER a branch (exactly one of `and`/`or`/`not`) OR a leaf: a `path` (array of JSON keys, e.g. ["sourceKind"]) plus exactly ONE operator — eq | ne | in | lt | lte | gt | gte | between | exists | contains. `field`: "properties" (default) | "data". `as`: "text" (default) | "number" | "datetime" | "boolean" — number/datetime route through DB guards so unparseable values drop the row (never an error); `contains` is jsonb @> containment. Bounded: depth ≤ 4, ≤ 32 leaves, path ≤ 8. Example: {"and":[{"path":["sourceKind"],"eq":"substack"},{"path":["extractedAt"],"as":"datetime","gte":"2026-07-04T00:00:00Z"}]}'),
};

export const SHAPE_HADRON_GET_NODE = {
  urn: z.string().describe('Fully-qualified node URN, e.g. "hrn:node:acme.com:mmdata:architecture" (legacy :: forms still accepted), or an event code URN "hrn:eventcode:<root>:<agent-slug>:<code>" — the register entry\'s second address'),
  contentScope: z
    .enum(['content', 'abstract', 'all'])
    .optional()
    .describe("Selects what the response includes. 'content' (default): meta block + body, with abstract substituted into the body slot when content is null/empty (Source: abstract-fallback line appears). 'abstract': meta block + abstract, no body. 'all': meta block + abstract + body."),
  raw: z
    .boolean()
    .optional()
    .describe('Return the stored text with include tags ({{> loc}}) as written instead of resolving them (cor:dmo:150:03). Default false: includes resolve with your own read access.'),
};

export const SHAPE_HADRON_GET_NODES = {
  refs: z
    .array(z.string())
    .optional()
    .describe('Explicit-set form: node references, each a primary key OR a fully-qualified node URN (hrn:node:<root>:<memory>:<loc>). Returned in input order. Mutually exclusive with memoryUrn/locPrefix.'),
  memoryUrn: z
    .string()
    .optional()
    .describe('Prefix form: fully-qualified memory URN to read from. Use together with locPrefix.'),
  locPrefix: z
    .string()
    .optional()
    .describe('Prefix form: return every readable node whose loc starts with this prefix (loc order). Use together with memoryUrn.'),
  contentScope: z
    .enum(['content', 'abstract', 'all'])
    .optional()
    .describe("Per-node projection scope, as on hadron_get_node. Default 'content'."),
  raw: z
    .boolean()
    .optional()
    .describe('Return the stored text with include tags ({{> loc}}) as written instead of resolving them (cor:dmo:150:03). Default false: includes resolve with your own read access.'),
};

export const SHAPE_HADRON_GET_NEXT_NODE = {
  parent: z.string().describe('Fully-qualified parent node URN, e.g. "hrn:node:acme.com:mmdata:sections"'),
  current: z.string().optional().describe('Fully-qualified current child node URN (must be in the same memory as `parent`)'),
  raw: z
    .boolean()
    .optional()
    .describe('Return the stored text with include tags ({{> loc}}) as written instead of resolving them (cor:dmo:150:03). Default false: includes resolve with your own read access.'),
};

export const SHAPE_HADRON_LIST_NODES = {
  parentRel: z.string().optional().describe('Parent loc (for example notes:ideas) with memoryUrn, or a fully qualified hrn:node: parent URN. If both references are provided, they must name the same memory. A bare loc without memoryUrn searches discovery scope only; use an explicit reference for your personal/private memories. Omit to list from memory root.'),
  memoryUrn: z.string().optional().describe('Fully qualified Memory URN. Scopes a bare parentRel; required when parentRel is omitted. No active-memory fallback.'),
  depth: z.number().optional().describe('Max depth to traverse (default: 1)'),
  isRunnable: z.boolean().optional().describe('Filter the tree to runnable status. true = only task nodes (Node.isRunnable=true) — the canonical "tasks I can run" predicate hadron_run_task gates on. false = only nodes explicitly marked non-runnable (most nodes leave it NULL, so false does NOT include them). Omit to list every node. Spec cor:api:060.'),
};

export const SHAPE_HADRON_UNLOCK_MEMORY = {
  memoryUrn: z.string().describe('Memory URN or id'),
  passphrase: z.string().optional().describe('The passphrase the memory was encrypted with'),
  dataKey: z.string().optional().describe('Raw base64 32-byte data key (alternative to passphrase)'),
};

export const SHAPE_HADRON_LOCK_MEMORY = { memoryUrn: z.string().describe('Memory URN or id') };

export const SHAPE_HADRON_CREATE_NODE = {
  authoredWith: AUTHORED_WITH_ARG,
  urn: z.string().describe('Fully-qualified node URN, e.g. "hrn:node:acme.com:mmdata:review:sort-imports". Both bare and prefixed forms accepted, in either URN grammar. Relative-form URNs (no memory) are rejected.'),
  name: z.string().describe('Node name'),
  nodeType: z.string().optional().describe(`Node classification (free-form; canonical values: ${ORDINARY_NODE_TYPES_TEXT}; the platform also writes ${PLATFORM_DEFINED_NODE_TYPES_TEXT}). Running is gated by isRunnable, independent of nodeType.`),
  objectType: z.string().optional().describe('#725 — collection this node belongs to (the domain-object discriminator, e.g. "competitor" / "insight"), orthogonal to nodeType. On a memory with a property schema, it MUST name a declared collection and the node\'s properties are validated against it; free-form on an unschema\'d memory. Omit for an ordinary node.'),
  isRunnable: z.boolean().optional().describe('#1201 — REFUSED on this tool if true: a write producing a runnable node must go through hadron_create_task, because authoring something the platform will EXECUTE is not the same act as writing prose. Accepted only as false/omitted (the default). Independent of nodeType — a runnable node may carry any nodeType.'),
  role: z.string().optional().describe('#1201/#1322 — what this node is FOR (open string). NOT nodeType (the platform-kind axis) and NOT objectType (the collection discriminator); role does not affect default ranking, though hadron_find_nodes can filter by its dotted family. Most values are inert, but the GOVERNED families — "review" / "review.*", "spec" / "spec.*" and "question" / "question.*" — are refused on this tool. Use hadron_create_review for a review; a spec is authored with the `hadron spec` CLI, its only authoring surface; a question is asked with the GraphQL askQuestion operation (#1641). The same applies to isRunnable — this tool cannot create a runnable node; use hadron_create_task.'),
  description: z.string().optional().describe('Short description'),
  abstract: z.string().optional().describe('The node\'s discovery summary: shown in search results and used for meaning-based search in memories that index summaries. Write one when the content is short or pointer-only, the title is opaque, or the node should be findable by paraphrase; skip it for trivial or short-lived nodes. Without one, meaning-based search reaches the node only through its content chunks (a memory with no vector index matches on words alone). Paragraph-length (max 2000 chars); for the long form use `content`. Optional. Empty + whitespace-only values normalize to null.'),
  content: z.string().optional().describe('Markdown content'),
  seq: z.number().optional().describe('Sort order among siblings (lower values first)'),
  tags: tagsInputSchema.optional().describe('Tags'),
  properties: jsonObjectInput().optional().describe('Structured key-value properties'),
  data: jsonObjectInput().optional().describe('Runtime data (e.g. stageOrder, promptRef, extractionSpec for chat config)'),
  llmModel: z.string().optional().describe('LLM model used (e.g. claude-opus-4-6)'),
  aiAgent: z.string().optional().describe('AI agent tool used (e.g. claude-code, cursor)'),
  edges: z.array(z.object({
    targetUrn: z.string().describe('Target node fully-qualified URN'),
    name: z.string().optional().describe('Relationship name (was "label"), e.g. depends-on, documents'),
    loc: z.string().optional().describe('Explicit edge loc. Omit to derive <sourceLoc>:<name>:<targetLoc>.'),
    description: z.string().optional().describe(EDGE_DESCRIPTION_DOC),
    isRunnable: z.boolean().optional().describe('Whether this edge can be run/executed (task/conversation flows)'),
    type: z.string().optional().describe(EDGE_TYPE_DOC),
  })).optional().describe('Outgoing edges (replaces the full set on the source node)'),
  install: z.object({
    app: z.string().describe('The App: its ID or fully-qualified URN.'),
    agent: z.string().describe('The Agent the App customises: its ID or fully-qualified URN.'),
  }).optional().describe('#2044 — write into an App\'s INSTALL MEMORY (where it keeps its customisation of an installed Agent, cor:agt:040:06) instead of a memory named by `urn`. When set, `urn` is just the node\'s LOC (e.g. "prompts:lane"), not a URN. The first create finds-or-creates the install memory in the same step as the write; later calls reuse it. Only whoever manages the App may write, while the App is live and the Agent installed. Not supported with `edges`, `isRunnable` or `abstractStillAccurate`.'),
};

/** #4929: the most items one hadron_update_node call may name in each of `addEdges` and `removeEdges`; a longer list is refused whole, before any work. */
export const UPDATE_NODE_EDGE_LIST_MAX = 200;

/** #860: one outgoing-edge item, the shape `edges` and `addEdges` share on hadron_update_node. */
const UPDATE_NODE_EDGE_ITEM = z.object({
  targetUrn: z.string().describe('Target node fully-qualified URN'),
  name: z.string().optional().describe('Relationship name (was "label"), e.g. depends-on, documents'),
  loc: z.string().optional().describe('Explicit edge loc. Omit to derive <sourceLoc>:<name>:<targetLoc>.'),
  description: z.string().optional().describe(EDGE_DESCRIPTION_DOC),
  isRunnable: z.boolean().optional().describe('Whether this edge can be run/executed (task/conversation flows)'),
  type: z.string().optional().describe(EDGE_TYPE_DOC),
});

export const SHAPE_HADRON_UPDATE_NODE = {
  authoredWith: AUTHORED_WITH_ARG,
  urn: z.string().describe('Fully-qualified node URN, e.g. "hrn:node:acme.com:mmdata:review:sort-imports"'),
  expectedRevision: z.number().int().positive().max(2_147_483_647).optional().describe('Optional positive Revision value from hadron_get_node. A stale token is refused atomically with [node_write_conflict] and no edges are applied. An inline-edge-only write checks a current token without consuming it: the node\'s revision does not advance and the same token remains valid. Omit for backward-compatible last-write-wins behavior.'),
  name: z.string().optional().describe('New node name'),
  nodeType: z.string().optional().describe(`Node classification (free-form; canonical values: ${ORDINARY_NODE_TYPES_TEXT}; the platform also writes ${PLATFORM_DEFINED_NODE_TYPES_TEXT}). Changing nodeType does NOT change isRunnable or properties (e.g. claudeSkill). Running is gated by isRunnable, not nodeType.`),
  objectType: z.string().optional().describe('#725 — collection this node belongs to (e.g. "competitor" / "insight"), orthogonal to nodeType. On a schema-governed memory it must name a declared collection and the resulting properties are validated against it. Omit to preserve.'),
  isRunnable: z.boolean().optional().describe('#1201 — REFUSED on this tool: making a node runnable, and RETIRING a runnable one, both go through hadron_update_task. Editing a node that is already runnable is refused here too, whatever this field says, because the result is still a runnable node. Omit to preserve. Independent of nodeType — retyping the node never changes this flag.'),
  role: z.string().nullable().optional().describe('#1201/#1322 — what this node is FOR (open string). NOT nodeType and NOT objectType. Omit to preserve; null to clear. GOVERNED families ("review" / "review.*", "spec" / "spec.*", "question" / "question.*") are refused here — use hadron_update_review, the `hadron spec` CLI for a spec, or the question operations (amendQuestion, …) for a question — and so is EDITING a node that already carries one — the gate reads the resulting state, not the change — because a governed node must not be rewritable through the generic surface.'),
  description: z.string().optional().describe('New short description'),
  abstract: z.string().nullable().optional().describe('The node\'s discovery summary: shown in search results and used for meaning-based search in memories that index summaries. Write one when the content is short or pointer-only, the title is opaque, or the node should be findable by paraphrase; skip it for trivial or short-lived nodes. Without one, meaning-based search reaches the node only through its content chunks (a memory with no vector index matches on words alone). New paragraph-length summary (max 2000 chars); for the long form use `content`. Pass `null` to clear; omit to preserve. Empty + whitespace-only normalize to null. Surfaced on hadron_get_node via contentScope. STALENESS: the abstract is fingerprinted against the content AS OF THIS CALL, so passing `abstract` and `content` TOGETHER keeps them in sync and needs no ordering. If you instead change `content` in a LATER call, this abstract is marked `abstract-stale` on read until you re-save it (re-sending the identical text is enough) or assert `abstractStillAccurate`. It also arms for an abstract that was NEVER fingerprinted — one saved against an empty node, where a body arrived later (#1128). Read the ABSENCE of the marker narrowly: it means "checked against this exact content" ONLY on a read that could have shown it — `contentScope` of `abstract` or `all`, on a memory that is unencrypted or unlocked. Under the default `content` scope, or on a locked memory, no marker is emitted either way and its absence says nothing at all.'),
  content: z.string().nullable().optional().describe('New markdown content. Pass `null` to clear; omit to preserve. Spec 032 widened the schema from string-only to allow null per the consistent partial-update convention; clearing content interacts with abstractOriginHash maintenance (FR-006/FR-007). Changing content WITHOUT also passing `abstract` arms the `abstract-stale` marker on this node — that is intended (the abstract was written against the old content and may no longer describe it). Pass both together, or assert `abstractStillAccurate` if you have re-read the abstract and it survives the edit.'),
  appendContent: z.string().optional().describe('#340 — text to ADD at the END of the existing content, without reading it first: the server joins it to the body as stored when this write lands (under the node lock), so two concurrent appends both survive. Cannot be combined with `content` (a full replace). May be combined with `prependContent` (result: prepend, separator, existing, separator, append), `abstract` and every other field. A `null` or empty body gets just the new text, with no stray separator; an empty string contributes nothing, and a call that changes nothing writes no revision. Every side effect of a `content` replace applies to the joined result: one undoable revision, re-embedding, and abstract staleness exactly as if you had sent that text as `content`. Refused on an encrypted memory and with `install`. NOT IDEMPOTENT: a retry after a timeout or a lost response appends the text a second time. Pass `expectedRevision` (the revision you read, so read the node first) to make a retry safe: the retry is refused with NODE_WRITE_CONFLICT if the first call landed. The same guard also refuses it when ANY other writer changed the node meanwhile; re-read and decide.'),
  prependContent: z.string().optional().describe('#340 — text to ADD at the START of the existing content. Same rules as `appendContent`, including that it is NOT IDEMPOTENT: pass `expectedRevision` so a retry cannot prepend twice.'),
  separator: z.string().optional().describe('#340 — what goes between the parts `appendContent` / `prependContent` join. Default "\\n\\n" (a blank line, a markdown section break); "" joins them with nothing between. Only with `appendContent` or `prependContent`.'),
  abstractStillAccurate: z.boolean().optional().describe('ASSERTION, NOT A SETTING — and it SUPPRESSES A CORRECTNESS CHECK. Setting this true tells the server you have RE-READ the existing abstract against the content this call is writing and it still describes it, so the `abstract-stale` marker is cleared instead of armed. It changes no text: it only re-fingerprints the abstract you already have. Do NOT set it to make a marker go away, to save a call, or by default — the marker exists to catch an abstract that quietly stopped matching its node, and this is the one flag that can hide exactly that. If you have not actually compared the two, OMIT IT: a stale marker on an accurate abstract is cheap and self-correcting, a suppressed marker on an inaccurate one is neither, and it misleads every later reader and every RAG hit. Ignored when `abstract` is also supplied (that path already re-fingerprints) or when the node has no abstract. CONCURRENCY — it binds to NEITHER half: it re-fingerprints whatever abstract is STORED when this write lands, against the `content` you pass here — or, if you omit it, the body as this call read it before the write (with `appendContent` / `prependContent`, instead, the body JOINED under the node lock, which you never read, so a concurrent content change is certified unseen too). `expectedRevision` is the bounded form: it refuses the write (NODE_WRITE_CONFLICT) when the node moved since you read it. The two halves fail in OPPOSITE directions: a concurrent ABSTRACT swap is certified unseen and the marker is suppressed on text you never read, whereas, WITHOUT `appendContent` / `prependContent`, a concurrent CONTENT change leaves the stored hash disagreeing with the row, so the marker stays armed: the hash IS written, it just lands on the wrong body, and the one thing you wanted — clearing the marker — does not happen (with append/prepend the hash is computed on the joined body, so that change is certified unseen instead). Neither side is checked against what you read, unless you also pass `expectedRevision`, which refuses the write if the node changed since you read it. The fully-bound form needs no flag at all — pass `abstract` AND `content` together and you are writing exactly the two things you compared. Prefer that whenever the node might have another writer; use this flag when re-sending the abstract is not worth it and you accept that trade.'),
  seq: z.number().optional().describe('New sort order among siblings'),
  tags: tagsInputSchema.optional().describe('Replace tags'),
  properties: jsonObjectInput().optional().describe('Structured key-value properties'),
  data: jsonObjectInput().nullable().optional().describe('Runtime data (e.g. stageOrder, promptRef, extractionSpec for chat config). REPLACES the whole data bag; null clears it and omission preserves it. To merge in a few keys while preserving the rest, use hadron_update_node_data instead.'),
  llmModel: z.string().optional().describe('LLM model used'),
  aiAgent: z.string().optional().describe('AI agent tool used'),
  edges: z.array(z.object({
    targetUrn: z.string().describe('Target node fully-qualified URN'),
    name: z.string().optional().describe('Relationship name (was "label"), e.g. depends-on, documents'),
    loc: z.string().optional().describe('Explicit edge loc. Omit to derive <sourceLoc>:<name>:<targetLoc>.'),
    description: z.string().optional().describe(EDGE_DESCRIPTION_DOC),
    isRunnable: z.boolean().optional().describe('Whether this edge can be run/executed (task/conversation flows)'),
    type: z.string().optional().describe(EDGE_TYPE_DOC),
  })).optional().describe('REPLACES the node\'s ENTIRE outgoing edge set — it does NOT merge. Any existing edge you do not re-supply here is DELETED, silently and without a diff. Unlike every other argument on this tool (omit `content` and content is preserved, omit `tags` and tags are preserved), omitting an edge does not preserve it. To change ONE edge, use hadron_update_edge instead; to add one without touching the others, use hadron_create_edge. If you must use this argument, read the node first and re-supply every edge you want to keep.'),
  addEdges: z.array(UPDATE_NODE_EDGE_ITEM).max(UPDATE_NODE_EDGE_LIST_MAX, `addEdges takes at most ${UPDATE_NODE_EDGE_LIST_MAX} items.`).optional().describe('#860 — outgoing edges to ADD, leaving every other edge on the source node alone (the safe counterpart of `edges`). Each item is what `edges` takes. Re-adding an edge that already exists (same loc, target and fields) is a no-op reported as unchanged. A target that does not resolve refuses the whole call. Cannot be combined with `edges`.'),
  removeEdges: z.array(z.string()).max(UPDATE_NODE_EDGE_LIST_MAX, `removeEdges takes at most ${UPDATE_NODE_EDGE_LIST_MAX} items.`).optional().describe('#860 — outgoing edges of THIS node to REMOVE, each by edge ID or fully-qualified edge URN (as hadron_delete_edge takes), leaving every other edge alone. An unknown edge, another node\'s edge and an edge you cannot read all answer the same "Edge not found"; one refused item refuses the whole call and nothing is written. A derived include edge or a comment anchor is refused as hadron_delete_edge refuses it. A pending edge (its target does not exist yet) can only be dropped by an `edges` replace. Removals run first, then additions, in one transaction. Cannot be combined with `edges`.'),
  reason: z.string().optional().describe('Why this change was made (stored in revision history). An inline-edge-only write appends no revision, so it creates no history row on which to record this reason.'),
  install: z.object({
    app: z.string().describe('The App: its ID or fully-qualified URN.'),
    agent: z.string().describe('The Agent the App customises: its ID or fully-qualified URN.'),
  }).optional().describe('#2044 — write into an App\'s INSTALL MEMORY (where it keeps its customisation of an installed Agent, cor:agt:040:06) instead of a memory named by `urn`. When set, `urn` is just the node\'s LOC (e.g. "prompts:lane"), not a URN. The first create finds-or-creates the install memory in the same step as the write; later calls reuse it. Only whoever manages the App may write, while the App is live and the Agent installed. Creates nothing: the memory exists once the first hadron_create_node with `install` has run. Not supported with `edges`, `isRunnable` or `abstractStillAccurate`.'),
};

export const SHAPE_HADRON_UPDATE_NODES = {
  urns: z.array(z.string()).describe('The nodes to change: fully-qualified node URNs (hrn:node:<root>:<memory>:<loc>) or ID-shape PKs. At most 50; an empty list, or the same reference twice, is refused.'),
  nodeType: z.string().optional().describe('Set every listed node to this nodeType.'),
  tags: tagsInputSchema.optional().describe('REPLACE every listed node\'s tag set with this one ([] clears it).'),
  objectType: z.string().nullable().optional().describe('Set every listed node\'s objectType; null clears it.'),
  seq: z.number().int().nullable().optional().describe('Set every listed node\'s sort order among siblings; null clears it.'),
  reason: z.string().describe('Why: recorded as the revision label of every node this call changes.'),
  dryRun: z.boolean().optional().describe('Run every gate for every node and report what WOULD change, writing nothing. Recommended before a real run.'),
};

export const SHAPE_HADRON_UPDATE_NODE_DATA = {
  authoredWith: AUTHORED_WITH_ARG,
  nodeUrn: z.string().describe('Node to update — a fully-qualified node URN (hrn:node:<root>:<memory>:<loc>) or an ID-shape PK.'),
  data: jsonObjectInput().describe('JSON object to merge into the node\'s `data`. Must be an object (not an array or scalar). Its top-level keys overwrite existing ones; unmentioned keys are preserved.'),
};

export const SHAPE_HADRON_CREATE_OBJECT = {
  memoryUrn: z.string().describe('Memory to create the object in — a fully-qualified URN (hrn:mem:<root>:<slug>) or an ID.'),
  type: z.string().describe('The collection this object belongs to (e.g. "competitor"). A single segment (no ":").'),
  fields: jsonObjectInput().describe('The object\'s flat fields (typed properties). "id"/"type" are reserved.'),
  key: z.string().optional().describe('Optional natural id → a human-meaningful loc (<type>:<key>); a single segment (no ":"). Omit for an auto-generated id.'),
  name: z.string().optional().describe('Optional display name for the underlying node (defaults to a name/title field, else the type).'),
};

export const SHAPE_HADRON_GET_OBJECT = {
  ref: z.string().describe('Object id (or a fully-qualified node URN).'),
};

export const SHAPE_HADRON_UPDATE_OBJECT = {
  ref: z.string().describe('Object id (or a fully-qualified node URN).'),
  fields: jsonObjectInput().describe('Fields to merge in. "id"/"type" are reserved.'),
  reason: z.string().optional().describe('Optional rationale, recorded in revision history.'),
};

export const SHAPE_HADRON_DELETE_OBJECT = {
  ref: z.string().describe('Object id (or a fully-qualified node URN).'),
  hard: z.boolean().optional().describe('Permanently remove the row (default false = soft delete).'),
};

export const SHAPE_HADRON_FIND_OBJECTS = {
  memoryUrn: z.string().describe('Memory to query — a fully-qualified URN (hrn:mem:<root>:<slug>) or an ID.'),
  type: z.string().describe('The collection to query (e.g. "competitor").'),
  match: z.record(z.string(), z.unknown()).optional().describe('Equality shorthand: { field: value, ... } → an AND of eq predicates (cast inferred from the schema).'),
  where: z.record(z.string(), z.unknown()).optional().describe('Full #719 structured predicate over the object\'s fields (ANDed with match).'),
  sort: z.record(z.string(), z.unknown()).optional().describe('Single-field sort: { field: "asc" | "desc" }, e.g. { "fundingUsd": "desc" }.'),
  limit: z.number().optional(),
  offset: z.number().optional(),
};

export const SHAPE_HADRON_REPLACE_TEXT = {
  authoredWith: AUTHORED_WITH_ARG,
  oldText: z.string().describe('Text to find (literal substring), or a regular-expression source when regex:true. Must be non-empty.'),
  newText: z.string().describe('Replacement text. May be empty to delete the matched text. In regex mode, $1/$<name>/$& are honored.'),
  nodeUrns: z.array(z.string()).optional().describe('Explicit nodes to edit — fully-qualified node URNs (hrn:node:<root>:<memory>:<loc>) or ID-shape values.'),
  memoryUrns: z.array(z.string()).optional().describe('Edit every live node in these memories — fully-qualified memory URNs (hrn:mem:<root>:<slug>) or ID-shape values. At least one of nodeUrns / memoryUrns is required.'),
  prefix: z.string().optional().describe("Restrict the memoryUrns selection to a subtree: the node at this loc plus its descendants. Requires memoryUrns (loc is only unique within a memory)."),
  fields: z.array(z.enum(['content', 'name', 'alias', 'description', 'abstract', 'tags']))
    .describe('Which text fields to search. At least one required.'),
  caseInsensitive: z.boolean().optional().describe('Match case-insensitively (default false).'),
  regex: z.boolean().optional().describe('Treat oldText as a regular-expression source and newText as a replacement pattern (default false).'),
  dryRun: z.boolean().optional().describe('Preview only: report per-node match counts WITHOUT writing anything. Strongly recommended before a real run.'),
};

export const SHAPE_HADRON_CREATE_EDGE = {
  sourceUrn: z.string().describe('Source node, as an ID-shape PK (preferred — immutable across move/rename) OR a fully-qualified URN, e.g. "hrn:node:acme.com:mmdata:services:db-helper". The source node must already exist; this tool will not create it.'),
  targetUrn: z.string().describe('Target node, as an ID-shape PK (preferred) OR a fully-qualified URN. The target must already exist; use hadron_create_node first if it does not.'),
  name: z.string().optional().describe('Relationship name (was "label"), e.g. "depends-on", "documents", "supersedes". Optional — loc is the identity.'),
  loc: z.string().optional().describe('Explicit edge loc (its identity + URN suffix hrn:edge:<root>:<memory>:<loc>). Omit to derive <sourceLoc>:<name>:<targetLoc>.'),
  description: z.string().optional().describe(EDGE_DESCRIPTION_DOC),
  isRunnable: z.boolean().optional().describe('Whether this edge can be run/executed (task automation, conversation transitions).'),
  type: z.string().optional().describe(EDGE_TYPE_DOC),
};

export const SHAPE_HADRON_UPDATE_EDGE = {
  edgeRef: z.string().describe('Edge to update, as an ID-shape PK (preferred — immutable) OR a fully-qualified edge URN.'),
  name: z.string().nullable().optional().describe('New relationship name, e.g. "depends-on". Pass null to clear it.'),
  loc: z.string().optional().describe('New edge loc (its identity + URN suffix). Changing this changes the edge URN.'),
  description: z.string().nullable().optional().describe(`${EDGE_DESCRIPTION_DOC} Pass null to clear it.`),
  isRunnable: z.boolean().optional().describe('Whether this edge can be run/executed.'),
  type: z.string().optional().describe(EDGE_TYPE_DOC),
  priority: z.number().int().optional().describe('Routing priority among sibling edges. Must be an integer.'),
  condition: jsonObjectInput().nullable().optional().describe('JSONLogic routing condition evaluated when the walker picks an outgoing edge. Pass null to clear it (an unconditional edge).'),
  data: jsonObjectInput().nullable().optional().describe('Structured data carried on the edge. REPLACES the stored object; pass null to clear it.'),
};

export const SHAPE_HADRON_DELETE_EDGE = {
  edgeRef: z.string().describe('Edge to delete, as an ID-shape PK OR a fully-qualified edge URN.'),
};

export const SHAPE_HADRON_DELETE_NODE = {
  urn: z.string().describe('Fully-qualified node URN, e.g. "hrn:node:acme.com:mmdata:review:sort-imports".'),
  hard: z.boolean().optional().describe('Default false (soft-delete). Pass true to delete the row entirely; cascades to Edge and NodeRevision via FK and explicitly cleans up PendingEdge target-side rows. Irreversible.'),
  recursive: z.boolean().optional().describe('Default false (refuses with descendants). Pass true to apply the same soft/hard mode to every descendant under the node\'s URN prefix.'),
  cascadeCrossMemoryEdges: z.boolean().optional().describe('Hard-delete only; default false. Pass true to acknowledge that hard-deleting will remove edges whose other endpoint lives in a different memory (the other memory\'s view loses them silently).'),
};

export const SHAPE_HADRON_MOVE_NODE = {
  authoredWith: RENAME_AUTHORED_WITH_ARG,
  urn: z.string().describe('Current node fully-qualified URN, e.g. "hrn:node:acme.com:mmdata:services:db-helper"'),
  targetUrn: z.string().describe('Destination node fully-qualified URN. Different memory in the target URN performs a cross-memory move.'),
  overwrite: z.boolean().optional().describe('Default false (refuses on collision). Pass true to soft-delete an existing live target node before moving; the move then proceeds into the freed URN slot.'),
  renameToLeaf: z.boolean().optional().describe("Default false — the node keeps its name. Pass true to also overwrite the moved node's name with the target loc's terminal atom (\"services:db-helper\" → \"db-helper\"). Destroys the existing display title, so only pass it when the name is meant to track the loc."),
};

export const SHAPE_HADRON_VALIDATE = {
  memoryUrn: z.string().describe('Fully-qualified memory URN, e.g. "acme.com:mmdata"'),
};

export const SHAPE_HADRON_CHECK_NODE_SCHEMA = {
  nodeUrn: z.string().describe('Fully-qualified node URN, e.g. "hrn:node:acme.com:mmdata:docs:intro"'),
};

export const SHAPE_HADRON_SYNC_GRAPH = {
  memoryUrn: z.string().describe('Fully-qualified memory URN, e.g. "acme.com:mmdata"'),
};
