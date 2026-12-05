import { GraphQLError } from 'graphql';
import { findUnstorableText, unstorableTextMessage } from '../../shared/lib/unstorableTextInput.js';
import { isTaskRoleRunnableViolation, TASK_ROLE_NOT_RUNNABLE_MESSAGE } from '../../modules/platform/lib/instructionRoles.js';
import { jsonKeyReservedMessage, reservedJsonKeyArgPath } from '../../shared/lib/jsonKeyReserved.js';
import { isSessionSupersededError, sessionSupersededEnvelope } from '../../modules/platform/lib/sessionSuperseded.js';
import { RateLimited } from '../../modules/auth/lib/rateLimit/index.js';
import { isPrismaClientError } from '../../shared/lib/prismaErrors.js';
import { isTrustedRefusal } from '../api/graphql/formatError.js';
import { faultRequestId, internalFaultEnvelope, internalFaultText, logInternalFault } from '../../shared/lib/internalFault.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { attestationRefusalResult } from '../../modules/core/lib/authoringAttestation.js';
import { isContentResolutionLimitError, type ContentResolutionLimitError } from '../../modules/core/lib/includes/resolutionBudget.js';
import { OwnerLimitReachedError } from '../../modules/auth/lib/ownerLimits/errors.js';
import { NodeContentTooLargeError } from '../../modules/core/lib/nodeContentLimit.js';
import { TemplateArgsTooDeepError } from '../../modules/platform/lib/templateArgs.js';
import { concealRefEcho, refusalText } from '../../shared/lib/refEcho.js';
import { isFederationRefusal } from '../../modules/fed/lib/federationRefusal.js';
import { FieldNotDeclaredError } from '../../modules/core/lib/objectStore.js';

