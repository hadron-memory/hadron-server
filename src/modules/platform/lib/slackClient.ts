import { GraphQLError } from 'graphql';
import { ToolInvalidIdentityError, reportInvalidIdentityNoUsableId } from './chatToolInvalidIdentity.js';
import { toolRegistrationKey } from './toolRegistrationKey.js';

/**
 * Client for the Slack capability tool (spec 043; hadrontool-slack). Mirrors
 * emailClient.ts / the telegram plan: hadron-server stays the front door —
 * authorization has already run before anything here is called — and this
 * module only ships already-authorized requests to the internal tool.
 *
 * PROVIDER DISPATCH follows the emailClient PROVIDER_TOOLS pattern; v1 knows
 * `slack` (hadrontool-slack). The chat-bridge worker (spec 043 Phase 3)
 * dispatches through the same table via `ChatBinding.provider`.
 *
 * Configured by env:
 *   SLACK_TOOL_URL    e.g. http://hadrontool-slack:8080 (required)
 *   SLACK_TOOL_TOKEN  shared bearer token (optional; sent when set)
 *
 * Error surface: SLACK_TOOL_NOT_CONFIGURED / SLACK_TOOL_UNREACHABLE /
 * SLACK_TOOL_ERROR as GraphQL extensions.code — plus pass-through of the
 * tool's own typed spec-043 codes (connection_not_found,
 * connection_unauthorized, channel_not_found, not_in_channel,
 * provider_rate_limited, not_found, validation_error, …) via
 * extensions.slackErrorCode, so callers and clients can react to the stable
 * contract codes.
 */

const DEFAULT_TIMEOUT_MS = 30_000;

interface ProviderToolConfig {
  urlEnv: string;
  tokenEnv: string;
}

const PROVIDER_TOOLS: Record<string, ProviderToolConfig> = {
  slack: { urlEnv: 'SLACK_TOOL_URL', tokenEnv: 'SLACK_TOOL_TOKEN' },
};

/** Resolve a provider's tool base URL + token; typed error when unknown/unconfigured. */
function toolFor(provider: string): { baseUrl: string; token?: string } {
  const cfg = PROVIDER_TOOLS[provider];
  if (!cfg) {
    throw new GraphQLError(`Unknown Slack provider "${provider}".`, {
      extensions: { code: 'SLACK_TOOL_NOT_CONFIGURED', provider },
    });
  }
  const baseUrl = process.env[cfg.urlEnv];
  if (!baseUrl) {
    throw new GraphQLError(`Slack operations are not configured (${cfg.urlEnv} unset).`, {
      extensions: { code: 'SLACK_TOOL_NOT_CONFIGURED', provider },
    });
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token: process.env[cfg.tokenEnv] || undefined };
}

/** Replace every occurrence of each secret in `text` (a secret is a short opaque string, so a plain split is exact). */
function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join('[redacted]');
  return out;
}

