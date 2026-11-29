/**
 * #5439: the #3746/#2973 passkey clock seam replaces `public.hadron_passkey_clock_offset()` inside COMMITTING transactions
 * (the inserted passkey row must survive). `CREATE OR REPLACE FUNCTION` with no SET clause RESETS `proconfig`, so the seam's
 * bare replace-and-restore left the shared per-worker test database with the #5096 `search_path = public, pg_temp` pin wiped,
 * and `src/lib/guardSearchPath5096.test.ts` then failed order-dependently in whichever worker had run a seam file first
 * (the issue's repro: the seam file then the guard file, one worker, two failures both naming this function).
 *
 * This file holds the deterministic side of that pin; the guard test itself is untouched (gate condition 2).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CREATE_OFFSET = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.hadron_passkey_clock_offset\s*\(/gi;
const PINNED = /SET\s+search_path\s*=\s*public\s*,\s*pg_temp/i;
const BODY_START = /\bAS\s+\$\$/i;

/** Every .ts file under src/, relative paths, so a future seam site cannot escape the pin by moving. */
function srcFiles(dir: URL, prefix: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...srcFiles(new URL(`${e.name}/`, dir), `${prefix}${e.name}/`));
    else if (e.name.endsWith('.ts')) out.push(`${prefix}${e.name}`);
  }
  return out;
}

describe('source level: nothing replaces the clock-seam function without its #5096 pin (#5439)', () => {
  it('every CREATE of public.hadron_passkey_clock_offset in src/ carries SET search_path = public, pg_temp', () => {
    const offenders: string[] = [];
    for (const rel of srcFiles(new URL('../', import.meta.url), '')) {
      const text = readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');
      CREATE_OFFSET.lastIndex = 0;
      for (let m = CREATE_OFFSET.exec(text); m; m = CREATE_OFFSET.exec(text)) {
        // The statement header runs from the CREATE to the body (`AS $$`); the pin must sit inside it, as in prisma sources.
        const rest = text.slice(m.index, m.index + 400);
        const header = BODY_START.test(rest) ? rest.slice(0, BODY_START.exec(rest)!.index) : rest;
        if (!PINNED.test(header)) offenders.push(`src/${rel}:${text.slice(0, m.index).split('\n').length}`);
      }
    }
    // Use the shared seam helper (src/test/passkeyClockOffsetSeam.ts): a bare create commits an unpinned function and the
    // guard test fails in whichever worker later shares that database — order-dependent, never at the culprit.
    expect(offenders, 'a CREATE without SET search_path resets proconfig (#5096); use the seam helper').toEqual([]);
  });
});
