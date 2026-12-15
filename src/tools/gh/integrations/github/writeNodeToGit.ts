import { confinedCheckoutPath, preflightCheckoutTree, writeCheckoutFile, removeCheckoutPath, removeCheckoutFile } from '../localFs/confinedCheckoutPath.js';
import { stringify } from 'yaml';
import { withMirrorCheckout } from './gitMirrorCheckout.js';
import { db as defaultDb } from '../../../../shared/integrations/db/client.js';
import { isCiphertext } from '../../../../shared/lib/crypto.js';
import {
  preserveUnmanagedFrontmatter,
  nodeFilePath,
  orphanedLegacyPaths,
  readNodeFileId,
} from './nodeFrontmatter.js';
import { buildNodeFrontmatter } from '../../../../modules/core/lib/nodeFrontmatterBuilders.js';
import { legacySidecarEdgesFile, removeLegacySidecar } from './legacySidecar.js';

export interface NodeForGit {
  id: string;
  loc: string;
  name: string;
  /** Node type (info/data/task/record/…). Exported as `type` for non-`info`;
   *  the importer reads it back as `isLink: type === 'link'`, so it must
   *  round-trip. */
  nodeType?: string | null;
  /** #725 — collection discriminator; round-tripped via frontmatter `objectType`. */
  objectType?: string | null;
  alias?: string | null;
  description?: string | null;
  /** Paragraph-length summary. Spec 031. Written to YAML frontmatter as `abstract`. */
  abstract?: string | null;
  /** Spec 032 — fingerprint exported alongside `abstract` so the
   *  round-trip preserves the staleness signal byte-for-byte. Omitted
   *  from YAML frontmatter when null (consistent with `abstract`). */
  abstractOriginHash?: string | null;
  /** SHA256(yaml+md)[0:8] change-detection hash. Importer-consumed, so it
   *  must be exported or a re-sync nulls it. */
  contentHash?: string | null;
  content?: string | null;
  tags: string[];
  /** Sort order among siblings; exported for a faithful mirror. */
  seq?: number | null;
  /** Node-level structured JSON; exported for a faithful mirror. */
  data?: unknown;
  properties?: unknown;
  /**
   * #1218 — the governed signals. REQUIRED, not optional, and that is the
   * mechanism rather than a style choice (@copilot, @codex P1 on PR #1221):
   * optional properties let a producer omit them silently, which is exactly
   * how the incremental mirror path kept emitting ungoverned files while the
   * bulk path was wired. Required means a new `NodeForGit` producer fails to
   * COMPILE until it decides, which is the opt-out-not-opt-in rule this change
   * is about, enforced by the one thing that cannot forget.
   */
  role: string | null;
  isRunnable: boolean | null;
  /** Required so every incremental producer decides the server-set marker. */
  isPlaceholder: boolean;
  /** #1328 — required for the #1218 reason: the incremental path must not silently drop a verified claim. */
  authorshipKind: string | null;
  authoredByTask: string | null;
  authoredByRevision: number | null;
  outgoingEdges: Array<{
    /** `INCLUDE` edges are derived from content and never mirrored (#2040). */
    governedKind?: string | null;
    target: { id: string; loc?: string | null };
    name: string | null;
    /** The edge's own loc (spec 037), emitted as `edgeLoc`. A scalar column on
     *  the Prisma edge row, so it's returned by default wherever the edge is
     *  loaded — no explicit select needed on either git path. */
    loc?: string | null;
    description?: string | null;
    data?: unknown;
    isRunnable?: boolean | null;
    /** JSONLogic gating expression; null when the edge always fires. */
    condition?: unknown;
    /** Resolution-order hook (lower fires first), DB default 0. */
    priority?: number | null;
  }>;
}

/** Reserved at-rest envelopes never belong in a plaintext Git payload. */
export function nodePayloadHasCiphertext(node: Pick<NodeForGit, 'content' | 'abstract' | 'data'>): boolean {
  if (isCiphertext(node.content) || isCiphertext(node.abstract)) return true;
  const data = node.data;
  return data != null && typeof data === 'object' && !Array.isArray(data) &&
    Object.keys(data).length === 1 && typeof (data as { __enc?: unknown }).__enc === 'string';
}

