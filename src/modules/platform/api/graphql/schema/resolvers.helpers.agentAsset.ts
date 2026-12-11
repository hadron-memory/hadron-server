/**
 * Resolver helpers of the agent-addressed (v1) asset doors: the Agent read gate they run first, and the memory an
 * Agent's upload lands in.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): their only callers are the
 * agent-addressed asset doors (`resolvers.agentAsset.ts`), which address an Agent and pick its writable linked memory by
 * `platform`'s link cap, and the memory layer imports nothing from the modules above it.
 */
import type { PrismaClient } from '../../../../../generated/prisma/index.js';
import { UrnNotQualifiedError } from '../../../../../shared/lib/urn.js';
import { AgentNotFoundError, AmbiguousLegacyUrnError } from '../../../../../shared/lib/entityRef/errors.js';
import { type Context, requireReadableAgent } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveAgentRef } from '../../../lib/entityRef/agentRef.js';
import { LINK_CAP_MEMORY_SELECT, linkWriteTargetAdmits } from '../../../lib/auth/agentMemoryLinkCap.js';

/**
 * #1946 — for the agentUrn-addressed asset operations (beginAssetUpload,
 * agentAssets, setAgentAssetUploadEnabled): run the shared Agent read gate
 * BEFORE the operation, which otherwise refuses on things derived from the
 * Agent (its App, its tool gate, its org's admins) and so tells an existing
 * Agent from an absent one. An Agent the caller can't read throws
 * `notFound()`, the operation's OWN absent-Agent error, so both read the
 * same. A ref that doesn't resolve is left to the operation, which already
 * answers it (or surfaces a malformed one) its own way.
 */
export async function requireReadableAgentForAssetOp(ctx: Context, agentRef: string, notFound: () => Error): Promise<void> {
  let id: string;
  try {
    ({ id } = await resolveAgentRef(ctx.db, agentRef));
  } catch (e) {
    // NARROW (Atilla's P2 on #1955, the #1019 convention): only a ref that
    // names nothing, or a malformed one, is left to the op, which answers it
    // its own way. Anything else (an outage) propagates, so the op never runs
    // with this gate skipped.
    if (e instanceof AgentNotFoundError || e instanceof UrnNotQualifiedError || e instanceof AmbiguousLegacyUrnError) return;
    throw e;
  }
  try {
    await requireReadableAgent(ctx, await ctx.db.agent.findUnique({ where: { id } }), agentRef);
  } catch (e) {
    if (e instanceof AgentNotFoundError) throw notFound();
    throw e;
  }
}

/**
 * Resolve the memory the caller's asset should land in. Picks the
 * existing per-user memory for (agent, user) when present, or returns
 * the first writable memory attached to the agent as a fallback.
 */
export async function resolveAssetTargetMemoryId(
  db: PrismaClient,
  agentId: string,
  userId: string,
): Promise<{ memoryId: string }> {
  const userMemory = await db.memory.findFirst({
    where: {
      userMemoryOfAgentId: agentId,
      createdBy: userId,
      deletedAt: null,
    },
    select: { id: true },
  });
  if (userMemory) return { memoryId: userMemory.id };

  // Fallback: first agent-attached memory (single-user agent case).
  // #1349: only a link the agent's own tenant can WRITE on its own
  // (cor:dmo:050:09 — a link is a limit, never a grant), so a legacy
  // read-write link to another tenant's memory is never an upload target.
  const agent = await db.agent.findUnique({ where: { id: agentId }, select: { organizationId: true, ownerUserId: true } });
  const tenant = { organizationId: agent?.organizationId ?? null, ownerUserId: agent?.ownerUserId ?? null, userId };
  const writableLinks = await db.agentMemoryItem.findMany({
    where: { agentId, deletedAt: null, role: 'read-write', memory: { deletedAt: null } },
    orderBy: { createdAt: 'asc' },
    select: { memoryId: true, role: true, memory: { select: LINK_CAP_MEMORY_SELECT } },
  });
  const agentMemory = writableLinks.find((item) => linkWriteTargetAdmits(tenant, item.memory, item.role));
  if (agentMemory) return { memoryId: agentMemory.memoryId };

  throw new Error('NO_TARGET_MEMORY: no writable memory available for this agent');
}
