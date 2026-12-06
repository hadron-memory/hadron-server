// #5203 S3 — a slug DERIVED from a name never refuses the entity's creation; it iterates
// (hrn:node:hadronmemory.com:specs:cor:urn:010:01, Durable; the suffix spelling is Tunable).
//
// One rule for every creation door that derives a slug from a display name (memory, agent, clone, App):
//
// - the base is the slugified name, or a fallback base when nothing in the charset survives (`!!!`, `:`, `éé`);
// - a candidate that is a reserved word (matched case-insensitively, as `validateUserSlug` does) is skipped;
// - a candidate held by ANY row (live or soft-deleted) is skipped: a derived slug never reclaims a deleted holder,
//   which keeps that entity restorable. That is the #5203 gate's choice (answers, section 3), not spec text; a
//   personal or private memory made by createMemoryInApp follows hrn:node:hadronmemory.com:specs:cor:dmo:060:20 R6 instead;
// - candidates are `base`, `base-2`, `base-3`, … (the worker and ticker spelling, {@link derivedSlugCandidate});
// - the taken set is read with ONE query per batch of candidates, and a create that loses the race for its slug runs
//   again (#5300).
//
// A slug the caller SUPPLIES is not derived and does not come through here: it is validated and refused when reserved
// or taken, with each door's own answer. The NAME is judged before deriving (empty, blank or unstorable is refused
// by the door, as an invalid name).

import { deriveSlugFromName, MAX_ATOM_LEN, RESERVED_SLUGS, UrnParseError } from '../../../shared/lib/urn.js';

/** The base for a name that yields no slug. Not a reserved word, so it is kept when free. */
export const DERIVED_SLUG_FALLBACK = 'untitled';

/** True when `slug` is a reserved word (FR-019), matched case-insensitively as at every create boundary. */
export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug.toLowerCase());
}

/** The slugified name, or `fallback` when the name yields no slug. Pure; no reserved-word or uniqueness rule applied. */
export function derivedSlugBase(name: string, fallback: string = DERIVED_SLUG_FALLBACK): string {
  try {
    return deriveSlugFromName(name);
  } catch (err) {
    if (!(err instanceof UrnParseError)) throw err;
    return fallback; // `empty-derived-slug`: nothing in the charset survived.
  }
}

/**
 * The `n`th candidate for `base` (1-indexed: n=1 IS the bare base). The suffix is applied with room-trimming so the
 * result never exceeds the 64-char atom cap, and a separator the trim exposes is dropped so the atom still ends
 * alphanumeric. Moved here from `workerSlug.ts` (#991), which re-exports it as `workerSlugCandidate`.
 */
export function derivedSlugCandidate(base: string, n: number): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  const room = MAX_ATOM_LEN - suffix.length;
  const trimmed = base.length > room ? base.slice(0, room).replace(/[._-]+$/g, '') : base;
  return `${trimmed}${suffix}`;
}

/**
 * #5300 item 2: how many candidates one probe asks about. The probe is ONE indexed query over exact candidates
 * (`urn IN (...)`), so it needs no prefix match: a `LIKE 'prefix%'` cannot use the `urn` btree under the databases'
 * `en_US.UTF-8` collation, and an exact list has neither of its traps (`_` is a LIKE wildcard in the slug charset; a
 * base near 64 characters trims differently per suffix length). More holders than this under one base cost one more
 * query per batch.
 */
export const DERIVED_SLUG_PROBE_BATCH = 50;

/** The last candidate index tried. Reaching it means the probe is broken, not that the namespace is full. */
export const DERIVED_SLUG_MAX_N = 1000;

/**
 * Returns which of `candidates` (slug atoms) are held under the caller's scope, by a live or a soft-deleted row, in
 * ONE query. Returning extra strings is harmless: only the candidates are compared.
 */
export type TakenAmong = (candidates: string[]) => Promise<Iterable<string>>;

/**
 * The first candidate for `base` (`base`, `base-2`, `base-3`, …) that is not a reserved word and is not held, asking
 * `takenAmong` about {@link DERIVED_SLUG_PROBE_BATCH} candidates at a time (#5300 item 2: no round-trip per
 * candidate). Advisory: the caller's unique index arbitrates a concurrent create, and the door retries a lost race
 * ({@link retryDerivedSlugRace}, #5300 item 1).
 *
 * There is no typed refusal at the cap (hrn:node:hadronmemory.com:specs:cor:urn:010:01, "may never refuse"; #5300 item 3 as amended by the gate):
 * passing {@link DERIVED_SLUG_MAX_N} means the probe is broken, so it is an internal error, logged, with no code.
 */
