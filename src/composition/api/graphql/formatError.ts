/**
 * Typed client errors on the GraphQL wire (#918).
 *
 * A resolver that throws a plain `Error` subclass gets wrapped by Apollo in a
 * `GraphQLError` whose `extensions.code` is `INTERNAL_SERVER_ERROR` — the
 * message survives, the type does not. So a domain error can carry a perfectly
 * good `code` internally and still reach the client as English prose the client
 * has to pattern-match, and which is free to change under it. That was #918:
 * `AssetUploadError` defines `MALWARE_BLOCKED`, `SCAN_PENDING`, `SCAN_BLOCKED`
 * and friends, and none of them reached the wire.
 *
 * This module holds ONE list of the error types that are caller errors rather
 * than server faults, and both consumers read it (#1174 added the whole
 * entity-not-found family the same way — one entry, by base class):
 *
 *   - `formatGraphQLError` maps each to its stable `extensions.code`;
 *   - `isExpectedClientError` tells the Sentry plugin not to report it.
 *
 * They used to be two hand-maintained `instanceof` chains in server.ts, which
 * is a drift hazard the Sentry one even documented ("the same types formatError
 * handles"): adding a mapping without adding the skip meant every typed refusal
 * — every asset NOT_FOUND — was filed as an exception. One list, two readers,
 * so a new entry cannot be half-registered.
 */
import { GraphQLError as GraphQLErrorClass, Kind, type GraphQLError, type GraphQLFormattedError } from 'graphql';
import { isTaskRoleRunnableViolation, TASK_ROLE_NOT_RUNNABLE_CODE, TASK_ROLE_NOT_RUNNABLE_MESSAGE } from '../../../modules/platform/lib/instructionRoles.js';
import { publicErrorExtensions } from '../../../shared/lib/errorDiagnostics.js';
import { faultRequestId, INTERNAL_ERROR_CODE, INTERNAL_ERROR_MESSAGE, logInternalFault } from '../../../shared/lib/internalFault.js';
import { UrnNotQualifiedError, UrnParseError } from '../../../modules/core/lib/urn.js';
import { concealRefEcho } from '../../../shared/lib/refEcho.js';
import { FEDERATION_CODE, FEDERATION_REASON, isFederationRefusal } from '../../../modules/fed/lib/federationRefusal.js';
import { AmbiguousLegacyUrnError, EncryptedVectorIndexNotAcknowledgedError, InvalidChunkConfigError } from '../../../shared/lib/entityRef/errors.js';
import { EntityNotFoundError } from '../../../shared/lib/entityRef/entityNotFound.js';
import { AssetUploadError } from '../../../modules/core/controller/operations/beginAssetUpload.js';
import { SetAssetEnabledError } from '../../../modules/platform/controller/operations/setAgentAssetUploadEnabled.js';
import { QueryTooComplexError } from './admissionComplexity.js';
import { TeamReadBusyError } from '../../../modules/proj/lib/agentTasks/teamReadBudget.js';
import { OwnerLimitReachedError } from '../../../modules/auth/lib/ownerLimits/errors.js';
import { NodeContentTooLargeError } from '../../../modules/core/lib/nodeContentLimit.js';
import { TemplateArgsTooDeepError } from '../../../modules/platform/lib/templateArgs.js';
import { AuthStoreBusyError, authStoreBusyMessage, normalizeAuthStoreBusyReason } from '../../../modules/auth/lib/authStoreBusy.js';
import { GitCommandError } from '../../../tools/gh/integrations/github/execGit.js';
import { SessionExpiredError } from '../../../modules/core/lib/nodeCrypto.js';

