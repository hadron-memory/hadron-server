/**
 * #1378 — test a SAVED AI config through the path a run uses (the server half
 * of hadron-portal#937).
 *
 * The portal's old Test called the PORTAL's own LLM client with a hardcoded
 * endpoint, and resolved App/Agent configs by NAME through the resolution
 * walk, so a green Test proved nothing about a run (org `hadronmemory.com`'s
 * `zai_glm53` passed while every run failed). This operation instead:
 *
 *   - takes the config by ID — the exact row being edited, never whichever
 *     same-named config the walk would pick;
 *   - makes ONE small call through `generateText`, the client runs use, so the
 *     endpoint, wire protocol and connect-time egress guard are the run's own;
 *   - keeps the key server-side: the stored key is decrypted in-process only,
 *     and provider error text is scrubbed of it before it is returned;
 *   - reports, field by field, whether the SAVED value or a caller OVERRIDE was
 *     used, so "it works" can never be misread as "the saved config works".
 *
 * Metering (Holger, 2026-09-26, recorded on #1378): every test that reaches
 * a provider is recorded (pre-call failures, NO_API_KEY and KEY_UNREADABLE,
 * make no call and record nothing) (`type: 'ai-config-test'`). A BYOK test uses the
 * owner's provider account; a caller-supplied override key is the caller's
 * own and never debits. The only PLATFORM-funded test is a platform admin
 * testing a HADRON_SERVER config (only they pass the gate for one, and an
 * org/App/Agent config with no key is NO_API_KEY, never the platform key,
 * exactly as a run refuses it since #1390): it
 * is recorded with keyOwnerType HADRON_SERVER, attributed to the caller's
 * active org when the request carries one (and counted against that org's
 * daily token quota, which must have headroom before the call, as a run's
 * launch gate requires), otherwise recorded as the platform's own usage. That
 * includes a HADRON_SERVER config with no stored key at a default host that
 * issued the server's own credential (the AWS chain for Bedrock, say): a run
 * uses that credential, so the test does too (`key: PLATFORM`). Small fixed
 * prompt, tight token cap, and the rate limit (charged only for calls that
 * reach a provider) bound every path.
 */

