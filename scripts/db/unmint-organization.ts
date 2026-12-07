/**
 * #6210 — remove the mint records of every node in the memories one organization owns.
 *
 * Minted-spec permanence protects a spec that carries its own mint record, whenever that record was written. An
 * organization that minted while the rule was switched off (#1591, 2026-10-01) and does not want those specs held
 * removes their mint records first. Holger's ruling, 2026-12-07: "What was minted is still minted. If it's easier:
 * unmint all Hadron memories/nodes." This is that step, for the organization named on the command line.
 *
 *   DATABASE_URL=<owner url> pnpm tsx scripts/db/unmint-organization.ts --org <organization urn>
 *   DATABASE_URL=<owner url> pnpm tsx scripts/db/unmint-organization.ts --org <organization urn> --apply --expect <nodes>
 *
 * Without `--apply` it counts and writes nothing: one line per memory that holds a mint record (the memory's id, its
 * minted nodes, how many of them are specs, whether the memory is deleted) and one total. `--apply` needs `--expect`
 * with the total a dry run just printed; when the number it is about to change differs, it writes nothing. So an
 * apply always follows a dry run, and a mint made in between is seen and not silently removed.
 *
 * WHAT IT CHANGES. For every node (live or deleted) of every memory (live or deleted) whose `organization_id` is the
 * organization's: `minted_at`, `minted_by`, `minted_by_info`, `minted_rev_no` and `minted_hash` become NULL, in one
 * transaction. Nothing else: no content, no approval (`approved_*` stay, so a node approved at its current revision
 * mints again without a new approval), no revision, no `updated_at`. A memory a person owns is not the
 * organization's and is not touched, even inside one of its Apps; the dry run counts those apart
 * (`in_org_apps_not_owned`), so nothing is left unseen.
 *
 * WHAT FOLLOWS FROM IT. Every node is a draft again (`cor:dmo:120:08`): it can be renumbered, moved without an alias,
 * bulk-replaced and deleted, and the next mint of the memory has all of them in scope and stamps a new mint time.
 * The step cannot be undone by this script. To keep the records, copy them first:
 *   \copy (SELECT n.id, n.minted_at, n.minted_by, n.minted_by_info, n.minted_rev_no, n.minted_hash FROM nodes n
 *          JOIN memories m ON m.id = n.memory_id JOIN organizations o ON o.id = m.organization_id
 *          WHERE o.urn = '<organization urn>' AND n.minted_at IS NOT NULL) TO 'mint-records.csv' CSV HEADER
 *
 * NO production run, not even the dry run, is granted by this file or the pull request that adds it: it needs its own
 * register grant (CLAUDE.md, "Production database"). Ops-script only: no GraphQL, CLI or MCP surface.
 *
 * Safe beside live writers: the update waits at most 5 seconds for a row another writer holds and then fails with
 * nothing written (a mint in progress on the same memory answers its own retryable `SPEC_CORPUS_BUSY`). Safe to
 * repeat: a second apply finds nothing. A failure logs the error's class and code, never its message or the URL.
 *
 * Exit codes: 0 ok (counted, or removed); 1 failed or refused (unknown organization, `--expect` differs), nothing
 * written; 2 usage.
 */
import { pathToFileURL } from 'node:url';
import { Prisma, PrismaClient } from '../../src/generated/prisma/index.js';

const TAG = 'db.unmint_organization';

export interface UnmintOrganizationIo {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

type Args = { org: string; apply: boolean; expect: bigint | null };

/** `--org <urn> [--apply --expect <n>]`, in any order; anything else is a usage error. */
function parseArgs(argv: readonly string[]): Args | null {
  let org: string | null = null;
  let apply = false;
  let expect: bigint | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = argv[i + 1];
    if (arg === '--apply' && !apply) apply = true;
    else if (arg === '--org' && org === null && value !== undefined && value !== '' && !value.startsWith('--')) { org = value; i++; }
    else if (arg === '--expect' && expect === null && value !== undefined && /^(0|[1-9][0-9]{0,14})$/.test(value)) { expect = BigInt(value); i++; }
    else return null;
  }
  if (org === null) return null;
  // The two travel together: an apply states what it expects, and a dry run expects nothing.
  if (apply !== (expect !== null)) return null;
  return { org, apply, expect };
}