interface ClientErrorMapping {
  matches: (err: unknown) => boolean;
  /** The extensions to merge onto the formatted error — `code` and any detail. */
  extensionsFor: (err: unknown) => Record<string, unknown>;
  /**
   * Whether the Sentry plugin should SKIP this error.
   *
   * Deliberately NOT implied by being mapped. Mapping answers *"does the caller
   * get a typed code?"*; this answers *"do we want to hear about it?"*, and
   * those are different questions — @Holger's call, 2026-09-06.
   *
   * Every entry states it, so adding a mapping forces the second question to be
   * answered rather than inherited. That is the anti-drift property the shared
   * list is actually for: one list, two declared columns, no second hand-kept
   * `instanceof` chain in the plugin.
   */
  silenceInSentry: boolean;
  /**
   * #4591: when set, the mapping renders the WHOLE public error. The message is this value (never
   * the thrown one) and the extensions are exactly `extensionsFor`'s: nothing Apollo copied off
   * the thrown error is merged under them.
   */
  fixedMessageFor?: (err: unknown) => string;
}

/** Type-safe definition site; the cast is contained here. */
function mapping<E>(
  matches: (err: unknown) => err is E,
  extensionsFor: (err: E) => Record<string, unknown>,
  { silenceInSentry, fixedMessageFor }: { silenceInSentry: boolean; fixedMessageFor?: (err: E) => string },
): ClientErrorMapping {
  return {
    matches,
    extensionsFor: (err) => extensionsFor(err as E),
    silenceInSentry,
    fixedMessageFor: fixedMessageFor && ((err) => fixedMessageFor(err as E)),
  };
}

