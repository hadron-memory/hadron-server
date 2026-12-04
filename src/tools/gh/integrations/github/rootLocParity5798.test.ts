/**
 * #5798 item 3: the root page's slug loc is derived twice — in SQL by `hadron_root_page_slug_loc(urn)` (the #5640 flag
 * triggers, prisma/git-mirror-obligation-invariants.sql) and in TypeScript by `rootLocForMemory` (the push's step 6
 * and the sync's root README.md). The two must agree on every memory URN shape, or the flag is stamped for a loc the
 * push never treats as the front page (or the reverse). `rootLocForMemory` throws where there is no slug loc; that
 * reads as "none" here. This pins current, built-as behaviour (Vera's FIT condition b), not a new rule.
 */
import { describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { rootLocForMemory } from '../localFs/loadNodeFromFs.js';

const ts = (urn: string): string | null => {
  try { return rootLocForMemory(urn); } catch { return null; }
};
const sql = async (urn: string): Promise<string | null> =>
  (await db.$queryRaw<Array<{ loc: string | null }>>`SELECT hadron_root_page_slug_loc(${urn}) AS loc`)[0]!.loc;

const URNS: Array<[string, string | null]> = [
  ['org:slug', 'slug'],
  ['hrn:mem:org:slug', 'slug'],
  ['urn:memory:org:slug', 'slug'],
  ['org::slug', 'slug'], // `::` folds to `:`
  ['urn:memory:org::slug', 'slug'],
  ['org:slug:', null], // a trailing colon is a third (empty) atom: no single-atom slug
  ['org:a:b', null], // a compound slug
  ['org:::slug', null], // folds to `org::slug`: an empty middle atom
  ['orgslug', null], // no separator
  [':slug', null], // an empty org half
  ['org:', null], // an empty slug half
  ['', null],
  ['HRN:MEM:org:slug', null], // the scheme prefixes are matched case-sensitively on both sides
  ['urn:memory:slug', null], // no org atom
];
// Not listed: whitespace, control or non-ASCII characters inside the slug atom. rootLocForMemory also runs validateLoc
// and the SQL function does not, so they would diverge, but a memory URN is validated at creation and cannot hold
// them; mirroring validateLoc in SQL is not this issue's change (stated in the PR).

describe('#5798 item 3: SQL and TypeScript derive the same root-page slug loc', () => {
  for (const [urn, expected] of URNS) {
    it(`"${urn}" -> ${expected === null ? 'none' : `"${expected}"`}`, async () => {
      expect(ts(urn)).toBe(expected);
      expect(await sql(urn)).toBe(expected);
    });
  }
});
