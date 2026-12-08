/**
 * #6210 — remove the mint records of every node in the memories one organization owns.
 *
 * Minted-spec permanence protects a spec that carries its own mint record, whenever that record was written. An
 * organization that minted while the rule was switched off (#1591, 2026-10-01) and does not want those specs held
 * removes their mint records first. Holger's ruling, 2026-12-07: "What was minted is still minted. If it's easier:
 * unmint all Hadron memories/nodes." This is that step, for the organization named on the command line (#6249).
 *
 *   DATABASE_URL=<owner url> pnpm tsx scripts/db/unmint-organization.ts --org <organization urn>
 *   DATABASE_URL=<owner url> pnpm tsx scripts/db/unmint-organization.ts --org <organization urn> --apply --expect <nodes> --fingerprint <hex> --backup <new file>
 *
 * Without `--apply` it reads and writes nothing: one line per memory that holds a mint record (the memory's id, its
 * minted nodes, how many of them are specs, whether the memory is deleted) and one total with a FINGERPRINT, the
 * SHA-256 of every mint record it found (node id, time, minter, revision, hash). `--apply` needs `--expect` and
 * `--fingerprint` exactly as that dry run printed them. It locks the rows, computes both again from what it locked,
 * and writes nothing when either differs. So an apply removes exactly the records an operator saw: a mint added,
 * removed, replaced or made again in between changes the fingerprint even when the count stays the same.
 *
 * THE BACKUP. `--apply` also needs `--backup <file>`, a path that does not exist yet. Inside the transaction, after
 * the locks and the two checks and before the update, the script writes the locked records there: one JSON object
 * per line with the node's id and its five values (mode 0600). So the file holds exactly the records this run
 * removes, never an earlier or a later set. When the file cannot be written, or the run fails after writing it,
 * nothing is removed and the file is deleted again. Restoring a record is one UPDATE of the five columns per line.
 * Run in a container, the file is in the container: copy it out before the container is replaced.
 *
 * WHICH MEMORIES. Those whose stored owner is the organization (`organization_id`) and that are not a person's
 * (`user_id IS NULL`: not a personal or private memory). Live and deleted memories, live and deleted nodes. Two
 * kinds are NOT touched and are counted apart in the dry run, so nothing is left unseen:
 *   - `org_personal_not_touched`: a personal or private memory stored under the organization;
 *   - `org_apps_person_owned_not_touched`: a memory a person owns inside one of the organization's Apps.
 * A number above zero there goes to whoever granted the run; this script has no way to remove those.
 *
 * WHAT IT CHANGES. `minted_at`, `minted_by`, `minted_by_info`, `minted_rev_no` and `minted_hash` become NULL, in one
 * transaction. Nothing else: no content, no approval (`approved_*` stay, so a node approved at its current revision
 * mints again without a new approval), no revision, no `updated_at`.
 *
 * WHAT FOLLOWS FROM IT. Every node is a draft again (`cor:dmo:120:08`): it can be renumbered, moved without an alias,
 * bulk-replaced and deleted, and the next mint of the memory has all of them in scope and stamps a new mint time.
 * The step cannot be undone by this script; the backup file is what a restore would be made from.
 *
 * NO production run, not even the dry run, is granted by this file or the pull request that adds it: it needs its own
 * register grant (CLAUDE.md, "Production database"). Ops-script only: no GraphQL, CLI or MCP surface.
 *
 * LOCKS, in the mint's own order (memory, then nodes). The apply takes the organization's memory rows `FOR SHARE`
 * in id order, then the minted node rows `FOR UPDATE` in id order, each wait bounded by a 5-second lock timeout; on
 * a timeout nothing is written and the exit code is 1. While it holds them:
 *   - a transfer of one of those memories to another owner waits, so the set of memories cannot change under it;
 *   - a mint of one of those memories waits at its memory lock (it takes that row `FOR UPDATE` with no timeout) and
 *     runs after this commits; a mint that is already past its memory lock makes THIS script time out instead.
 * A memory transferred INTO the organization, and a minted node moved INTO one of its memories, after the locks are
 * taken is not in the set and is not touched: the update names the locked node ids. A writer that already holds one
 * of those node rows and then needs its memory row can deadlock with this script; Postgres aborts one of the two,
 * and when it is this script nothing is written (exit 1, `pg=40P01`).
 * Safe to repeat: after an apply, a dry run finds nothing. A failure logs the error's class and code, never its
 * message or the URL.
 *
 * Exit codes: 0 ok (counted, or removed); 1 failed or refused (unknown organization, the count or the fingerprint
 * differs, the backup file exists or cannot be written, a lock was not granted in time), nothing written; 2 usage.
 */