const CLIENT_ERROR_MAPPINGS: readonly ClientErrorMapping[] = [
  // #5489 review (Ella F1, Bob P2): the net under every node writer the doors' typed check does not reach (and a race past
  // it): the database CHECK chk_nodes_task_role_runnable refusing a row answers its typed refusal with a fixed message,
  // never the raw driver text (which echoes the row). Nothing was written: the statement failed.
  mapping(
    (err): err is unknown => isTaskRoleRunnableViolation(err),
    () => ({ code: TASK_ROLE_NOT_RUNNABLE_CODE }),
    { silenceInSentry: true, fixedMessageFor: () => TASK_ROLE_NOT_RUNNABLE_MESSAGE },
  ),
  // #5009: an owner reached a limit. The caller's to resolve (delete, or ask the owner), so silenced; the extensions are the contract.
  // #5019: `NODE_CONTENT_TOO_LARGE` with `maxBytes` only, never the measured size. A caller's input is not a server fault.
  mapping(
    (err): err is NodeContentTooLargeError => err instanceof NodeContentTooLargeError,
    (err) => ({ ...err.extensions, code: 'NODE_CONTENT_TOO_LARGE' }),
    { silenceInSentry: true },
  ),
  // #5750: `args` nested past 32 levels at a render door. The caller's input, so silenced; the message is fixed.
  mapping(
    (err): err is TemplateArgsTooDeepError => err instanceof TemplateArgsTooDeepError,
    () => ({ code: 'BAD_USER_INPUT' }),
    { silenceInSentry: true },
  ),
  mapping(
    (err): err is OwnerLimitReachedError => err instanceof OwnerLimitReachedError,
    (err) => ({ ...err.extensions }),
    { silenceInSentry: true },
  ),
  // #4455: the bounded team read (roster/composition/utilization) surfacing its budget expiry typed and RETRYABLE.
  // The error is already a GraphQLError carrying its code, but mapping it here guarantees the extensions merge at
  // the Apollo boundary and states the Sentry column. NOT silenced: these are the availability signal — the
  // P2028 incident (#4380) was found by counting them, so the issue stream keeps them.
  mapping(
    (err): err is TeamReadBusyError => err instanceof TeamReadBusyError,
    (err) => ({ ...err.extensions }),
    { silenceInSentry: false },
  ),
  // #4471: a busy store during the API-key credential check, thrown from the auth middleware — so
  // most often from the Apollo context builder (#1303's surface), where Apollo would otherwise wrap
  // it as an untyped INTERNAL_SERVER_ERROR. Availability signal like TEAM_READ_BUSY — NOT silenced:
  // pool exhaustion during auth is countable evidence, the shape the P2028 incident (#4380) was
  // found by counting.
  // #4591 (cor:aut:010:05, cor:api:260:01): the public error is fixed values only. `instanceof` proves the class, not
  // that a subclass or a late mutation kept the message and extensions intact. The 503 does not depend on this render:
  // Apollo consumes the thrown `extensions.http` before `formatError` runs.
  mapping(
    (err): err is AuthStoreBusyError => err instanceof AuthStoreBusyError,
    (err) => ({
      code: 'AUTH_STORE_BUSY',
      retryable: true,
      reason: normalizeAuthStoreBusyReason(err.extensions?.reason),
    }),
    {
      silenceInSentry: false,
      fixedMessageFor: (err) => authStoreBusyMessage(err.extensions?.reason),
    },
  ),
  // #3009: declining the encrypted-vector disclosure is a caller refusal on both consumers of this list.
  mapping(
    (err): err is EncryptedVectorIndexNotAcknowledgedError => err instanceof EncryptedVectorIndexNotAcknowledgedError,
    (err) => ({ code: 'ENCRYPTED_VECTOR_INDEX_NOT_ACKNOWLEDGED', disclosure: err.disclosure, memoryRef: err.memoryRef }),
    { silenceInSentry: true },
  ),
  // hadron-internal#3 L4: an over-limit operation is the caller's, not a fault. The refusal already carries its fixed
  // text and `extensions` (code, limit, max, http status), so nothing is added.
  mapping(
    (err): err is QueryTooComplexError => err instanceof QueryTooComplexError,
    () => ({}),
    { silenceInSentry: true },
  ),
  // #700 (cor:urn:010:02): a federated `<urn>@<instance>` has its own code. Ahead of the two library mappings below,
  // which would otherwise answer it as unqualified or as bad input.
  mapping(isFederationRefusal, () => ({ code: FEDERATION_CODE, reason: FEDERATION_REASON }), { silenceInSentry: true }),
  // Spec 022: surface UrnNotQualifiedError with a stable error code so external
  // callers can branch on it programmatically. #5168: never the value the caller typed (no `offendingValue`, and the
  // message is concealed by `concealRefEcho` in `formatGraphQLError`): a token pasted into a ref came back verbatim.
  mapping(
    (err): err is UrnNotQualifiedError => err instanceof UrnNotQualifiedError,
    (err) => ({
      code: 'URN_NOT_QUALIFIED',
      expectedType: err.expectedType,
    }),
    { silenceInSentry: true },
  ),
  // A malformed-grammar / bad-slug URN is caller error, not a server fault.
  // parseUrn / validateUserSlug (create boundaries, e.g. cloneMemory's
  // targetUrn) throw UrnParseError; without this it would surface as
  // INTERNAL_SERVER_ERROR. #5168: the `reason` is the contract; the offending segment is the caller's own text and is
  // not relayed.
  mapping(
    (err): err is UrnParseError => err instanceof UrnParseError,
    (err) => ({
      code: 'BAD_USER_INPUT',
      reason: err.reason,
    }),
    { silenceInSentry: true },
  ),
  // #697: a legacy URN matching >1 live row through the stored alias map fails
  // LOUDLY with this typed code (never a silent wrong resolve).
  mapping(
    (err): err is AmbiguousLegacyUrnError => err instanceof AmbiguousLegacyUrnError,
    // #5168: the code only; the ref is the caller's own text.
    (err) => ({ code: 'AmbiguousLegacyUrnError' }),
    { silenceInSentry: true },
  ),
  // #3136 review (local seat F1): AmbiguousUserRefError is deliberately NOT
  // mapped. No GraphQL path throws it raw — every resolveUserRefOrEmail caller
  // already answers the same condition typed: resolveRefArg and
  // resolveGranteeId as BAD_USER_INPUT, workersHeldBy as an empty page
  // (resolveUserRef, which effectiveAccess/cloneAgent call, never throws it).
  // A central AMBIGUOUS_USER_REF code would mint a permanent synonym of the
  // existing BAD_USER_INPUT answer (cor:agt:110:01) and — because
  // resolveUserRefOrEmail reads the full user table for cross-org shares — an
  // account-existence oracle no read gate covers (cor:api:140:02/:03). The
  // per-surface disposition lives on the class doc (entityRef/errors.ts).
  // #3136: updateMemory's chunk-dial validation threw this raw, so a mis-set
  // chunkOverlap surfaced as INTERNAL_SERVER_ERROR while calling itself "the
  // friendly typed error at the API boundary". The code is the message's own
  // SCREAMING_SNAKE prefix — nothing ever reached the wire under the doc's old
  // 'InvalidChunkConfigError' spelling, so the convention governs. Sentry: a
  // caller's invalid dials are theirs (the DB CHECK backstop still exists for
  // state that slips past the boundary).
  mapping(
    (err): err is InvalidChunkConfigError => err instanceof InvalidChunkConfigError,
    (err) => ({ code: 'INVALID_CHUNK_CONFIG', reason: err.reason }),
    { silenceInSentry: true },
  ),
  // #3136: encrypt/decrypt on an encrypted memory with no active session key
  // used to be a bare Error('SESSION_EXPIRED: …') that only the surfaces which
  // hand-wrapped it (comments/teamChat/teamRole/channels, and teamAttention
  // before #2027 S11 retired its scan) typed;
  // every other read/write path surfaced INTERNAL_SERVER_ERROR. Throwing the
  // typed class at the source (nodeCrypto) and mapping it once gives every path
  // the code those wrapped sites already deliver — message prefix unchanged, so
  // the internal startsWith('SESSION_EXPIRED') catchers are untouched.
  // Sentry: silenced — the hand-wrapped sites were already skipped by the
  // plugin's non-INTERNAL_SERVER_ERROR branch; this is parity, not a new
  // silence. The condition is caller session state (never unlocked, or the
  // key-cache idle TTL #1114 released it), not a server fault.
  mapping(
    (err): err is SessionExpiredError => err instanceof SessionExpiredError,
    (err) => ({ code: 'SESSION_EXPIRED', memoryId: err.memoryId }),
    { silenceInSentry: true },
  ),
  // #918: every asset refusal in one branch, taking the code off the instance —
  // MALWARE_BLOCKED, SCAN_PENDING, SCAN_BLOCKED, NOT_FOUND, the MIME/size
  // rejections, and anything the class gains later. Mapping the class rather
  // than enumerating its codes is the point: a new refusal reaches the wire
  // typed without anyone remembering to come back here.
  //
  // Sentry: silenced (#1140). Mapping these for the wire and silencing them in
  // the issue stream were proposed together; @Holger split them (2026-09-06)
  // and took the wire half first, because of `ASSET_BYTES_GONE`: a row whose
  // object is missing is genuine server-state inconsistency, and this was its
  // only alarm. That alarm now lives where the inconsistency is DISCOVERED:
  // the bytes-missing sweep (src/jobs/sweepAssetBytes.ts, #1140 slice B) and
  // the restore path raise `asset.bytes_missing` (src/lib/asset/bytesMissingAlarm.ts).
  // A caller meeting the refusal is not a fault to report here.
  mapping(
    (err): err is AssetUploadError => err instanceof AssetUploadError,
    (err) => ({ code: err.code }),
    { silenceInSentry: true },
  ),
  // #2979: setAgentAssetUploadEnabled's refusals (PERMISSION_DENIED, NOT_FOUND) are caller errors with a code on the
  // instance, exactly as AssetUploadError above. The message is the operation's fixed text (no ref, no id), so it is
  // safe to show, and #1946's same-answer property for an unreadable-vs-absent Agent is kept by the resolver's gate.
  // Silenced in Sentry: a refused caller is not a server fault.
  mapping(
    (err): err is SetAssetEnabledError => err instanceof SetAssetEnabledError,
    (err) => ({ code: err.code }),
    { silenceInSentry: true },
  ),
  // #1578/#1789: git failures carry a FIXED message by design (argv and stderr can hold the installation token), so the
  // text is safe and the code is the class's own. Still reported: a failing sync is ours to know about.
  mapping(
    (err): err is GitCommandError => err instanceof GitCommandError,
    (err) => ({ code: err.code }),
    { silenceInSentry: false },
  ),
  // #1174: every "that ref names nothing" error, by BASE CLASS — the code
  // comes off the instance, so a not-found added later is typed on the wire
  // without touching this file (the AssetUploadError lesson above).
  //
  // Before this, the code existed only inside the message
  // (`ORGANIZATION_NOT_FOUND: nosuch.example`) while `extensions.code` said
  // INTERNAL_SERVER_ERROR, so no client could classify a typo without parsing
  // prose — `conventions:the-error-code-is-the-contract-the-prose-is-not`.
  //
  // Sentry: SILENCED, and that is half the fix rather than a tidy-up. The
  // issue's sharpest argument is about ALERTING — INTERNAL_SERVER_ERROR is
  // what an operator builds a page-me rule on, so a user's typo trips the
  // alarm that should mean the server broke. Mapping the code alone would move
  // that noise from the wire to the issue stream instead of removing it. Every
  // one of these is raised by a `resolve<Entity>Ref` on a CALLER-SUPPLIED ref:
  // the miss is a fact about the ref, not about us — the same call already
  // taken for URN_NOT_QUALIFIED above.
  mapping(
    (err): err is EntityNotFoundError => err instanceof EntityNotFoundError,
    // #5168: the code only. The `ref` extension relayed the caller's value verbatim; the instance keeps it for logs.
    (err) => ({ code: err.code }),
    { silenceInSentry: true },
  ),
];

