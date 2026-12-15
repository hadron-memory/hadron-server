import { preflightNodeFile } from './writeNodeToGit.js';
import { refuseStagedCheckoutLinks } from './stagedCheckoutLinks.js';
import { UnsafeCheckoutPathError, confinedCheckoutPath, checkoutPathExists, ensureCheckoutDirectory, writeCheckoutFile, removeCheckoutPath, removeCheckoutFile } from '../localFs/confinedCheckoutPath.js';
import { createDecipheriv } from 'crypto';
import { join, dirname } from 'path';
import { stringify } from 'yaml';
import { GRAPHS_PATH } from '../../../../shared/config.js';
import { pathUnderGraphsRoot, ProjectionPathError } from '../localFs/pathUnderGraphsRoot.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { getInstallationToken, toHttpsUrl } from './githubApp.js';
import { prepareWriteBranch, unpublishedCommitCount } from './gitBranch.js';
import { execGit } from './execGit.js';
import { validateMemorySource, GitSourceError } from '../../lib/gitSource.js';
import { deserializeTags } from '../../../../shared/integrations/db/provider.js';
import {
  buildNodeFrontmatter,
  preserveUnmanagedFrontmatter,
  nodeFilePath,
  orphanedLegacyPaths,
} from './nodeFrontmatter.js';
import { InvalidRootMemoryError, rootLocForMemory } from '../localFs/loadNodeFromFs.js';
import { removeLegacySidecar } from './legacySidecar.js';
import { validateGitBranch } from '../../lib/gitRef.js';
import { hasIncompleteMirrorMutation } from './mirrorFileMutation.js';
import { withMirrorCheckoutLock, EncryptedMemoryFenceError } from './mirrorCheckoutLock.js';
import { RESTORE_DEADLINE_MS } from './originRestoreDeadline.js';
import { mirrorFailureMetadata } from './mirrorFailureMetadata.js';
import { checkoutFailureText } from './checkoutFailureText.js';
import { ENCRYPTED_GIT_SYNC_MESSAGE, ENCRYPTED_GIT_SYNC_UNAVAILABLE, logEncryptedGitSyncRefusal } from './encryptedGitSync.js';

function memoryLocalPath(orgUrn: string, memoryUrn: string): string {
  const slug = memoryUrn.includes(':') ? memoryUrn.split(':').slice(1).join(':') : memoryUrn;
  return pathUnderGraphsRoot(GRAPHS_PATH, orgUrn, slug);
}

export interface PushResult {
  nodeCount: number;
  error?: string;
  /** R206: set when an encrypted memory refused the push, whatever key the caller holds. */
  errorCode?: typeof ENCRYPTED_GIT_SYNC_UNAVAILABLE;
}

const encryptedRefusal = (memoryId: string): PushResult => {
  logEncryptedGitSyncRefusal('[pushMemoryToGit]', memoryId);
  return { nodeCount: 0, error: ENCRYPTED_GIT_SYNC_MESSAGE, errorCode: ENCRYPTED_GIT_SYNC_UNAVAILABLE };
};

/**
 * Push all nodes in a memory to its git repo as frontmatter markdown files.
 * Creates a single commit with all nodes. Clones the repo first if needed.
 *
 * Returns { nodeCount, error? }
 */
export async function pushMemoryToGit(
  memoryId: string,
): Promise<PushResult> {
  // A manual full push uses the same clone as incremental Node/Edge mirrors.
  // Hold their cross-process checkout lock through the entire push, including
  // the final remote-URL restoration.
  try {
    return await withMirrorCheckoutLock(memoryId, () => pushMemoryToGitUnderLock(memoryId), { fenceEncryption: true });
  } catch (err) {
    if (err instanceof EncryptedMemoryFenceError) return encryptedRefusal(memoryId);
    if (err instanceof UnsafeCheckoutPathError) {
      console.error('[pushMemoryToGit] Checkout path refused', mirrorFailureMetadata(err, 'tree', 'TREE_WRITE'));
      return { nodeCount: 0, error: 'Git checkout path refused' };
    }
    console.error('[pushMemoryToGit] Checkout lock failed', mirrorFailureMetadata(err, 'lock', 'LOCK_FAILED'));
    return { nodeCount: 0, error: checkoutFailureText(err, `Git checkout lock failed: ${String(err)}`) };
  }
}

