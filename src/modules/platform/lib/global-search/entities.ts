/**
 * Per-entity search adapters. Each applies (a) its access scope and (b) the
 * field predicates the caller searched, fetches a capped candidate set, scores
 * each row in JS, and emits unified `GlobalSearchHit`s.
 *
 * Access scope per entity (non-admin):
 *   - Organization:    id ∈ orgIds
 *   - Memory / Node:   memoryId ∈ accessibleMemoryIds (admin: owner-only carve-out)
 *   - Agent / App:     organizationId ∈ orgIds  (App also: uninstalledAt = null)
 *   - AiServiceConfig: the id read's gate (#3917, aiConfigReadScope): org ADMIN+, a user-owned App/Agent's owner, platform admin for server-owned
 *   - User:            authenticated viewer only (parity with `searchUsers`)
 *
 * Encryption: only Node `content` is ciphertext on encrypted memories
 * (`name`/`loc`/`description` stay plaintext — see `nodeCrypto.ts`), so the
 * `content` predicate is guarded to non-encrypted memories and emits a degraded
 * note; every other field is searchable everywhere.
 *
 * Spec: cor:api:050:02
 */

import { GraphQLError } from 'graphql';
import { COMMENT_NODE_TYPE } from '../../../core/lib/comments/index.js';
import { searchContains, searchStartsWith } from '../../../../shared/integrations/db/provider.js';
import type { PrismaClient, Prisma } from '../../../../generated/prisma/index.js';
import {
  bestMatch,
  urnMatchTier,
  urnSearchVariants,
  type FieldCandidate,
} from './match.js';
import { emitEntityUrnV2, emitNodeUrnV2 } from '../../../../shared/lib/urnEmit.js';
import type { GlobalSearchHit, SearchEntityType, SearchField, SearchPrincipal } from './types.js';
import { userUrn } from '../../../auth/lib/userHandle.js';
import { canSeeUserPersonalFields, type UserVisibilityCtx } from '../../../auth/lib/auth/userVisibility.js';
import { foreignIdentityScopedMemoryFilter } from '../../../core/lib/auth/memoryOwnership.js';
import { discoverableOrgWhere } from '../../../auth/lib/orgDiscoverability.js';
import { aiConfigReadScope } from '../aiConfigReadScope.js';
import { aiConfigOwnerKey, loadAiConfigOwners, type AiConfigOwnerRef } from '../aiConfigOwner.js';
import { composeAiConfigUrn } from '../entityRef/aiConfigRef.js';
import { AGENT_TASK_URN_PREFIX, servedAgentTaskUrn } from '../../../proj/lib/agentTasks/handle.js';

type AnyWhere = Record<string, unknown>;

export interface AdapterCtx {
  db: PrismaClient;
  principal: SearchPrincipal;
  /** Raw, trimmed query. */
  q: string;
  /** URN term with any `hrn:<type>:` prefix stripped. */
  urnTerm: string;
  /** The fields actually being searched (post-sniff or explicit). */
  fields: Set<SearchField>;
  /** Max candidate rows to fetch per entity before scoring. */
  cap: number;
  /** Sink for reduced-fidelity notes. */
  degraded: string[];
}

// ── Scope helpers ──────────────────────────────────────────────────────────

// org-scope narrowing (issue #463): when `orgScopeId` is set, AND it onto the
// access scope so it can only ever *narrow*, never widen (the Memory + Node
// slices; the org-rooted slices are confined via `orgIds` instead). When unset,
// the base `where` is returned untouched — no empty-`AND` wrapper.

/** Memory scope as a Memory `where` (used by the Memory slice + encrypted count). */
function memoryScopeWhere(p: SearchPrincipal): AnyWhere {
  const base: AnyWhere =
    p.accessibleMemoryIds !== null
      ? { id: { in: p.accessibleMemoryIds } }
      // Admin: everything except OTHER users' personal/private (034 carve-out)
      // AND other users' user-owned memories (spec 047 strict ownership).
      : {
          NOT: foreignIdentityScopedMemoryFilter(p.viewerUserId),
        };
  return p.orgScopeId ? { AND: [base, { organizationId: p.orgScopeId }] } : base;
}

/** Memory scope projected onto a Node `where`. */
function nodeScopeWhere(p: SearchPrincipal): AnyWhere {
  const base: AnyWhere =
    p.accessibleMemoryIds !== null
      ? { memoryId: { in: p.accessibleMemoryIds } }
      : {
          memory: {
            NOT: foreignIdentityScopedMemoryFilter(p.viewerUserId),
          },
        };
  return p.orgScopeId ? { AND: [base, { memory: { organizationId: p.orgScopeId } }] } : base;
}

