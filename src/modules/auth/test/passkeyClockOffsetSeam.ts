/**
 * #5439 (the #3746/#2973 clock seam vs #5096): `CREATE OR REPLACE FUNCTION` with no SET clause RESETS `proconfig`, so the
 * clock-seam tests that replace `public.hadron_passkey_clock_offset()` inside COMMITTING transactions (the inserted passkey
 * row must survive, so the replacement cannot roll back) were leaving the shared per-worker test database with the #5096
 * `search_path = public, pg_temp` pin wiped; `src/modules/platform/lib/guardSearchPath5096.test.ts` then failed order-dependently in whichever
 * worker had run a seam file (pinned by src/test/passkeyClockSeam5439.test.ts).
 *
 * Every create through this helper carries the pin as literal text (the #5439 pin scans sources for it), and the restore
 * replays the definition `prisma/passkey-invariants.sql` ships — read from the file, never hand-copied — followed by the pin
 * the shipped create itself omits (post-push.sql applies the #5096 loop LAST, after that file).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Anything with an `$executeRawUnsafe`: the Prisma client or any of its transaction clients. */
export type RawExecutor = { $executeRawUnsafe: (query: string) => Promise<number> };

const OFFSET_FN = 'hadron_passkey_clock_offset';
const shipped = (() => {
  const line = readFileSync(fileURLToPath(new URL('../../../../prisma/passkey-invariants.sql', import.meta.url)), 'utf8')
    .split('\n')
    .find((l) => l.startsWith(`CREATE OR REPLACE FUNCTION public.${OFFSET_FN}(`));
  if (line === undefined) {
    throw new Error(`prisma/passkey-invariants.sql no longer creates public.${OFFSET_FN}(); re-anchor the #5439 seam helper to its new shape`);
  }
  return line;
})();

/**
 * Replace the platform clock offset (the test seam) inside the caller's transaction, KEEPING the #5096 pin: a bare create
 * would reset it, and on commit the worker database would carry an unpinned guard function.
 */
export async function setPasskeyClockOffset(tx: RawExecutor, ms: number): Promise<void> {
  if (!Number.isSafeInteger(ms)) throw new Error('offset must be an integer');
  await tx.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION public.hadron_passkey_clock_offset() RETURNS interval LANGUAGE sql STABLE SET search_path = public, pg_temp
    AS $$ SELECT interval '${ms} milliseconds' $$`);
}

/** Put the clock back to the zero the invariants file ships — its own definition verbatim, then the pin that create omits. */
export async function restorePasskeyClockOffset(tx: RawExecutor): Promise<void> {
  await tx.$executeRawUnsafe(shipped);
  await tx.$executeRawUnsafe(`ALTER FUNCTION public.hadron_passkey_clock_offset() SET search_path = public, pg_temp`);
}