async function pushMemoryToGitUnderLock(
  memoryId: string,
): Promise<PushResult> {
  // 1. Load memory + org
  const memory = await db.memory.findUnique({
    where: { id: memoryId },
    include: { organization: true },
  });

  if (!memory) return { nodeCount: 0, error: 'Memory not found' };
  // R206 / cor:sec:040:05: refuse before any Git setup or file rendering,
  // whatever key the caller holds. Re-checked in the node-load snapshot below.
  if (memory.isEncrypted) return encryptedRefusal(memoryId);
  if (!memory.source) return { nodeCount: 0, error: 'Memory has no git source configured' };
  // #561 — re-validate the STORED value; see the note in syncGraphFromGithub.
  // This path needs it most: it clones with the RAW source when the org has no
  // installation token, and requires no GitHub App installation at all.
  try {
    validateMemorySource(memory.source);
  } catch (e) {
    if (e instanceof GitSourceError) return { nodeCount: 0, error: e.message };
    throw e;
  }

  const org = memory.organization;
  // spec 047: git-mirror is org-scoped (it needs the org's GitHub App). A
  // user-owned memory has no org, so there's nothing to sync it to.
  if (!org) return { nodeCount: 0, error: 'Memory has no organization (user-owned memories are not git-synced)' };
  let localPath: string;
  try {
    localPath = memoryLocalPath(org.urn, memory.urn);
  } catch (error) {
    if (error instanceof ProjectionPathError) return { nodeCount: 0, error: error.message };
    throw error;
  }

  if (hasIncompleteMirrorMutation(localPath)) {
    return { nodeCount: 0, error: 'Checkout needs repair after an incomplete file mutation' };
  }

  // 2. Get installation token
  let token: string | null = null;
  if (org.githubInstallationId) {
    try {
      const credentials = org.githubAppId && org.githubAppPrivateKeyEncrypted
        ? { appId: org.githubAppId, privateKeyPem: decryptToken(org.githubAppPrivateKeyEncrypted) }
        : undefined;
      token = await getInstallationToken(org.githubInstallationId, credentials);
    } catch (err) {
      return { nodeCount: 0, error: `Failed to get installation token: ${(err as Error).message}` };
    }
  }

  // 3-7. From here on a token-bearing remote can be installed on the shared
  // checkout (existing checkout: `remote set-url`; fresh clone: `clone <tokenUrl>`).
  // ONE finally restores the tokenless source on EVERY exit, including a throw
  // from the node-load transaction, the node render/path/write loop or the root
  // README write, which sit between the setup catch and the commit/push construct
  // (#2396). Restoration runs under the checkout lock; it never throws, so it
  // cannot mask the operation's own outcome.
  try {
    confinedCheckoutPath(localPath, localPath);
    // 3. Clone or pull the repo, then check out the write branch. `prepareWriteBranch`
    // picks checkout/create from the branch's real local+remote existence — see
    // gitBranch.ts for why the old "pull --ff-only; on failure checkout -b" logic
    // mis-fired on a non-default write branch.
    const branch = memory.writeBranch ?? 'main';
    try {
      // #1146: BOTH branch columns reach git from this function — `writeBranch`
      // via push and prepareWriteBranch, `readBranch` via `clone --branch` on
      // the fresh-clone path below. The first version validated only
      // `writeBranch`, and did it OUTSIDE this try (@copilot, PR #1247): the
      // read branch reached git unchecked, and a refusal escaped as an uncaught
      // rejection instead of the `{ nodeCount, error? }` result this function
      // documents. Inside the try, a refusal is reported like every other
      // failure here.
      validateGitBranch(branch, 'writeBranch');
      validateGitBranch(memory.readBranch, 'readBranch');

      const cloneUrl = token ? toHttpsUrl(memory.source, token) : memory.source;

      if (checkoutPathExists(localPath, join(localPath, '.git'))) {
        if (token) {
          await execGit(['remote', 'set-url', 'origin', cloneUrl], { cwd: localPath });
        }
        await execGit(['fetch', 'origin'], { cwd: localPath });
      } else {
        // A previous clone may have been interrupted, leaving a non-empty dir
        // without a `.git` — `git clone` would then fail forever with
        // "destination path already exists and is not an empty directory".
        // Clearing it first makes the clone self-healing. (force ignores ENOENT.)
        try {
          removeCheckoutPath(localPath, localPath);
        } catch (error) {
          if (!(error instanceof UnsafeCheckoutPathError)) throw error;
          // Preserve the entire refused tree. Repair requires a separate
          // operator ownership/quiescence decision; this is not self-heal.
          return { nodeCount: 0, error: 'Checkout needs operator repair after refused cleanup' };
        }
        ensureCheckoutDirectory(dirname(localPath), dirname(localPath));
        const cloneArgs = ['clone'];
        if (memory.readBranch) cloneArgs.push('--branch', memory.readBranch);
        // `--` ends option parsing (#561) — see the note in syncGraphFromGithub's
        // gitSync, including why the option-injection variant does not reproduce
        // through this argv today (the `rmSync` above guarantees the destination
        // is absent, so git fails on the missing repository first).
        //
        // This path is still the one to watch: it clones with the RAW
        // `memory.source` whenever the org has no installation token — never
        // passing through `toHttpsUrl` — and, unlike syncGraphFromGithub, it does
        // not require a GitHub App installation at all. Its precondition is
        // weaker than the one #561 names.
        cloneArgs.push('--', cloneUrl, localPath);
        await execGit(cloneArgs);
      }
      await prepareWriteBranch(localPath, branch, memory.readBranch ?? undefined);
    } catch (err) {
      return { nodeCount: 0, error: checkoutFailureText(err, `Git setup failed: ${(err as Error).message}`) };
    }

    // 4. Load all LIVE nodes with edges. A soft-deleted node is a tombstone, not
    // content: exporting it re-published deleted text on every full push (#425).
    // #2545 / cor:int:010:01: data nodes are ordinary exportable artifacts too;
    // their structured payload is preserved by the shared frontmatter builder.
    // This only stops new writes — pruning files already in the repo is a
    // separate, gated change.
    // The checkout lock above holds a KEY SHARE fence on the Memory row for this
    // whole push, so a conversion (row FOR UPDATE) cannot commit between this
    // check and the final push; one that committed earlier is refused here, at
    // the last boundary before any file is rendered (R206).
    let rootPageRemovedAt: Date | null = null;
    const snapshot = await db.$transaction(async (tx) => {
      const live = await tx.memory.findUnique({ where: { id: memoryId }, select: { isEncrypted: true, rootPageRemovedAt: true } });
      if (!live || live.isEncrypted) return null;
      // #5640: the flag is read in the SAME snapshot as the nodes. A root page hard-deleted between
      // the early `memory` load and this snapshot is in neither the node list nor the tombstone
      // check, and the early value reads stale null.
      rootPageRemovedAt = live.rootPageRemovedAt;
      return tx.node.findMany({
        where: { memoryId, deletedAt: null },
        include: {
          outgoingEdges: { include: { target: true } },
        },
        orderBy: { loc: 'asc' },
      });
    }, { isolationLevel: 'RepeatableRead' });
    if (!snapshot) {
      return encryptedRefusal(memoryId);
    }
    const nodes = snapshot;
    const liveLocs = new Set(nodes.map(node => node.loc));

    // Refuse the complete target/delete set before the first byte is changed.
    for (const node of nodes) preflightNodeFile(localPath, node.loc, memory.urn);
    confinedCheckoutPath(localPath, join(localPath, 'README.md'));
    // 5. Write each node as a self-contained frontmatter markdown file. A node
    // — leaf or parent — is `<...loc>.md` (children live in the sibling
    // `<seg>/` folder); edges are inline in `nodes:`, no sidecar.
    for (const node of nodes) {
      const mdPath = nodeFilePath(localPath, node.loc, memory.urn);

      // Build frontmatter (shared builder — keeps this bulk path and the
      // incremental writeNodeToGit path emitting the exact same fields, edges
      // included).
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
        tags: deserializeTags(node.tags) as string[],
        seq: node.seq,
        data: node.data,
        properties: node.properties,
        // #1218 — governed signals cross the mirror on the bulk path too, or the
        // two export paths disagree about what a faithful mirror contains.
        role: node.role,
        isRunnable: node.isRunnable,
        isPlaceholder: node.isPlaceholder,
        authorshipKind: node.authorshipKind,
        authoredByTask: node.authoredByTask,
        authoredByRevision: node.authoredByRevision,
      }, node.outgoingEdges);
      preserveUnmanagedFrontmatter(frontmatter, mdPath, localPath);

      const fmYaml = stringify(frontmatter, { lineWidth: 0 }).trim();
      const body = node.content ?? '';
      writeCheckoutFile(localPath, mdPath, `---\n${fmYaml}\n---\n\n${body}\n`);

      // Remove leftover old-format files (parent README + sidecar dir) so a
      // migrating repo reshapes cleanly and no stale sidecar masks the inline
      // edges on re-import. `git add -A` stages the deletions. Skipped for the
      // empty-loc root (its file IS README.md, owned by the manifest below).
      if (node.loc !== '' && mdPath === nodeFilePath(localPath, node.loc)) {
        const legacy = orphanedLegacyPaths(localPath, node.loc);
        // The same-memory LIVE snapshot is authoritative; stale/id-less parent READMEs must not roll back rows on sync (#3507).
        if (!liveLocs.has(node.loc + ':README')) removeCheckoutFile(localPath, legacy.readme);
        removeLegacySidecar(legacy.sidecar, localPath);
      }
    }

    // 6. Write root README.md with memory manifest (if no root node exists)
    // #5146 / cor:int:010:01: the root page is defined by its loc (the memory's
    // single-atom slug), or by R12's legacy empty-loc root. Any other node, flat
    // or not, is not a root page; without one the manifest carries the memory's
    // identity. A compound slug has no slug loc (its root is an open spec
    // question), so only the empty-loc root can stand in for it.
    let rootLoc: string | undefined;
    try { rootLoc = rootLocForMemory(memory.urn); } catch (err) {
      if (!(err instanceof InvalidRootMemoryError)) throw err;
    }
    const hasRootNode = nodes.some((n) => n.loc === '' || n.loc === rootLoc);
    // #5204 / cor:int:010:01 (Decided, answer A): a deleted root page's README.md is removed
    // like any other deleted node's file, and the repository has no front page until a new one
    // is written. While the root page survives only as a soft-deleted tombstone, step 6 writes
    // no manifest: the manifest is itself a root README.md, the importer loads any root
    // README.md as a node at the slug loc, and the manifest carries no `id`, so writing it
    // would republish the deleted page at its old address under a new id on the next sync. The
    // removal itself stays with the #425 mechanism (the sweep), never step 6. The R12 empty-loc
    // root and compound slugs are outside #5204 (an empty-loc root owes no REMOVE and a compound
    // slug has no slug loc), so this checks the slug loc only.
    //
    // #5640 / cor:int:010:01 (Decided, answer A): the no-front-page state has NO time limit, so
    // it must outlast the tombstone row the check above reads. `memories.root_page_removed_at`
    // (kept by the triggers in prisma/git-mirror-obligation-invariants.sql) remembers the
    // deletion past the row: set when the node at the slug loc is soft- or hard-deleted in
    // Hadron, kept when the tombstone is later purged, cleared when a live node lands at the
    // slug loc again. While it is set, step 6 writes no manifest, for the same re-publication
    // reason as the tombstone leg. It is NOT set by the sync's own repo-wins cleanup — that is
    // a repository-side removal (scope guard 2), which behaves exactly as on main. No backfill:
    // a root page purged before this shipped leaves no flag (a stated limit).
    // #5798 item 5, as built: the flag follows NODE events at the slug loc the memory has at that event; a memory
    // URN rename fires none. So (a) a rename onto a slug loc a live node already holds leaves a set flag set until a
    // node event at the new slug loc clears it, and (b) a root page deleted under its OLD slug after a rename without
    // a loc rewrite never stamps. Both pinned in pushMemoryToGit.rootPageRemovedAt5640.test.ts.
    const rootPageTombstoned = !hasRootNode && rootLoc !== undefined && (await db.node.findFirst({
      where: { memoryId, loc: rootLoc, deletedAt: { not: null } },
      select: { id: true },
    })) !== null;
    if (!rootPageTombstoned && rootPageRemovedAt == null) {
      const rootPath = join(localPath, 'README.md');
      if (!checkoutPathExists(localPath, rootPath)) {
        const rootFm = stringify({
          urn: memory.urn,
          name: memory.name,
          description: memory.shortDescription ?? memory.description ?? '',
          tags: memory.tags,
        }, { lineWidth: 0 }).trim();
        writeCheckoutFile(localPath, rootPath, `---\n${rootFm}\n---\n\n# ${memory.name}\n\n${memory.description ?? ''}\n`);
      }
    }

    // 7. Commit and push
    try {
      await execGit(['add', '-A'], { cwd: localPath });
      await refuseStagedCheckoutLinks(localPath);
      const { stdout } = await execGit(['status', '--porcelain'], { cwd: localPath });
      if (!stdout.trim()) {
        // #2308: a clean tree is not "nothing to publish" (see withMirrorCheckout):
        // an earlier failed push leaves its commit on the write branch. An unknown
        // ahead state throws into the catch below, never a silent success.
        if ((await unpublishedCommitCount(localPath, branch, memory.readBranch ?? undefined)) === 0) {
          return { nodeCount: nodes.length, error: undefined };
        }
      } else {
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: org.name,
          GIT_AUTHOR_EMAIL: `hadron@${org.urn}`,
          GIT_COMMITTER_NAME: org.name,
          GIT_COMMITTER_EMAIL: `hadron@${org.urn}`,
        };

        await execGit([
          'commit', '-m', `Push ${nodes.length} nodes from Hadron\n\n[hadron-server pushMemoryToGit]`,
        ], { cwd: localPath, env: gitEnv });
      }

      if (token) {
        const tokenUrl = toHttpsUrl(memory.source, token);
        await execGit(['remote', 'set-url', 'origin', tokenUrl], { cwd: localPath });
      }

      // `-u` sets upstream tracking so the branch isn't left tracking-less —
      // the original root cause of the "branch already exists" failure.
      // An explicit refspec rather than a bare name: as a bare `<refspec>`
      // operand git reads leading `+` as the force marker and `:` as a
      // src:dst separator, so the branch name would be parsed rather than
      // used (@codex, PR #1247). Both characters are refused by
      // validateGitBranch as well; this removes the class rather than the
      // instance.
      await execGit(
        ['push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
        { cwd: localPath },
      );
      console.log(`[pushMemoryToGit] Pushed ${nodes.length} nodes → ${memory.urn}@${branch}`);

      return { nodeCount: nodes.length };
    } catch (err) {
      return { nodeCount: 0, error: checkoutFailureText(err, `Commit/push failed: ${(err as Error).message}`) };
    }
  } finally {
    await restoreRemote(localPath, memory.source);
  }
}