// ── Predicate builders ──────────────────────────────────────────────────────

function pkPred(q: string): AnyWhere {
  return { id: q };
}

function urnPreds(column: string, urnTerm: string): AnyWhere[] {
  return urnSearchVariants(urnTerm).map((v) => searchContains(column, v) as AnyWhere);
}

function textPred(column: string, q: string): AnyWhere {
  return searchContains(column, q) as AnyWhere;
}

/**
 * A substring of memory.urn + ':' + loc is either wholly inside one column,
 * or crosses their separator. Try every separator of the normalized query as
 * that boundary: the memory must END with the left half and loc START with
 * the right half. No assumption about how many leading atoms were supplied.
 * Two-sided boundaries join the direct loc predicates; memory-only and
 * one-sided matches fill unused slots separately in searchNodes. Memory URNs
 * may still store the legacy double-colon spelling; loc is single-colon. Final scoring uses the shared
 * URN emitter.
 */
function nodeUrnPreds(urnTerm: string): { direct: AnyWhere[]; broad: AnyWhere[] } {
  const term = urnTerm.replace(/:+/g, ':');
  const direct: AnyWhere[] = [textPred('loc', term)];
  const broad: AnyWhere[] = [{ memory: { OR: urnPreds('urn', term) } }];
  for (let i = 0; i < term.length; i++) {
    if (term[i] !== ':') continue;
    const memoryTail = term.slice(0, i);
    const locHead = term.slice(i + 1);
    for (const variant of urnSearchVariants(memoryTail)) {
      // One-sided splits are real URN substrings, but can match an entire
      // memory or every loc prefix. Like #301, they must not flood the cap
      // before direct matches; keep them in the remaining-slot pool.
      (memoryTail && locHead ? direct : broad).push({ AND: [
        { memory: { urn: { endsWith: variant, mode: 'insensitive' } } },
        { loc: { startsWith: locHead, mode: 'insensitive' } },
      ] });
    }
  }
  return { direct, broad };
}

/**
 * Compute a node's full + bare canonical URN. `full` (hrn:node:…) is for
 * display; `bare` (root:mem:loc) is what we tier-match the urnTerm against, so
 * a node-URN query is anchored on the WHOLE URN — not just the loc, which would
 * false-match the same loc tail in unrelated memories. Returns null on a
 * malformed memory URN rather than crashing the whole search.
 */
function nodeUrnPair(memUrn: string | null | undefined, loc: string): { full: string; bare: string } | null {
  if (!memUrn) return null;
  try {
    const full = emitNodeUrnV2(memUrn, loc);
    const prefix = 'hrn:node:';
    return { full, bare: full.startsWith(prefix) ? full.slice(prefix.length) : full };
  } catch {
    return null;
  }
}

/**
 * v2 entity URN with the serve-on-failure fallback the search must not crash on:
 * an un-v2-able stored bare urn falls back to the raw stored value (mirrors the
 * old `canonicalUrn` try/catch posture).
 */
function safeEntityUrn(type: 'org' | 'memory' | 'agent' | 'app', bareUrn: string): string {
  try {
    return emitEntityUrnV2(type, bareUrn);
  } catch {
    return bareUrn;
  }
}

// ── Adapters ────────────────────────────────────────────────────────────────

async function searchOrganizations(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('urn')) preds.push(...urnPreds('urn', urnTerm));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (preds.length === 0) return [];

  // Spec 048: `isVisible` was dropped with the auto-personal org — every org is
  // now a real (listable) org. #610 (cor:acl:080:02): a NON-admin discovers own
  // member orgs OR any org with a public footprint (`discoverableOrgWhere`), so a
  // non-member can find a public org — hence NO early-return on empty orgIds.
  //   - non-admin (`orgIds !== null`): own member orgs OR any discoverable org.
  //   - admin (`orgIds === null`): every org (a superset of the above).
  const orgScope: Prisma.OrganizationWhereInput =
    principal.orgIds !== null
      ? { OR: [{ id: { in: principal.orgIds } }, discoverableOrgWhere()] }
      : {};

  const rows = await ctx.db.organization.findMany({
    where: {
      AND: [orgScope, { deletedAt: null }, { OR: preds }],
    } as Prisma.OrganizationWhereInput,
    select: { id: true, urn: true, name: true },
    take: ctx.cap,
  });

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: r.urn, tier: urnMatchTier(r.urn, urnTerm) },
      { field: 'name', value: r.name },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'organization',
      id: r.id,
      urn: safeEntityUrn('org', r.urn),
      name: r.name,
      description: null,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: r.id,
    });
  }
  return hits;
}

