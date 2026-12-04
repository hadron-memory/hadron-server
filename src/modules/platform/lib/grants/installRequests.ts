/**
 * #4175 (hrn:node:hadronmemory.com:specs:cor:acl:140:01, :05, :06; Holger 2026-11-22, decisions:2026-11-22-holger-rulings-to-victor items 2-5):
 * an install turns an agent's grant requests into NEW pending grants.
 *
 * WHERE A REQUEST LIVES (Q1). One node per request in the agent's SYSTEM memory, `objectType: 'grant-request'`; the terms are in
 * `properties` (`action`, `values`, optional `startsAt`, `expiresAt`, `maxUses`) and the reason is the node's content. A request allows
 * nothing and has no lifecycle. A node deleted or of another objectType is not a request.
 *
 * WHO HOLDS, WHO ASKED (Q2, cor:acl:140:05/:06). The grant is held by the INSTALLED agent in this App and requested by the AGENT whose
 * node it was (`requested_by_agent_id`): the installed agent, or a base agent in its `extendsAgent` chain, which passes requests down
 * (the nearest node at a loc wins, like every inherited read). The person who triggered the install is not the requester: they are the
 * actor of the grant's CREATE event.
 *
 * ONLY A NEW INSTALLATION WRITES. Each door passes only the agents its act newly installs (judged before its write): an agent that was
 * installed already (by row or by derivation) writes nothing, so an active grant never gets a pending twin from a re-install.
 *
 * DUPLICATES (Q4). On the install path (the one this module writes; Belinda P3-4: the person, worker and run doors don't apply it yet),
 * at most one PENDING grant per (App, holder, action, values): a request that finds one writes nothing and is reported
 * as already pending. An active, ended or withdrawn grant is not a duplicate, so a reinstall writes new pending grants and revives none.
 *
 * NO VALID ACTION (Q5). A free-text request (no action), an action no longer registered, values the action does not accept, or a
 * missing reason gets NO grant and is REPORTED in the result; the node stays as it was. A request with blank values is, today, a
 * request with values the action does not accept (who fills blanks is not ruled).
 *
 * Every grant is written by `createPendingGrant`, the one writer, so every shape rule (values, bounds, registered action, installed and
 * licensed holder) is the one every other grant gets; a refusal there skips only that request. The caller holds the install's anchors
 * and calls this after its own install write, inside its transaction.
 */
import { Prisma } from '../../../../generated/prisma/index.js';
import { resolveAppInstallation } from '../appInstallations.js';
import { createPendingGrant, GrantCreateRefusal } from './create.js';

export const GRANT_REQUEST_OBJECT_TYPE = 'grant-request';

/** A grants shape CHECK refusing a row (SQLSTATE 23514 naming chk_grants_*), as Prisma reports a statement's error. */
function isGrantShapeRefusal(e: unknown): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const meta = e.meta as { code?: unknown; message?: unknown } | undefined;
  const text = `${typeof meta?.message === 'string' ? meta.message : ''} ${e.message}`;
  return (meta?.code === '23514' || /23514|check constraint/i.test(e.message)) && /chk_grants_(shape|agent_requester)/.test(text);
}
const MAX_CHAIN = 32;

export type SkippedReason = 'NO_ACTION' | 'ACTION_NOT_REGISTERED' | 'VALUES_INVALID' | 'TERMS_INVALID' | 'NOT_ALLOWED' | 'REQUEST_UNREADABLE';
export interface InstallGrantRequestsReport {
  written: Array<{ appId: string; requestNodeId: string; grantId: string }>;
  alreadyPending: Array<{ appId: string; requestNodeId: string; grantId: string }>;
  skipped: Array<{ appId: string; requestNodeId: string; reason: SkippedReason }>;
}
export const emptyInstallGrantReport = (): InstallGrantRequestsReport => ({ written: [], alreadyPending: [], skipped: [] });

/** #5525: collect only Apps whose grants this principal may list, on the transaction's fresh context. */
export async function collectInstallGrantReport(
  ctx: import('../../../core/api/graphql/schema/resolvers.helpers.js').Context,
  report: InstallGrantRequestsReport,
): Promise<void> {
  const out = ctx.installGrantReportCollector;
  if (!out) return;
  const { resolveGrantManager } = await import('../../api/graphql/schema/resolvers.grantManage.js');
  const ids = new Set([...report.written, ...report.alreadyPending, ...report.skipped].map((r) => r.appId));
  const allowed = new Set<string>();
  for (const id of [...ids].sort()) {
    // Keep ownership and the membership used by the shared manager gate stable through this transaction.
    const apps = await ctx.db.$queryRaw<Array<{ organization_id: string | null }>>`
      SELECT organization_id FROM apps WHERE id = ${id} FOR SHARE`;
    if (ctx.userId) {
      const orgId = apps[0]?.organization_id;
      if (orgId) await ctx.db.$queryRaw`SELECT user_id FROM org_members WHERE organization_id = ${orgId} AND user_id = ${ctx.userId} FOR SHARE`;
      await ctx.db.$queryRaw`SELECT user_id FROM app_members WHERE app_id = ${id} AND user_id = ${ctx.userId} FOR SHARE`;
    }
    if (await resolveGrantManager(ctx, id)) allowed.add(id);
  }
  out.written.push(...report.written.filter((r) => allowed.has(r.appId)));
  out.alreadyPending.push(...report.alreadyPending.filter((r) => allowed.has(r.appId)));
  out.skipped.push(...report.skipped.filter((r) => allowed.has(r.appId)));
}

