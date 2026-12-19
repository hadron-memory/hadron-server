import { openThreadsSql } from '../comments/openThreads.js';
/**
 * Postgres implementation of the node retrieval seam (cor:rag:010:02).
 *
 * Lexical search rides the weighted `nodes.tsv` generated column
 * (see prisma/post-push.sql) + GIN index, ranked by `ts_rank_cd`
 * (field-weighted + length-normalized). Boolean operators are compiled to a
 * tsquery expression (tsquery.ts). Vector search delegates to the existing
 * pgvector helpers.
 */
import { Prisma } from '../../../../generated/prisma/index.js';
import { contentScopeSql, effectiveContentScope } from '../comments/scope.js';
import { approvalStateSql } from '../nodeApproval.js';
import type {
  NodeRetrievalProvider,
  LexicalHit,
  LexicalSearchOpts,
  RegexSearchOpts,
  VectorSearchOpts,
  FilterSearchOpts,
  FilterCountOpts,
  FilterWhereOpts,
  NodeSqlFilter,
  LexicalSort,
  BrowseSort,
  NodePropertySort,
  LexicalWeighting,
} from './provider.js';
import type { VectorHit, ChunkHit } from '../../services/embedding/vectors.js';
import { vectorSearchNodes, vectorSearchChunks, vectorRanksOf, type NodeVectorScope } from '../../services/embedding/vectors.js';
import { UnindexableQueryError, compileBooleanQuery } from './tsquery.js';
import { compileNodeWhere, compileNodePropertySort } from './nodeWhere.js';
import { regexSearchTimeoutMs } from './regexTimeout.js';
import { defaultNodeTypeClause } from './defaultNodeTypes.js';
import { PARENT_LOC_SQL } from '../childLoc.js';
import { branchSqlClause } from '../auth/branchRead.js';

/** Ordered parameter accumulator — appends a value and returns its `$n` placeholder. */
function paramBuilder(seed: unknown[] = []) {
  const params = [...seed];
  return { params, bind: (v: unknown) => `$${params.push(v)}` };
}