/** The nodes this script is about: any node with a mint record in a memory the organization owns. */
const inOrganization = (organizationId: string) => Prisma.sql`
  n.minted_at IS NOT NULL AND n.memory_id IN (SELECT id FROM memories WHERE organization_id = ${organizationId})`;

const SPEC_MARKER = Prisma.sql`('spec' = ANY(n.tags) OR n.role = 'spec' OR n.role LIKE 'spec.%')`;

export async function main(argv: readonly string[], io: UnmintOrganizationIo): Promise<number> {
  const args = parseArgs(argv);
  if (!args) {
    io.log(`${TAG}.usage: --org <organization urn> [--apply --expect <nodes>]   (no --apply counts and writes nothing)`);
    return 2;
  }
  if (!io.env.DATABASE_URL) {
    io.log(`${TAG}.database_url_missing`);
    return 2;
  }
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
      // One statement, so the per-memory lines and the total describe one moment.
      const rows = await db.$queryRaw<Array<{ memory_id: string; deleted: boolean; nodes: bigint; specs: bigint }>>`
        SELECT n.memory_id, m.deleted_at IS NOT NULL AS deleted, count(*) AS nodes,
               count(*) FILTER (WHERE ${SPEC_MARKER}) AS specs
        FROM nodes n JOIN memories m ON m.id = n.memory_id
        WHERE ${inOrganization(org.id)}
        GROUP BY n.memory_id, m.deleted_at ORDER BY n.memory_id`;
      // Not this script's to change, and reported so that it is not overlooked: mint records in a memory that sits
      // in one of the organization's Apps and is owned by a person.
      const [apart] = await db.$queryRaw<Array<{ nodes: bigint }>>`
        SELECT count(*) AS nodes FROM nodes n JOIN memories m ON m.id = n.memory_id
        WHERE n.minted_at IS NOT NULL AND m.organization_id IS NULL
          AND m.app_id IN (SELECT id FROM apps WHERE organization_id = ${org.id})`;
      let nodes = 0n;
      let specs = 0n;
      for (const r of rows) {
        io.log(`${TAG}.memory id=${r.memory_id} minted_nodes=${r.nodes} minted_specs=${r.specs} memory_deleted=${r.deleted}`);
        nodes += r.nodes;
        specs += r.specs;
      }
      io.log(`${TAG} dry_run organization=${org.id} organization_deleted=${org.deleted} memories=${rows.length} minted_nodes=${nodes} minted_specs=${specs} in_org_apps_not_owned=${apart?.nodes ?? 0n} (to remove them: --apply --expect ${nodes})`);
      return 0;
    }

    const expected = args.expect!;
    const outcome = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      const changed = BigInt(await tx.$executeRaw`
        UPDATE nodes n
        SET minted_at = NULL, minted_by = NULL, minted_by_info = NULL, minted_rev_no = NULL, minted_hash = NULL
        WHERE ${inOrganization(org.id)}`);
      // Thrown, so that the transaction rolls back: what it found is not what the operator saw.
      if (changed !== expected) throw new ExpectationFailed(changed);
      return changed;
    }, { timeout: 120_000, maxWait: 10_000 }).catch((error: unknown) => {
      if (error instanceof ExpectationFailed) return error;
      throw error;
    });
    if (outcome instanceof ExpectationFailed) {
      io.log(`${TAG}.expectation_failed expected=${expected} found=${outcome.found} (nothing written; run the dry run again)`);
      return 1;
    }
    io.log(`${TAG} applied organization=${org.id} unminted_nodes=${outcome}`);
    return 0;
  } catch (error) {
    // The class and code only, never the message: it can carry the URL or a value.
    const name = error instanceof Error ? error.constructor.name : typeof error;
    const code = (error as { code?: unknown } | null)?.code;
    io.log(`${TAG}.failed error=${/^\w+$/.test(name) ? name : 'unknown'}${typeof code === 'string' && /^\w+$/.test(code) ? ` code=${code}` : ''}`);
    return 1;
  } finally {
    await db?.$disconnect().catch(() => {});
  }
}

class ExpectationFailed extends Error {
  constructor(readonly found: bigint) { super('expectation failed'); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2), { env: process.env, log: (line) => console.log(line) })
    .then((code) => { process.exitCode = code; })
    .catch(() => { console.log(`${TAG}.failed error=unknown`); process.exitCode = 1; });
}