/**
 * Reshape a checkout's working tree so `node`'s file reflects the DB row.
 *
 * Writes one self-contained frontmatter markdown file per node (props + edges
 * inline; no README, no edge sidecar) via the shared `nodeFrontmatterBuilders` builders,
 * and clears the legacy paths the node may still occupy from the old export
 * format. Pure filesystem work — no git, no commit — so a caller that reshapes
 * SEVERAL nodes (the move mirror) can batch them into one commit. Returns
 * false for a ciphertext-shaped payload without touching the filesystem.
 */
/** Async mirror callers supply the same-memory live-child decision under the checkout lock (#3507).
 * Pure file fixtures default to legacy cleanup; a disk id alone cannot distinguish a stale parent README. */
export function writeNodeFile(localPath: string, node: NodeForGit, memoryUrn: string | undefined, hasLiveReadmeChild: boolean): boolean;
export function writeNodeFile(localPath: string, node: NodeForGit, memoryUrn?: string, hasLiveReadmeChild = false): boolean {
  // #1273: inspect the actual payload, independently of raced memory flags
  // or key probes. Refuse before writes OR legacy-path cleanup.
  if (nodePayloadHasCiphertext(node)) {
    console.warn(`[git-mirror] Deferring node write for node ${node.id}: ciphertext payload`);
    return false;
  }
  // A node — leaf or parent — is one self-contained `<...loc>.md` (children
  // live in the sibling `<seg>/` folder); edges are inline in the frontmatter
  // `nodes:` array, no sidecar.
  preflightNodeFile(localPath, node.loc, memoryUrn);
  const mdPath = nodeFilePath(localPath, node.loc, memoryUrn);

  // Build frontmatter (shared builder — keeps this incremental path and the
  // bulk pushMemoryToGit path emitting the exact same fields, edges included).
  // Every importer-consumed field (abstract, abstractOriginHash, contentHash,
  // type, nodes) is emitted when set, or a re-sync would null it; see
  // nodeFrontmatterBuilders.ts.
  const frontmatter = buildNodeFrontmatter({
    id: node.id,
    name: node.name,
    nodeType: node.nodeType,
    objectType: node.objectType,
    alias: node.alias,
    description: node.description,
    abstract: node.abstract,
    abstractOriginHash: node.abstractOriginHash,
    contentHash: node.contentHash,
    tags: node.tags,
    seq: node.seq,
    data: node.data,
    properties: node.properties,
    // #1218 — the incremental mirror path emits them too. Wiring only
    // `pushMemoryToGit` left ordinary writes and moves producing files with no
    // governed signals, so a memory restored from that repo lost governance
    // through the path it is written by most often.
    role: node.role,
    isRunnable: node.isRunnable,
    isPlaceholder: node.isPlaceholder,
  }, node.outgoingEdges);
  preserveUnmanagedFrontmatter(frontmatter, mdPath, localPath);

  const fmYaml = stringify(frontmatter, { lineWidth: 0 }).trim();
  const body = node.content ?? '';
  writeCheckoutFile(localPath, mdPath, `---\n${fmYaml}\n---\n\n${body}\n`);

  // Remove any leftover old-format files for this node (parent `README.md` +
  // edge sidecar dir) so a migrating repo reshapes cleanly and a stale sidecar
  // can't mask the inline edges on re-import. `git add -A` stages the
  // deletions. Skipped for the root, whose file IS README.md.
  if (node.loc !== '' && mdPath === nodeFilePath(localPath, node.loc)) {
    const legacy = orphanedLegacyPaths(localPath, node.loc);
    // Xan #3507: only a live <loc>:README in THIS memory protects the path. A stale/id-less parent can overwrite on sync.
    if (!hasLiveReadmeChild) removeCheckoutFile(localPath, legacy.readme);
    removeLegacySidecar(legacy.sidecar, localPath);
  }
  return true;
}

/**
 * Remove the files node `expectedNodeId` occupies at `loc` — the current
 * `<...loc>.md` and the legacy `<...loc>/README.md` — from a checkout's working
 * tree, plus the edge sidecar if either was actually removed. Returns whether
 * anything went.
 *
 * The counterpart of {@link writeNodeFile}, for the address a node has LEFT
 * (#1095): without it a moved node's stale file stays in the repo, and the next
 * repo-wins sync re-mints it as a duplicate of a node that now lives elsewhere.
 *
 * **A file is removed only if its frontmatter names `expectedNodeId`.** The move
 * mirror is fire-and-forget, so by the time it runs, the vacated loc may already
 * be occupied by a DIFFERENT node whose own mirror wrote that exact path — and
 * deleting THAT would erase a live node from the repo and let the next
 * repo-wins sync act on the absence (PR #1098 review, Codex P1). A file with a
 * different id, no id, or unreadable frontmatter is left alone: leaving a stale
 * file costs a duplicate node on the next sync, which is recoverable; deleting
 * a live one is not.
 *
 * The node's own child DIRECTORY is deliberately never removed — a descendant
 * that did not move still lives there.
 *
 * `loc` is never the empty-loc root here: a memory's root node cannot be moved.
 */