async function searchMemories(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('urn')) preds.push(...urnPreds('urn', urnTerm));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (fields.has('description')) preds.push(textPred('description', q));
  if (preds.length === 0) return [];

  const rows = await ctx.db.memory.findMany({
    where: {
      AND: [memoryScopeWhere(principal), { deletedAt: null }, { OR: preds }],
    } as Prisma.MemoryWhereInput,
    select: { id: true, urn: true, name: true, description: true, organizationId: true },
    take: ctx.cap,
  });

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: r.urn, tier: urnMatchTier(r.urn, urnTerm) },
      { field: 'name', value: r.name },
      { field: 'description', value: r.description },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'memory',
      id: r.id,
      urn: safeEntityUrn('memory', r.urn),
      name: r.name,
      description: r.description,
      matchedField: m.field,
      score: m.score,
      memoryId: r.id,
      organizationId: r.organizationId,
    });
  }
  return hits;
}

async function searchNodes(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  // #5169: identifier predicates (pk, the direct node-URN/loc matches, name) and text predicates (description,
  // content) are fetched apart, identifiers first; see the candidate fetch below.
  const identifierPreds: AnyWhere[] = [];
  const textPreds: AnyWhere[] = [];
  if (fields.has('pk')) identifierPreds.push(pkPred(q));
  let broadUrnPreds: AnyWhere[] = [];
  if (fields.has('urn')) {
    const urnPredicates = nodeUrnPreds(urnTerm);
    identifierPreds.push(...urnPredicates.direct);
    broadUrnPreds = urnPredicates.broad;
  }
  if (fields.has('name')) identifierPreds.push(textPred('name', q));
  if (fields.has('description')) textPreds.push(textPred('description', q));
  if (fields.has('content')) {
    // content is ciphertext on encrypted memories → restrict to plaintext rows.
    textPreds.push({ AND: [textPred('content', q), { memory: { isEncrypted: false } }] });
  }
  if (identifierPreds.length === 0 && textPreds.length === 0) return [];

  if (fields.has('content')) {
    const encCount = await ctx.db.memory.count({
      where: { AND: [memoryScopeWhere(principal), { deletedAt: null }, { isEncrypted: true }] } as Prisma.MemoryWhereInput,
    });
    if (encCount > 0) {
      ctx.degraded.push(
        `Content search skipped ${encCount} encrypted ${encCount === 1 ? 'memory' : 'memories'} — substring search cannot read encrypted content. Use semantic search (nodeSearch / hadron_find_nodes).`,
      );
    }
  }

  // Build select conditionally — `content: false` inside a Prisma select is
  // non-idiomatic; only add `content` when it's actually searched.
  const nodeSelect: Prisma.NodeSelect = {
    id: true,
    name: true,
    description: true,
    loc: true,
    memoryId: true,
    memory: { select: { urn: true, organizationId: true, isEncrypted: true } },
  };
  if (fields.has('content')) nodeSelect.content = true;

  // #1586: direct node-field and two-sided boundary matches take candidate slots
  // before memory-only and one-sided matches. A large memory whose address
  // contains a word must not crowd out a node named that word.
  // #5169 (cor:api:050:03): within the direct matches, the identifier candidates
  // (pk, direct node-URN/loc, name) take slots before the text candidates
  // (description, content), so more content mentions than the cap cannot crowd
  // out the node whose loc or name the query is. Each tier fills only the
  // remaining slots, so the total fetched/scored node budget stays ctx.cap (not
  // cap per tier), and every tier runs under the same scope, deleted and comment
  // filters. Scoring is unchanged: only which rows reach it.
  const rows: Prisma.NodeGetPayload<{ select: typeof nodeSelect }>[] = [];
  for (const tier of [identifierPreds, textPreds, broadUrnPreds]) {
    if (tier.length === 0 || rows.length >= ctx.cap) continue;
    const tierRows = await ctx.db.node.findMany({
      where: {
        // #1608 (cor:dmo:110:08) — global search is content only; comments are
        // searched by asking for them (findNodes contentScope COMMENTS/ALL).
        AND: [
          nodeScopeWhere(principal), { deletedAt: null }, { nodeType: { not: COMMENT_NODE_TYPE } },
          ...(rows.length > 0 ? [{ id: { notIn: rows.map((row) => row.id) } }] : []),
          { OR: tier },
        ],
      } as Prisma.NodeWhereInput,
      select: nodeSelect,
      take: ctx.cap - rows.length,
    });
    rows.push(...tierRows);
  }

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const np = nodeUrnPair(r.memory?.urn, r.loc);
    // Tier the urn match against the WHOLE node URN, not the loc — so a broad
    // loc-tail SQL prefilter hit in an unrelated memory scores 0 and is dropped.
    const urnTier = np ? urnMatchTier(np.bare, urnTerm) : 0;
    // Only score content when the memory is non-encrypted (matches the predicate).
    const contentVal =
      fields.has('content') && r.memory && !r.memory.isEncrypted
        ? ((r as { content?: string | null }).content ?? null)
        : null;
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: np?.bare ?? r.loc, tier: urnTier },
      { field: 'name', value: r.name },
      { field: 'description', value: r.description },
      { field: 'content', value: contentVal },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'node',
      id: r.id,
      urn: np?.full ?? null,
      name: r.name,
      description: r.description,
      matchedField: m.field,
      score: m.score,
      memoryId: r.memoryId,
      organizationId: r.memory?.organizationId ?? null,
    });
  }
  return hits;
}

