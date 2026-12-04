/**
 * The per-process price lookup cache (#5021), kept in its own module with no runtime imports so that test setup
 * (src/test/helpers.ts cleanDb) can reset it without loading the metering module, which several tests mock.
 */
import type { AiModelPrice } from '../../../../generated/prisma/index.js';

export interface CachedPrice {
  row: AiModelPrice | null;
  fetchedAt: number;
  /** #5021: when the next row for this key takes effect (ms), or null when none is known. The entry is not served
   * from that instant on, so a process that cached the old row switches at the new row's effective instant. */
  nextEffectiveAt: number | null;
}

/**
 * How long a process may serve a cached price lookup, in milliseconds. It is also the minimum lead of a new price row
 * (#5021, hrn:node:hadronmemory.com:specs:cor:dmo:170:06): `setAiModelPrice` refuses an `effectiveAt` earlier than now
 * plus this lifetime and defaults an omitted one to it, so every process's cache has expired, or knows the new row's
 * effective instant, before the row takes effect. One number for both, on purpose.
 */
export const PRICE_CACHE_TTL_MS = 60_000;

/**
 * #5505 (hrn:node:hadronmemory.com:specs:cor:dmo:170:06, Holger A 2026-11-28): the database enforces the lead too, so
 * the price-row trigger will refuse an INSERT dated earlier than ITS clock plus {@link PRICE_CACHE_TTL_MS}. This process
 * judges its own bound on the application clock, a request before the INSERT, so a bound of exactly that lifetime would
 * lose to any clock difference or latency. `setAiModelPrice` therefore keeps this named margin over the database's
 * floor: it refuses an `effectiveAt` earlier than now plus {@link PRICE_ROW_MIN_LEAD_MS} and defaults an omitted one to
 * it. The database floor stays the cache lifetime; only the mutation adds the margin (never loosen the floor to absorb
 * skew). Shipped as the EXPAND step before the trigger's bound moves, so the image serving when that contract migration
 * lands already writes rows it accepts (the #5213 rolling-deploy hazard, Xanthos #157260, Xan's amended gate).
 */
export const PRICE_ROW_LEAD_MARGIN_MS = 5_000;

/** The lead `setAiModelPrice` enforces and defaults to: the cache lifetime plus {@link PRICE_ROW_LEAD_MARGIN_MS}. */
export const PRICE_ROW_MIN_LEAD_MS = PRICE_CACHE_TTL_MS + PRICE_ROW_LEAD_MARGIN_MS;

/**
 * #5505: the opening words of the price-row trigger's CONTRACT-step refusal, the one place they are written. This image
 * recognises a refusal that starts with them, followed by a whole number of seconds and "seconds from now", so the
 * contract migration MUST word its refusal `<this prefix> <N> seconds from now…`. `priceLeadExpand5505.test.ts` pin 7
 * fails on any SQL under `prisma/` that adds a lead to the INSERT bound without this wording.
 */
export const PRICE_ROW_LEAD_REFUSAL_PREFIX = 'Price rows take effect at least';
export const priceCache = new Map<string, CachedPrice>();

/** Test hook: drop the price cache (e.g. after seeding AiModelPrice rows). */
export function clearPriceCache(): void {
  priceCache.clear();
}