export function removeNodeFile(localPath: string, loc: string, expectedNodeId: string, memoryUrn?: string): boolean {
  if (loc === '') return false;
  preflightNodeFile(localPath, loc, memoryUrn);
  const legacy = orphanedLegacyPaths(localPath, loc);
  let removed = false;
  for (const path of [nodeFilePath(localPath, loc, memoryUrn), legacy.readme]) {
    if (readNodeFileId(path, localPath) !== expectedNodeId) continue;
    removeCheckoutPath(localPath, path);
    removed = true;
  }
  // The sidecar belongs to whichever file we just took; it stays if we took none.
  if (removed) removeLegacySidecar(legacy.sidecar, localPath);
  return removed;
}

/**
 * Write a node to the appropriate git repo and branch, then push.
 * Fire-and-forget safe — errors are logged, not thrown.
 */
type RetryWriteOptions = Pick<Parameters<typeof withMirrorCheckout>[0], 'db' | 'retry' | 'beforeGit'>;
// An identity-only retry MUST supply its in-lock loader; ordinary writers retain the full-payload API.
export function writeNodeToGit(
  node: Pick<NodeForGit, 'id'>, ownerRepo: string, clientId: string | null | undefined, memoryId: string,
  refresh: () => Promise<NodeForGit | null>, retryOptions: RetryWriteOptions,
): Promise<void>;
export function writeNodeToGit(
  node: NodeForGit, ownerRepo: string, clientId?: string | null, memoryId?: string,
  refresh?: () => Promise<NodeForGit | null>,
): Promise<void>;
export async function writeNodeToGit(
  node: NodeForGit | Pick<NodeForGit, 'id'>,
  ownerRepo: string,
  clientId?: string | null,
  memoryId?: string,
  refresh?: () => Promise<NodeForGit | null>,
  retryOptions: RetryWriteOptions = {},
): Promise<void> {
  await withMirrorCheckout(
    {
      ...retryOptions,
      memoryId,
      ownerRepo,
      clientId,
      commitSubject: `Update node ${'loc' in node ? node.loc : node.id}`,
      logPrefix: '[writeNodeToGit]',
      // #430: a failed attempt leaves this node's WRITE obligation. Every caller (the node.written event, edge-source
      // announcements, recovery, merges, search-replace) reaches the repository through here, so none needs an edit.
      obligations: [{ nodeId: node.id, kind: 'WRITE' }],
    },
    async ({ localPath, memoryUrn, memoryId: checkoutMemoryId }) => {
      // The node.written subscriber supplies a loader. It must run AFTER the
      // checkout lock is acquired: a snapshot taken while waiting could land
      // after a newer write and roll the Git file backwards.
      const latest = refresh ? await refresh() : ('loc' in node ? node : null);
      if (!latest) return false;
      if (!checkoutMemoryId) throw new Error('Mirror checkout omitted memory identity');
      const child = latest.loc ? await (retryOptions.db ?? defaultDb).node.findFirst({
        where: { memoryId: checkoutMemoryId, loc: latest.loc + ':README', deletedAt: null }, select: { id: true },
      }) : null;
      return writeNodeFile(localPath, latest, memoryUrn, child !== null);
    },
  );
}

/** Complete preflight before writes or a caller's checkpoint. */
export function preflightNodeFile(localPath:string, loc:string, memoryUrn?:string):void {
  confinedCheckoutPath(localPath,nodeFilePath(localPath,loc,memoryUrn));
  if(loc !== '') {
    const legacy=orphanedLegacyPaths(localPath,loc);
    preflightCheckoutTree(localPath,legacy.readme);
    // Only the bounded sidecar file can change; reserved/unrelated content stays untouched.
    legacySidecarEdgesFile(legacy.sidecar, localPath);
  }
}
