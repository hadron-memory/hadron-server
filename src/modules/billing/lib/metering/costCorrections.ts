/**
 * #5024 (Billing A15) — cost corrections. A unit of usage priced from the wrong price row is corrected by a separate record
 * (`usage_cost_corrections`) that names the unit, the corrected price row, the corrected cost and the reason; the unit's own
 * cost is never touched. Where the unit was charged, one ledger `adjustment` carries the difference and names the correction
 * (hrn:node:hadronmemory.com:specs:cor:dmo:170:06; the append-only entry rule is :08). Plan:
 * hrn:node:hadronmemory.com:hadron-server:design:subscription-billing-plan, section 7, slice A15.
 *
 * Money rules, each pinned in costCorrections5024.test.ts:
 * - Every refusal is judged before the first write (the input checks read two immutable price rows, nothing else).
 * - The call takes an advisory lock on the WRONG row for its transaction and selects after taking it, so a call that waited
 *   sees what the first one committed and a unit is corrected once. Two calls for different wrong rows cannot reach one unit
 *   at the same time: a unit's current row is one row.
 * - A unit's CURRENT row is its newest correction's row, else its own recorded row. A unit recorded before slice A16 has no
 *   recorded row and is never selected.
 * - "Charged" is the existence of the unit's debit on the ledger, never its recorded markup (a debit can fail after the unit
 *   is inserted, leaving a markup and no entry).
 * - The corrected charge's markup is the corrected row's own, else the unit's recorded markup, else the fleet default in force
 *   at correction time (markupBpFor). The third arm covers only a charged unit with no recorded markup, a state no server
 *   writer produces (the writer that records a unit's price row writes its markup in the same insert whenever it debits) but no
 *   CHECK forbids; pin 1e (#5679 item 1).
 * - The adjustment is previous charge minus corrected charge: positive returns credit to an overcharged account. The previous
 *   charge is the newest correction's charge, else the debit's magnitude. A zero difference writes the correction and no
 *   adjustment (A1's adjustCredits refuses zero). A deleted owner gets the correction and no adjustment (#5352: the append
 *   refuses it and writes nothing).
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { adjustCredits, applyMarkupBp, computeCostMicroCents, LedgerOwnerDeletedError, markupBpFor } from './index.js';
import type { OwnerRef } from '../../../auth/lib/owner.js';

/** The most units one call corrects, and its default. */
export const COST_CORRECTION_MAX_LIMIT = 1000;
/** The longest `reason`, in characters: it is kept for good. */
export const COST_CORRECTION_REASON_MAX = 500;
/** The first key of the advisory lock (the second is the wrong row's id). Read by the concurrency pin. */
export const COST_CORRECTION_LOCK_CLASS = 'usage-cost-correction';
/** One call's transaction: a 1,000-unit batch is about three statements per unit. */
const TX_TIMEOUT_MS = 120_000;
const TX_MAX_WAIT_MS = 30_000;

/**
 * #5675 item 1: the writer's own invariant broke. A unit with a live debit is charged, so its corrected charge is never null;
 * the adjustment below is skipped when it is null, and that skip is right only for a unit never charged. Thrown before the
 * correction row is written, so the whole call rolls back and nothing is skipped silently
 * (hrn:node:hadronmemory.com:specs:cor:dmo:170:06). Unreachable while `applyMarkupBp` returns a bigint for every input; it is a
 * tripwire for a later writer or a change to that function. Not an input fault: the GraphQL door answers it as an internal error.
 */
export class CostCorrectionChargeMissingError extends Error {
  constructor() {
    super('A charged unit has no corrected charge; nothing was written.');
    this.name = 'CostCorrectionChargeMissingError';
  }
}

/** An input fault, judged before any write. The GraphQL door maps it to BAD_USER_INPUT. */
export class CostCorrectionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CostCorrectionInputError';
  }
}

export interface CorrectUsageCostsParams {
  wrongPriceRowId: string;
  correctedPriceRowId: string;
  reason: string;
  /** Default and maximum 1,000. */
  limit?: number | null;
  /** The platform admin making the call. */
  actorId: string | null;
}

export interface CorrectUsageCostsResult {
  /** Units corrected by this call. */
  corrected: number;
  /** Units still on the wrong row after it: call again until this is 0. */
  remaining: number;
}

type Db = Pick<PrismaClient, '$transaction' | 'aiModelPrice'>;

type UnitRow = {
  id: string;
  tokens_in: number | null;
  tokens_out: number | null;
  markup_basis_points: number | null;
  newest_correction_id: string | null;
  newest_charge: string | null;
};
type DebitRow = { source_id: string; amount: string; organization_id: string | null; owner_user_id: string | null };

/**
 * The units whose current price row is `wrongId`. The id set comes from the two indexes that can name the row (the unit's own
 * `price_row_id`, and a correction's), then the current row is judged per unit.
 */
const selection = (wrongId: string) => Prisma.sql`
  FROM usage_events ue
  LEFT JOIN LATERAL (
    SELECT c.id, c.price_row_id, c.corrected_charge_micro_cents
    FROM usage_cost_corrections c WHERE c.usage_event_id = ue.id ORDER BY c.seq DESC LIMIT 1
  ) nc ON true
  WHERE ue.id IN (
      SELECT id FROM usage_events WHERE price_row_id = ${wrongId}
      UNION
      SELECT usage_event_id FROM usage_cost_corrections WHERE price_row_id = ${wrongId}
    )
    AND coalesce(nc.price_row_id, ue.price_row_id) = ${wrongId}`;