export async function nextFreeDerivedSlug(base: string, takenAmong: TakenAmong, maxN: number = DERIVED_SLUG_MAX_N): Promise<string> {
  for (let from = 1; from <= maxN; from += DERIVED_SLUG_PROBE_BATCH) {
    const batch: string[] = [];
    for (let n = from; n < from + DERIVED_SLUG_PROBE_BATCH && n <= maxN; n++) {
      const candidate = derivedSlugCandidate(base, n);
      if (!isReservedSlug(candidate)) batch.push(candidate);
    }
    if (batch.length === 0) continue;
    const taken = new Set(await takenAmong(batch));
    const free = batch.find((candidate) => !taken.has(candidate));
    if (free !== undefined) return free;
  }
  console.error(`[derivedSlug] no free slug for base "${base}" within ${maxN} candidates: the probe is broken`);
  throw new Error(`nextFreeDerivedSlug: no free slug for "${base}" within ${maxN} candidates`);
}

/** The index names of the URN uniques a derived door inserts under, keyed by Prisma model (#5300 item 1). */
const URN_UNIQUE_INDEX: Record<string, string> = {
  Memory: 'memories_urn_key',
  Agent: 'agents_urn_key',
  App: 'apps_urn_active_uniq',
};

/**
 * True for a unique violation (P2002) on exactly the `urn` unique of one of `models`. Prisma reports `modelName` and
 * the target as the column list (`['urn']`) or the index name; both are matched exactly, so a violation of any other
 * unique (`legacy_urn`, a composite, a node's `(loc, memory_id)`) is never taken for a slug clash (Victor's FIT on #5300).
 */
export function isUrnUniqueViolationOf(err: unknown, models: readonly ('Memory' | 'Agent' | 'App')[]): boolean {
  const e = err as { code?: unknown; meta?: { modelName?: unknown; target?: unknown } } | null;
  if (!e || e.code !== 'P2002') return false;
  const modelName = typeof e.meta?.modelName === 'string' ? e.meta.modelName : null;
  const target = e.meta?.target;
  return models.some((model) => {
    if (modelName !== null && modelName !== model) return false;
    if (Array.isArray(target)) return target.length === 1 && target[0] === 'urn' && modelName === model;
    return target === URN_UNIQUE_INDEX[model];
  });
}

/**
 * How many times a derived create runs before a lost race stops being retried (#5300 item 1).
 *
 * Every lost race means another create COMMITTED the candidate, so each round of k concurrent creates under one base
 * lets at least one of them through, and k such creates finish within k attempts. The bound is therefore sized for
 * fan-out, not for luck: 5 let the sixth of six concurrent same-name creates fail (Abigail's LOCAL F1 on #5604), and a
 * derivation may never refuse (hrn:node:hadronmemory.com:specs:cor:urn:010:01). Passing it means more than this many
 * creates under one base at once, or a probe that misses a holder the unique index sees: an internal error, as for the cap.
 */
export const DERIVED_SLUG_RACE_ATTEMPTS = 32;

/**
 * Runs a derived create, and runs it again while it loses the race for its slug (#5300 item 1, hrn:node:hadronmemory.com:specs:cor:urn:010:01: a
 * derivation never refuses). `run` must mint the slug afresh on each call; a fresh statement after the winner's commit
 * sees the winner, so the next mint takes the next candidate. `run` must start its own transaction: a P2002 aborts the
 * Postgres transaction it happened in, and a retry on it would only fail with 25P02.
 *
 * Only `isSlugClash` errors are retried; anything else is thrown at once. A SUPPLIED slug is never retried (the caller
 * passes `derived: false`): it keeps each door's own refusal. Losing {@link DERIVED_SLUG_RACE_ATTEMPTS} races in a row
 * is not an answer for the user: it is logged and thrown as an internal error, with no typed code (as for the cap).
 *
 * #6081 (hrn:node:hadronmemory.com:specs:cor:urn:010:01, "a slug the caller supplies is never retried and keeps its door's own
 * refusal"): a supplied slug whose holder committed after the door's pre-check read loses at the unique instead. When the
 * door passes `suppliedClashRefusal`, that clash throws the refusal it returns (the pre-check's own error, so the two answers
 * are byte-equal whatever the timing); without it, or for any other error, the error is thrown as it came.
 */
export async function retryDerivedSlugRace<T>(
  derived: boolean,
  isSlugClash: (err: unknown) => boolean,
  run: (attempt: number) => Promise<T>,
  suppliedClashRefusal?: () => Error,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(attempt);
    } catch (err) {
      if (!derived && suppliedClashRefusal && isSlugClash(err)) throw suppliedClashRefusal();
      if (!derived || !isSlugClash(err)) throw err;
      if (attempt >= DERIVED_SLUG_RACE_ATTEMPTS) {
        console.error(`[derivedSlug] lost the race for a derived slug ${attempt} times in a row`);
        throw new Error(`retryDerivedSlugRace: lost the race for a derived slug ${attempt} times`, { cause: err });
      }
    }
  }
}
