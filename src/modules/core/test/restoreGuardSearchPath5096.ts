/**
 * #5096: a test that replays an OLD migration on its worker's database re-creates functions without their pinned search_path
 * (`CREATE OR REPLACE FUNCTION` with no SET clause resets it), and then restores the current invariants file. Restoring the
 * functions is not enough: the pins live in prisma/guard-search-path-invariants.sql, applied last, so call this after the
 * restore, or a later test file on the same worker database sees unpinned guards (src/lib/guardSearchPath5096.test.ts names them).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Client } from 'pg';

const GUARD_SEARCH_PATH_SQL = readFileSync(fileURLToPath(new URL('../../../../prisma/guard-search-path-invariants.sql', import.meta.url)), 'utf8');

export const restoreGuardSearchPath = (client: Pick<Client, 'query'>): Promise<unknown> => client.query(GUARD_SEARCH_PATH_SQL);

/**
 * #6135: the application functions on this worker's database that lack the pin, by the same rule as
 * src/lib/guardSearchPath5096.test.ts. A test that replays SQL asserts this is empty when it is done, so a missing restore fails in
 * the file that caused it, not later and order-dependently in the guard file (which only sees it when it lands on the same worker).
 */
export const unpinnedFunctions = async (prisma: { $queryRawUnsafe: <T>(sql: string) => Promise<T> }): Promise<string[]> =>
  (await prisma.$queryRawUnsafe<Array<{ sig: string }>>(`
    SELECT p.oid::regprocedure::text AS sig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prokind = 'f'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
       AND NOT (p.proconfig IS NOT NULL AND 'search_path=public, pg_temp' = ANY (p.proconfig))
     ORDER BY 1`)).map((r) => r.sig);