/** POST a JSON body to the provider tool with timeout + typed error mapping. `secrets` never reach an error. */
async function postToTool<T>(provider: string, path: string, body: unknown, secrets: readonly string[] = []): Promise<T> {
  const { baseUrl, token } = toolFor(provider);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  let res: Response;
  let payload: Record<string, unknown> | null;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // The body read stays INSIDE the timeout window — a tool that sends
    // headers and then stalls mid-body must abort too, not hang the resolver.
    try {
      payload = (await res.json()) as Record<string, unknown> | null;
    } catch (err) {
      if (controller.signal.aborted) throw err; // timed out mid-body → outer catch
      payload = null; // malformed/empty body — surfaced via the !payload path below
    }
  } catch (err) {
    const timedOut = controller.signal.aborted;
    throw new GraphQLError(timedOut ? 'Slack service timed out.' : 'Slack service is unreachable.', {
      extensions: { code: 'SLACK_TOOL_UNREACHABLE', provider, cause: scrub(String(err), secrets) },
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    // The tool's typed spec-043 error body: { error: <code>, message, ...fields }.
    const slackErrorCode = typeof payload?.error === 'string' ? scrub(payload.error, secrets) : undefined;
    const message =
      typeof payload?.message === 'string' ? scrub(payload.message, secrets).slice(0, 500) : `Slack service error (${res.status}).`;
    throw new GraphQLError(message, {
      extensions: {
        code: 'SLACK_TOOL_ERROR',
        ...(slackErrorCode ? { slackErrorCode } : {}),
        status: res.status,
        provider,
      },
    });
  }

  if (!payload) {
    throw new GraphQLError('Slack service returned an unexpected response.', {
      extensions: { code: 'SLACK_TOOL_ERROR', provider },
    });
  }
  return payload as T;
}

/** One neutral choice element (rendered tool-side as Block Kit). */
export interface SlackChoice {
  value: string;
  label: string;
}

/**
 * Run a spec-043 operation on the provider tool (`POST /ops/<operation>`).
 * `input` always includes the TOOL's connectionId (except `respond`, whose
 * credential is the responseUrl); mutating operations may carry an
 * `idempotencyKey`.
 */
export async function runSlackOperation<T = Record<string, unknown>>(
  provider: string,
  operation: string,
  input: Record<string, unknown>,
): Promise<T> {
  return postToTool<T>(provider, `/ops/${operation}`, input);
}

/** The workspace identity the tool derives at registration. */
export interface SlackToolConnectionIdentity {
  id: string;
  provider: string;
  teamId: string;
  teamName: string;
  botUserId: string;
  botId: string;
  status: string;
}

/**
 * Register a workspace install on the provider tool from the bot + app
 * tokens (the tool validates both live and stores them encrypted). The
 * identity is shape-validated: teamId becomes a DB unique key and BOTH bot
 * ids feed the bridge loop filter, so a buggy tool response must fail
 * loudly here, never propagate empty identity into the connection row.
 */
export async function createSlackToolConnection(
  provider: string,
  input: { botToken: string; appToken: string; appId: string },
): Promise<SlackToolConnectionIdentity> {
  // #4829: see telegramClient. A tool that ignores registrationKey behaves exactly as before.
  const body = {
    botToken: input.botToken,
    appToken: input.appToken,
    registrationKey: toolRegistrationKey(provider, input.appId, [input.botToken, input.appToken]),
  };
  const identity = await postToTool<SlackToolConnectionIdentity>(provider, '/connections', body, [input.botToken, input.appToken, body.registrationKey]);
  const required: (keyof SlackToolConnectionIdentity)[] = ['id', 'teamId', 'teamName', 'botUserId', 'botId'];
  const invalid = required.some((k) => typeof identity[k] !== 'string' || (identity[k] as string).trim() === '');
  if (invalid || identity.provider !== provider) {
    // #5618 (cor:int:030:03 clauses 1-2): an unusable identity leaves the registration at the tool holding the
    // encrypted tokens — before #5618 this arm tore NOTHING down. The RESOLVER records the guaranteed teardown intent
    // for the id the answer named and attempts the delete at once; this module only REPORTS the unusable identity (as
    // a typed error whose instance field carries the id; the wire error is unchanged). An answer with no usable id
    // cannot name an intent (the tool-side listing gap the spec states), so it is logged loudly here.
    // ToolInvalidIdentityError lives in its own module so the doors can read the id off it without importing the clients.
    const usableId = typeof identity.id === 'string' && identity.id.trim() !== '' ? identity.id : null;
    if (usableId === null) {
      console.error(`[slackClient] ${provider} create returned an invalid identity with no usable connection id: the tool may hold a registration no core row or teardown intent names; clean it tool-side`);
      reportInvalidIdentityNoUsableId('slack', provider);
    }
    throw new ToolInvalidIdentityError('Slack service returned an invalid connection identity.', {
      code: 'SLACK_TOOL_ERROR',
      provider,
      toolConnectionId: usableId,
    });
  }
  return identity;
}

/**
 * Disconnect on the provider tool. NEVER throws (the caller's DB effect has already committed). Returns whether the tool CONFIRMED:
 * true only on a success answer (#4847, cor:int:030:03 clause 3). A not-found is NOT a confirmation here (the tool must answer a
 * repeat DELETE with success, hadrontool-slack#6), nor is any other status, a transport failure or an unset URL.
 */
export async function deleteSlackToolConnection(provider: string, toolConnectionId: string): Promise<boolean> {
  try {
    const { baseUrl, token } = toolFor(provider);
    const res = await fetch(`${baseUrl}/connections/${encodeURIComponent(toolConnectionId)}`, {
      method: 'DELETE',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error(`[slackClient] tool disconnect refused for ${provider}/${toolConnectionId}: HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[slackClient] tool disconnect failed for ${provider}/${toolConnectionId}:`, err);
    return false;
  }
}