import { createHash } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Prisma, PrismaClient } from '../../src/generated/prisma/index.js';

const TAG = 'db.unmint_organization';
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

export interface UnmintOrganizationIo {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** Tests only: a shorter lock timeout than the 5 seconds a real run uses. */
  lockTimeoutMs?: number;
  /** Tests only: called inside the apply's transaction once every lock is held and before anything is written. */
  onLocked?: () => Promise<void>;
}

type Args = { org: string; apply: boolean; expect: bigint | null; fingerprint: string | null; backup: string | null };

/** `--org <urn> [--apply --expect <n> --fingerprint <hex> --backup <file>]`, in any order; anything else is a usage error. */
function parseArgs(argv: readonly string[]): Args | null {
  let org: string | null = null;
  let apply = false;
  let expect: bigint | null = null;
  let fingerprint: string | null = null;
  let backup: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = argv[i + 1];
    if (arg === '--apply' && !apply) apply = true;
    else if (arg === '--org' && org === null && value !== undefined && value !== '' && !value.startsWith('--')) { org = value; i++; }
    else if (arg === '--expect' && expect === null && value !== undefined && /^(0|[1-9][0-9]{0,14})$/.test(value)) { expect = BigInt(value); i++; }
    else if (arg === '--fingerprint' && fingerprint === null && value !== undefined && /^[0-9a-f]{64}$/.test(value)) { fingerprint = value; i++; }
    else if (arg === '--backup' && backup === null && value !== undefined && value !== '' && !value.startsWith('--')) { backup = value; i++; }
    else return null;
  }
  if (org === null) return null;
  // The four travel together: an apply states what it expects and where its backup goes; a dry run takes none.
  if (apply !== (expect !== null) || apply !== (fingerprint !== null) || apply !== (backup !== null)) return null;
  return { org, apply, expect, fingerprint, backup };
}

/** One mint record, as read from a node row. */
interface MintRecord {
  id: string;
  minted_at: Date;
  minted_by: string | null;
  minted_by_info: string | null;
  minted_rev_no: number | null;
  minted_hash: string | null;
}

const RECORD_COLUMNS = Prisma.sql`n.id, n.minted_at, n.minted_by, n.minted_by_info, n.minted_rev_no, n.minted_hash`;

