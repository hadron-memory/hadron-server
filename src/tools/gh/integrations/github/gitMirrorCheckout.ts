import { checkoutPathExists, confinedCheckoutPath, ensureCheckoutDirectory } from '../localFs/confinedCheckoutPath.js';
import { refuseStagedCheckoutLinks } from './stagedCheckoutLinks.js';
/**
 * The one "open the memory's repo, mutate the tree, commit, push" primitive
 * every DB → git mirror path shares.
 *
 * Extracted from writeNodeToGit (#1095) so a mirror that touches MORE than one
 * file — a move, which removes files at the old locs and writes them at the new
 * ones — lands as ONE commit on ONE branch instead of re-preparing the checkout
 * per node. writeNodeToGit is now a one-file caller of the same helper, so the
 * incremental single-node path and the batched move path can't drift on branch
 * selection, author identity, token handling, or the remote-URL restore.
 *
 * **Every failure here is soft.** The mirror is fire-and-forget by contract: a
 * failed clone, an unavailable installation token, a rejected push — all log
 * and return an outcome, never throw. A DB write that already committed must not
 * be failed retroactively because a repository was unreachable.
 */

import { createDecipheriv } from 'crypto';
import { mkdtempSync, renameSync, rmSync } from 'fs';
import { basename, dirname, join } from 'path';
import { GRAPHS_PATH } from '../../../../shared/config.js';
import { pathUnderGraphsRoot } from '../localFs/pathUnderGraphsRoot.js';
import { db as defaultDb } from '../../../../shared/integrations/db/client.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { getInstallationToken, toHttpsUrl } from './githubApp.js';
import { prepareWriteBranch, unpublishedCommitCount, quarantineUnpublishedCommits } from './gitBranch.js';
import { hasIncompleteMirrorMutation } from './mirrorFileMutation.js';
import { mirrorFailureMetadata } from './mirrorFailureMetadata.js';
import { compareMirrorObligations, mirrorRetryDue } from './mirrorDueTime.js';
import { execGit } from './execGit.js';
import { sourceNamesRepo, validateMemorySource, GitSourceError } from '../../lib/gitSource.js';
import { validateGitBranch } from '../../lib/gitRef.js';
import { withMirrorCheckoutLock, EncryptedMemoryFenceError } from './mirrorCheckoutLock.js';
import { RESTORE_DEADLINE_MS } from './originRestoreDeadline.js';
import { logEncryptedGitSyncRefusal } from './encryptedGitSync.js';
import {
  settleMirrorObligations, tryTakeAttemptSeq,
  type MirrorErrorClass, type MirrorObligationRef, type MirrorSettlement,
} from './mirrorObligations.js';

const MIRROR_CLONE_TIMEOUT_MS = 120_000;

/** The prepared checkout handed to a mutate callback. */
export interface MirrorRepo {
  /** Resolved checkout memory, including legacy ownerRepo-only callers. */
  memoryId: string;
  /** Current memory identity, used for the root README loc (#1228). */
  memoryUrn: string;
  /** Absolute path of the memory's local clone, already on the write branch. */
  localPath: string;
  /** The write branch the mutation will be committed to. */
  branch: string;
  /** #3042: refs admitted under the checkout lock; retries include only still-current due rows. */
  obligations?: readonly MirrorObligationRef[];
}

/** Row-local payload refusals in a retry batch; healthy siblings retain their own result. */
export interface MirrorMutationResult {
  failedWrites: readonly string[];
  /** Exact REMOVE keys (a node can owe several vacated locs). */
  failedRemoves?: readonly MirrorObligationRef[];
}

/**
 * Why a mirror attempt ended. Only `mirrored` means the repository changed.
 * `skipped` covers every "this memory isn't mirrored here" reason (DB-only
 * memory, user-owned memory with no org, or an uncloneable missing checkout).
 */
/** `refused-encrypted`: R206 — an encrypted memory never syncs to Git (see encryptedGitSync.ts). */
export type MirrorOutcome = 'mirrored' | 'no-changes' | 'skipped' | 'failed' | 'refused-encrypted';