/** Structured-filter SQL (cor:api:090:02), AND-combined; applied in-query so filter + sort + paging are exact. */
function filterClause(f: NodeSqlFilter | undefined, bind: (v: unknown) => string): string {
  const parts: string[] = [];
  const flt = f ?? {};
  // #5412 section 5: the branch arm first, so every leg (lexical, regex, browse, counts, vector) carries it.
  const branch = branchSqlClause(flt.branches, bind);
  if (branch) parts.push(branch);
  // #1885: and what the effective memory leaves out of its bases, on every leg too.
  if (flt.excludeNodeIds?.length) parts.push(`id <> ALL(${bind([...flt.excludeNodeIds])}::text[])`);
  if (flt.tombstoneMemoryIds !== undefined) {
    parts.push(`(deleted_at IS NULL OR (node_type <> 'comment' AND memory_id = ANY(${bind(flt.tombstoneMemoryIds)}::text[])))`);
  }
  // Explicit nodeType wins; otherwise the unqualified-search default: `info` only (#5452; node_type is NOT NULL, default 'info').
  // #3113 — an explicit list is also explicit: it narrows to the named types and replaces the default.
  if (flt.nodeTypes) parts.push(`node_type = ANY(${bind(flt.nodeTypes)}::text[])`);
  else if (flt.nodeType) parts.push(`node_type = ${bind(flt.nodeType)}`);
  // #5637 — allNodeTypes lifts exactly this default and nothing else. #5485 — asking for instructions keeps every type but chat-message.
  else if (!flt.allNodeTypes) {
    const dflt = defaultNodeTypeClause(flt);
    parts.push('in' in dflt ? `node_type = ANY(${bind(dflt.in)}::text[])` : `node_type <> ALL(${bind(dflt.notIn)}::text[])`);
  }
  if (flt.objectType) parts.push(`object_type = ${bind(flt.objectType)}`); // #725 collection facet
  if (flt.isRunnable != null) parts.push(`is_runnable = ${bind(flt.isRunnable)}`);
  if (flt.role != null) {
    const exact = bind(flt.role);
    const descendantPrefix = bind(`${flt.role}.`);
    parts.push(`(role = ${exact} OR starts_with(role, ${descendantPrefix}))`);
  }
  if (flt.tags && flt.tags.length) parts.push(`tags @> ARRAY[${flt.tags.map((t) => bind(t)).join(', ')}]::text[]`);
  if (flt.locPrefix) parts.push(`starts_with(loc, ${bind(flt.locPrefix)})`);
  // #2832 — compared against the SAME expression the expression index is built on, with an equality (never a
  // LIKE), so the planner uses it and `_` / `%` in a loc stay literal. An empty loc (the mirror root) is nobody's child.
  if (flt.childrenOf != null) parts.push(`(${PARENT_LOC_SQL} = ${bind(flt.childrenOf)} AND loc <> '')`);
  // #5556 — exact equality over a bound text array (never a LIKE), so `_` / `%` in a loc stay literal.
  if (flt.locs) parts.push(`loc = ANY(${bind(flt.locs)}::text[])`);
  if (flt.createdBy) parts.push(`created_by = ${bind(flt.createdBy)}`);
  // #3193: use the same Date parse as the ORM path (including date-only inputs and caller offsets), then bind UTC-naive.
  // Keep the column bare for indexes; PostgreSQL must not interpret an offset-less bound in the session's zone.
  if (flt.updatedAfter) parts.push(`updated_at >= ${bind(new Date(flt.updatedAfter).toISOString())}::timestamp`);
  if (flt.updatedBefore) parts.push(`updated_at <= ${bind(new Date(flt.updatedBefore).toISOString())}::timestamp`);
  // #719 — structured predicate over properties/data JSONB, compiled to a
  // parameterized boolean expr sharing this query's `bind` accumulator.
  if (flt.where) parts.push(`(${compileNodeWhere(flt.where, bind)})`);
  const approval = approvalStateSql(flt.approvalState); // #1591
  if (approval) parts.push(approval);
  // #1607 (cor:dmo:110:06) — an approval status set never contains comments.
  if (approval) parts.push("node_type <> 'comment'");
  // #1608 (cor:dmo:110:08) — content, comments or both; CONTENT by default.
  const threads = openThreadsSql(flt.hasOpenThreads, bind, 'nodes.id', 'nodes.memory_id', flt.syntheticCommentMemoryIds);
  if (threads) parts.push(threads);
  const scope = contentScopeSql(effectiveContentScope(flt));
  if (scope) parts.push(scope);
  return parts.length ? ' AND ' + parts.join(' AND ') : '';
}

/**
 * ORDER BY for the no-query browse (relevance is meaningless without a query).
 * A #719 property-path sort overrides the enum ordering when present.
 */
function browseOrderByClause(sort: BrowseSort | undefined, propertySort?: NodePropertySort): string {
  if (propertySort) return compileNodePropertySort(propertySort);
  switch (sort) {
    case 'seq': return 'seq ASC NULLS LAST, loc ASC';
    case 'updatedAt': return 'updated_at DESC, loc ASC';
    default: return 'loc ASC';
  }
}

/**
 * ORDER BY for a lexical query. relevance → score; the rest suppress scoring.
 * A #719 property-path sort overrides the enum ordering when present.
 */
function orderByClause(sort: LexicalSort | undefined, propertySort?: NodePropertySort): string {
  if (propertySort) return compileNodePropertySort(propertySort);
  switch (sort) {
    case 'loc': return 'loc ASC';
    case 'seq': return 'seq ASC NULLS LAST, loc ASC';
    case 'updatedAt': return 'updated_at DESC';
    default: return 'score DESC, loc ASC';
  }
}

// Weight-class defaults, ts_rank_cd order {D, C, B, A} (Postgres convention).
const CLASS_D = 0.1, CLASS_C = 0.2, CLASS_B = 0.4, CLASS_A = 1.0;