/**
 * Put the tokenless source back as `origin` (#2396). Never throws: it runs from a
 * `finally`, and a restore failure must not replace the operation's own outcome.
 * A failed restore is NOT silent, though: until the next successful restore the
 * checkout's `.git/config` can still carry the installation token, so the log
 * says so. Only fixed copy and allowlisted diagnostics are logged, never the error
 * object, argv or the remote URL.
 */
async function restoreRemote(localPath: string, originalUrl: string): Promise<void> {
  try {
    if (!checkoutPathExists(localPath, join(localPath, '.git'))) return;
    await execGit(['remote', 'set-url', 'origin', originalUrl], { cwd: localPath, timeout: RESTORE_DEADLINE_MS });
  } catch (err) {
    console.error(
      '[pushMemoryToGit] Failed to restore the origin URL; the checkout may still hold an installation token until the next successful restore. A config.lock can block future restores; safe recovery requires proven ownership.',
      mirrorFailureMetadata(err, 'restore', 'REMOTE_RESTORE'),
    );
  }
}

function decryptToken(ciphertext: string): string {
  const key = process.env.HADRON_ENCRYPTION_KEY;
  if (!key) throw new Error('HADRON_ENCRYPTION_KEY env var is required');
  const keyBuf = Buffer.from(key, 'hex');
  const buf = Buffer.from(ciphertext, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