async function searchAgents(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('urn')) preds.push(...urnPreds('urn', urnTerm));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (fields.has('description')) preds.push(textPred('description', q));
  if (preds.length === 0) return [];
  if (principal.orgIds !== null && principal.orgIds.length === 0) return [];

  const scope: AnyWhere[] = [{ deletedAt: null }, { OR: preds }];
  if (principal.orgIds !== null) {
    scope.push({ organizationId: { in: principal.orgIds } });
  }
  // Exclude other users' PERSONAL (creator-only draft) agents — mirrors the
  // Organization.agents resolver, which applies this carve-out by viewer
  // identity REGARDLESS of admin, so admin global search doesn't leak drafts.
  // #876 class sweep: same creator-keyed clause as Organization.agents — an
  // impersonated principal must not match the target's PERSONAL drafts.
  if (principal.viewerUserId && !principal.impersonationOrgId) {
    scope.push({ OR: [{ visibility: { not: 'PERSONAL' } }, { createdBy: principal.viewerUserId }] });
  } else {
    scope.push({ visibility: { not: 'PERSONAL' } });
  }

  const rows = await ctx.db.agent.findMany({
    where: { AND: scope } as Prisma.AgentWhereInput,
    select: { id: true, urn: true, name: true, description: true, organizationId: true },
    take: ctx.cap,
  });

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: r.urn, tier: urnMatchTier(r.urn, urnTerm) },
      { field: 'name', value: r.name },
      { field: 'description', value: r.description },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'agent',
      id: r.id,
      urn: safeEntityUrn('agent', r.urn),
      name: r.name,
      description: r.description,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: r.organizationId,
    });
  }
  return hits;
}

async function searchApps(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('urn')) preds.push(...urnPreds('urn', urnTerm));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (fields.has('description')) preds.push(textPred('description', q));
  if (preds.length === 0) return [];
  if (principal.orgIds !== null && principal.orgIds.length === 0) return [];

  const rows = await ctx.db.app.findMany({
    where: {
      AND: [
        principal.orgIds !== null ? { organizationId: { in: principal.orgIds } } : {},
        { deletedAt: null },
        { uninstalledAt: null }, // active rows only (021 FR-028 partial-unique URN)
        { OR: preds },
      ],
    } as Prisma.AppWhereInput,
    select: { id: true, urn: true, name: true, description: true, organizationId: true },
    take: ctx.cap,
  });

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const candidates: FieldCandidate[] = [
      { field: 'urn', value: r.urn, tier: urnMatchTier(r.urn, urnTerm) },
      { field: 'name', value: r.name },
      { field: 'description', value: r.description },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'app',
      id: r.id,
      urn: safeEntityUrn('app', r.urn),
      name: r.name,
      description: r.description,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: r.organizationId,
    });
  }
  return hits;
}

/** The most gated configs the URN leg reads per search; a URN is computed, so it is matched here, not in SQL. */
const AICONF_URN_SCAN_MAX = 2000;
const AICONF_URN_PREFIX = 'hrn:aiconf:';

/**
 * #3917: AiServiceConfig search. Every leg (urn, name, pk) sits behind the id
 * read's gate (`aiConfigReadScope`, the filter form of `requireAiConfigOwnerAdmin`),
 * applied in the candidate query so an unreadable config neither ranks, counts
 * toward `total`, nor takes a cap slot (cor:api:050:02/03; cor:urn:010:01 V63).
 * The URN is computed (cor:urn:010:01 point 3), so the urn leg composes it for
 * the gated rows and matches that.
 */