/**
 * Unwrap Apollo's wrapper: a thrown error arrives as a `GraphQLError` with the
 * original on `.originalError`. Errors constructed as GraphQLError directly are
 * their own original.
 */
function unwrap(error: unknown): unknown {
  return (error as { originalError?: unknown })?.originalError ?? error;
}

/**
 * True when the Sentry plugin should skip this error.
 *
 * NOT simply "is it mapped": a mapped error can still be worth reporting, and
 * `AssetUploadError` is (see its entry). Being mapped means the caller gets a
 * typed code; being silenced means we do not want the issue. Each mapping
 * declares the second independently of the first.
 *
 * Callers must pass the UNWRAPPED original (the Sentry plugin already has it);
 * at `didEncounterErrors` time the wrapper still reads INTERNAL_SERVER_ERROR,
 * which is exactly why the type has to be consulted instead of the code.
 */
export function isExpectedClientError(original: unknown): boolean {
  return CLIENT_ERROR_MAPPINGS.some((m) => m.matches(original) && m.silenceInSentry);
}

/**
 * Whether an error is a typed domain refusal, whose code and text a caller may see (#1789, cor:api:260:01).
 *
 * Trusted: a mapped domain class above, or a GraphQLError this server authored with an explicit code of its own. NOT
 * trusted: a plain Error whatever its prose (an `Error('Forbidden')` is not a refusal by sounding like one: type it, see
 * lib/refusals.ts), or anything wearing Apollo's default INTERNAL_SERVER_ERROR. Prisma and other foreign errors never
 * arrive as a GraphQLError of ours, so they fall to the fault side.
 */
