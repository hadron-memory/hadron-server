import { mirroredAuthoredWith } from './authoringAttestation.js';

/**
 * The node fields the git frontmatter exporter serializes. Structurally
 * satisfied by both a Prisma `Node` (the bulk `pushMemoryToGit` path) and the
 * hand-built `NodeForGit` (the incremental `writeNodeToGit` path) — sharing one
 * builder is what keeps those two paths from drifting on what lands on disk.
 *
 * They HAD drifted: the bulk path dropped `abstract` / `abstractOriginHash`
 * while the incremental path dropped `seq`, and neither wrote `contentHash`,
 * `type`, `data`, or `properties`. The dropped importer-consumed fields
 * (`abstract`, `abstractOriginHash`, `contentHash`, `type`) were the dangerous
 * ones — see `buildNodeFrontmatter`.
 */
export interface FrontmatterNodeFields {
  id: string;
  name: string;
  nodeType?: string | null;
  objectType?: string | null;
  alias?: string | null;
  description?: string | null;
  abstract?: string | null;
  abstractOriginHash?: string | null;
  contentHash?: string | null;
  tags: string[];
  seq?: number | null;
  data?: unknown;
  properties?: unknown;
  /**
   * #1218 — the governed signals (`governedSignals.ts`). Emitted ONLY when set,
   * like every other optional key here, which is what keeps this change off
   * every existing mirrored file: today exactly one live node carries a role,
   * so nothing else re-exports with a new key and no memory sees a mass diff.
   * `runnable` matches the key the edge codec already uses.
   */
  role?: string | null;
  isRunnable?: boolean | null;
  /** Server-set reserved-citation state; false is the ordinary-node default. */
  isPlaceholder?: boolean;
  /** #1328 — the stored stamp. A verified TASK stamp exports as `authoredWith`. */
  authorshipKind?: string | null;
  authoredByTask?: string | null;
  authoredByRevision?: number | null;
}

/**
 * An outgoing edge as needed for the inline `nodes:` frontmatter — the target
 * node (id + loc), the relationship name, and the gating state. Both export
 * paths fetch `outgoingEdges` with the full target node included (and all the
 * edge's scalar columns), so `loc`, `condition`, and `priority` are available
 * at runtime.
 */
export interface EdgeForGit {
  /** `INCLUDE` marks an edge derived from an include tag (#2040); it is never mirrored (the tag in the content is the source). */
  governedKind?: string | null;
  target: { id: string; loc?: string | null };
  /** Relationship name (was `label`); emitted on the `rel` key for back-compat. */
  name: string | null;
  /** The edge's OWN loc (its identity, spec 037) — emitted as `edgeLoc`, distinct
   *  from `target.loc`. Carried so a standalone export round-trips the edge's
   *  identity; emitted only when set. */
  loc?: string | null;
  /** Edge description (spec 037); an empty string is distinct from null. */
  description?: string | null;
  /** Edge JSON metadata; emitted when non-null so a fresh import can restore it. */
  data?: unknown;
  /** Whether the edge is runnable (spec 037); emitted (as `runnable: true`) only
   *  when true — false is the DB default and is omitted. */
  isRunnable?: boolean | null;
  /** JSONLogic gating expression; null/undefined when the edge always fires.
   *  Emitted only when set, so an always-fires edge stays uncluttered. */
  condition?: unknown;
  /** Resolution-order hook (lower fires first), DB default 0. Emitted only
   *  when non-zero (omit-on-default), matching the importer's read-back. */
  priority?: number | null;
}

/**
 * Build the YAML-frontmatter object for a node's exported markdown file.
 *
 * Single source of truth shared by both git export paths so they can never
 * diverge on which fields are written.
 *
 * **Round-trip invariant — the load-bearing rule.** Every field the importer
 * (`loadNodeFromFs` → `syncGraphFromGithub`) reads back MUST be emitted here
 * when set: `abstract`, `abstractOriginHash`, `contentHash`, `type`, and the
 * server-set `placeholder` marker
 * (consumed as `isLink: type === 'link'`). The importer upserts each as
 * `field ?? null`, so a field missing from the exported frontmatter is
 * actively NULLED on the next sync — i.e. omitting `abstract` here silently
 * wipes every abstract on re-import. That regression is exactly what this
 * builder closes.
 *
 * `seq`, `data`, and `properties` are not consumed by the importer today
 * (they're preserved untouched on re-import of an existing node), but they're
 * real node state, so they're emitted for a faithful, reviewable mirror.
 *
 * Outgoing edges are emitted inline as the `nodes:` array (see
 * `buildEdgeFrontmatter`) rather than in a separate `.<seg>/edges.yaml`
 * sidecar, so a node is one self-contained file. The importer reads `nodes:`
 * directly (`loadNodeFromFs`), so this round-trips. `nodes:` is importer-
 * consumed but is naturally omitted when empty (no edges → no key), which the
 * importer reads as "no edges" — correct.
 *
 * Omit-on-default convention (matches the rest of the codebase): nullish /
 * empty values are left out so absent-in-YAML == default-in-DB. `type` is
 * omitted for the default `info` so the common case stays uncluttered (absent
 * == info, which is also how the importer reads it).
 */