function parseLimit(limit: number | null | undefined): number {
  const value = limit ?? COST_CORRECTION_MAX_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > COST_CORRECTION_MAX_LIMIT) {
    throw new CostCorrectionInputError(`limit must be a whole number from 1 to ${COST_CORRECTION_MAX_LIMIT}.`);
  }
  return value;
}

/**
 * Correct up to `limit` units priced from `wrongPriceRowId` to the cost the units would have had under
 * `correctedPriceRowId`. Returns how many were corrected and how many remain, so an operator repeats the call until
 * `remaining` is 0. Throws {@link CostCorrectionInputError} before writing anything.
 */
export async function correctUsageCosts(db: Db, params: CorrectUsageCostsParams): Promise<CorrectUsageCostsResult> {
  const limit = parseLimit(params.limit);
  const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
  if (reason === '') throw new CostCorrectionInputError('reason is required and must not be blank.');
  if ([...reason].length > COST_CORRECTION_REASON_MAX) {
    throw new CostCorrectionInputError(`reason may be at most ${COST_CORRECTION_REASON_MAX} characters.`);
  }
  if (params.wrongPriceRowId === params.correctedPriceRowId) {
    throw new CostCorrectionInputError('The corrected price row must differ from the wrong one.');
  }
  const [wrong, corrected] = await Promise.all([
    db.aiModelPrice.findUnique({ where: { id: params.wrongPriceRowId } }),
    db.aiModelPrice.findUnique({ where: { id: params.correctedPriceRowId } }),
  ]);
  if (!wrong || !corrected) throw new CostCorrectionInputError('Both price rows must exist.');
  if (wrong.provider !== corrected.provider || wrong.model !== corrected.model || wrong.tier !== corrected.tier) {
    throw new CostCorrectionInputError('Both price rows must be for the same provider, model and tier.');
  }

  const result = await db.$transaction(async (tx) => {
    // The lock first, then the selection: a call that waited reads what the first one committed (READ COMMITTED takes a new
    // snapshot per statement). hashtext maps the two keys to the int4 pair the two-argument form takes.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${COST_CORRECTION_LOCK_CLASS}), hashtext(${wrong.id}))`;
    const units = await tx.$queryRaw<UnitRow[]>`
      SELECT ue.id, ue.tokens_in, ue.tokens_out, ue.markup_basis_points,
             nc.id AS newest_correction_id, nc.corrected_charge_micro_cents::text AS newest_charge
      ${selection(wrong.id)}
      ORDER BY ue.created_at, ue.id
      LIMIT ${limit}`;
    // The ledger's side, read once for the batch: a unit's debit and the owner it was written against.
    const debits = units.length === 0 ? [] : await tx.$queryRaw<DebitRow[]>`
      SELECT source_id, amount_micro_cents::text AS amount, organization_id, owner_user_id
      FROM credit_ledger_entries
      WHERE source_type = 'usage-event' AND kind = 'debit' AND deleted_at IS NULL
        AND source_id = ANY(${units.map((u) => u.id)}::text[])`;
    const debitOf = new Map(debits.map((d) => [d.source_id, d]));

    for (const unit of units) {
      const cost = computeCostMicroCents(corrected, unit.tokens_in ?? 0, unit.tokens_out ?? 0);
      const debit = debitOf.get(unit.id);
      // Charged = a debit on the ledger. The corrected charge uses the corrected row's markup, else the unit's recorded one, else
      // the fleet default (only for a charged unit with no recorded markup; see the money rules above).
      const correctedCharge = debit
        ? applyMarkupBp(cost, corrected.markupBasisPoints ?? unit.markup_basis_points ?? markupBpFor(corrected))
        : null;
      const previousCharge = unit.newest_correction_id != null
        ? (unit.newest_charge != null ? BigInt(unit.newest_charge) : null)
        : (debit ? -BigInt(debit.amount) : null);
      // #5675 item 1: judged before this unit's correction is written; the throw rolls the whole call back.
      if (debit && correctedCharge == null) throw new CostCorrectionChargeMissingError();
      const id = generateId();
      await tx.usageCostCorrection.create({
        data: {
          id,
          usageEventId: unit.id,
          priceRowId: corrected.id,
          correctedCostMicroCents: cost,
          correctedChargeMicroCents: correctedCharge,
          reason,
          createdBy: params.actorId,
        },
      });
      if (debit && correctedCharge != null && previousCharge != null && previousCharge !== correctedCharge) {
        const owner: OwnerRef = debit.organization_id != null ? { organizationId: debit.organization_id } : { userId: debit.owner_user_id as string };
        try {
          await adjustCredits(tx as unknown as PrismaClient, {
            owner,
            amountMicroCents: previousCharge - correctedCharge,
            sourceType: 'cost-correction',
            sourceId: id,
            // Ids only: the entry is kept for good (the operator's reason stays in the correction).
            note: `Cost correction of usage event ${unit.id}`,
            createdBy: params.actorId,
          });
        } catch (err) {
          // #5352: the owner was deleted; nothing was written and the correction stands without an adjustment.
          if (!(err instanceof LedgerOwnerDeletedError)) throw err;
        }
      }
    }
    const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n ${selection(wrong.id)}`;
    return { corrected: units.length, remaining: Number(n) };
  }, { timeout: TX_TIMEOUT_MS, maxWait: TX_MAX_WAIT_MS });

  // After the commit, one line per call: who, which rows, how many. Never the reason (operator-typed text).
  console.info(`usage.cost.corrected actor=${params.actorId ?? 'none'} wrong=${wrong.id} corrected=${corrected.id} count=${result.corrected}`);
  return result;
}