async function searchAiServiceConfigs(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  const wantUrn = fields.has('urn');
  const preds: AnyWhere[] = [];
  if (fields.has('pk')) preds.push(pkPred(q));
  if (fields.has('name')) preds.push(textPred('name', q));
  if (preds.length === 0 && !wantUrn) return [];

  const readable = await aiConfigReadScope(ctx.db, {
    viewerUserId: principal.viewerUserId,
    isPlatformAdmin: principal.isPlatformAdmin,
    orgIds: principal.orgIds,
    orgScopeId: principal.orgScopeId,
    impersonationOrgId: principal.impersonationOrgId,
  });
  if (!readable) return [];

  // AiServiceConfig has NO deletedAt (hard-deleted) — no soft-delete filter.
  const select = {
    id: true,
    name: true,
    organizationId: true,
    appId: true,
    agentId: true,
    hadronServerId: true,
    app: { select: { organizationId: true } },
    agent: { select: { organizationId: true } },
  } satisfies Prisma.AiServiceConfigSelect;
  type Row = Prisma.AiServiceConfigGetPayload<{ select: typeof select }>;

  const byId = new Map<string, Row>();
  if (preds.length > 0) {
    const rows = await ctx.db.aiServiceConfig.findMany({
      where: { AND: [readable, { OR: preds }] } as Prisma.AiServiceConfigWhereInput,
      select,
      take: ctx.cap,
    });
    for (const r of rows) byId.set(r.id, r);
  }
  if (wantUrn) {
    const rows = await ctx.db.aiServiceConfig.findMany({
      where: readable,
      select,
      orderBy: { id: 'asc' },
      take: AICONF_URN_SCAN_MAX + 1,
    });
    if (rows.length > AICONF_URN_SCAN_MAX) {
      rows.length = AICONF_URN_SCAN_MAX;
      ctx.degraded.push(`aiServiceConfig URN search read the first ${AICONF_URN_SCAN_MAX} readable configs only`);
    }
    for (const r of rows) byId.set(r.id, r);
  }
  const rows = [...byId.values()];

  const owners = await loadAiConfigOwners(
    ctx.db,
    rows.flatMap((r): AiConfigOwnerRef[] =>
      r.organizationId ? [{ ownerType: 'ORGANIZATION', ownerId: r.organizationId }]
      : r.appId ? [{ ownerType: 'APP', ownerId: r.appId }]
      : r.agentId ? [{ ownerType: 'AGENT', ownerId: r.agentId }]
      : r.hadronServerId ? [{ ownerType: 'HADRON_SERVER', ownerId: r.hadronServerId }]
      : [],
    ),
  );
  const urnOf = (r: Row): string | null => {
    const ref: AiConfigOwnerRef | null = r.organizationId ? { ownerType: 'ORGANIZATION', ownerId: r.organizationId }
      : r.appId ? { ownerType: 'APP', ownerId: r.appId }
      : r.agentId ? { ownerType: 'AGENT', ownerId: r.agentId }
      : r.hadronServerId ? { ownerType: 'HADRON_SERVER', ownerId: r.hadronServerId }
      : null;
    const info = ref ? owners.get(aiConfigOwnerKey(ref)) : undefined;
    if (!ref || !info) return null;
    // The reserved `server` root names THE SERVER ANSWERING: another server's config has no URN here.
    if (ref.ownerType === 'HADRON_SERVER') return info.current ? composeAiConfigUrn({ kind: 'server' }, r.name) : null;
    if (info.urn == null) return null;
    const kind = ref.ownerType === 'ORGANIZATION' ? 'org' : ref.ownerType === 'APP' ? 'app' : 'agent';
    return composeAiConfigUrn({ kind, urn: info.urn }, r.name);
  };

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const urn = urnOf(r);
    const candidates: FieldCandidate[] = [
      {
        field: 'urn',
        value: urn,
        tier: wantUrn && urn ? Math.max(urnMatchTier(urn.slice(AICONF_URN_PREFIX.length), urnTerm), urnMatchTier(urn, urnTerm)) as 0 | 1 | 2 | 3 : 0,
      },
      { field: 'name', value: r.name },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'aiServiceConfig',
      id: r.id,
      urn,
      name: r.name,
      description: null,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: r.organizationId ?? r.app?.organizationId ?? r.agent?.organizationId ?? null,
    });
  }
  return hits;
}