/** The backup file's text: one JSON object per record, in id order, each on its own line. */
export function mintRecordBackup(records: readonly MintRecord[]): string {
  return [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((r) => `${JSON.stringify({
    id: r.id, minted_at: r.minted_at.toISOString(), minted_by: r.minted_by, minted_by_info: r.minted_by_info,
    minted_rev_no: r.minted_rev_no, minted_hash: r.minted_hash,
  })}\n`).join('');
}

/**
 * What an apply is bound to: every record's node id and all five values, in id order. Two sets with the same count
 * and one differing value, or one differing node, have different fingerprints.
 */
export function mintRecordFingerprint(records: readonly MintRecord[]): string {
  const hash = createHash('sha256');
  for (const r of [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    hash.update(JSON.stringify([r.id, r.minted_at.toISOString(), r.minted_by, r.minted_by_info, r.minted_rev_no, r.minted_hash]));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/** The memories this script is about: stored under the organization and not a person's (no personal or private memory). */
const organizationMemories = (organizationId: string) => Prisma.sql`organization_id = ${organizationId} AND user_id IS NULL`;

const SPEC_MARKER = Prisma.sql`('spec' = ANY(n.tags) OR n.role = 'spec' OR n.role LIKE 'spec.%')`;

export async function main(argv: readonly string[], io: UnmintOrganizationIo): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    io.log(`${TAG}.usage: --org <organization urn> [--apply --expect <nodes> --fingerprint <hex> --backup <new file>]   (no --apply reads and writes nothing)`);
    return 2;
  }
  if (!io.env.DATABASE_URL) {
    io.log(`${TAG}.database_url_missing`);
    return 2;
  }
  const lockTimeoutMs = Math.trunc(io.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1) throw new Error('lockTimeoutMs must be a positive integer');
  let db: PrismaClient | undefined;
  try {
    db = new PrismaClient({ datasourceUrl: io.env.DATABASE_URL });
    const orgs = await db.$queryRaw<Array<{ id: string; deleted: boolean }>>`
      SELECT id, deleted_at IS NOT NULL AS deleted FROM organizations WHERE urn = ${args.org}`;
    if (orgs.length !== 1) {
      io.log(`${TAG}.organization_not_found`);
      return 1;
    }
    const org = orgs[0]!;

    if (!args.apply) {
      // One statement, so the per-memory lines, the total and the fingerprint describe one moment.
      const rows = await db.$queryRaw<Array<MintRecord & { memory_id: string; memory_deleted: boolean; is_spec: boolean }>>`
        SELECT ${RECORD_COLUMNS}, n.memory_id, m.deleted_at IS NOT NULL AS memory_deleted, ${SPEC_MARKER} AS is_spec
        FROM nodes n JOIN memories m ON m.id = n.memory_id
        WHERE n.minted_at IS NOT NULL AND m.id IN (SELECT id FROM memories WHERE ${organizationMemories(org.id)})
        ORDER BY n.memory_id, n.id`;
      // Not this script's to change, and reported so that they are not overlooked.
      const [apart] = await db.$queryRaw<Array<{ org_personal: bigint; person_owned: bigint }>>`
        SELECT count(*) FILTER (WHERE m.organization_id = ${org.id}) AS org_personal,
               count(*) FILTER (WHERE m.organization_id IS NULL) AS person_owned
        FROM nodes n JOIN memories m ON m.id = n.memory_id
        WHERE n.minted_at IS NOT NULL AND (
          (m.organization_id = ${org.id} AND m.user_id IS NOT NULL)
          OR (m.organization_id IS NULL AND m.app_id IN (SELECT id FROM apps WHERE organization_id = ${org.id})))`;
      const perMemory = new Map<string, { deleted: boolean; nodes: number; specs: number }>();
      for (const r of rows) {
        const m = perMemory.get(r.memory_id) ?? { deleted: r.memory_deleted, nodes: 0, specs: 0 };
        m.nodes += 1;
        if (r.is_spec) m.specs += 1;
        perMemory.set(r.memory_id, m);
      }
      for (const [id, m] of perMemory) {
        io.log(`${TAG}.memory id=${id} minted_nodes=${m.nodes} minted_specs=${m.specs} memory_deleted=${m.deleted}`);
      }
      const specs = rows.filter((r) => r.is_spec).length;
      const fingerprint = mintRecordFingerprint(rows);
      io.log(`${TAG} dry_run organization=${org.id} organization_deleted=${org.deleted} memories=${perMemory.size} minted_nodes=${rows.length} minted_specs=${specs} org_personal_not_touched=${apart?.org_personal ?? 0n} org_apps_person_owned_not_touched=${apart?.person_owned ?? 0n} fingerprint=${fingerprint} (to remove them: --apply --expect ${rows.length} --fingerprint ${fingerprint} --backup <new file>)`);
      return 0;
    }

    const expected = args.expect!;
    const backupPath = args.backup!;
    let backupWritten = false;
    const outcome = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
      // The mint's own order: the memory rows first, then the node rows. FOR SHARE keeps each memory with this owner
      // (a transfer waits) and holds a new mint at its memory lock until this commits.
      const memories = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM memories WHERE ${organizationMemories(org.id)} ORDER BY id FOR SHARE`;
      const memoryIds = memories.map((m) => m.id);
      const locked = await tx.$queryRaw<MintRecord[]>`
        SELECT ${RECORD_COLUMNS} FROM nodes n
        WHERE n.memory_id = ANY(${memoryIds}::text[]) AND n.minted_at IS NOT NULL
        ORDER BY n.id FOR UPDATE`;
      // Thrown, so that the transaction rolls back: what is locked is not what the operator saw.
      const found = mintRecordFingerprint(locked);
      if (BigInt(locked.length) !== expected || found !== args.fingerprint) throw new ExpectationFailed(BigInt(locked.length), found);
      // The backup is these locked rows and nothing else: written before the update, inside the transaction. `wx`
      // refuses an existing file, so no earlier backup is overwritten.
      try {
        writeFileSync(backupPath, mintRecordBackup(locked), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        throw new BackupFailed((error as { code?: unknown } | null)?.code);
      }
      backupWritten = true;
      await io.onLocked?.();
      const ids = locked.map((r) => r.id);
      const changed = await tx.$executeRaw`
        UPDATE nodes
        SET minted_at = NULL, minted_by = NULL, minted_by_info = NULL, minted_rev_no = NULL, minted_hash = NULL
        WHERE id = ANY(${ids}::text[])`;
      if (changed !== ids.length) throw new Error('the update did not change exactly the locked rows');
      return BigInt(changed);
    }, { timeout: 120_000, maxWait: 10_000 }).catch((error: unknown) => {
      // Nothing was removed, so the file describes no removal: take it away again (it also frees the path for the
      // next attempt). Only a file this run wrote.
      if (backupWritten) rmSync(backupPath, { force: true });
      if (error instanceof ExpectationFailed || error instanceof BackupFailed) return error;
      throw error;
    });
    if (outcome instanceof BackupFailed) {
      io.log(`${TAG}.backup_failed${outcome.code ? ` code=${outcome.code}` : ''} (nothing written; --backup must name a file that does not exist, in a directory that does)`);
      return 1;
    }
    if (outcome instanceof ExpectationFailed) {
      io.log(`${TAG}.expectation_failed expected=${expected} found=${outcome.found} fingerprint_matches=${outcome.fingerprint === args.fingerprint} (nothing written; run the dry run again)`);
      return 1;
    }
    io.log(`${TAG} applied organization=${org.id} unminted_nodes=${outcome} backup_records=${outcome}`);
    return 0;
  } catch (error) {
    // The class and code only, never the message: it can carry the URL or a value. A lock that was not granted in
    // time shows as the driver's error with Postgres's 55P03 in its meta, so that code is named when it is there.
    const name = error instanceof Error ? error.constructor.name : typeof error;
    const code = (error as { code?: unknown } | null)?.code;
    const pgCode = (error as { meta?: { code?: unknown } } | null)?.meta?.code;
    io.log(`${TAG}.failed error=${/^\w+$/.test(name) ? name : 'unknown'}${typeof code === 'string' && /^\w+$/.test(code) ? ` code=${code}` : ''}${typeof pgCode === 'string' && /^\w+$/.test(pgCode) ? ` pg=${pgCode}` : ''}`);
    return 1;
  } finally {
    await db?.$disconnect().catch(() => {});
  }
}

class BackupFailed extends Error {
  readonly code: string | null;
  constructor(code: unknown) {
    super('backup failed');
    this.code = typeof code === 'string' && /^\w+$/.test(code) ? code : null;
  }
}

class ExpectationFailed extends Error {
  constructor(readonly found: bigint, readonly fingerprint: string) { super('expectation failed'); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2), { env: process.env, log: (line) => console.log(line) })
    .then((code) => { process.exitCode = code; })
    .catch(() => { console.log(`${TAG}.failed error=unknown`); process.exitCode = 1; });
}