export function buildNodeFrontmatter(
  node: FrontmatterNodeFields,
  outgoingEdges: EdgeForGit[] = [],
): Record<string, unknown> {
  const frontmatter: Record<string, unknown> = { name: node.name, id: node.id };
  if (node.alias) frontmatter.alias = node.alias;
  if (node.nodeType && node.nodeType !== 'info') frontmatter.type = node.nodeType;
  // #725 — collection discriminator; importer-consumed, so round-trip it.
  if (node.objectType) frontmatter.objectType = node.objectType;
  if (node.description) frontmatter.description = node.description;
  // Importer-consumed → must round-trip or a re-import nulls them.
  if (node.abstract) frontmatter.abstract = node.abstract;
  if (node.abstractOriginHash != null) frontmatter.abstractOriginHash = node.abstractOriginHash;
  if (node.contentHash) frontmatter.contentHash = node.contentHash;
  if (node.tags.length > 0) frontmatter.tags = node.tags;
  if (node.seq != null) frontmatter.seq = node.seq;
  // #1218 — governed signals, importer-consumed, so they must round-trip or a
  // memory rebuilt from its mirror arrives ungoverned (#1205). Emitted when
  // NON-NULL: an absent key means "no opinion" on import and preserves the
  // stored value, which is what makes this safe to ship against mirrors that
  // predate it.
  //
  // NON-NULL, not truthy (@copilot, PR #1221). `Node.isRunnable` is nullable
  // and `false` is observable SEPARATELY from null — `findNodes(isRunnable:
  // false)` matches only explicitly-false rows and deliberately excludes the
  // nulls — so a truthy test rebuilt an explicitly-non-runnable node as null
  // and never updated an existing row to the repo's `false`. **This is where
  // nodes differ from EDGES**, three functions down, which omit `runnable:
  // false` on purpose: an edge's column is not nullable in practice, so false
  // and absent are the same state there and emitting it would only break
  // byte-compatibility with the CLI's export. On a node they are two states.
  //
  // Free to ship: 25 live nodes carry `isRunnable: false` and NONE of them is
  // mirrored (measured), so no file on disk gains a key today.
  if (node.role != null) frontmatter.role = node.role;
  // #1328 — a verified task stamp round-trips as `task@revision`, for the next
  // hand edit to restate or bump. Never a person's stamp: it is not a claim.
  const authoredWith = mirroredAuthoredWith(node);
  if (authoredWith) frontmatter.authoredWith = authoredWith;
  if (node.isRunnable != null) frontmatter.runnable = node.isRunnable;
  // #1477 — only the positive server-owned reservation needs an on-disk key.
  // Older mirrors with no key leave a stored placeholder alone on re-sync.
  if (node.isPlaceholder === true) frontmatter.placeholder = true;
  // Node-level JSON — not importer-consumed yet, but part of a faithful mirror.
  if (node.data != null) frontmatter.data = node.data;
  if (node.properties != null) frontmatter.properties = node.properties;
  // Edges last, so the human-readable header (name/description/abstract) stays
  // on top. Omitted entirely when there are none.
  if (outgoingEdges.length > 0) frontmatter.nodes = buildEdgeFrontmatter(outgoingEdges);
  return frontmatter;
}

/**
 * Build the inline `nodes:` edge array for a node's frontmatter.
 *
 * Field order and keys match the CLI's `nodedoc` edgeEntry (the codec behind
 * `hadron node export` / `hadron node import`) so an exported file is
 * byte-identical to the CLI and the two never drift:
 *
 *   `id, loc, rel, edgeLoc, description, data, runnable, condition, priority`
 *
 * `id` is the target node (the importer keys off `e.id ?? e.target`); `loc` is
 * the target's human-readable citation (readability); `rel` is the edge name
 * (empty string for a null name, never omitted); `edgeLoc` is the edge's OWN
 * loc. The omit-on-default rules are: `loc`/`edgeLoc` when set,
 * `description` when non-null (including `''`), `data` when non-null,
 * `runnable` only when true (false is the DB default), `condition` only when
 * non-null, and `priority` only when non-zero. The CLI's `edgeEntry` needs the
 * corresponding shape for canonical-byte parity (#1479).
 *
 * Historical note: the server previously emitted `isRunnable` and no `edgeLoc`,
 * which silently diverged from the CLI export — this builder is now the single
 * shared shape (the importer reads `runnable` with an `isRunnable` fallback for
 * already-pushed mirrors). Supersedes the old `.<seg>/edges.yaml` sidecar.
 *
 * Defensive: `target` is a required FK, so a loaded edge always has one — but
 * an edge with a missing target can't be serialized (no id to write), so it's
 * skipped rather than allowed to throw and abort the whole sync/push.
 */
export function buildEdgeFrontmatter(outgoingEdges: EdgeForGit[]): Array<Record<string, unknown>> {
  return outgoingEdges
    .filter((e) => e && e.target && e.governedKind !== 'INCLUDE')
    .map((e) => {
      const entry: Record<string, unknown> = { id: e.target.id };
      if (e.target.loc) entry.loc = e.target.loc;
      entry.rel = e.name ?? '';
      if (e.loc) entry.edgeLoc = e.loc;
      if (e.description != null) entry.description = e.description;
      if (e.data != null) entry.data = e.data;
      // `runnable` only when true (CLI omit-when-false). For an EDGE, false and
      // null are the same "not runnable" state — nothing distinguishes them (only
      // Node.isRunnable filtering treats false specially), and the CLI's edge
      // model has no null. So an explicit-false edge collapsing to null on a sync
      // round-trip is inert; emitting `runnable: false` would instead break the
      // byte-for-byte parity with `hadron node export` that this builder exists for.
      if (e.isRunnable) entry.runnable = true;
      if (e.condition != null) entry.condition = e.condition;
      if (typeof e.priority === 'number' && e.priority !== 0) entry.priority = e.priority;
      return entry;
    });
}