async function searchUsers(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, urnTerm, principal } = ctx;
  // Parity with the searchUsers query: authenticated viewer only.
  if (!principal.viewerUserId) return [];
  const wantName = fields.has('name');
  const wantPk = fields.has('pk');
  // A user's URN is hrn:user:<handle>, so URN matching is a match on the handle
  // column against the prefix-stripped urnTerm (#325).
  const wantUrn = fields.has('urn');
  if (!wantName && !wantPk && !wantUrn) return [];

  const preds: AnyWhere[] = [];
  if (wantPk) preds.push(pkPred(q));
  if (wantUrn) preds.push(...urnPreds('handle', urnTerm));
  if (wantName) {
    preds.push(textPred('name', q));
    preds.push(textPred('handle', q));
    preds.push(textPred('githubUsername', q));
    preds.push(textPred('email', q));
  }

  const rows = await ctx.db.user.findMany({
    where: { AND: [{ deletedAt: null }, { OR: preds }] } as Prisma.UserWhereInput,
    select: { id: true, name: true, handle: true, githubUsername: true, email: true },
    take: Math.min(ctx.cap, 20),
  });

  // #384: name/email are PII. For rows the viewer can't fully see (not a
  // co-member), drop name/email from BOTH the match candidates and the display
  // fallback — so a stranger can locate a user by handle/urn/githubUsername but
  // can't discover them by, or read back, their real name or email. handle and
  // githubUsername are public-ish identifiers and stay visible.
  const visCtx: UserVisibilityCtx = {
    db: ctx.db,
    userId: principal.viewerUserId ?? undefined,
    roles: principal.isPlatformAdmin ? ['ADMIN'] : undefined,
    // Impersonation: judge name/email co-membership within the shared org only.
    impersonation: principal.impersonationOrgId
      ? { orgId: principal.impersonationOrgId }
      : undefined,
  };

  // Resolve visibility for all candidate rows concurrently (each may hit the DB
  // for a co-membership check); the helper memoizes the viewer's orgs per visCtx.
  const visById = new Map<string, boolean>();
  await Promise.all(rows.map(async (r) => visById.set(r.id, await canSeeUserPersonalFields(visCtx, r.id))));

  const hits: GlobalSearchHit[] = [];
  for (const r of rows) {
    const canSee = visById.get(r.id) ?? false;
    const name = canSee ? r.name : null;
    const email = canSee ? r.email : null;
    const candidates: FieldCandidate[] = [
      // URN match tiers the handle against the urnTerm (the handle IS the slug).
      { field: 'urn', value: r.handle ?? '', tier: urnMatchTier(r.handle, urnTerm) },
      { field: 'name', value: name },
      { field: 'name', value: r.handle },
      { field: 'name', value: r.githubUsername },
      { field: 'name', value: email },
      { field: 'pk', value: r.id, tier: r.id === q ? 3 : 0 },
    ];
    const m = bestMatch(candidates, q, fields);
    if (!m) continue;
    hits.push({
      entityType: 'user',
      id: r.id,
      urn: userUrn(r.handle),
      // `email` is already null for non-visible rows, so this fallback can't leak.
      name: name ?? r.handle ?? r.githubUsername ?? email ?? null,
      description: null,
      matchedField: m.field,
      score: m.score,
      memoryId: null,
      organizationId: null,
    });
  }
  return hits;
}

/** Added to a task's score on an exact handle match: above a tie with an exact title (tier 3 x name weight). */
const EXACT_HANDLE_BOOST = 0.5;

export const taskSearchLimits = {
  /** Distinct Apps examined per page. */
  page: 100,
  /** Stop once this many Apps are admitted: the per-entity candidate cap bounds what they can contribute. */
  admittedApps: 200,
  /** Hard safety bound on Apps examined (denied ones included), so a broad query by a stranger stays bounded. */
  maxScanned: 10_000,
};

/** The next page of distinct App ids (ascending, after `after`) holding a task that matches. */
async function taskAppPage(db: PrismaClient, match: AnyWhere, after: string | null): Promise<{ appId: string }[]> {
  return db.agentTask.findMany({
    where: { AND: [match, after ? { appId: { gt: after } } : {}] } as Prisma.AgentTaskWhereInput,
    distinct: ['appId'],
    select: { appId: true },
    orderBy: { appId: 'asc' },
    take: taskSearchLimits.page,
  });
}

/**
 * One admission walk (#3945, #6013): distinct App ids holding a task that matches `match`, in App-id order, kept when the
 * read gate admits them, until `admittedApps` are admitted or the SHARED scan bound is spent. Denied Apps never count
 * against the admitted bound; only the scan bound stops a walk that keeps finding denied Apps.
 */
async function admitTaskApps(
  db: PrismaClient,
  match: AnyWhere,
  verdict: (appId: string) => Promise<boolean>,
  budget: { scanned: number },
): Promise<string[]> {
  const admitted: string[] = [];
  let after: string | null = null;
  while (admitted.length < taskSearchLimits.admittedApps && budget.scanned < taskSearchLimits.maxScanned) {
    const groups = await taskAppPage(db, match, after);
    const ok = await Promise.all(groups.map((g) => verdict(g.appId)));
    groups.forEach((g, i) => ok[i] && admitted.push(g.appId));
    budget.scanned += groups.length;
    if (groups.length < taskSearchLimits.page) break;
    after = groups[groups.length - 1]!.appId;
  }
  return admitted;
}

