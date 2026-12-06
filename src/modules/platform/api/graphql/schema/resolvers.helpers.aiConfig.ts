/**
 * Resolver helpers for AI service configurations: their GraphQL shape, who may pick one, and the default of an owner.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): no file of `auth`, `core` or `shared` uses
 * them, and AI service configurations are `platform`'s.
 */
import { AiConfigValidationError, AiServiceConfigNotFoundError, DEFAULT_AI_CONFIG_NAME, DuplicateAiServiceConfigNameError, NoAiConfigAvailableError, UnknownAiProviderError } from '../../../lib/aiConfig.js';
import { type AiServiceConfigRow, type Context, aiConfigOwnerOf, isPlatformAdmin } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { toISO } from '../../../../../shared/lib/toISO.js';
import { GraphQLError } from 'graphql';
import { assertAppNotUninstalled } from './resolvers.helpers.app.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { effectiveApiStyle, effectiveEndpoint } from '../../../lib/aiEndpoint.js';
import { isAgentInstalledAndLicensed } from '../../../lib/appAgent.js';
import { isRefusedPrincipal } from '../../../../auth/lib/auth/requestPrincipal.js';
import { isStrictOwner } from '../../../../auth/lib/auth/strictOwner.js';

/** Masked management view — never carries key material beyond the preview. */
/**
 * #1380 review (Codex P2): the MEMBER-visible picker (resolveAiServiceConfigs)
 * — any App member, not just the owner's admins — must not learn an explicit
 * endpoint, which under the self-hosted private-network opt-in can be an
 * internal hostname or address. The endpoint is withheld, and
 * effectiveEndpoint is shown only when it is the public provider default.
 */
export function toGqlAiServiceConfigForPicker(c: AiServiceConfigRow) {
  const full = toGqlAiServiceConfig(c);
  // A legacy row may still carry params.baseUrl (D2: no migration): it is no
  // longer read, but it names a host all the same, so members don't see it.
  const params =
    full.params && typeof full.params === 'object' && !Array.isArray(full.params) && 'baseUrl' in full.params
      ? Object.fromEntries(Object.entries(full.params as Record<string, unknown>).filter(([k]) => k !== 'baseUrl'))
      : full.params;
  return { ...full, params, endpoint: null, effectiveEndpoint: c.endpoint ? null : full.effectiveEndpoint };
}

export function toGqlAiServiceConfig(c: AiServiceConfigRow) {
  return {
    id: c.id,
    name: c.name,
    ...aiConfigOwnerOf(c),
    provider: c.provider,
    model: c.model,
    hasApiKey: !!c.apiKeyEncrypted,
    apiKeyPreview: c.apiKeyPreview,
    params: c.params ?? null,
    endpoint: c.endpoint ?? null,
    effectiveEndpoint: effectiveEndpoint(c),
    apiStyle: c.apiStyle ?? null,
    effectiveApiStyle: effectiveApiStyle(c),
    enabled: c.enabled,
    createdAt: toISO(c.createdAt)!,
    updatedAt: toISO(c.updatedAt ?? null),
  };
}

/**
 * #3976: the AI-config registry writes (create/update/delete) on an APP-owned
 * config refuse on an uninstalled App. Judged twice, like `updateApp`: early on
 * the row (after the owner gate, so a refused caller learns nothing) and again on
 * the `apps FOR UPDATE` row inside the write's transaction, which `uninstallApp`
 * also locks. A non-APP owner is not touched. Not in `requireAiConfigOwnerAdmin`,
 * which also gates reads.
 */
export async function assertAiConfigAppOwnerInstalled(
  db: { app: { findUnique: (a: any) => Promise<{ id: string; uninstalledAt: Date | null } | null> } },
  appId: string | null | undefined,
): Promise<void> {
  if (!appId) return;
  const app = await db.app.findUnique({ where: { id: appId }, select: { id: true, uninstalledAt: true } });
  if (app) assertAppNotUninstalled(app);
}