import { GraphQLError } from 'graphql';
import type { AiServiceConfig } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { aiConfigOwnerOf, requireAiConfigOwnerAdmin } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { AiServiceConfigNotFoundError, validateParamRanges, validateProviderAndParams, type AiConfigOwnerType } from '../../lib/aiConfig.js';
import {
  defaultEndpoint,
  effectiveApiStyle,
  effectiveEndpoint,
  explicitEndpoint,
  validateApiStyle,
  usesProcessCredential,
  validateEndpoint,
  refuseLegacyBaseUrl,
  type AiApiStyle,
} from '../../lib/aiEndpoint.js';
import {
  assertModelBuildable,
  generateChatProbe,
  generateText,
  LlmInvocationError,
  providerSupportsTools,
  type ChatProbeResult,
  type KnobReport,
  type LlmRequest,
  type LlmResult,
} from '../../lib/llm/index.js';
import { chatToolChoiceFor, RESPOND_ONCE_INSTRUCTION, sdkToolChoiceFor } from '../../lib/llm/chatToolChoice.js';
import { respondToolDefinition } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { recordLlmUsage } from '../../../billing/lib/metering/index.js';
import { billableAccountFor } from '../../../billing/lib/metering/billableAccount.js';
import { CreditsExhaustedError, gateCredit } from '../../../billing/lib/metering/gate.js';
import type { OwnerRef } from '../../../auth/lib/owner.js';
import { decryptToken, encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { defaultQuotaLimit, reserveQuota, settleReservation } from '../../jobs/appRuns.js';
import { forbiddenError } from '../../../../shared/lib/refusals.js';

export interface AiConfigTestOverride {
  provider?: string | null;
  model?: string | null;
  /** Omitted = the saved endpoint; null or '' = the provider default. */
  endpoint?: string | null;
  /** Omitted = the saved style; null = the provider default. */
  apiStyle?: AiApiStyle | null;
  /**
   * Tests with this key instead of the stored one. Never stored, never echoed.
   * Omitted = the stored key; null or '' = NO key, as updateAiServiceConfig
   * reads them (it clears the key), so an edit that removes the key tests as one.
   */
  apiKey?: string | null;
  /**
   * Edited params to test instead of the saved ones (#1413), validated
   * exactly as a save validates them — including the legacy params.baseUrl
   * refusal — against the EFFECTIVE provider, before anything outbound.
   * Used for the call, never stored. Omitted = the saved params; null = the
   * edit clears them (the provider defaults), as updateAiServiceConfig
   * reads params.
   */
  params?: unknown;
}

type Source = 'SAVED' | 'OVERRIDE';
/** PLATFORM: no stored key, and the server's own credential served the call, as it would a run's. */
type KeySource = Source | 'PLATFORM' | 'NONE';

export interface AiConfigTestResult {
  ok: boolean;
  provider: string;
  model: string;
  endpoint: string | null;
  apiStyle: AiApiStyle | null;
  used: { provider: Source; model: Source; endpoint: Source; apiStyle: Source; params: Source; key: KeySource };
  latencyMs: number;
  reply: string | null;
  error: { code: string; message: string; transient: boolean } | null;
  /**
   * #1417: what each provider knob in the effective params did on the call.
   * Additive: `used.params` still says only whether those params were the
   * saved ones or the override. Empty unless the call completed: a failed
   * call's adapter warnings are unknown, so its knobs cannot be reported truthfully.
   */
  knobs: KnobReport[];
  /**
   * #4005: the chat probe's outcome. Null unless the caller asked for it
   * (`chatProbe: true`); a closed status and nothing else, so no key, model
   * text or provider text can ride it.
   */
  chat: { status: ChatProbeStatus } | null;
}

export type ChatProbeStatus =
  | 'PASS'
  | 'FAIL_TEXT_ONLY'
  | 'FAIL_OTHER_TOOL'
  | 'FAIL_MULTIPLE_CALLS'
  | 'FAIL_MALFORMED'
  | 'FAIL_PROVIDER_UNAVAILABLE'
  | 'UNSUPPORTED_PROVIDER'
  | 'FAIL_TRUNCATED';

/** The fixed probe: a one-word answer, so a test costs a few dozen tokens. */
export const AI_CONFIG_TEST_REQUEST: LlmRequest = {
  prompt: 'Reply with the single word OK.',
  maxTokens: 16,
};

/**
 * #1413: the probe's hard output cap, independent of the params under test —
 * the effective maxTokens may not exceed it. Held at #1378's original 16
 * pending an explicit cost ruling on raising it (QA #2596): the one argument
 * for more is that thinking models spend reasoning tokens against
 * max_tokens, so 16 can truncate a healthy config's single-word reply into
 * a false failure. Like the probe's one-word prompt, the cap is the probe's
 * own, not part of the config being tested.
 */
export const AI_CONFIG_TEST_PROBE_MAX_TOKENS = 16;

/**
 * #4005: the chat probe's own output cap, applied to an override's maxTokens
 * exactly as the run probe's cap is. #5668: raised from 64 to 256: 64 sat
 * close to a minimal respond call, and a model that cut off there read as a
 * false FAIL_MALFORMED. This is the ceiling, not a target: a healthy reply is
 * a few dozen tokens, and the reservation follows it.
 */
export const AI_CONFIG_CHAT_PROBE_MAX_TOKENS = 256;

/** The chat probe's fixed user turn. */
const CHAT_PROBE_PROMPT = 'Say hello.';

/**
 * #4028: characters per token assumed when sizing the chat probe's reservation from its ENCODED request. Three is
 * deliberately below the usual ~4 for English prose: JSON schema text (braces, quotes, short keys) tokenizes worse,
 * and over-reserving only holds back quota that settles to the real count, while under-reserving lets a probe spend
 * past what it held.
 */
export const AI_CONFIG_CHAT_PROBE_CHARS_PER_TOKEN = 3;

/**
 * #4028: the platform-funded reservation base for the chat probe: an upper estimate of its input tokens from what is
 * actually sent (the user turn, the optional system line, and every tool's name, description and parameter schema, wrapped
 * as the widest wire shape (the OpenAI function envelope) wraps it), plus the same fixed margin the run probe holds for provider framing. Derived from the request, so a respond
 * tool that grows is covered without anyone re-measuring a constant. The reservation is this base plus the output cap
 * (the finding `ai-config-probe-cap-and-reservation-must-agree`); the cap itself is unchanged.
 */
export function chatProbeReserveBase(
  req: { prompt: string; system?: string },
  tools: ReadonlyArray<{ name: string; description: string; parameters: unknown }>,
): number {
  const encoded =
    req.prompt.length +
    (req.system?.length ?? 0) +
    JSON.stringify(
      tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
    ).length;
  return Math.ceil(encoded / AI_CONFIG_CHAT_PROBE_CHARS_PER_TOKEN) + AI_CONFIG_TEST_TOKEN_RESERVE;
}

/**
 * Judge one chat-probe call against the chat turn's own respond schema:
 * exactly ONE respond call carrying a string `message` and every required
 * field of the right type passes, whichever tool choice was sent. An empty
 * message is still a string (cor:cht:020:01): no judgment of content.
 * #5668: FAIL_TRUNCATED (the server's own closed value) is only for a call
 * the output cap can explain: the response ended at the cap AND the call is
 * unparseable, or is an object that only lacks a required field (cut off
 * before it). A parsed non-object, or any PRESENT field with the wrong type
 * (null included), is FAIL_MALFORMED whatever the finish reason and whatever
 * else is missing: that data was complete.
 * Exported for tests.
 */
export function classifyChatProbe(out: ChatProbeResult): ChatProbeStatus {
  const cutOffStatus: ChatProbeStatus = out.outputLimitReached === true ? 'FAIL_TRUNCATED' : 'FAIL_MALFORMED';
  if (out.calls.length === 0) return 'FAIL_TEXT_ONLY';
  if (out.calls.length > 1) return 'FAIL_MULTIPLE_CALLS';
  const call = out.calls[0];
  if (call.name !== 'respond') return 'FAIL_OTHER_TOOL';
  // Unparseable arguments are the one shape a cut-off explains outright.
  if (call.invalid) return cutOffStatus;
  const schema = respondToolDefinition({})[0].parameters as {
    required: string[];
    properties: Record<string, { type?: string | string[] }>;
  };
  const input = call.input;
  // A parsed value that is not an object was complete: not cut off.
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return 'FAIL_MALFORMED';
  const args = input as Record<string, unknown>;
  // Judge every PRESENT field first, so the status never depends on field order: a present field of the wrong
  // type (an explicit null included) is complete data that is wrong, whatever else is missing.
  let missing = false;
  for (const key of schema.required) {
    const want = schema.properties[key]?.type;
    const have = args[key];
    if (have === undefined) {
      missing = true;
      continue;
    }
    if (have === null) return 'FAIL_MALFORMED';
    if (want === 'string' && typeof have !== 'string') return 'FAIL_MALFORMED';
    if (want === 'boolean' && typeof have !== 'boolean') return 'FAIL_MALFORMED';
  }
  if (missing) return cutOffStatus;
  return 'PASS';
}

// ── Rate limit ───────────────────────────────────────────────────────────
// A test is a real provider call, so the button must not be a free relay.
// Per caller per config, in-process: the server runs as one instance today;
// a multi-instance deployment gets a per-instance allowance, still bounded.

export const AI_CONFIG_TEST_LIMIT = 5;
export const AI_CONFIG_TEST_WINDOW_MS = 60_000;
const recentTests = new Map<string, number[]>();

/** Past this many tracked pairs, every stale one is dropped (#1385 review). */
const LIMITER_SWEEP_AT = 1_000;

/** Admit one test for `key` at `now`; the seconds to wait when refused. Exported for tests. */
export function admitTest(key: string, now: number): number | null {
  if (recentTests.size >= LIMITER_SWEEP_AT) {
    for (const [k, times] of recentTests) {
      if (times.every((t) => now - t >= AI_CONFIG_TEST_WINDOW_MS)) recentTests.delete(k);
    }
  }
  const kept = (recentTests.get(key) ?? []).filter((t) => now - t < AI_CONFIG_TEST_WINDOW_MS);
  if (kept.length >= AI_CONFIG_TEST_LIMIT) {
    recentTests.set(key, kept);
    return Math.ceil((AI_CONFIG_TEST_WINDOW_MS - (now - kept[0])) / 1000);
  }
  kept.push(now);
  recentTests.set(key, kept);
  return null;
}

/** Test-only: forget every recorded test. */
export function resetAiConfigTestLimiter(): void {
  recentTests.clear();
}

/** Test-only: how many caller/config pairs the limiter is tracking. */
export function aiConfigTestLimiterSize(): number {
  return recentTests.size;
}

// ── Secrets never leave ──────────────────────────────────────────────────

/** Every secret string a key may appear as in provider error text. */
export function secretsOf(rawKey: string | null): string[] {
  if (!rawKey) return [];
  const out = [rawKey];
  try {
    // bedrock stores a JSON triple; its parts can be echoed individually.
    const triple = JSON.parse(rawKey) as Record<string, unknown>;
    for (const v of [triple.accessKeyId, triple.secretAccessKey]) if (typeof v === 'string' && v) out.push(v);
  } catch {
    // not JSON — the whole key is the only secret
  }
  // Every non-empty secret, however short: the write paths accept short keys,
  // and "never echoed" has no length exception (#1385 review).
  return out.filter((s) => s.length > 0);
}

const MAX_ERROR_CHARS = 500;

/** Exported for tests. */
export function scrub(message: string, secrets: string[]): string {
  let out = message;
  // Longest first: when one secret is a prefix of another (a Bedrock key id
  // and its secret, say), redacting the short one first would leave the long
  // one's tail behind (#1385 review).
  for (const s of [...new Set(secrets)].sort((a, b) => b.length - a.length)) out = out.split(s).join('[redacted]');
  return out.length > MAX_ERROR_CHARS ? `${out.slice(0, MAX_ERROR_CHARS)}…` : out;
}

/**
 * The process credentials an SDK falls back to with no stored key (the
 * variables @ai-sdk/openai, /anthropic and /amazon-bedrock read). A PLATFORM
 * test sends one of them, so a provider that echoes its Authorization header
 * must not hand it to the caller (#1385 review). Always included: a value
 * the call never sent can't be echoed, so this costs nothing otherwise.
 */
function bedrockRegionOf(rawKey: string | null): string | null {
  if (!rawKey) return null;
  try {
    const region = (JSON.parse(rawKey) as { region?: unknown }).region;
    return typeof region === 'string' && region ? region : null;
  } catch {
    return null;
  }
}

/**
 * Whether the process credential a keyless platform config would use exists.
 * OpenAI and Anthropic read one variable. Bedrock's AWS default chain (a
 * role, a profile, the metadata service) can't be known without resolving
 * it, so it's assumed present and a real failure surfaces from the call.
 */
function processCredentialPresent(provider: string, env: NodeJS.ProcessEnv): boolean {
  if (provider === 'openai') return !!env.OPENAI_API_KEY;
  if (provider === 'anthropic') return !!env.ANTHROPIC_API_KEY;
  return true;
}

function processSecrets(env: NodeJS.ProcessEnv): string[] {
  const keys = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK']
    .map((name) => env[name] ?? '')
    .filter((v) => v.length > 0);
  // An operator base URL carrying userinfo, a query or a fragment may hold a
  // secret, and SDK errors echo the URL verbatim (#1385 review). A plain one
  // stays readable, since it's the most useful fact in a connection error.
  const urls = ['OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL']
    .map((name) => env[name] ?? '')
    .filter((v) => /[@?#]/.test(v));
  // …and each secret part on its own: a provider can echo just the
  // password or a query value, which the whole-URL match would miss
  // (#1385 review).
  // Raw AND decoded, and one bad decode never drops the other form.
  const safeDecode = (v: string) => {
    try {
      return decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      return v;
    }
  };
  const parts: string[] = [];
  for (const raw of urls) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue; // unparsable: the whole-string match above is all there is
    }
    const rawQueryValues = u.search.slice(1).split('&').map((kv) => kv.slice(kv.indexOf('=') + 1));
    for (const v of [u.username, u.password, u.hash.slice(1), ...rawQueryValues, ...u.searchParams.values()]) {
      if (v) parts.push(v, safeDecode(v));
    }
  }
  return [...keys, ...urls, ...parts];
}

/**
 * Where the probe actually went. With no explicit endpoint the SDK, not the
 * catalog, picks the host: OpenAI and Anthropic honour OPENAI_BASE_URL /
 * ANTHROPIC_BASE_URL, and Bedrock derives its host from the region. The
 * catalog default would claim the official host answered when a proxy did
 * (#1385 review).
 */
function probeTarget(config: { provider: string; endpoint?: string | null }, bedrockRegion: string | null, env: NodeJS.ProcessEnv): string | null {
  const explicit = explicitEndpoint(config);
  if (explicit) return explicit;
  // An operator's base URL is reported sanitized: origin and path only. A
  // deployment value carrying userinfo or a query token must not surface in
  // a GraphQL result (#1385 review). Unparsable is reported as unknown.
  const trimmed = (v: string | undefined) => {
    if (!v) return null;
    try {
      const u = new URL(v);
      return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    } catch {
      return null;
    }
  };
  switch (config.provider) {
    // Set-but-unparsable is reported as unknown (null), never as the catalog
    // host the SDK is not actually calling (#1385 review).
    case 'openai':
      return env.OPENAI_BASE_URL ? trimmed(env.OPENAI_BASE_URL) : defaultEndpoint('openai');
    case 'anthropic':
      return env.ANTHROPIC_BASE_URL ? trimmed(env.ANTHROPIC_BASE_URL) : defaultEndpoint('anthropic');
    case 'bedrock': {
      const region = bedrockRegion ?? env.AWS_REGION ?? null;
      return region ? `https://bedrock-runtime.${region}.amazonaws.com` : null;
    }
    default:
      return effectiveEndpoint(config);
  }
}

/**
 * The organization a test's TOKEN QUOTA is reserved from: the config's own, else its owning App's or Agent's, else the
 * caller's active org IF the request carries one. #5020 split this from the billable account (ruling 2: this slice changes
 * attribution only, and quota scopes are slice F1's): a platform admin's test of the platform's own config still reserves
 * from the caller's active organization, though that organization is no longer billed for it.
 */
async function quotaOrgOf(ctx: Context, row: AiServiceConfig): Promise<string | null> {
  if (row.organizationId) return row.organizationId;
  if (row.appId) {
    const app = await ctx.db.app.findUnique({ where: { id: row.appId }, select: { organizationId: true } });
    if (app?.organizationId) return app.organizationId;
  }
  if (row.agentId) {
    const agent = await ctx.db.agent.findUnique({ where: { id: row.agentId }, select: { organizationId: true } });
    if (agent?.organizationId) return agent.organizationId;
  }
  return ctx.organizationId ?? null;
}

/**
 * #5020 (cor:dmo:170:05): who a test is billed to, the owner of the config: its own organization, else the owner of its
 * App, else of its Agent (`billableAccountFor`, which a person's App or Agent resolves to that person), else nobody, as for
 * the platform's own config. Never the caller's active organization.
 */
async function billableAccountOfConfig(ctx: Context, row: AiServiceConfig): Promise<OwnerRef | null> {
  if (row.organizationId) return { organizationId: row.organizationId };
  return billableAccountFor(ctx.db, { appId: row.appId, agentId: row.agentId });
}

export interface AiConfigTestDeps {
  generate: (resolved: Parameters<typeof generateText>[0], req: LlmRequest) => Promise<LlmResult>;
  now: () => number;
  /** The probe's hard deadline; an endpoint that never answers is a failed test, not a hung request. */
  timeoutMs: number;
  /** #4005: the chat leg's call; defaults to the real client. */
  generateChat?: typeof generateChatProbe;
  /** Local refusals (no network), run before anything is charged. */
  preflight: (resolved: Parameters<typeof assertModelBuildable>[0]) => void;
}

/**
 * Tokens reserved from the org's daily platform allowance BEFORE a
 * platform-funded probe, then settled to the real count. Reserving makes the
 * check and the spend one atomic step, so concurrent tests can't all pass the
 * check and overshoot (#1385 review). Sized to the probe's realistic bound,
 * a one-line prompt plus maxTokens 16 (a dozen or so tokens in, at most 16
 * out), so an operator's low stored limit stays testable (#1385 review). A
 * provider counting more than this still records the excess in the window.
 */
export const AI_CONFIG_TEST_TOKEN_RESERVE = 64;

/** Long enough for a slow model's first token, short enough for a button. */
export const AI_CONFIG_TEST_TIMEOUT_MS = 20_000;

const defaultDeps: AiConfigTestDeps = {
  generate: generateText,
  now: () => Date.now(),
  timeoutMs: AI_CONFIG_TEST_TIMEOUT_MS,
  preflight: assertModelBuildable,
};

export async function testAiServiceConfig(
  ctx: Context,
  id: string,
  override: AiConfigTestOverride = {},
  deps: AiConfigTestDeps = defaultDeps,
  /** #4005: also run the chat probe (opt-in; the run probe is unchanged either way). */
  chatProbe = false,
): Promise<AiConfigTestResult> {
  const row = await ctx.db.aiServiceConfig.findUnique({ where: { id } });
  if (!row) throw new AiServiceConfigNotFoundError(id);
  const owner = aiConfigOwnerOf(row);
  // The same gate as updateAiServiceConfig: only the owner's admins test it.
  // A config the caller can't manage reads exactly like a missing one, so the
  // mutation is no oracle for which ids exist (#1385 review, Copilot).
  try {
    await requireAiConfigOwnerAdmin(ctx, owner.ownerType, owner.ownerId);
  } catch (e) {
    if (e instanceof Error && e.message === 'Forbidden') throw new AiServiceConfigNotFoundError(id);
    throw e;
  }
  // Impersonation is a read-only support view (#876), and a test spends.
  if (ctx.impersonation || !ctx.userId) throw forbiddenError();

  // The config under test: saved values, overridden field by field, and
  // validated exactly as a write would validate them.
  const provider = override.provider ?? row.provider;
  const model = override.model ?? row.model;
  // #1413: the effective params — saved, or the edit under test — validated
  // ONCE, as a save judges the RESULTING pair (#1385 review, Codex): a
  // corrected override must be able to test a repair of stale invalid saved
  // params, exactly as updateAiServiceConfig would accept that edit. The
  // override runs Save's own two checks (the legacy params.baseUrl refusal
  // first, so it never reaches a provider) against the EFFECTIVE provider;
  // the no-override path keeps judging the saved pair only — its own save
  // time validated it, and legacy rows test as they run. Either way the
  // params reach the CALL, never the stored row.
  const params = override.params === undefined ? row.params : override.params;
  if (override.params === undefined) {
    validateProviderAndParams(provider, row.params ?? null);
  } else {
    refuseLegacyBaseUrl(override.params);
    validateProviderAndParams(provider, override.params);
  }
  // #1417: an edit under test is judged as its save would be; saved params
  // alone are not re-judged (a legacy row tests as it runs).
  if (override.params !== undefined || override.provider != null) validateParamRanges(provider, params ?? null);
  // #1413: the probe's output cap — the effective params' maxTokens (saved,
  // or the edit under test) bounded by the probe's hard cap, defaulting to
  // the probe's own 16. Used by both the call and the platform-funded
  // reservation, so a test can never spend past what it reserved.
  const paramsMaxTokens =
    params && typeof params === 'object' && 'maxTokens' in params
      ? (params as { maxTokens?: number }).maxTokens
      : undefined;
  const probeMaxTokens = Math.min(paramsMaxTokens ?? AI_CONFIG_TEST_REQUEST.maxTokens ?? 16, AI_CONFIG_TEST_PROBE_MAX_TOKENS);
  const endpoint =
    override.endpoint === undefined ? row.endpoint : override.endpoint ? validateEndpoint(override.endpoint) : null;
  const apiStyle = override.apiStyle === undefined ? row.apiStyle : override.apiStyle;
  validateApiStyle(provider, apiStyle);
  const tested = { provider, endpoint, apiStyle };

  const overrideKey = override.apiKey || null;
  // Omitted keeps the stored key; an explicit null/'' clears it, exactly as
  // the write would (#1385 review), so it tests as "no key".
  const keyCleared = override.apiKey !== undefined && !override.apiKey;
  const keySource: KeySource = overrideKey
    ? 'OVERRIDE'
    : !keyCleared && row.apiKeyEncrypted
      ? 'SAVED'
      : // The run's own rule (modelFor): only the platform's own config may
        // run on the platform's credential (#1390), and only if the server
        // HAS one: the SDKs load it lazily at call time, so a missing key
        // would otherwise pass every check and charge for a call that
        // never leaves (#1385 review).
        usesProcessCredential(tested, owner.ownerType) && processCredentialPresent(provider, process.env)
        ? 'PLATFORM'
        : 'NONE';
  const noServerCredential = keySource === 'NONE' && !keyCleared && usesProcessCredential(tested, owner.ownerType);
  const used: AiConfigTestResult['used'] = {
    // Presence, not truthiness: an empty model is still what gets sent.
    provider: override.provider != null ? 'OVERRIDE' : 'SAVED',
    model: override.model != null ? 'OVERRIDE' : 'SAVED',
    endpoint: override.endpoint === undefined ? 'SAVED' : 'OVERRIDE',
    apiStyle: override.apiStyle === undefined ? 'SAVED' : 'OVERRIDE',
    // #1413: presence again — a null params override (the edit clears them)
    // is still the override, and is what gets sent.
    params: override.params === undefined ? 'SAVED' : 'OVERRIDE',
    key: keySource,
  };
  const base = {
    provider,
    model,
    // Where it would go; refined below once the key (a Bedrock region) is known.
    endpoint: probeTarget(tested, null, process.env),
    apiStyle: effectiveApiStyle(tested),
    used,
    knobs: [] as KnobReport[],
    // #4005: until the chat leg runs, a requested probe reports why it did
    // not: a provider that cannot be offered tools, else no call was made.
    chat: (chatProbe
      ? { status: providerSupportsTools({ provider, params }) ? 'FAIL_PROVIDER_UNAVAILABLE' : 'UNSUPPORTED_PROVIDER' }
      : null) as AiConfigTestResult['chat'],
  };
  if (keySource === 'NONE') {
    return {
      ...base,
      ok: false,
      latencyMs: 0,
      reply: null,
      error: {
        code: 'NO_API_KEY',
        message: keyCleared
          ? 'The edit clears this config\'s key; supply one to test with.'
          : noServerCredential
            ? `This config has no stored key, and the server has no ${provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'} to fall back on; supply a key to test with.`
            : 'This config has no stored key; supply one to test with.',
        transient: false,
      },
    };
  }

  // Decrypted only when it is the key being used: an override replaces it, and
  // a stale ciphertext must not block testing a good new key (#1385 review).
  let savedKey: string | null = null;
  if (keySource === 'SAVED' && row.apiKeyEncrypted) {
    try {
      savedKey = decryptToken(row.apiKeyEncrypted);
    } catch {
      // A stored key written under an older HADRON_ENCRYPTION_KEY, or
      // malformed: a failed test with a reason, not an internal error
      // (#1385 review, Codex). No provider call, so nothing is metered.
      return {
        ...base,
        ok: false,
        latencyMs: 0,
        reply: null,
        error: {
          code: 'KEY_UNREADABLE',
          message: 'The stored key cannot be decrypted on this server; re-enter it to test and save.',
          transient: false,
        },
      };
    }
  }
  const secrets = [...secretsOf(overrideKey), ...secretsOf(savedKey), ...processSecrets(process.env)];
  const resolved = {
    config: {
      ...row,
      provider,
      model,
      endpoint,
      apiStyle,
      // #1413: the effective params — saved, or the edit under test.
      params,
      // PLATFORM runs keyless even when the edit is what cleared the key.
      apiKeyEncrypted: overrideKey ? encryptToken(overrideKey) : keySource === 'SAVED' ? row.apiKeyEncrypted : null,
    },
    ownerType: owner.ownerType,
    // #4042: the probe's own pair (saved or the edit under test), judged by the same one predicate as everything else.
    toolChoice: chatToolChoiceFor(provider, model),
  };

  // An override key is the caller's own; a platform credential, stored or the
  // process's, is the platform's.
  const keyOwnerType: AiConfigOwnerType | null = overrideKey ? null : keySource === 'PLATFORM' ? 'HADRON_SERVER' : owner.ownerType;
  const quotaOrganizationId = await quotaOrgOf(ctx, row);
  const billableAccount = await billableAccountOfConfig(ctx, row);

  // Local refusals first (#1385 review, Codex): a config that can't even be
  // built (a malformed Bedrock key, say) never reaches a provider, so it
  // charges neither the rate limit nor the quota, and records no usage.
  try {
    deps.preflight(resolved);
  } catch (e) {
    return {
      ...base,
      ok: false,
      latencyMs: 0,
      reply: null,
      error: { code: 'CONFIG_INVALID', message: scrub(String((e as Error)?.message ?? e), secrets), transient: false },
    };
  }

  // A platform-funded probe RESERVES its tokens from the org's allowance
  // before the call, atomically (#1385 review): a check followed by a later
  // record let concurrent tests all pass and overshoot. Settled after. The
  // reservation covers prompt margin PLUS the probe's capped output (#1413,
  // QA #2596: base + cap, so a realistic prompt and the full capped reply
  // settle inside what was reserved).
  // #5023 (gate ruling 5, cor:acl:050:05): the credit check before the reservation and before either leg. A test that runs on
  // the platform's own key has a billable account only if the config's owner is one; the platform's own config has none (A13),
  // and work with no billable account is never gated, so this refuses nothing today. It is kept so the check stays uniform
  // if a test ever names a billable account.
  try {
    await gateCredit(ctx.db, keyOwnerType, billableAccount);
  } catch (err) {
    if (!(err instanceof CreditsExhaustedError)) throw err;
    return {
      ...base,
      ok: false,
      latencyMs: 0,
      reply: null,
      error: { code: 'CREDITS_EXHAUSTED', message: err.message, transient: true },
    };
  }

  const quotaScope = keyOwnerType === 'HADRON_SERVER' && quotaOrganizationId ? quotaOrganizationId : null;
  const reserveTokens = AI_CONFIG_TEST_TOKEN_RESERVE + probeMaxTokens;
  const reservation = quotaScope
    ? await reserveQuota(ctx.db, 'org', quotaScope, 'llm.tokens', defaultQuotaLimit('org', 'llm.tokens'), reserveTokens)
    : null;
  if (quotaScope && !reservation) {
    return {
      ...base,
      ok: false,
      latencyMs: 0,
      reply: null,
      error: {
        code: 'QUOTA_EXCEEDED',
        message: "The organization's daily platform token allowance is used up; a platform-funded test would exceed it.",
        transient: true,
      },
    };
  }

  // Charged here, just before the provider call: a test refused locally (no
  // key, an unreadable key, an invalid override) costs nobody anything, so it
  // must not use up the caller's allowance either (#1385 review, Codex).
  const retryAfter = admitTest(`${ctx.userId}:${row.id}`, deps.now());
  if (retryAfter != null) {
    if (quotaScope && reservation) await settleReservation(ctx.db, 'org', quotaScope, 'llm.tokens', -reserveTokens, reservation);
    throw new GraphQLError(`Too many tests of this config; try again in ${retryAfter}s.`, {
      extensions: { code: 'RATE_LIMITED', retryAfterSeconds: retryAfter },
    });
  }

  async function runChatLeg(): Promise<ChatProbeStatus> {
    const chatMaxTokens = Math.min(paramsMaxTokens ?? AI_CONFIG_CHAT_PROBE_MAX_TOKENS, AI_CONFIG_CHAT_PROBE_MAX_TOKENS);
    const choice = chatToolChoiceFor(provider, model);
    // #4028: the tool is built BEFORE the reservation so the base is sized from the request that will be sent. A throw
    // building it is judged below exactly as before (an internal error, settled, never the provider's); the
    // reservation then holds only the run probe's margin, since nothing is sent.
    let hasInternal = false;
    let internal: unknown;
    let tools: ReturnType<typeof respondToolDefinition> | null = null;
    try {
      tools = respondToolDefinition({});
    } catch (e) {
      hasInternal = true;
      internal = e;
    }
    const chatReserve =
      (tools
        ? chatProbeReserveBase({ prompt: CHAT_PROBE_PROMPT, ...(choice === 'AUTO' ? { system: RESPOND_ONCE_INSTRUCTION } : {}) }, tools)
        : AI_CONFIG_TEST_TOKEN_RESERVE) + chatMaxTokens;
    const chatReservation = quotaScope
      ? await reserveQuota(ctx.db, 'org', quotaScope, 'llm.tokens', defaultQuotaLimit('org', 'llm.tokens'), chatReserve)
      : null;
    if (quotaScope && !chatReservation) return 'FAIL_PROVIDER_UNAVAILABLE';
    let result: ChatProbeResult | null = null;
    let status: ChatProbeStatus = 'FAIL_PROVIDER_UNAVAILABLE';
    // Only the provider call's failure is the provider's: its text is never
    // surfaced on this leg, the closed status is all it reports. A throw from
    // OUR code (building the tool, judging the call) is an internal error: it
    // is logged (scrubbed, name and message only) and rethrown AFTER the usage
    // row and the reservation settle, so it can neither read as a provider
    // failure nor leak the reservation (#4021 BLIND replacement seat, P2).
    if (tools) {
      try {
        result = await (deps.generateChat ?? generateChatProbe)(
          resolved,
          {
            prompt: CHAT_PROBE_PROMPT,
            ...(choice === 'AUTO' ? { system: RESPOND_ONCE_INSTRUCTION } : {}),
            maxTokens: chatMaxTokens,
            timeoutMs: deps.timeoutMs,
          },
          tools,
          sdkToolChoiceFor(choice),
        );
      } catch {
        status = 'FAIL_PROVIDER_UNAVAILABLE';
      }
      if (result) {
        try {
          status = classifyChatProbe(result);
        } catch (e) {
          hasInternal = true;
          internal = e;
        }
      }
    }
    if (hasInternal) {
      // Name and message are both scrubbed and bounded: either can carry a secret.
      const name = scrub(String((internal as Error | null | undefined)?.name ?? 'Error'), secrets).slice(0, 80);
      console.error(
        '[testAiServiceConfig] chat probe internal error:',
        name,
        scrub(String((internal as Error | null | undefined)?.message ?? internal), secrets).slice(0, 500),
      );
    }
    const spentIn = result?.tokensIn ?? 0;
    const spentOut = result?.tokensOut ?? 0;
    await recordLlmUsage(ctx.db, {
      type: 'ai-config-test-chat',
      userId: ctx.userId,
      billableAccount,
      provider,
      model,
      tokensIn: spentIn,
      tokensOut: spentOut,
      keyOwnerType,
      createdBy: ctx.userId,
    });
    if (quotaScope && chatReservation) {
      await settleReservation(ctx.db, 'org', quotaScope, 'llm.tokens', spentIn + spentOut - chatReserve, chatReservation);
    }
    if (hasInternal) throw internal;
    return status;
  }

  const started = deps.now();
  let out: LlmResult | null = null;
  let error: AiConfigTestResult['error'] = null;
  try {
    // #1413: the probe's capped maxTokens (computed above, shared with the
    // reservation) — the wire carries min(edit, hard cap); validation
    // exercised the edit's real value.
    out = await deps.generate(resolved, {
      ...AI_CONFIG_TEST_REQUEST,
      maxTokens: probeMaxTokens,
      timeoutMs: deps.timeoutMs,
    });
  } catch (e) {
    error = {
      code: 'LLM_CALL_FAILED',
      // A keyless platform Bedrock probe signs with the AWS default credential
      // chain (an instance role, a profile, the metadata service), whose
      // secrets are not in hand to redact. Provider text is withheld there
      // rather than trusting a scrub that cannot see them (#1385 review).
      message:
        keySource === 'PLATFORM' && provider === 'bedrock'
          ? "The provider call failed. Its text is withheld: this test ran on the server's AWS credential chain, whose secrets can't be redacted from it."
          : scrub(String((e as Error)?.message ?? e), secrets),
      transient: e instanceof LlmInvocationError ? e.transient : false,
    };
  }
  const latencyMs = Math.max(0, deps.now() - started);

  // Every test is recorded; a failed call is recorded at zero tokens so the
  // attempt itself is on the ledger.
  const tokensIn = out?.tokensIn ?? 0;
  const tokensOut = out?.tokensOut ?? 0;
  await recordLlmUsage(ctx.db, {
    type: 'ai-config-test',
    userId: ctx.userId,
    billableAccount,
    provider,
    model,
    tokensIn,
    tokensOut,
    keyOwnerType,
    createdBy: ctx.userId,
  });
  // Settle the reservation to what the probe really spent.
  if (quotaScope && reservation) {
    // Settled in the reservation's own window only: a rollover mid-probe
    // neither refunds into nor charges excess to the new day (#1385 review).
    await settleReservation(ctx.db, 'org', quotaScope, 'llm.tokens', tokensIn + tokensOut - reserveTokens, reservation);
  }

  // #4005: the chat leg, only when asked for and the provider can be offered
  // tools. Its own reservation, deadline, attempt and usage row; the
  // admission above already paid the one rate-limit unit for both.
  let chat = base.chat;
  if (chatProbe && providerSupportsTools({ provider, params })) {
    chat = { status: await runChatLeg() };
  }

  return {
    ...base,
    chat,
    endpoint: probeTarget(tested, bedrockRegionOf(overrideKey ?? savedKey), process.env),
    ok: out != null,
    latencyMs,
    reply: out ? scrub(out.text, secrets).slice(0, 200) : null,
    // Only a completed call knows the adapter's warnings, so only it reports.
    knobs: out?.knobs ?? [],
    error,
  };
}