/** The scheme and type prefix a task URN query may carry; ignored like every other URN's (cor:api:050:01). */
const TASK_URN_PREFIX = /^(?:hrn|urn):+agenttask:+/i;

/**
 * #3950: the URN term a task is matched against: the query with any `hrn:`/`urn:` scheme and the `agenttask` type
 * stripped (the legacy types are already stripped upstream by `urnSearchTerm`), its separators collapsed to one `:`.
 * It is compared with the BARE served URN `<root>:<slug>:<handle>`, as every other kind's urn is.
 *
 * Not lower-cased here (#5977): `urnMatchTier` lower-cases its term and every SQL predicate is case-insensitive.
 * Two cases (decided and pinned in #5977, F3): a scheme-qualified `hrn:agenttask:` / `urn:agenttask:` prefix is removed (cor:api:050 names the
 * scheme prefix; the type goes with it), and a bare `agenttask:<…>` term is NOT: it is searched as the text it is and matches only a urn that contains it.
 */
export function taskUrnTerm(urnTerm: string): string {
  return urnTerm.trim().replace(TASK_URN_PREFIX, '').replace(/:+/g, ':');
}

/** The bare form (`<root>:<slug>:<handle>`) of a served task URN; null when none is served. */
function bareTaskUrn(servedUrn: string | null): string | null {
  return servedUrn === null ? null : servedUrn.slice(AGENT_TASK_URN_PREFIX.length);
}

/**
 * #3950 (cor:api:050:01): the SQL pre-filter for a task URN substring, refined in JS against the served URN. The bare
 * served URN is `A + ':' + H`, the App's stored urn and the handle, and a handle holds no colon. So a substring either
 * lies inside H (the term has no colon), or crosses the A/H separator at the term's LAST colon (A ends with the left part,
 * H starts with the right part), or lies inside `A + ':'` (every task of that App). The first two are DIRECT; the third
 * is App-only and BROAD: it fills only the candidate slots the direct matches leave (the #3584 budget class,
 * hrn:node:hadronmemory.com:hadron-server:findings:computed-urn-substring-crosses-storage-boundary).
 */
function taskUrnPreds(term: string): { direct: AnyWhere[]; broad: AnyWhere[] } {
  if (term.length === 0) return { direct: [], broad: [] };
  const last = term.lastIndexOf(':');
  if (last === -1) {
    return { direct: [textPred('handle', term)], broad: [{ app: { OR: urnPreds('urn', term) } }] };
  }
  const appTail = term.slice(0, last);
  const handleHead = term.slice(last + 1);
  const direct: AnyWhere[] = urnSearchVariants(appTail).map((v) => ({
    AND: [
      v.length > 0 ? { app: { urn: { endsWith: v, mode: 'insensitive' } } } : {},
      searchStartsWith('handle', handleHead) as AnyWhere,
    ],
  }));
  // Inside `A + ':'`: a term ending in a trailing colon lies inside A (its left part is a SUBSTRING of A, not a suffix:
  // the match is `contains`, and the rows it admits are refined in JS); otherwise the whole term lies inside A.
  const insideApp = handleHead.length === 0 ? appTail : term;
  const broad: AnyWhere[] = insideApp.length > 0 ? [{ app: { OR: urnPreds('urn', insideApp) } }] : [];
  return { direct, broad };
}

/**
 * #3945 (cor:api:050:02): tasks match on title and handle, both under `name` (case-insensitive substring), an exact
 * handle ranking first. #3950: and on the SERVED task URN under `urn` (separator-agnostic substring, scheme ignored), the
 * hit carrying that URN. The per-App read gate runs on every App BEFORE a task becomes a candidate, so an unreadable task
 * is indistinguishable from a missing one in hits, ranking and `total`, by name or by URN. No gate (MCP, a userless
 * caller) or neither `name` nor `urn` searched ⇒ nothing.
 */