export async function lockAiConfigAppOwnerInstalled(
  tx: { $queryRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> },
  appId: string | null | undefined,
): Promise<void> {
  if (!appId) return;
  const rows = (await tx.$queryRaw`SELECT uninstalled_at FROM apps WHERE id = ${appId} FOR UPDATE`) as {
    uninstalled_at: Date | null;
  }[];
  assertAppNotUninstalled({ id: appId, uninstalledAt: rows[0]?.uninstalled_at ?? null });
}

/**
 * Read gate for the masked config picker (resolveAiServiceConfigs). The picker
 * is scoped to ONE App's chat context, so for a non-admin caller all three of
 * these are required:
 *   1. an `appId` (the picker is meaningless without an installation),
 *   2. membership of that App, or (#5076) being the owner of a person's App acting as themself, and
 *   3. the named Agent (if any) must be installed and licensed in that App.
 *
 * All three matter because the walk returns the App's configs AND the named
 * Agent's configs AND the org's, deriving the org from the App. Tying the
 * Agent to the App with a live license stops a member from pointing the walk at
 * an unrelated Agent's configs; requiring the App (instead of resolving an
 * Agent's home org when no appId is given) stops a member of an installing org
 * from reading the Agent author org's configs. The output is masked (no key
 * material), so App membership — not org admin — is the bar: anyone who can
 * use the chatbot can see what it may pick from. Platform admins bypass.
 */
export async function requireAiConfigPickerAccess(
  ctx: Context,
  appId: string | null,
  agentId: string | null,
): Promise<void> {
  if (isPlatformAdmin(ctx)) return;
  if (!ctx.userId) throw authorizationDenied();
  if (!appId) throw authorizationDenied();
  const member = await ctx.db.appMember.findUnique({
    where: { appId_userId: { appId, userId: ctx.userId } },
  });
  if (!member) {
    // #5076 (cor:dmo:050:10, cor:acl:010:01): the owner of a person's App is a participant even with no member row (the
    // owner is added as a member only when the Agent offers an `owner` role). Narrow on purpose: the owner acting as
    // themself, not an organization CONTRIBUTOR (`isAppParticipant`), an App key, an impersonated session or a run.
    // `ownerUserId === null` (an organization App) never compares two nulls: `isStrictOwner` needs a non-empty userId.
    const app = await ctx.db.app.findUnique({ where: { id: appId }, select: { ownerUserId: true } });
    if (!app || isRefusedPrincipal(ctx) || !isStrictOwner(ctx, app.ownerUserId)) throw authorizationDenied();
  }
  // The named Agent must be installed in this App, or the walk could be
  // pointed at an unrelated Agent's (masked) configs.
  if (agentId && !(await isAgentInstalledAndLicensed(ctx.db, appId, agentId))) {
    throw authorizationDenied();
  }
}

/** Map lib-level typed AI-config errors to GraphQL errors (S2). */
export function rethrowAiConfigTyped(e: unknown): never {
  if (
    e instanceof AiServiceConfigNotFoundError ||
    e instanceof DuplicateAiServiceConfigNameError ||
    e instanceof UnknownAiProviderError ||
    e instanceof NoAiConfigAvailableError ||
    e instanceof AiConfigValidationError
  ) {
    throw new GraphQLError(e.message, { extensions: { code: e.name } });
  }
  throw e;
}

/**
 * Per-source memoized fetch of an entity's 'default' config so the
 * registry-backed Agent/App field resolvers (aiProvider, aiModel,
 * hasAiApiKey, aiApiKeyPreview) cost one query per parent object, not
 * one per field. Management view: the row is returned even when
 * disabled (resolution, not display, is what skips disabled configs).
 */
export const defaultAiConfigMemo = new WeakMap<object, Promise<AiServiceConfigRow | null>>();

export function defaultAiConfigOf(
  src: { id: string },
  ownerFk: 'agentId' | 'appId',
  ctx: Context,
): Promise<AiServiceConfigRow | null> {
  let p = defaultAiConfigMemo.get(src);
  if (!p) {
    p = ctx.db.aiServiceConfig.findFirst({
      where: { [ownerFk]: src.id, name: DEFAULT_AI_CONFIG_NAME },
    }) as Promise<AiServiceConfigRow | null>;
    defaultAiConfigMemo.set(src, p);
  }
  return p;
}