/**
 * #5169 — the weight order for a query that names an identifier (a node URN, a memory URN plus a fragment, or a loc;
 * `readIdentifierQuery`). The identifier classes (A: name and alias, B: loc and tags) weigh alike and content (D) is
 * scaled down, so one loc hit ties about fifty one-term content mentions instead of four. A Tunable of
 * hrn:node:hadronmemory.com:specs:cor:rag:010:02: still field-weighted relevance, never a guarantee tier. C is
 * unchanged, and D is only scaled, so the order among content-only hits is the same as under the defaults.
 */
const IDENTIFIER_WEIGHTS = { D: 0.02, C: CLASS_C, B: 1.0, A: CLASS_A } as const;

// Which weight class each lexical field lives in (must match the tsvector in post-push.sql).
const FIELD_CLASS: Record<string, 'A' | 'B' | 'C' | 'D'> = {
  name: 'A', alias: 'A',
  loc: 'B', tags: 'B',
  description: 'C', abstract: 'C',
  content: 'D', properties: 'D', data: 'D',
};

/**
 * Build the ts_rank_cd weights array {D,C,B,A}. Fields select which classes
 * contribute to the SCORE (a weight-mask, not a hard match filter — matching
 * still spans the whole tsvector; cor:api:090:03). Omitting fields = all classes.
 */
function weightMask(fields?: string[], weighting: LexicalWeighting = 'default'): [number, number, number, number] {
  const w = weighting === 'identifier' ? IDENTIFIER_WEIGHTS : { D: CLASS_D, C: CLASS_C, B: CLASS_B, A: CLASS_A };
  if (!fields || fields.length === 0) return [w.D, w.C, w.B, w.A];
  const active = new Set<string>();
  for (const f of fields) {
    const cls = FIELD_CLASS[f];
    if (cls) active.add(cls);
  }
  return [
    active.has('D') ? w.D : 0,
    active.has('C') ? w.C : 0,
    active.has('B') ? w.B : 0,
    active.has('A') ? w.A : 0,
  ];
}

// SQL snippet a field maps to for regex matching (text-cast where needed).
const REGEX_FIELD_SQL: Record<string, string> = {
  name: 'name', alias: 'alias', loc: 'loc',
  description: 'description', abstract: 'abstract', content: 'content',
  tags: "array_to_string(tags, ' ')",
  properties: 'properties::text', data: 'data::text',
};
const REGEX_DEFAULT_FIELDS = ['name', 'alias', 'loc', 'tags', 'description', 'abstract', 'content'];

/**
 * #2772 — the structured filters (cor:api:090:02, incl. `where`), the deleted rule and the caller's exclusions as
 * one `AND ne.node_id IN (SELECT id FROM nodes …)` fragment for the vector statement, compiled by the SAME
 * `filterClause` the lexical legs use so the legs cannot disagree on scope. Absent filter ⇒ no fragment (the
 * callers that pass none keep their own predicates).
 */
function vectorFilterSql(opts: Omit<VectorSearchOpts, 'limit' | 'onWindow'>): Prisma.Sql | undefined {
  // BLIND P2 (#4665): `includeDeleted` alone must still reach the statement, or the default deleted rule (applied only when
  // no fragment exists) would hide tombstones from a caller who asked for them, while ANY other filter would show them.
  if (!opts.filter && !opts.excludeNodeIds?.length && !opts.includeDeleted) return undefined;
  const { params, bind } = paramBuilder();
  const mem = opts.memoryIds.map((m) => bind(m)).join(', ');
  const deleted = opts.includeDeleted ? '' : 'AND deleted_at IS NULL';
  const exclude = opts.excludeNodeIds?.length ? `AND id <> ALL(${bind(opts.excludeNodeIds)}::text[])` : '';
  const text = `AND ne.node_id IN (SELECT id FROM nodes WHERE memory_id IN (${mem}) ${deleted}${filterClause(opts.filter, bind)} ${exclude})`;
  // Re-express the positional $n placeholders as a Prisma.Sql so the fragment composes with the tagged queries.
  const parts = text.split(/\$(\d+)/);
  const strings: string[] = [];
  const values: unknown[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) strings.push(parts[i]!);
    else values.push(params[Number(parts[i]) - 1]);
  }
  return Prisma.sql(Object.assign(strings, { raw: strings }) as unknown as TemplateStringsArray, ...values);
}