// Backstop for wrappers that copied the diagnostic and discarded its class.
// Use distinctive ORM signatures, not broad words like "query" or "database",
// so ordinary authoring and permission refusals retain their remedy text.
const DATABASE_DIAGNOSTIC = /\b(?:PrismaClient\w*Error|DriverAdapterError|ConnectorError|PostgresError)\b|\bprisma\.[\w$]+\.[\w$]+|\bInvalid\s+`[^`]+`\s+invocation\b/i;

/** Wrappers must not turn an ORM fault into caller-visible domain prose. */
function containsDatabaseDiagnostic(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending = [error];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'string') {
      if (DATABASE_DIAGNOSTIC.test(current)) return true;
      continue;
    }
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    try {
      if (isPrismaClientError(current)) return true;
      const wrapped = current as { name?: unknown; message?: unknown; originalError?: unknown; cause?: unknown; errors?: unknown };
      if ([wrapped.name, wrapped.message].some((value) => typeof value === 'string' && DATABASE_DIAGNOSTIC.test(value))) return true;
      pending.push(wrapped.originalError, wrapped.cause);
      if (Array.isArray(wrapped.errors)) pending.push(...wrapped.errors);
    } catch {
      // An uninspectable thrown object is not a trusted domain refusal.
      return true;
    }
  }
  return false;
}

/**
 * A caught URN library refusal as a tool result. #700: a federated `<urn>@<instance>` is led by its code,
 * `[federation_not_supported]`; any other refusal keeps its text.
 */
export function urnRefusalResult(error: unknown) {
  const text = refusalText(error);
  return refusalResult(isFederationRefusal(error) ? `[federation_not_supported] ${text}` : text);
}

/** A refusal is a tool failure, not a success that happens to say "no": isError is set on every one (#1789). */
export function refusalResult(text: string) {
  return { isError: true as const, ...textResult(text) };
}

/** #4096: the typed `[bad_user_input]` refusal for caller text that cannot be stored (a NUL or unpaired surrogate; field named, value never echoed), or null. */
export function unstorableTextRefusal(fields: Record<string, unknown>): ReturnType<typeof refusalResult> | null {
  const found = findUnstorableText(fields);
  return found ? refusalResult(`[bad_user_input] ${unstorableTextMessage(found)}`) : null;
}

/**
 * #5733: the inline MCP node writers' JSON_KEY_RESERVED refusal (`[json_key_reserved] <path>: …`), the same answer the
 * shared node write core gives, or null when no argument holds a `__proto__` key. Call it after authorization and before
 * any write, beside `unstorableTextRefusal`.
 */
export function reservedJsonKeyRefusal(args: Record<string, unknown>): ReturnType<typeof refusalResult> | null {
  // #5733 PR 2 (BLIND F5): judged directly, with no try/catch, so no unrelated exception can be relabelled as this refusal.
  const path = reservedJsonKeyArgPath(args);
  return path === null ? null : refusalResult(`[json_key_reserved] ${jsonKeyReservedMessage(path)}`);
}

/**
 * #5751: a delegated resolver's JSON_KEY_RESERVED refusal, answered in the same `[json_key_reserved] <path>: …` form as the
 * inline node writers ({@link reservedJsonKeyRefusal}), so an MCP caller reads one code whichever door refused the key.
 * The text is rebuilt from `extensions.path`, never copied from the error, so it names the path and never a value.
 */
function delegatedJsonKeyReservedResult(error: unknown): ReturnType<typeof refusalResult> | null {
  if (!(error instanceof GraphQLError) || error.extensions?.code !== 'JSON_KEY_RESERVED') return null;
  const path = error.extensions.path;
  return typeof path === 'string' ? refusalResult(`[json_key_reserved] ${jsonKeyReservedMessage(path)}`) : null;
}

/**
 * The generic internal-fault result (#1789, cor:api:260:01): fixed code and message plus the request id, as structured
 * data a client reads and as text for one that cannot. The complete exception goes to the log under that id.
 */
export function toolFaultResult(error: unknown, site: string) {
  const requestId = faultRequestId();
  logInternalFault('mcp', site, requestId, error);
  return {
    isError: true as const,
    ...textResult(internalFaultText(requestId)),
    structuredContent: { error: internalFaultEnvelope(requestId) },
  };
}

/** #1793: same structured error carrier as faults, with only caller-safe rate metadata. */
function rateLimitedResult(error: RateLimited) {
  return { isError: true as const, ...textResult(error.message), structuredContent: { error: {
    code: 'RATE_LIMITED' as const, message: error.message, retryAfterSeconds: error.extensions.retryAfterSeconds,
    fieldClass: error.extensions.fieldClass,
  } } };
}

/**
 * hadron-internal#40 (rulings 0196/0197): a resolved read over a resolution limit is a trusted, typed refusal, never
 * the generic fault: its fixed text (which names only the limit and the raw remedy) plus the code and the limit as
 * structured data. Nothing partial accompanies it.
 */
export function resolutionLimitResult(error: ContentResolutionLimitError) {
  return { isError: true as const, ...textResult(error.message), structuredContent: { error: {
    code: error.extensions.code as string, message: error.message, limit: error.limit,
  } } };
}

/**
 * #5015 (cor:acl:150:04): an owner-limit refusal reaches every MCP client as `[owner_limit_reached] <message>`, whichever
 * tool's door raised it. The message is already in the form for this caller (#5009: no number for a writer who may not
 * manage the owner), so nothing here adds or removes detail.
 */
export function ownerLimitResult(error: OwnerLimitReachedError) {
  return refusalResult(`[owner_limit_reached] ${error.message}`);
}

/** #5019 (cor:dmo:060:19): the node-size refusal, in the same shape, whichever tool's door raised it. */
export function nodeContentLimitResult(error: NodeContentTooLargeError) {
  return refusalResult(`[node_content_too_large] ${error.message}`);
}

/** #5750: `args` nested past 32 levels, in the same shape at every run tool, whichever door raised it. */
export function templateArgsDepthResult(error: TemplateArgsTooDeepError) {
  return refusalResult(`[bad_user_input] ${error.message}`);
}

/**
 * #725 (cor:api:170:03): a query named a field a strict collection does not declare. The message already names only the caller's own
 * field and the collection the caller named, so nothing here adds or removes detail.
 */
export function fieldNotDeclaredResult(error: FieldNotDeclaredError) {
  return refusalResult(`[field_not_declared] ${error.message}`);
}

function supersededResult(error: import('graphql').GraphQLError) {
  return { ...refusalResult('Session superseded.'), structuredContent: { error: sessionSupersededEnvelope(error) } };
}

/**
 * The MCP fallback boundary (#1695, #1789). Classify before reading a message/code: a Prisma error may contain
 * arguments, paths and internal ids. A typed domain refusal keeps its wording (and is flagged isError); everything else,
 * including a plain Error however familiar its text, is a fault and returns only the generic envelope.
 */
export function toolErrorResult(
  error: unknown,
  domainText: () => string,
  site = 'mcp_tool',
): ReturnType<typeof refusalResult> | ReturnType<typeof toolFaultResult> | ReturnType<typeof rateLimitedResult>
  | ReturnType<typeof resolutionLimitResult> | NonNullable<ReturnType<typeof attestationRefusalResult>> {
  // #5168: a URN library refusal quotes the caller's value; conceal it before `domainText` reads the message.
  concealRefEcho(error);
  if (isSessionSupersededError(error)) return supersededResult(error);
  if (error instanceof RateLimited) return rateLimitedResult(error);
  if (isFederationRefusal(error)) return urnRefusalResult(error);
  if (isContentResolutionLimitError(error)) return resolutionLimitResult(error);
  if (error instanceof OwnerLimitReachedError) return ownerLimitResult(error);
  if (error instanceof NodeContentTooLargeError) return nodeContentLimitResult(error);
  if (error instanceof TemplateArgsTooDeepError) return templateArgsDepthResult(error);
  if (error instanceof FieldNotDeclaredError) return fieldNotDeclaredResult(error);
  const reservedKey = delegatedJsonKeyReservedResult(error);
  if (reservedKey) return reservedKey;
  const attestation = attestationRefusalResult(error);
  if (attestation) return attestation;
  // #5489 review: the task-role CHECK's refusal answers typed, never as a fault carrying the driver's text.
  if (isTaskRoleRunnableViolation(error)) return refusalResult(`[task_role_not_runnable] ${TASK_ROLE_NOT_RUNNABLE_MESSAGE}`);
  if (containsDatabaseDiagnostic(error) || !isTrustedRefusal(error)) return toolFaultResult(error, site);
  return refusalResult(domainText());
}

/** Catch before the SDK serializes an uncaught tool exception's raw message. */
export function withToolErrorBoundary(
  name: string,
  callback: (args: unknown, extra: unknown) => unknown,
) {
  return async (args: unknown, extra: unknown) => {
    try {
      return await callback(args, extra);
    } catch (error) {
      concealRefEcho(error); // #5168, as in toolErrorResult: the rethrown refusal is serialized by its message.
      if (isSessionSupersededError(error)) return supersededResult(error);
      if (error instanceof RateLimited) return rateLimitedResult(error);
      if (isFederationRefusal(error)) return urnRefusalResult(error);
      if (isContentResolutionLimitError(error)) return resolutionLimitResult(error);
      if (error instanceof OwnerLimitReachedError) return ownerLimitResult(error);
      if (error instanceof NodeContentTooLargeError) return nodeContentLimitResult(error);
      if (error instanceof TemplateArgsTooDeepError) return templateArgsDepthResult(error);
      if (error instanceof FieldNotDeclaredError) return fieldNotDeclaredResult(error);
      const attestation = attestationRefusalResult(error);
      if (attestation) return attestation;
      if (isTaskRoleRunnableViolation(error)) return refusalResult(`[task_role_not_runnable] ${TASK_ROLE_NOT_RUNNABLE_MESSAGE}`);
      // A typed refusal retains the SDK's existing error handling; any other throw is a fault.
      if (!containsDatabaseDiagnostic(error) && isTrustedRefusal(error)) throw error;
      return toolFaultResult(error, `${name}:handler`);
    }
  };
}