export function clearInstallGrantReport(report: InstallGrantRequestsReport | undefined): void {
  if (!report) return;
  report.written.length = report.alreadyPending.length = report.skipped.length = 0;
}

interface ChainAgent { id: string; systemMemoryId: string | null }

/** The agent and its bases, nearest first (a cycle or an over-long chain stops the walk). */
async function chainOf(tx: Prisma.TransactionClient, agentId: string): Promise<ChainAgent[]> {
  const out: ChainAgent[] = [];
  const seen = new Set<string>();
  let next: string | null = agentId;
  while (next && !seen.has(next) && out.length < MAX_CHAIN) {
    seen.add(next);
    const a: { id: string; systemMemoryId: string | null; extendsAgentId: string | null } | null = await tx.agent.findFirst({
      where: { id: next, deletedAt: null }, select: { id: true, systemMemoryId: true, extendsAgentId: true },
    });
    if (!a) break;
    out.push({ id: a.id, systemMemoryId: a.systemMemoryId });
    next = a.extendsAgentId;
  }
  return out;
}

const asDate = (v: unknown): Date | null | 'bad' => {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return 'bad';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? 'bad' : d;
};

/**
 * Import ids of `parentAgentId` that are NOT yet installed in the App: the derived installs this install is about to create. Call it BEFORE
 * the install's own write; an import already effective there (its own install, or another parent's) is not newly installed.
 */
export async function newlyDerivedImports(tx: Prisma.TransactionClient, appId: string, parentAgentId: string): Promise<string[]> {
  const imports = await tx.agentImport.findMany({ where: { parentAgentId }, select: { importedAgentId: true }, orderBy: { position: 'asc' } });
  const out: string[] = [];
  for (const i of imports) if (!(await resolveAppInstallation(tx as never, appId, i.importedAgentId))) out.push(i.importedAgentId);
  return out;
}