/**
 * Resolve a memory's clone, check out its write branch, run `mutate` against the
 * working tree, then commit and push whatever it changed.
 *
 * Identify the memory by `memoryId` (preferred) or `ownerRepo` (the legacy
 * lookup writeNodeToGit accepts when only the repo slug is in hand).
 *
 * `mutate` may write, overwrite, or delete files anywhere under `localPath`; it
 * runs BETWEEN the branch checkout and `git add -A`, so a callback that touches
 * several files still produces one commit. It should not throw — if it does, the
 * error is logged, the remote URL is restored, and nothing is committed.
 */
export async function withMirrorCheckout(
  opts: {
    memoryId?: string;
    ownerRepo?: string;
    clientId?: string | null;
    /** Commit subject line; `[hadron-server]` is appended as the body. */
    commitSubject: string;
    /** Log-line prefix identifying the calling mirror path. */
    logPrefix: string;
    /**
     * #430: the files this attempt owes the repository. Each is settled into `git_mirror_obligations` INSIDE the checkout
     * lock, before it releases: a failure records a redacted row, a success (or a memory that is not mirrored) clears it.
     * Absent means the call records nothing, so a new write trigger needs no edit here.
     */
    obligations?: readonly MirrorObligationRef[];
    /** Retry consumers use the same checkout/lock, but never create work for an ineligible or no-longer-due row. */
    retry?: { now: Date; maxAttempts: number; branch?: string };
    db?: PrismaClient;
    /** Under the lock, before ANY Git: false means the debt no longer requires a file operation. */
    beforeGit?: (refs: readonly MirrorObligationRef[]) => Promise<boolean>;
    /** A pushed/no-change checkout must satisfy this before its debt is cleared. */
    verify?: (repo: MirrorRepo) => boolean | Promise<boolean>;
  },
  mutate: (repo: MirrorRepo) => void | boolean | MirrorMutationResult | Promise<void | boolean | MirrorMutationResult>,
): Promise<MirrorOutcome> {
  const { memoryId, ownerRepo, clientId, commitSubject, logPrefix } = opts;
  const db = opts.db ?? defaultDb;
  let obligations = opts.obligations ?? [];

  // #430: taken BEFORE the configuration is read, so a "not mirrored" observation below can only clear rows older than
  // any attempt that starts after the configuration it saw changed. Null (not taken) records nothing for this call.
  const preSeq = !opts.retry && obligations.length > 0 ? await tryTakeAttemptSeq(db) : null;

  // 1. Find the Memory config — by id first, then by repo slug.
  let memory = memoryId
    ? await db.memory.findUnique({ where: { id: memoryId }, include: { organization: true } })
    : null;

  if (!memory && ownerRepo) {
    // #1145: `contains` narrows, it does not IDENTIFY. Prisma compiles it to
    // LIKE '%…%', and `_` and `%` are legal in a GitHub repo name — `_` being a
    // single-character wildcard, so `acme/my_repo` also matched a stored
    // `acme/myXrepo`, picking another tenant's memory with no ownership
    // predicate beside it. The filter stays as a cheap coarse narrowing; the
    // selection below is exact.
    const candidates = await db.memory.findMany({
      // `mode: 'insensitive'` because `sourceNamesRepo` compares
      // case-insensitively, as GitHub does — and Postgres `LIKE` does not
      // (@copilot, PR #1247). A sensitive narrowing in front of an
      // insensitive comparison silently excludes the rows the comparison was
      // written to accept: a stored `github.com/Acme/Repo` would never be
      // offered for a slug of `acme/repo`, and the exact match never runs.
      where: { source: { contains: ownerRepo, mode: 'insensitive' } },
      include: { organization: true },
    });
    memory = candidates.find((m) => sourceNamesRepo(m.source, ownerRepo)) ?? null;
  }

  if (!memory) {
    console.warn(`${logPrefix} No Memory found for ownerRepo="${ownerRepo}" memoryId="${memoryId}"`);
    return 'skipped';
  }

  // #430: every return before the lock is a memory that is NOT mirrored (configuration, not a failure): its rows go.
  const foundMemoryId = memory.id;
  const notMirrored = async (outcome: MirrorOutcome): Promise<MirrorOutcome> => {
    if (preSeq !== null) await settleMirrorObligations(db, foundMemoryId, obligations, { result: 'cleared' }, preSeq, undefined, { allBranches: true });
    return outcome;
  };

  if (!memory.source) return notMirrored('skipped'); // DB-only mode
  // R206: no Git work of any kind for an encrypted memory, before validation or I/O.
  if (memory.isEncrypted) {
    logEncryptedGitSyncRefusal(logPrefix, memory.id);
    return notMirrored('refused-encrypted');
  }
  // #561 — re-validate the STORED value; see the note in syncGraphFromGithub.
  // Cloning, `remote set-url` and `fetch` all reach the stored source, so a
  // legacy non-github https row must be rejected before any of them.
  // Soft-fails like every other refusal here: the mirror is fire-and-forget and
  // must never fail a DB write that already committed.
  try {
    validateMemorySource(memory.source);
  } catch (e) {
    if (e instanceof GitSourceError) {
      console.warn(`${logPrefix} Refusing to mirror ${memory.urn}: invalid stored source`);
      return notMirrored('skipped');
    }
    throw e;
  }
  // spec 047: git-mirror is org-scoped (needs the org's GitHub App). A
  // user-owned memory has no org → nothing to mirror to.
  if (!memory.organization) return notMirrored('skipped');

  // Hold one cross-process lock through checkout, file mutation, commit,
  // push, and remote restoration. Node, Edge, and move mirrors all use this
  // primitive, so a process-local queue would leave a race between workers.
  // #3156: retain a retry's fence for any throw escaping the locked callback.
  // Before it takes a sequence, a retry records nothing (and never invents one in the catch).
  let retryAttemptSeq: bigint | null = null;
  let retryAttemptBranch: string | undefined;
  try {
    const resolvedMemoryId = memory.id;
    return await withMirrorCheckoutLock(resolvedMemoryId, async () => {
      // #430: the attempt number is taken HERE, inside the lock, and the settle below runs before it releases, so settles for
      // one memory apply in lock order. Every return of the attempt that is not a failure settles as `cleared`: a success, or
      // a memory that is not mirrored.
      let attemptSeq = !opts.retry && obligations.length > 0 ? await tryTakeAttemptSeq(db) : null;
      let settlement: MirrorSettlement | null = { result: 'cleared' };
      let attemptedBranch: string | undefined;
      let fixedBranch = false;
      let allBranches = true;
      /** #3234: commits the remote refused that this attempt moved to the local quarantine namespace. */
      let quarantined = 0;
      const fail = (errorClass: MirrorErrorClass): 'failed' => {
        settlement = { result: 'failed', errorClass };
        return 'failed';
      };
      // (the attempt keeps its original indentation to keep this change reviewable)
      const outcome = await (async (): Promise<MirrorOutcome> => {
      // Source, branch, and organization may have changed while this mirror
      // waited for another writer. Use the current config under the lock.
      const memory = await db.memory.findUnique({
        where: { id: resolvedMemoryId }, include: { organization: true },
      });
      if (!memory || !memory.organization || !memory.source || (opts.retry && memory.deletedAt)) return 'skipped';
      // R206 / cor:sec:040:05: re-check the live encryption state after the
      // checkout wait, before ANY Git/filesystem mutation. No key (request,
      // session or cache) is an exception, and neither is a path-only cleanup.
      if (memory.isEncrypted) {
        logEncryptedGitSyncRefusal(logPrefix, memory.id);
        return 'refused-encrypted';
      }
      try {
        validateMemorySource(memory.source);
      } catch (e) {
        if (e instanceof GitSourceError) {
          console.warn(`${logPrefix} Refusing to mirror ${memory.urn}: invalid stored source`);
          return 'skipped';
        }
        throw e;
      }

      // #3042: resolve before NOT_CLONED or any Git. Retries never substitute an unknown client.
      const rawBranch = memory.writeBranch ?? 'hadron-updates';
      fixedBranch = !rawBranch.includes('{client}');
      const capturedBranch = opts.retry?.branch ?? '';
      const branch = opts.retry
        ? (fixedBranch ? rawBranch : capturedBranch)
        : rawBranch.replace('{client}', clientId ?? 'unknown');
      if (opts.retry && !fixedBranch && !branchFitsTemplate(rawBranch, capturedBranch)) {
        settlement = null; return 'skipped';
      }
      // #1146: validate the final substituted/stored value, never only its template.
      try { validateGitBranch(branch, 'writeBranch'); }
      catch {
        console.warn(`${logPrefix} Refusing invalid mirror branch`);
        settlement = null; return 'skipped';
      }
      attemptedBranch = branch;
      allBranches = false;
      if (!opts.retry) obligations = obligations.map(r => ({ ...r, branch }));
      const localPath = memoryLocalPath(memory.organization.urn, memory.urn);
      const needsClone = !checkoutPathExists(localPath, join(localPath, '.git'));
      if (needsClone && (!fixedBranch || !memory.organization.githubInstallationId)) {
        if (opts.retry) settlement = null;
        else settlement = { result: 'failed', errorClass: 'NOT_CLONED' };
        return 'skipped';
      }
      // A failed rollback/crash must never let a later writer publish partial bytes.
      if (hasIncompleteMirrorMutation(localPath)) {
        console.error(`${logPrefix} Checkout needs repair after an incomplete file mutation`);
        return fail('TREE_WRITE');
      }
      if (opts.retry) {
        // Exact captured branch key, re-read under the shared memory checkout lock.
        // #425: a PENDING capture is admitted with no backoff wait — it is due the moment it exists.
        const rows = await db.gitMirrorObligation.findMany({ where: {
          memoryId: resolvedMemoryId, state: { in: ['PENDING', 'FAILED', 'NOT_CLONED'] },
          attempts: { lt: opts.retry.maxAttempts },
          OR: obligations.map(r => ({ nodeId: r.nodeId, kind: r.kind, removeLoc: r.removeLoc ?? '', branch: r.branch ?? capturedBranch })),
        } });
        const now = opts.retry.now.getTime();
        // #5068: no ORDER BY on this read, so the rows come back in physical order; the batch keeps the sweep's order.
        obligations = rows.filter(r => mirrorRetryDue(r, now)).sort(compareMirrorObligations)
          .map(r => ({ nodeId: r.nodeId, kind: r.kind, removeLoc: r.removeLoc, branch: r.branch }));
        if (!obligations.length) return 'skipped';
        attemptSeq = retryAttemptSeq = await tryTakeAttemptSeq(db);
        retryAttemptBranch = attemptedBranch;
        if (attemptSeq === null) return 'skipped';
      }
      if (opts.beforeGit && !await opts.beforeGit(obligations)) return 'no-changes';

      // 3. Get the installation token.
      let token: string | null = null;
      if (memory.organization.githubInstallationId) {
        try {
          const org = memory.organization;
          const credentials = org.githubAppId && org.githubAppPrivateKeyEncrypted
            ? { appId: org.githubAppId, privateKeyPem: decryptToken(org.githubAppPrivateKeyEncrypted) }
            : undefined;
          token = await getInstallationToken(memory.organization.githubInstallationId, credentials);
        } catch (err) {
          console.error(`${logPrefix} Failed to get installation token`, mirrorFailureMetadata(err, 'token', 'TOKEN_UNAVAILABLE'));
          return fail('TOKEN_UNAVAILABLE');
        }
      }

      if (needsClone) {
        if (!token) return fail('TOKEN_UNAVAILABLE');
        let temporary: string | undefined;
        try {
          // Refuse a pre-existing non-checkout destination.
          if (checkoutPathExists(localPath, localPath)) throw new Error('Checkout destination exists');
          ensureCheckoutDirectory(GRAPHS_PATH, dirname(localPath));
          const created = mkdtempSync(confinedCheckoutPath(GRAPHS_PATH, join(dirname(localPath), '.mirror-clone-')));
          // Keep the configured spelling for the anchor context, even when GRAPHS_PATH is an operator symlink.
          temporary = join(dirname(localPath), basename(created));
          confinedCheckoutPath(GRAPHS_PATH, temporary);
          await execGit(['clone', '--', toHttpsUrl(memory.source, token), temporary], { timeout: MIRROR_CLONE_TIMEOUT_MS });
          // Restore before publishing the checkout; failed cleanup never exposes a token in logs.
          await execGit(['remote', 'set-url', 'origin', memory.source], { cwd: temporary, timeout: RESTORE_DEADLINE_MS });
          if (checkoutPathExists(localPath, localPath)) throw new Error('Checkout destination appeared');
          renameSync(confinedCheckoutPath(GRAPHS_PATH, temporary), confinedCheckoutPath(GRAPHS_PATH, localPath));
          temporary = undefined;
        } catch (err) {
          console.error(`${logPrefix} Clone failed`, mirrorFailureMetadata(err, 'branch', 'BRANCH_SETUP'));
          return fail('BRANCH_SETUP');
        } finally {
          if (temporary) {
            try {
              // Only this freshly allocated clone is disposable. Validate its
              // anchor/parents, then unlink descendant links rather than follow
              // them; existing-checkout cleanup keeps its stricter refusal.
              rmSync(confinedCheckoutPath(GRAPHS_PATH, temporary), { recursive: true, force: true });
            } catch (cleanupError) {
              // Cleanup must never mask BRANCH_SETUP or expose token/path text.
              console.error(`${logPrefix} Temporary clone cleanup failed`, mirrorFailureMetadata(cleanupError, 'branch', 'BRANCH_SETUP'));
            }
          }
        }
      }

      // 4. Checkout / create the branch. `prepareWriteBranch` selects checkout vs.
      // create from the branch's real local+remote existence — the old
      // "pull --ff-only; on failure checkout -b origin/main" path failed on a
      // non-default branch with no upstream tracking (see gitBranch.ts).
      try {
        if (token || opts.retry) {
          // #3042: a tokenless retry must follow current source config too, not the clone's stale origin.
          const tokenUrl = token ? toHttpsUrl(memory.source, token) : memory.source;
          await execGit(['remote', 'set-url', 'origin', tokenUrl], { cwd: localPath });
        }
        // #3042: remove stale remote-tracking refs, so a deleted owed branch is published again.
        await execGit(opts.retry ? ['fetch', '--prune', 'origin'] : ['fetch', 'origin'], { cwd: localPath });
        await prepareWriteBranch(localPath, branch, memory.readBranch ?? undefined);
      } catch (err) {
        console.error(`${logPrefix} Branch setup failed for ${commitSubject}`, mirrorFailureMetadata(err, 'branch', 'BRANCH_SETUP'));
        await restoreRemote(localPath, memory.source);
        return fail('BRANCH_SETUP');
      }

      // 5. Let the caller reshape the working tree.
      try {
        // Git preparation can wait on the remote. An encryption flip during
        // that wait must stop the write at the last boundary before mutation.
        const current = await db.memory.findUnique({
          where: { id: resolvedMemoryId }, select: { isEncrypted: true },
        });
        if (!current || current.isEncrypted) {
          allBranches = true;
          if (current) logEncryptedGitSyncRefusal(logPrefix, resolvedMemoryId);
          else console.warn(`${logPrefix} Skipping write for memory ${resolvedMemoryId}: memory changed during preparation`);
          await restoreRemote(localPath, memory.source);
          return current ? 'refused-encrypted' : 'skipped';
        }
        const shouldCommit = await mutate({ localPath, branch, memoryUrn: memory.urn, memoryId: memory.id, obligations });
        if (typeof shouldCommit === 'object' && shouldCommit !== null) {
          if (!opts.retry || attemptSeq === null) throw new Error('Row-local outcomes require an admitted retry');
          const ids = new Set(shouldCommit.failedWrites);
          const removeKeys = new Set((shouldCommit.failedRemoves ?? []).map(r =>
            JSON.stringify([r.nodeId, r.removeLoc ?? '', r.branch ?? ''])));
          const isFailed = (r: MirrorObligationRef) => r.kind === 'WRITE' ? ids.has(r.nodeId) :
            removeKeys.has(JSON.stringify([r.nodeId, r.removeLoc ?? '', r.branch ?? '']));
          const failed = obligations.filter(isFailed);
          await settleMirrorObligations(db, resolvedMemoryId, failed, { result: 'failed', errorClass: 'TREE_WRITE' },
            attemptSeq, opts.retry.maxAttempts, { targetBranch: attemptedBranch });
          obligations = obligations.filter(r => !isFailed(r));
          if (hasIncompleteMirrorMutation(localPath)) {
            // Failed row charged, but an unrecoverable checkout must not charge or
            // clear unattempted/healthy siblings and must never reach git add.
            settlement = null;
            await restoreRemote(localPath, memory.source);
            return 'failed';
          }
          if (!obligations.length) {
            settlement = null;
            await restoreRemote(localPath, memory.source);
            return 'skipped';
          }
        }
        if (shouldCommit === false) {
          await restoreRemote(localPath, memory.source);
          return 'skipped';
        }
      } catch (err) {
        console.error(`${logPrefix} Mirror write failed for ${commitSubject}`, mirrorFailureMetadata(err, 'tree', 'TREE_WRITE'));
        await restoreRemote(localPath, memory.source);
        return fail('TREE_WRITE');
      }

      // 6. Commit and push.
      try {
        await execGit(['add', '-A'], { cwd: localPath });
        await refuseStagedCheckoutLinks(localPath);
        const { stdout } = await execGit(['status', '--porcelain'], { cwd: localPath });
        if (!stdout.trim()) {
          // #2308: a clean tree is not "nothing to publish": a failed push leaves
          // its commit on the write branch, and the retry sees a clean tree. Push
          // when the branch carries unpublished commits; a throw here (unknown
          // ahead state) lands in the catch below as 'failed', never 'no-changes'.
          if ((await unpublishedCommitCount(localPath, branch, memory.readBranch ?? undefined)) === 0) {
            await restoreRemote(localPath, memory.source);
            if (opts.verify && !await opts.verify({ localPath, branch, memoryUrn: memory.urn, memoryId: memory.id, obligations })) return fail('TREE_WRITE');
            return 'no-changes';
          }
        } else {
          const gitEnv = {
            ...process.env,
            GIT_AUTHOR_NAME: memory.organization.name,
            GIT_AUTHOR_EMAIL: `hadron@${memory.organization.urn}`,
            GIT_COMMITTER_NAME: memory.organization.name,
            GIT_COMMITTER_EMAIL: `hadron@${memory.organization.urn}`,
          };
          await execGit([
            'commit', '-m', `${commitSubject}\n\n[hadron-server]`,
          ], { cwd: localPath, env: gitEnv });
        }

        try {
          // `-u` sets upstream tracking so the branch isn't left tracking-less —
          // the original root cause of the "branch already exists" failure.
          // Explicit refspec — see pushMemoryToGit for why a bare name is parsed
          // rather than used (@codex, PR #1247). It also means a quarantine ref is never pushed (#3234).
          await execGit(
            ['push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`],
            { cwd: localPath },
          );
          console.log(`${logPrefix} Pushed ${commitSubject} → ${memory.urn}`);
        } catch (pushErr) {
          // #3234: while the remote URL is still usable. Exit 1 is git's "refused by the remote" (a hook, push protection);
          // a transport failure is 128 and keeps the #2308 behaviour (the commit stays for the retry).
          if (isRemoteRefusal(pushErr)) {
            quarantined = await quarantineUnpublishedCommits(localPath, branch, memory.readBranch ?? undefined);
            if (quarantined > 0) {
              logQuarantine(logPrefix, memory.id, branch, quarantined);
              // Nothing in `branch` is rejected-but-unpublished any more, so a batch can now be split honestly: each row
              // alone, on a branch the rejected commit is not an ancestor of (#3234).
              if (opts.retry && attemptSeq !== null && obligations.length > 1) {
                const split = await isolateRetryRows({
                  db, memoryId: resolvedMemoryId, memory: { id: memory.id, urn: memory.urn, readBranch: memory.readBranch,
                    orgName: memory.organization.name, orgUrn: memory.organization.urn },
                  localPath, branch, commitSubject, logPrefix, obligations, mutate, verify: opts.verify,
                  attemptSeq, maxAttempts: opts.retry.maxAttempts, targetBranch: attemptedBranch,
                });
                obligations = split.cleared;
                if (!split.cleared.length) settlement = null;
                return split.cleared.length ? 'mirrored' : 'failed';
              }
            }
          }
          throw pushErr;
        } finally {
          await restoreRemote(localPath, memory.source);
        }
        if (opts.verify && !await opts.verify({ localPath, branch, memoryUrn: memory.urn, memoryId: memory.id, obligations })) return fail('TREE_WRITE');
        return 'mirrored';
      } catch (err) {
        console.error(`${logPrefix} Commit/push failed for ${commitSubject}`, mirrorFailureMetadata(err, 'push', quarantined > 0 ? 'PUSH_REJECTED' : 'PUSH_FAILED'));
        await restoreRemote(localPath, memory.source);
        return fail(quarantined > 0 ? 'PUSH_REJECTED' : 'PUSH_FAILED');
      }
      })();
      if (attemptSeq !== null && settlement !== null) await settleMirrorObligations(db, resolvedMemoryId, obligations, settlement, attemptSeq, opts.retry?.maxAttempts, {
        allBranches, clearLegacy: fixedBranch && !opts.retry,
        ...(opts.retry && !allBranches ? { targetBranch: attemptedBranch } : {}),
      });
      return outcome;
    }, { fenceEncryption: true });
  } catch (err) {
    if (err instanceof EncryptedMemoryFenceError) {
      logEncryptedGitSyncRefusal(logPrefix, memory.id);
      return notMirrored('refused-encrypted');
    }
    console.error(`${logPrefix} Checkout lock failed for ${commitSubject}`, mirrorFailureMetadata(err, 'lock', 'LOCK_FAILED'));
    // Outside the lock by definition (it could not be taken, or the attempt threw before settling), so this settle is not
    // lock-ordered: the sequence number still makes it a no-op against any newer row.
    const lockFailedSeq = opts.retry
      ? retryAttemptSeq
      : obligations.length > 0 ? await tryTakeAttemptSeq(db) : null;
    if (lockFailedSeq !== null) {
      if (opts.retry) {
        // Keep the admitted captured keys and the attempted fixed-branch destination, on the SAME fence.
        await settleMirrorObligations(db, foundMemoryId, obligations, { result: 'failed', errorClass: 'LOCK_FAILED' },
          lockFailedSeq, opts.retry.maxAttempts, { targetBranch: retryAttemptBranch });
      } else {
        // The one capture outside the lock: validate the pre-lock snapshot, never a caller's raw branch.
        const branch = (memory.writeBranch ?? 'hadron-updates').replace('{client}', clientId ?? 'unknown');
        try { validateGitBranch(branch, 'writeBranch'); }
        catch { console.warn(`${logPrefix} Refusing invalid mirror branch`); return 'failed'; }
        await settleMirrorObligations(db, foundMemoryId, obligations.map(r => ({ ...r, branch })),
          { result: 'failed', errorClass: 'LOCK_FAILED' }, lockFailedSeq);
      }
    }
    return 'failed';
  }
}

/**
 * Derive the local filesystem path for a memory's cloned repo.
 * Uses the URN slug (part after the colon) as the directory name.
 */
export function memoryLocalPath(orgUrn: string, memoryUrn: string): string {
  const slug = memoryUrn.includes(':') ? memoryUrn.split(':').slice(1).join(':') : memoryUrn;
  return pathUnderGraphsRoot(GRAPHS_PATH, orgUrn, slug);
}

async function restoreRemote(localPath: string, originalUrl: string): Promise<void> {
  try {
    await execGit(['remote', 'set-url', 'origin', originalUrl], { cwd: localPath, timeout: RESTORE_DEADLINE_MS });
  } catch (err) {
    console.error('[git-mirror] Failed to restore the origin URL; the checkout may still hold an installation token until the next successful restore. A config.lock can block future restores; safe recovery requires proven ownership.', mirrorFailureMetadata(err, 'restore', 'REMOTE_RESTORE'));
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

/** #3042: first-placeholder replacement, nonempty client segment; final branch validation remains authoritative. */
export function branchFitsTemplate(template: string, branch: string): boolean {
  const at = template.indexOf('{client}');
  if (at < 0) return branch === template;
  const prefix = template.slice(0, at), suffix = template.slice(at + '{client}'.length);
  return branch.length > prefix.length + suffix.length && branch.startsWith(prefix) && branch.endsWith(suffix);
}

/** #3234: git exits 1 when the remote refuses a ref (a hook, push protection) and 128 for a transport failure. */
function isRemoteRefusal(err: unknown): boolean {
  try { return typeof err === 'object' && err !== null && Object.getOwnPropertyDescriptor(err, 'exitCode')?.value === 1; }
  catch { return false; }
}

/**
 * #3234: the one fixed-class line announcing a blocked branch. Ids and a count only: a refused push is typically push
 * protection, so neither file names nor content may reach it. Recovery: the quarantine runbook in docs/ops.
 */
function logQuarantine(logPrefix: string, memoryId: string, branch: string, commits: number): void {
  console.error(`${logPrefix} git-mirror.quarantine memory=${memoryId} branch=${branch} commits=${commits} recovery=runbook`);
}

/**
 * #3234: after a refused batch was quarantined, publish the rows one at a time. Each starts from the published tip, so a
 * refusal names exactly that row, and a row the remote accepts is cleared without charging it for its sibling's refusal.
 * A row the remote refuses is quarantined in turn and charged PUSH_REJECTED; a transport failure stops the split and
 * charges the unattempted rest PUSH_FAILED (the commit stays for the retry, as in #2308). Failures are settled here on the
 * attempt's own fence; the cleared rows are returned for the caller's ordinary settle.
 */
async function isolateRetryRows(a: {
  db: PrismaClient; memoryId: string;
  memory: { id: string; urn: string; readBranch: string | null; orgName: string; orgUrn: string };
  localPath: string; branch: string; commitSubject: string; logPrefix: string;
  obligations: readonly MirrorObligationRef[];
  mutate: (repo: MirrorRepo) => void | boolean | MirrorMutationResult | Promise<void | boolean | MirrorMutationResult>;
  verify?: (repo: MirrorRepo) => boolean | Promise<boolean>;
  attemptSeq: bigint; maxAttempts: number; targetBranch?: string;
}): Promise<{ cleared: MirrorObligationRef[] }> {
  const cleared: MirrorObligationRef[] = [];
  const refused: MirrorObligationRef[] = [];
  const failed: MirrorObligationRef[] = [];
  const tree: MirrorObligationRef[] = [];
  const repoFor = (refs: readonly MirrorObligationRef[]): MirrorRepo => ({
    localPath: a.localPath, branch: a.branch, memoryUrn: a.memory.urn, memoryId: a.memory.id, obligations: refs,
  });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: a.memory.orgName, GIT_AUTHOR_EMAIL: `hadron@${a.memory.orgUrn}`,
    GIT_COMMITTER_NAME: a.memory.orgName, GIT_COMMITTER_EMAIL: `hadron@${a.memory.orgUrn}`,
  };
  let stopped = false;
  for (const ref of a.obligations) {
    if (stopped) { failed.push(ref); continue; }
    try {
      const result = await a.mutate(repoFor([ref]));
      if (hasIncompleteMirrorMutation(a.localPath)) { tree.push(ref); stopped = true; continue; }
      if (typeof result === 'object' && result !== null) {
        const key = JSON.stringify([ref.nodeId, ref.removeLoc ?? '', ref.branch ?? '']);
        const rowFailed = ref.kind === 'WRITE' ? result.failedWrites.includes(ref.nodeId)
          : (result.failedRemoves ?? []).some(r => JSON.stringify([r.nodeId, r.removeLoc ?? '', r.branch ?? '']) === key);
        if (rowFailed) { tree.push(ref); continue; }
      } else if (result === false) { cleared.push(ref); continue; } // nothing to write: the debt is met, as on the main path (its `settlement` defaults to 'cleared')
      await execGit(['add', '-A'], { cwd: a.localPath });
      const { stdout } = await execGit(['status', '--porcelain'], { cwd: a.localPath });
      if (stdout.trim()) {
        await execGit(['commit', '-m', `${a.commitSubject}\n\n[hadron-server]`], { cwd: a.localPath, env: gitEnv });
        await execGit(['push', '-u', 'origin', `refs/heads/${a.branch}:refs/heads/${a.branch}`], { cwd: a.localPath });
      }
      if (a.verify && !await a.verify(repoFor([ref]))) { tree.push(ref); continue; }
      cleared.push(ref);
    } catch (err) {
      if (isRemoteRefusal(err)) {
        const n = await quarantineUnpublishedCommits(a.localPath, a.branch, a.memory.readBranch ?? undefined);
        if (n > 0) { logQuarantine(a.logPrefix, a.memory.id, a.branch, n); refused.push(ref); continue; }
      }
      console.error(`${a.logPrefix} Row-isolated push failed`, mirrorFailureMetadata(err, 'push', 'PUSH_FAILED'));
      failed.push(ref); stopped = true; // the commit stays on the branch; later rows would only carry it
    }
  }
  const route = { targetBranch: a.targetBranch };
  const charge = (refs: MirrorObligationRef[], errorClass: MirrorErrorClass) => refs.length
    ? settleMirrorObligations(a.db, a.memoryId, refs, { result: 'failed', errorClass }, a.attemptSeq, a.maxAttempts, route) : Promise.resolve();
  await charge(refused, 'PUSH_REJECTED');
  await charge(tree, 'TREE_WRITE');
  await charge(failed, 'PUSH_FAILED');
  return { cleared };
}
