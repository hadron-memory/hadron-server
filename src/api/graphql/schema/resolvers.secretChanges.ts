/** #3999; cor:sec:070:02. Request polling and withdrawal disclose only to the requester acting as themselves. */
import type { Context } from './resolvers.helpers.js';
import { GraphQLError } from 'graphql';
import { requirePersonOnlyAct } from '../../../lib/auth/personAsThemselves.js';
import { visibleChange, type ChangeRequest } from '../../../lib/secrets/changeRequests.js';
import { signingSurfacePolicy } from '../../../lib/signing/surface.js';
import { admitOperationRate } from '../../../lib/rateLimit/index.js';
import { appRateIdentity } from './resolvers.secret.js';
/** The most rows one list answers: above the per-requester caps (2 and 20 per App), so a requester is not cut short in practice. */
const SECRET_CHANGE_LIST_MAX = 100;
const absent = () => new GraphQLError('Secret change request not found.', { extensions: { code: 'NOT_FOUND' } });
async function person(ctx: Context) {
 if (!signingSurfacePolicy().signing || ctx.appKeyId) throw absent();
 return requirePersonOnlyAct(ctx, 'secret.change', absent);
}
export const secretChangeQueries = {
 secretChangeRequest: async (_: unknown, { id }: { id: string }, ctx: Context) => {
  let userId: string;
  try { userId = await person(ctx); } catch (e) { if (e instanceof GraphQLError && e.extensions.code === 'NOT_FOUND') return null; throw e; }
  const [r] = await ctx.db.$queryRaw<ChangeRequest[]>`SELECT id,state,operation,created_at,expires_at FROM secret_change_requests WHERE id=${id} AND requester_id=${userId}`;
  if (!r) return null;
  const [{ now }] = await ctx.db.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  return visibleChange(r, now);
 },
 // #5611 (cor:sec:070:02, Proposed "Listing one's own open requests"): the caller's own OPEN requests, newest first. Same gate as the single read:
 // every caller that is not a person acting as themselves (worker, App key, impersonation, signing off) and every person with none get the same
 // empty answer, never an error. Like the single read it takes no rate admission (a read; only the withdrawal is admitted). "Open" is the single
 // read's own judgement on the database clock, so an unswept expired request is not listed. It carries the single read's fields, never the staged value.
 secretChangeRequests: async (_: unknown, __: unknown, ctx: Context) => {
  let userId: string;
  try { userId = await person(ctx); } catch (e) { if (e instanceof GraphQLError && e.extensions.code === 'NOT_FOUND') return []; throw e; }
  const rows = await ctx.db.$queryRaw<ChangeRequest[]>`SELECT id,state,operation,created_at,expires_at FROM secret_change_requests
   WHERE requester_id=${userId} AND state='open' AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC') ORDER BY created_at DESC, id DESC LIMIT ${SECRET_CHANGE_LIST_MAX}`;
  const [{ now }] = await ctx.db.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  return rows.map((r) => visibleChange(r, now));
 },
};
export const secretChangeMutations = {
 withdrawSecretChangeRequest: async (_: unknown, { id }: { id: string }, ctx: Context) => {
  // #4717 item 5: admitted like every sibling secret write, before anything is read; a refused withdraw changes nothing.
  await admitOperationRate(ctx, ctx.db, 'WRITES', appRateIdentity(ctx));
  const userId = await person(ctx);
  return ctx.db.$transaction(async(tx) => {
   const [r] = await tx.$queryRaw<ChangeRequest[]>`SELECT id,state,expires_at FROM secret_change_requests WHERE id=${id} AND requester_id=${userId} FOR UPDATE`;
   if(!r)throw absent();
   if(r.state!=='open')return false;
   // #5334 (cor:sec:070:02, Decided): the expiry is judged on the database clock inside this lock. A request that expired while open
   // is recorded as expired, and the answer is false: nothing was withdrawn. Only a live request answers true.
   const [ended] = await tx.$queryRaw<Array<{ state: string }>>`UPDATE secret_change_requests SET state=CASE WHEN expires_at <= (clock_timestamp() AT TIME ZONE 'UTC') THEN 'expired' ELSE 'withdrawn' END,
    ended_at=(clock_timestamp() AT TIME ZONE 'UTC') WHERE id=${id} RETURNING state`;
   return ended?.state==='withdrawn';
  });
 },
};