/**
 * #4779 (BLIND P2-3) — the ONE mapping from provider options to a node-level vector scope, shared by `vectorSearch` and
 * `vectorRanks`, so the page ranking and the rank lookup can never disagree on eligibility (filter fragment, memory scope,
 * candidate set, abstract-only, open threads, content scope and its default, the request deadline).
 */
function nodeVectorScopeOf(opts: Omit<VectorSearchOpts, 'limit' | 'onWindow'>): NodeVectorScope {
  return {
    filterSql: vectorFilterSql(opts),
    memoryIds: opts.memoryIds,
    queryEmbedding: opts.queryEmbedding,
    candidateNodeIds: opts.candidateNodeIds,
    abstractOnly: opts.abstractOnly,
    hasOpenThreads: opts.hasOpenThreads, syntheticCommentMemoryIds: opts.syntheticCommentMemoryIds,
    scope: opts.contentScope ?? 'CONTENT', // #1608: content by default for every caller
    deadlineAt: opts.deadlineAt,
  };
}

export const postgresRetrievalProvider: NodeRetrievalProvider = {
  async lexicalSearch(opts: LexicalSearchOpts): Promise<LexicalHit[]> {
    if (opts.memoryIds.length === 0) return [];
    const weights = weightMask(opts.fields, opts.weighting);
    // Params, in append order: $1..$T leaf terms (compiled first so the tsquery
    // expression's placeholders are stable), then the filter/memory/limit/offset
    // params via the builder. Weights are server-controlled floats → inlined as
    // a literal ($queryRawUnsafe can't bind a float4[] param).
    const tsq = compileBooleanQuery(opts.query, 1);
    // #435: the database judges whether the index can serve this query. querytree() reads no table, evaluates the same
    // expression with the same binds, and answers 'T' when some satisfying branch needs no positive indexed lexeme
    // (`-foo`, `a OR -b`, `the -foo`): refuse it before the scan. '' means only stop words, which match nothing.
    const [{ qt }] = await opts.db.$queryRawUnsafe<{ qt: string }[]>(`SELECT querytree(${tsq.sql})::text AS qt`, ...tsq.params);
    if (qt === 'T') throw new UnindexableQueryError();
    if (qt === '') return [];
    const { params, bind } = paramBuilder([...tsq.params]);
    const weightsLit = `ARRAY[${weights.join(', ')}]::float4[]`;
    const memPh = opts.memoryIds.map((m) => bind(m)).join(', ');
    const deletedClause = opts.includeDeleted ? '' : 'AND deleted_at IS NULL';
    const filterSql = filterClause(opts.filter, bind);
    const orderBy = orderByClause(opts.sort, opts.propertySort);
    const limitPh = bind(opts.limit);
    const offsetPh = bind(opts.offset ?? 0);
    const document = opts.abstractOnly ? "setweight(to_tsvector('english', coalesce(abstract, '')), 'C')" : 'tsv';
    const candidates = opts.candidateNodeIds == null ? '' : opts.candidateNodeIds.length
      ? `AND id IN (${opts.candidateNodeIds.map(id => bind(id)).join(', ')})` : 'AND FALSE';
    const sql = `
      SELECT id, ts_rank_cd(${weightsLit}, ${document}, ${tsq.sql}) AS score
      FROM nodes
      WHERE ${document} @@ ${tsq.sql}
        AND memory_id IN (${memPh})
        ${deletedClause}${filterSql} ${candidates}
      ORDER BY ${orderBy}
      LIMIT ${limitPh} OFFSET ${offsetPh}
    `;
    // #4938 N3: a caller-given budget bounds the ranking statement the way regexSearch's does (a transaction-local
    // statement_timeout on the statement's own connection). The querytree() probe above reads no table.
    const budget = opts.statementTimeoutMs;
    // A budget Postgres cannot take (NaN, Infinity, past INT_MAX ms) would fail the SET LOCAL as a syntax or range error,
    // which no caller reads as a cut: refuse it loudly here instead (the one caller passes a bounded, positive remainder).
    if (budget != null && !(Number.isFinite(budget) && budget <= 2_147_483_647)) {
      throw new RangeError(`lexicalSearch: statementTimeoutMs must be a finite number of milliseconds up to 2147483647`);
    }
    const rows = budget == null
      ? await opts.db.$queryRawUnsafe<{ id: string; score: number }[]>(sql, ...params)
      : (await opts.db.$transaction([
        opts.db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.max(1, Math.trunc(budget))}`),
        opts.db.$queryRawUnsafe<{ id: string; score: number }[]>(sql, ...params),
      ]))[1];
    return rows.map((r) => ({ nodeId: r.id, score: Number(r.score) }));
  },

  async regexSearch(opts: RegexSearchOpts): Promise<LexicalHit[]> {
    if (opts.memoryIds.length === 0) return [];
    // Matching spans ALL text fields (weight-mask semantics — fields is not a
    // hard filter; cor:api:090:03); `fields` only masks the SCORE, so a match in
    // a non-selected field is still returned, just scored 0.
    const scoreFields = (opts.fields && opts.fields.length > 0 ? opts.fields : REGEX_DEFAULT_FIELDS)
      .filter((f) => REGEX_FIELD_SQL[f]);
    const classWeight = { A: CLASS_A, B: CLASS_B, C: CLASS_C, D: CLASS_D } as const;
    const { params, bind } = paramBuilder();
    const patPh = bind(opts.pattern);
    const matchExpr = REGEX_DEFAULT_FIELDS.map((f) => `${REGEX_FIELD_SQL[f]} ~* ${patPh}`).join(' OR ');
    const scoreExpr = scoreFields
      .map((f) => `CASE WHEN ${REGEX_FIELD_SQL[f]} ~* ${patPh} THEN ${classWeight[FIELD_CLASS[f]]} ELSE 0 END`)
      .join(', ');
    const memPh = opts.memoryIds.map((m) => bind(m)).join(', ');
    const deletedClause = opts.includeDeleted ? '' : 'AND deleted_at IS NULL';
    const filterSql = filterClause(opts.filter, bind);
    const orderBy = orderByClause(opts.sort, opts.propertySort);
    const limitPh = bind(opts.limit);
    const offsetPh = bind(opts.offset ?? 0);
    const sql = `
      SELECT id, GREATEST(${scoreExpr}) AS score
      FROM nodes
      WHERE memory_id IN (${memPh})
        ${deletedClause}${filterSql}
        AND (${matchExpr})
      ORDER BY ${orderBy}
      LIMIT ${limitPh} OFFSET ${offsetPh}
    `;
    // #415: the caller picks the pattern, so the caller picks the cost. Bound
    // the DATABASE work with a transaction-local statement_timeout on the
    // search's own connection: Postgres cancels the statement itself, and the
    // setting dies with the transaction on commit, rollback or cancellation,
    // so it never reaches the pooled connection's session. The budget is a
    // validated positive integer, so inlining it is safe (SET takes no binds).
    //
    // #5498: the caller's in-flight slot (a transaction-scoped advisory lock) is taken in this same transaction, after
    // the budget and before the statement, so it is released at commit, rollback or the budget's cancel. The
    // interactive transaction's own expiry sits past the statement budget, so Postgres's cancel always comes first.
    const budgetMs = regexSearchTimeoutMs();
    const rows = await opts.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${budgetMs}`);
      if (opts.takeSlot) await opts.takeSlot(tx);
      return tx.$queryRawUnsafe<{ id: string; score: number }[]>(sql, ...params);
    }, { maxWait: 10_000, timeout: budgetMs + 10_000 });
    return rows.map((r) => ({ nodeId: r.id, score: Number(r.score) }));
  },

  async filterSearch(opts: FilterSearchOpts): Promise<string[]> {
    if (opts.memoryIds.length === 0) return [];
    const { params, bind } = paramBuilder();
    const memPh = opts.memoryIds.map((m) => bind(m)).join(', ');
    const deletedClause = opts.includeDeleted ? '' : 'AND deleted_at IS NULL';
    const filterSql = filterClause(opts.filter, bind);
    const orderBy = browseOrderByClause(opts.sort, opts.propertySort);
    const limitPh = bind(opts.limit);
    const offsetPh = bind(opts.offset ?? 0);
    const sql = `
      SELECT id
      FROM nodes
      WHERE memory_id IN (${memPh})
        ${deletedClause}${filterSql}
      ORDER BY ${orderBy}
      LIMIT ${limitPh} OFFSET ${offsetPh}
    `;
    const rows = await opts.db.$queryRawUnsafe<{ id: string }[]>(sql, ...params);
    return rows.map((r) => r.id);
  },

  async filterCount(opts: FilterCountOpts): Promise<number> {
    if (opts.memoryIds.length === 0) return 0;
    const { params, bind } = paramBuilder();
    const memPh = opts.memoryIds.map((m) => bind(m)).join(', ');
    const deletedClause = opts.includeDeleted ? '' : 'AND deleted_at IS NULL';
    const filterSql = filterClause(opts.filter, bind);
    const excluded = opts.excludeNodeIds?.length
      ? `AND id <> ALL(${bind(opts.excludeNodeIds)}::text[])` : '';
    const rows = await opts.db.$queryRawUnsafe<{ total: bigint }[]>(`
      SELECT COUNT(*) AS total FROM nodes
      WHERE memory_id IN (${memPh}) ${deletedClause}${filterSql} ${excluded}
    `, ...params);
    const total = Number(rows[0]!.total);
    if (!Number.isSafeInteger(total)) throw new Error('Object match count exceeds the safe integer range.');
    return total;
  },

  async filterWhere(opts: FilterWhereOpts): Promise<string[]> {
    if (opts.ids.length === 0 || opts.memoryIds.length === 0) return [];
    const { params, bind } = paramBuilder();
    // Node ids are internal cuids, but bind them anyway (never interpolate).
    const idPh = opts.ids.map((id) => bind(id)).join(', ');
    const memPh = opts.memoryIds.map((m) => bind(m)).join(', ');
    const deletedClause = opts.includeDeleted
      ? opts.tombstoneMemoryIds === undefined ? '' : `AND (deleted_at IS NULL OR (node_type <> 'comment' AND memory_id = ANY(${bind(opts.tombstoneMemoryIds)}::text[])))`
      : 'AND deleted_at IS NULL';
    const whereSql = compileNodeWhere(opts.where, bind);
    const sql = `
      SELECT id
      FROM nodes
      WHERE id IN (${idPh})
        AND memory_id IN (${memPh})
        ${deletedClause}
        AND (${whereSql})
    `;
    const rows = await opts.db.$queryRawUnsafe<{ id: string }[]>(sql, ...params);
    return rows.map((r) => r.id);
  },

  vectorSearch(opts: VectorSearchOpts): Promise<VectorHit[]> {
    return vectorSearchNodes(opts.db, { ...nodeVectorScopeOf(opts), limit: opts.limit, onWindow: opts.onWindow });
  },

  async vectorRanks(opts) {
    // #4779 (BLIND P2-3): the SAME scope mapping as vectorSearch, so ranks and pages share one eligibility.
    const { ranks, stopped, exact } = await vectorRanksOf(opts.db, { ...nodeVectorScopeOf(opts), nodeIds: opts.nodeIds, memo: opts.memo });
    return { ranks, stoppedEarly: stopped, ...(exact ? { exact } : {}) };
  },

  vectorSearchChunks(opts: VectorSearchOpts): Promise<ChunkHit[]> {
    return vectorSearchChunks(opts.db, {
      filterSql: vectorFilterSql(opts),
      memoryIds: opts.memoryIds,
      queryEmbedding: opts.queryEmbedding,
      limit: opts.limit,
      onWindow: opts.onWindow,
      hasOpenThreads: opts.hasOpenThreads, syntheticCommentMemoryIds: opts.syntheticCommentMemoryIds,
      scope: opts.contentScope ?? 'CONTENT', // #1608: content by default for every caller
      deadlineAt: opts.deadlineAt,
    });
  },
};

/** The active provider (D14 seam — swap here to change backend). */
export function getRetrievalProvider(): NodeRetrievalProvider {
  return postgresRetrievalProvider;
}