async function searchAgentTasks(ctx: AdapterCtx): Promise<GlobalSearchHit[]> {
  const { fields, q, principal } = ctx;
  const gate = principal.taskReadGate;
  if (!gate || !(fields.has('name') || fields.has('urn'))) return [];
  const urnTerm = taskUrnTerm(ctx.urnTerm);
  const urn = fields.has('urn') ? taskUrnPreds(urnTerm) : { direct: [], broad: [] };
  const direct: AnyWhere[] = [...(fields.has('name') ? [textPred('title', q), textPred('handle', q)] : []), ...urn.direct];
  if (direct.length === 0 && urn.broad.length === 0) return [];
  const appScope: AnyWhere =
    principal.orgScopeId || principal.taskAppScope
      ? {
          app: {
            AND: [
              ...(principal.orgScopeId ? [{ organizationId: principal.orgScopeId }] : []),
              ...(principal.taskAppScope ? [principal.taskAppScope] : []),
            ],
          },
        }
      : {};
  // #6013: admission is direct-first. Apps holding a direct candidate are admitted by their own walk; Apps matching on
  // the App part of the URN alone (broad) are walked only for the room the direct candidates leave, so a crowd of them
  // can never take an admitted-App slot from a direct match. Both walks share one scan bound and one verdict per App.
  const budget = { scanned: 0 };
  const verdicts = new Map<string, Promise<boolean>>();
  const verdict = (appId: string): Promise<boolean> => {
    let v = verdicts.get(appId);
    if (!v) {
      v = Promise.resolve()
        .then(() => gate(appId))
        .catch((e: unknown) => {
          // A typed refusal reads as denied (never a signal); a database or programming failure must not read as "not allowed".
          if (e instanceof GraphQLError) return false;
          throw e;
        });
      verdicts.set(appId, v);
    }
    return v;
  };
  const admit = (preds: AnyWhere[]) => admitTaskApps(ctx.db, { AND: [appScope, { OR: preds }] }, verdict, budget);

  const select = { id: true, handle: true, title: true, appId: true, app: { select: { organizationId: true, urn: true } } } as const;
  const admittedDirect = direct.length > 0 ? await admit(direct) : [];
  const inDirect = { appId: { in: admittedDirect } };
  const [exact, rows] = await Promise.all([
    fields.has('name') && admittedDirect.length > 0
      ? ctx.db.agentTask.findMany({
          where: { AND: [inDirect, appScope, { handle: { equals: q, mode: 'insensitive' } }] } as Prisma.AgentTaskWhereInput,
          select,
          orderBy: { id: 'asc' },
          take: ctx.cap,
        })
      : Promise.resolve([]),
    admittedDirect.length > 0
      ? ctx.db.agentTask.findMany({
          where: { AND: [inDirect, appScope, { OR: direct }] } as Prisma.AgentTaskWhereInput,
          select,
          orderBy: { id: 'asc' },
          take: ctx.cap,
        })
      : Promise.resolve([]),
  ]);
  const fetched = new Map<string, (typeof rows)[number]>();
  for (const r of [...exact, ...rows]) if (!fetched.has(r.id)) fetched.set(r.id, r);
  // App-only URN matches fill only what the direct candidates left of the budget.
  const room = ctx.cap - fetched.size;
  const admittedBroad = room > 0 && urn.broad.length > 0 ? await admit(urn.broad) : [];
  if (admittedBroad.length > 0) {
    const broad = await ctx.db.agentTask.findMany({
      where: {
        AND: [{ appId: { in: admittedBroad } }, appScope, { OR: urn.broad }, { id: { notIn: [...fetched.keys()] } }],
      } as Prisma.AgentTaskWhereInput,
      select,
      orderBy: { id: 'asc' },
      take: room,
    });
    for (const r of broad) fetched.set(r.id, r);
  }

  const hits: GlobalSearchHit[] = [];
  for (const r of fetched.values()) {
    const servedUrn = r.handle === null ? null : servedAgentTaskUrn(r.app.urn, r.handle);
    const bare = bareTaskUrn(servedUrn);
    const m = bestMatch(
      [
        { field: 'name', value: r.title },
        { field: 'name', value: r.handle },
        // Matched against the served URN only (cor:urn:010:01's one emission): no served URN, no URN match.
        { field: 'urn', value: bare, tier: bare === null ? 0 : urnMatchTier(bare, urnTerm) },
      ],
      q,
      fields,
    );
    if (!m) continue;
    hits.push({
      entityType: 'agentTask',
      id: r.id,
      urn: servedUrn,
      name: r.title,
      description: null, // pinned for this slice
      matchedField: m.field,
      // An exact handle (ignoring case) outranks every other match, an exact title included (cor:api:050:02).
      score:
        fields.has('name') && r.handle !== null && r.handle.toLowerCase() === q.toLowerCase() ? m.score + EXACT_HANDLE_BOOST : m.score,
      memoryId: null,
      organizationId: r.app.organizationId,
      handle: r.handle,
    });
    if (hits.length >= ctx.cap) break;
  }
  return hits;
}

export const ADAPTERS: Record<SearchEntityType, (ctx: AdapterCtx) => Promise<GlobalSearchHit[]>> = {
  organization: searchOrganizations,
  memory: searchMemories,
  node: searchNodes,
  agent: searchAgents,
  app: searchApps,
  aiServiceConfig: searchAiServiceConfigs,
  user: searchUsers,
  agentTask: searchAgentTasks,
};