/** Write the pending grants for each of `agentIds` newly installed in the App (those still effectively installed after the caller's write). */
export async function writeInstallGrantRequests(
  tx: Prisma.TransactionClient,
  args: { appId: string; agentIds: readonly string[]; triggeredByUserId: string | null },
): Promise<InstallGrantRequestsReport> {
  const report = emptyInstallGrantReport();
  for (const agentId of new Set(args.agentIds)) {
    if (!(await resolveAppInstallation(tx as never, args.appId, agentId))) continue;
    const chain = await chainOf(tx, agentId);
    const memoryIds = chain.map((c) => c.systemMemoryId).filter((m): m is string => m !== null);
    if (memoryIds.length === 0) continue;
    // An encrypted system memory's request terms are ciphertext to the server: reported, never written (Byron, #4175).
    const encrypted = new Set((await tx.memory.findMany({ where: { id: { in: memoryIds }, isEncrypted: true }, select: { id: true } })).map((m) => m.id));
    // One install of this (App, agent) at a time, so two doors installing it concurrently cannot both find no pending grant (Q4).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`grant-request-install:${args.appId}:${agentId}`}))`;
    const nodes = await tx.node.findMany({
      where: { memoryId: { in: memoryIds }, objectType: GRANT_REQUEST_OBJECT_TYPE, deletedAt: null },
      select: { id: true, memoryId: true, loc: true, content: true, properties: true }, orderBy: [{ loc: 'asc' }, { id: 'asc' }],
    });
    // The nearest node at a loc wins (the agent's own over a base's), as in every inherited read.
    const nearest = new Map<string, (typeof nodes)[number] & { requester: string }>();
    for (const c of chain) {
      for (const n of nodes) if (n.memoryId === c.systemMemoryId && !nearest.has(n.loc)) nearest.set(n.loc, { ...n, requester: c.id });
    }
    for (const n of nearest.values()) {
      const skip = (reason: SkippedReason) => report.skipped.push({ appId: args.appId, requestNodeId: n.id, reason });
      if (encrypted.has(n.memoryId)) { skip('REQUEST_UNREADABLE'); continue; }
      const p = n.properties && typeof n.properties === 'object' && !Array.isArray(n.properties) ? (n.properties as Record<string, unknown>) : {};
      if (typeof p.action !== 'string' || p.action === '') { skip('NO_ACTION'); continue; }
      const registered = await tx.$queryRaw<Array<{ name: string }>>`SELECT name FROM actions WHERE name = ${p.action}`;
      if (registered.length === 0) { skip('ACTION_NOT_REGISTERED'); continue; }
      const startsAt = asDate(p.startsAt); const expiresAt = asDate(p.expiresAt);
      const maxUses = p.maxUses === undefined || p.maxUses === null ? null : p.maxUses;
      const reason = (n.content ?? '').trim();
      // A count below one and a start not before the expiry are refused typed by the writer itself (grantTermsBytes BAD_COUNT,
      // create.ts's expiry check: GRANT_TERMS_INVALID), so they skip this request only; pins (19)-(21) (Belinda BLIND P2-1/P2-2).
      if (startsAt === 'bad' || expiresAt === 'bad' || reason === '' || (maxUses !== null && !Number.isSafeInteger(maxUses))) { skip('TERMS_INVALID'); continue; }
      if (!p.values || typeof p.values !== 'object' || Array.isArray(p.values)) { skip('VALUES_INVALID'); continue; }

      const pending = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM grants WHERE app_id = ${args.appId} AND agent_id = ${agentId} AND action = ${p.action}
          AND action_values = ${JSON.stringify(p.values)}::jsonb
          AND activated_at IS NULL AND revoked_at IS NULL AND holder_departed_at IS NULL
          -- a pending grant past its expiry reads EXPIRED (cor:acl:140:03), so it is not the standing twin
          AND (expires_at IS NULL OR expires_at > (clock_timestamp() AT TIME ZONE 'UTC'))
          ORDER BY id LIMIT 1`;
      if (pending[0]) { report.alreadyPending.push({ appId: args.appId, requestNodeId: n.id, grantId: pending[0].id }); continue; }

      // A request names nodes the agent's own chain holds: its readable system memories, never another tenant's, and never an
      // encrypted one, whose requests are unreadable too (Belinda P3-7).
      const requestMemories = new Set(memoryIds.filter((m) => !encrypted.has(m)));
      // Backstop: a row refused by a grants shape CHECK (chk_grants_shape, chk_grants_agent_requester) that slipped past the checks
      // above rolls back only this request, to the savepoint, and is reported; any other error still aborts the install.
      await tx.$executeRawUnsafe('SAVEPOINT install_grant_request');
      try {
        const grantId = await createPendingGrant(tx, {
          appId: args.appId,
          requester: { requestedByAgentId: n.requester, triggeredByUserId: args.triggeredByUserId },
          holder: { kind: 'agent', id: agentId },
          action: p.action, values: p.values, startsAt, expiresAt, maxUses: maxUses as number | null, reason,
          heldAgentAnchor: agentId,
          // A request names nodes the agent's own chain holds: its system memories, never another tenant's.
          canReadMemory: async (memoryId) => requestMemories.has(memoryId),
        });
        // actor_user_id holds a person only: an install no person triggered (an App or client credential) records no actor (Belinda P3-10).
        await tx.grantEvent.create({ data: { grantId, appId: args.appId, action: 'CREATE', actorUserId: args.triggeredByUserId } });
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT install_grant_request');
        report.written.push({ appId: args.appId, requestNodeId: n.id, grantId });
      } catch (e) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT install_grant_request');
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT install_grant_request');
        if (isGrantShapeRefusal(e)) { skip('TERMS_INVALID'); continue; }
        if (!(e instanceof GrantCreateRefusal)) throw e;
        skip(e.code === 'GRANT_VALUES_INVALID' ? 'VALUES_INVALID' : e.code === 'GRANT_TERMS_INVALID' ? 'TERMS_INVALID'
          : e.code === 'GRANT_ACTION_UNKNOWN' ? 'ACTION_NOT_REGISTERED' : 'NOT_ALLOWED');
      }
    }
  }
  return report;
}

/**
 * #4175 (Byron): a licence door. A new usable organization licence for `agentId` (cross-organization: without it the agent is not
 * installable there) makes it installed BY DERIVATION in every live App of that organization where an installed, live parent imports it
 * (cor:dmo:050:06). `act` writes the licence; the Apps where the agent was not installed before it and is after it get the agent's grant
 * requests as pending grants, the person who subscribed as the CREATE event's actor.
 */
export async function withLicenceInstallGrantRequests(
  tx: Prisma.TransactionClient,
  args: { orgId: string; agentId: string; triggeredByUserId: string | null },
  act: () => Promise<void>,
): Promise<InstallGrantRequestsReport> {
  const apps = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT DISTINCT ap.id FROM apps ap
      JOIN app_agents aa ON aa.app_id = ap.id
      JOIN agents pa ON pa.id = aa.agent_id AND pa.deleted_at IS NULL
      JOIN agent_imports ai ON ai.parent_agent_id = aa.agent_id AND ai.imported_agent_id = ${args.agentId}
     WHERE ap.organization_id = ${args.orgId} AND ap.deleted_at IS NULL AND ap.uninstalled_at IS NULL
     ORDER BY ap.id`;
  const notBefore: string[] = [];
  for (const { id } of apps) if (!(await resolveAppInstallation(tx as never, id, args.agentId))) notBefore.push(id);
  await act();
  const report = emptyInstallGrantReport();
  for (const appId of notBefore) {
    const r = await writeInstallGrantRequests(tx, { appId, agentIds: [args.agentId], triggeredByUserId: args.triggeredByUserId });
    report.written.push(...r.written); report.alreadyPending.push(...r.alreadyPending); report.skipped.push(...r.skipped);
  }
  return report;
}