export function isTrustedRefusal(error: unknown): boolean {
  const original = unwrap(error);
  if (CLIENT_ERROR_MAPPINGS.some((m) => m.matches(original))) return true;
  if (original instanceof GraphQLErrorClass) {
    const code = original.extensions?.code;
    return typeof code === 'string' && code !== INTERNAL_ERROR_CODE;
  }
  return false;
}

/** #5571: the constant `extensions.inputRefusal` of the concealed variable-coercion answer. */
export const VARIABLE_COERCION_REFUSAL = 'VARIABLE_COERCION';

/** Apollo error boundary: conceal diagnostics and coercion values, retaining public domain codes/fields. */
export function formatGraphQLError(
  formattedError: GraphQLFormattedError,
  error: unknown,
): GraphQLFormattedError {
  // #2087: graphql-js attaches the variable DEFINITION to execution-time coercion
  // failures (including nested/list/custom scalars). Resolver errors have a field
  // path instead; schema validation retains its distinct Apollo code. Never inspect or
  // reconstruct rejected-value prose, and never spread its supplied extensions.
  const executionError = error as GraphQLError | null | undefined;
  if (executionError && executionError.path == null &&
      Array.isArray(executionError.nodes) && executionError.nodes.length === 1 &&
      executionError.nodes[0]?.kind === Kind.VARIABLE_DEFINITION &&
      formattedError.extensions?.code !== 'GRAPHQL_VALIDATION_FAILED') {
    return {
      message: 'Invalid GraphQL variable input.',
      locations: formattedError.locations,
      path: formattedError.path,
      // #5571 (cor:api:260): one CONSTANT key that tells this concealed answer apart from every other BAD_USER_INPUT refusal, so a
      // client branches on a declared field and not on the message. The message and code stay as they are (shipped CLIs match them,
      // hadron-cli#3356); the key's value is the same for every variable, type and value, so it discloses nothing about the input.
      extensions: { code: 'BAD_USER_INPUT', inputRefusal: VARIABLE_COERCION_REFUSAL },
    };
  }
  // #2087: supplied diagnostics are unsafe even when Apollo suppresses its own stacks.
  if (formattedError.extensions && ('stacktrace' in formattedError.extensions || 'exception' in formattedError.extensions)) {
    formattedError = { ...formattedError, extensions: publicErrorExtensions(formattedError.extensions) };
  }
  // #5168: a URN library refusal quotes the caller's value; conceal it before any message is read below.
  concealRefEcho(error);
  const original = unwrap(error);
  for (const m of CLIENT_ERROR_MAPPINGS) {
    if (!m.matches(original)) continue;
    if (m.fixedMessageFor) {
      return {
        message: m.fixedMessageFor(original),
        locations: formattedError.locations,
        path: formattedError.path,
        extensions: m.extensionsFor(original),
      };
    }
    return {
      ...formattedError,
      // The domain message, not Apollo's decoration of it.
      message: (original as Error).message,
      extensions: { ...formattedError.extensions, ...m.extensionsFor(original) },
    };
  }
  // #1789 (cor:api:260:01): anything still carrying Apollo's default wrap code is a fault, not a typed refusal: a
  // refusal either maps above or carries an explicit code of its own (GRAPHQL_VALIDATION_FAILED, UNAUTHENTICATED,
  // FORBIDDEN, ...), and those keep their text. A fault shows the generic code and a request id; the complete exception,
  // including a Prisma message with query arguments (#1688), goes to the log under that id.
  // The wrapper's public code never overrides the classification of what it wraps (LOCAL P2-1): a GraphQLError that
  // wears a code around a foreign driver Error is still a fault. Errors built directly as GraphQLError (Apollo's own
  // validation/parse/bad-request failures) unwrap to themselves and stay trusted through their explicit code.
  // Apollo's own failures (validation, parse, complexity) reach here as a GraphQLError original under a coded wrapper.
  const code = formattedError.extensions?.code;
  const graphqlOriginal = original instanceof GraphQLErrorClass &&
    typeof code === 'string' && code !== INTERNAL_ERROR_CODE;
  if (!graphqlOriginal && !isTrustedRefusal(original)) {
    const requestId = faultRequestId();
    logInternalFault('graphql', Array.isArray(formattedError.path) ? formattedError.path.join('.') : 'request', requestId, original);
    return {
      message: INTERNAL_ERROR_MESSAGE,
      locations: formattedError.locations,
      path: formattedError.path,
      extensions: { code: INTERNAL_ERROR_CODE, requestId },
    };
  }
  return formattedError;
}
