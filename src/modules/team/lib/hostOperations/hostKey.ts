/**
 * #1709 (Task Management T6) — the `host:operate` App-key scope, bound to one
 * host (cor:agt:070:04), and the record of every use of it (cor:agt:070:07).
 *
 * THE HOST'S IDENTITY COMES FROM THE KEY, NEVER FROM THE REQUEST: the host id is
 * the one on the key's live `host:operate` scope row, read from the database at
 * every call (like every scope, src/lib/appKeyScopes/scopes.ts), so a revoked
 * scope or key is refused from its next call. No host surface accepts a host id
 * from its caller.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { diagnosticErrorClass } from '../../../core/lib/diagnosticErrorClass.js';
import { generateId } from '../../../../shared/lib/id.js';
import { EntityNotFoundError } from '../../../../shared/lib/entityRef/entityNotFound.js';

type Db = PrismaClient | Prisma.TransactionClient;

/** An App key operating as one host of its App. */
export type HostKey = { appKeyId: string; appId: string; hostId: string };

/** What a host key did, for the use record (cor:agt:070:07). #2162: `reset` is a context reset's protocol step. #5799: `wake_ack` is `acknowledgeWakes`. #5810: `task_write` is a task write a host key is REFUSED (no key is admitted at those doors), recorded with its refusal code. #5815: `signing` is a call of a signing WRITE door (request or withdraw of a node, grant or selection signature), admitted (no count) or refused (its code). #5817: `app_write` is an App write a host key is REFUSED (`updateApp`, which admits no key), recorded with its refusal code. #5814: `mcp` is an MCP tool call by a host key (one that holds or held `host:operate`; any other key records nothing, a failed write is logged and the answer stands), recorded by outcome: an answered call only when no door of its own committed a row (admitted or refused), a refused call with its code unless a door committed a refusal, so a door's admitted row and the tool's refusal leave two rows; count always null. #6716: every tool call by a host key is now refused before any tool, recorded `mcp` with HOST_KEY_MCP_REFUSED. */
export type HostKeyAction = 'register' | 'collect' | 'report' | 'availability' | 'read' | 'session' | 'issue' | 'deliver' | 'stop' | 'reset' | 'terminal' | 'checkpoint' | 'sweep' | 'wake_ack' | 'task_write' | 'signing' | 'app_write' | 'mcp';

/**
 * The host this key operates as RIGHT NOW: the host id on its live
 * `host:operate` scope, on an unrevoked key of this App, whose App is
 * installed. Null when it holds none. Callers that must not race a revocation
 * run this inside a transaction holding the App's authority anchor shared; the
 * revokers of a scope, of the key and of the App take it exclusively.
 */
export async function keyHostId(db: Db, key: { appKeyId: string; appId: string }): Promise<string | null> {
  const row = await db.appKeyScope.findFirst({
    where: {
      appKeyId: key.appKeyId,
      scope: 'host:operate',
      revokedAt: null,
      appKey: { revokedAt: null, appId: key.appId, app: { deletedAt: null, uninstalledAt: null } },
    },
    select: { hostId: true },
  });
  return row?.hostId ?? null;
}

/**
 * Has this App key EVER been granted `host:operate`, live or revoked? Such a key is a host key for every refusal that
 * must not reopen when the scope is revoked (cor:agt:070:04): the App-wide host-operations listing (#1919) and every
 * session write (#1934). Revoking the scope never restores what it took away; a key that needs ordinary access is
 * replaced with a new key (Holger's ruling via Vera, team chat #11544). Scope rows are revoked, never deleted, so the
 * row's existence is the whole answer.
 */
export async function keyEverHeldHostOperate(db: Db, appKeyId: string): Promise<boolean> {
  const row = await db.appKeyScope.findFirst({ where: { appKeyId, scope: 'host:operate' }, select: { id: true } });
  return row !== null;
}

/** #6716 (cor:agt:070:04, QMV = A): the typed refusal every MCP tool call by a host key gets. A cross-repo contract. */
export const HOST_KEY_MCP_REFUSED = 'HOST_KEY_MCP_REFUSED';
/** Fixed text: it names no tool, host or key, and says what to do instead. */
export const HOST_KEY_MCP_REFUSED_MESSAGE =
  'This App key holds, or once held, the host:operate scope, and a host key gets no MCP tools. No tool was run. Use a separate App key for MCP.';

/**
 * #6716: a host key's answer at `tools/call`. The SDK answers a handler that throws an error with a numeric `code` as that
 * JSON-RPC error, `data` included (as `McpCallDeadlineError`, #6356), so this reaches the caller as `-32000` with
 * `data.code = HOST_KEY_MCP_REFUSED`, whatever the tool name or its arguments.
 */
export class HostKeyMcpRefusedError extends Error {
  readonly code = -32000;
  readonly data = { code: HOST_KEY_MCP_REFUSED };
  constructor() {
    super(HOST_KEY_MCP_REFUSED_MESSAGE);
    this.name = 'HostKeyMcpRefusedError';
  }
}

/** #6716: the answer when the key's scopes cannot be read. The call is refused, never admitted unchecked. */
export class HostKeyMcpCheckFailedError extends Error {
  readonly code = -32603;
  readonly data = { code: 'INTERNAL_SERVER_ERROR' };
  constructor() {
    super('This App key could not be checked, so the call was refused. No tool was run. Retry later.');
    this.name = 'HostKeyMcpCheckFailedError';
  }
}

/**
 * #7003: what a failed host-key check or record may put in the log: an error class from the fixed list of
 * `diagnosticErrorClass`, and the code of a known Prisma request error when it has the `P` and four digits shape. Never the
 * message, `meta`, stack, `name`, any other property or the error itself (a Prisma error can carry query metadata).
 */
function hostKeyErrorDiagnostic(thrown: unknown): string[] {
  const code = thrown instanceof Prisma.PrismaClientKnownRequestError && /^P\d{4}$/.test(thrown.code) ? [thrown.code] : [];
  return [diagnosticErrorClass(thrown), ...code];
}

/**
 * #6716 (cor:agt:070:04, QMV = A; the record is cor:agt:070:07): refuse an MCP tool call by a key that holds or EVER held
 * `host:operate`, before anything else looks at the call. Called once per `tools/call`, in front of every tool (the
 * request handler `server.ts` wraps), so a scope granted while a connection is open refuses its next call, and a revoke
 * never reopens MCP (the key is replaced for ordinary access). Writes the call's one use row itself (action `mcp`, the
 * code, no count), because the call never reaches `recordedMcpToolCall`. A key that never held the scope passes, and
 * nothing is written. A failed lookup refuses the call ({@link HostKeyMcpCheckFailedError}).
 */
export async function refuseHostKeyOnMcp(db: PrismaClient, key: { appKeyId: string; appId: string }): Promise<void> {
  let host: boolean;
  try {
    host = await keyEverHeldHostOperate(db, key.appKeyId);
  } catch (err) {
    console.error('[host-key] the MCP host-key check failed; the call is refused:', ...hostKeyErrorDiagnostic(err));
    await recordHostKeyUseApart(db, key, 'mcp', { refusedCode: 'INTERNAL_SERVER_ERROR' });
    throw new HostKeyMcpCheckFailedError();
  }
  if (!host) return;
  await recordHostKeyUseApart(db, key, 'mcp', { refusedCode: HOST_KEY_MCP_REFUSED });
  throw new HostKeyMcpRefusedError();
}

/**
 * #5814: what the recorders wrote during ONE MCP tool call. `recordedMcpToolCall` opens it; the recorders below mark it, so
 * a tool that delegates to a door that already records (a #5810 wrapper, a `recordingRefusal` door, a wake ack) is not
 * recorded a second time at the dispatch boundary. `separate` rows are writes of their own (they survive a rollback; marked
 * only once written, or when the key is no host key and nothing will ever be written); `inCallTx` rows are written in the
 * call's own transaction and count only if they COMMITTED, which the boundary checks by id. `refusal` in each says the row
 * carries a refusal code.
 */
type McpCallCover = { separate: { admitted: boolean; refusal: boolean }; inCallTx: Array<{ id: string; refusal: boolean }> };
const mcpCallCover = new AsyncLocalStorage<McpCallCover>();

/** Record one use of a host key, in the caller's transaction, so it commits exactly when the use does. */
export async function recordHostKeyUse(
  tx: Prisma.TransactionClient,
  key: HostKey,
  action: HostKeyAction,
  detail: { operationId?: string; count?: number; refusedCode?: string } = {},
): Promise<void> {
  const id = generateId();
  mcpCallCover.getStore()?.inCallTx.push({ id, refusal: detail.refusedCode != null });
  await tx.hostKeyUse.create({
    data: {
      id,
      appKeyId: key.appKeyId,
      appId: key.appId,
      hostId: key.hostId,
      action,
      operationId: detail.operationId ?? null,
      count: detail.count ?? null,
      refusedCode: detail.refusedCode ?? null,
    },
  });
}

/**
 * #1881 (cor:agt:070:07, Holger #10849) — the host a key is recorded under when its use is not a live host's write: its
 * live `host:operate` scope's host, else the host of its latest grant (revoked). Null for a key never granted the
 * scope, which is not a host key and has no host to record a use under.
 */
export async function hostOfKeyForRecord(db: Db, key: { appKeyId: string; appId: string }): Promise<string | null> {
  const live = await keyHostId(db, key);
  if (live) return live;
  const latest = await db.appKeyScope.findFirst({
    where: { appKeyId: key.appKeyId, scope: 'host:operate' },
    orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
    select: { hostId: true },
  });
  return latest?.hostId ?? null;
}

/**
 * #5799: the in-transaction record of a call that may come from ANY App key (a wake door is open to a plain `attention:deliver`
 * key too). Records the use under the key's host (cor:agt:070:07: its live scope's host, else its latest grant's) and writes
 * nothing for a key that never held `host:operate`, which is not a host key. Commits exactly when the call's own answer does.
 */
export async function recordHostKeyUseIfHostKey(
  tx: Prisma.TransactionClient,
  key: { appKeyId: string; appId: string },
  action: HostKeyAction,
  detail: { count?: number } = {},
): Promise<void> {
  const hostId = await hostOfKeyForRecord(tx, key);
  if (hostId) await recordHostKeyUse(tx, { ...key, hostId }, action, detail);
}

/**
 * Record a host key's use in ITS OWN write, apart from any transaction of the call: a read, or a refused call, whose
 * rollback must not erase the record (Holger #10849). Never throws: a failed record is logged, and the call's own
 * answer (or refusal) stands.
 */
export async function recordHostKeyUseApart(
  db: PrismaClient,
  key: { appKeyId: string; appId: string },
  action: HostKeyAction,
  detail: { operationId?: string | null; count?: number | null; refusedCode?: string | null } = {},
): Promise<void> {
  const mark = () => {
    const cover = mcpCallCover.getStore();
    if (!cover) return;
    if (detail.refusedCode != null) cover.separate.refusal = true; else cover.separate.admitted = true;
  };
  try {
    const hostId = await hostOfKeyForRecord(db, key);
    if (!hostId) return mark(); // no host key: nothing is ever written for this call
    await db.hostKeyUse.create({
      data: {
        id: generateId(),
        appKeyId: key.appKeyId,
        appId: key.appId,
        hostId,
        action,
        operationId: detail.operationId ?? null,
        count: detail.count ?? null,
        refusedCode: detail.refusedCode ?? null,
      },
    });
    mark();
  } catch (err) {
    console.error('[host-key] recording a use failed:', action, ...hostKeyErrorDiagnostic(err));
  }
}

/** The call being recorded by its own door, or by an enclosing {@link recordedKeyCall}: a nested wrapper must not record it a second time. */
const suppressNestedUseRecording = new AsyncLocalStorage<true>();

/** Run `fn` as a call whose host-key use its caller records itself (the `recordingRefusal` doors, #1881), so the shared read wrappers write no second row. */
export function runAsSelfRecordedKeyCall<T>(fn: () => Promise<T>): Promise<T> {
  return suppressNestedUseRecording.run(true, fn);
}

/**
 * A refusal's code, when it carries one the use record can hold: the code the client sees. #5817: an
 * {@link EntityNotFoundError} (`AppNotFoundError`, ...) is not a GraphQLError; `formatError` maps its class to its own
 * `code` on the wire, so the record reads the same `code` (it would otherwise record INTERNAL_SERVER_ERROR for a
 * not-found the client receives as, e.g., APP_NOT_FOUND).
 */
function refusalCodeOf(e: unknown): string | null {
  const code = e instanceof EntityNotFoundError ? e.code : (e as { extensions?: { code?: unknown } } | null)?.extensions?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : null;
}

/**
 * #5810 (cor:agt:070:07, "every call counts as a use: reads included, and calls the platform refuses") and #5988: how
 * many rows an answer that is a LIST or ONE OBJECT carries, for the use record (the `HostKeyUse.count` SDL description):
 * an absent answer is 0, a list its length, anything else one object. It never looks inside an object: a door whose
 * answer is a page or holds several lists passes its own counter (`recordedKeyCall`'s `countOf`, `withReadableApp`'s
 * `opts.countOf`, `withReadableTask`'s `countOf`), because only the door knows which of its fields are the rows. Before
 * #5988 this guessed from a fixed list of array names, so a page under any other name counted as 1.
 */
export { countListOrOne } from '../../../core/lib/keyCallUse.js';

/**
 * #5810: record ONE use of an App key for the call `fn` makes, apart from the call's own transaction, from the OUTER
 * client (never a transaction client, so a rollback of the call cannot erase it): an admitted call records
 * `action` with its count, a refusal records its code as `refusedCode` (an unexpected failure with no code of its own records `INTERNAL_SERVER_ERROR`), and an answer the call gives as
 * "absent" (null) is a use of count 0. A key that never held `host:operate` records nothing (it is not a host key,
 * `recordHostKeyUseApart`). A failed record is logged and the call's answer stands. Inside a call that is already
 * being recorded (an outer wrapper, or a `recordingRefusal` door that records for itself) it records nothing, so one
 * call is one row. `countOf` is the door's own counter of the rows its answer carried (#5988: required, never inferred;
 * {@link countListOrOne} for a list or a single object); null records refusals only (a door that admits no key: an
 * admitting door must record its admitted call too). Two different nulls (#6147): a `countOf` FUNCTION that answers null
 * records an ADMITTED call with no count (#5815: the `signing` write doors; a signing FIELD read's operation row is also
 * written with a null count, by `settleSigningFieldUse`, through the same slot); a `countOf` that IS null records
 * refusals only and writes nothing for an admitted call.
 */
export async function recordedKeyCall<T>(
  db: PrismaClient,
  key: { appKeyId: string; appId: string },
  action: HostKeyAction,
  fn: () => Promise<T>,
  countOf: ((answer: T) => number | null) | null,
): Promise<T> {
  if (suppressNestedUseRecording.getStore()) return fn();
  let answer: T;
  try {
    answer = await suppressNestedUseRecording.run(true, fn);
  } catch (e) {
    // An unexpected failure (a database error, a plain Error) is a call the key made too: one row, the fixed code
    // INTERNAL_SERVER_ERROR, the original error rethrown unchanged.
    await recordHostKeyUseApart(db, key, action, { refusedCode: refusalCodeOf(e) ?? 'INTERNAL_SERVER_ERROR' });
    throw e;
  }
  if (countOf) await recordHostKeyUseApart(db, key, action, { count: countOf(answer) });
  return answer;
}

/** The refusal code of an MCP tool result: the structured error code the fault and rate-limit results carry, else its leading `[code]` (`[bad_user_input] ...`) upper-cased, else the fixed `TOOL_REFUSED`. */
export function mcpRefusalCodeOf(result: unknown): string {
  const r = result as { structuredContent?: { error?: { code?: unknown } }; content?: Array<{ text?: unknown }> } | null;
  const structured = r?.structuredContent?.error?.code;
  if (typeof structured === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(structured)) return structured;
  const text = r?.content?.[0]?.text;
  const m = typeof text === 'string' ? /^\[([A-Za-z][A-Za-z0-9_]{0,63})\]/.exec(text) : null;
  return m ? m[1]!.toUpperCase() : 'TOOL_REFUSED';
}

/**
 * #5814 (cor:agt:070:07: "every call counts as a use ... calls the platform refuses"): record ONE use of an App key for the
 * MCP tool call `fn` makes, at the one dispatch boundary every tool registers through. From the OUTER client, after the call
 * returned, never inside the call's transaction. A tool that answers `isError`, or throws, records its refusal code; an
 * answered call records no code. Count is null (a tool's answer has no uniform row count).
 *
 * One call, one row, judged on what actually committed: a row a door wrote in a write of its own, or in the call's
 * transaction and COMMITTED (checked by id: a rolled-back row is not there), stands for an admitted call. A REFUSED call
 * needs a refusal row: when the only rows are admitted ones (a door recorded its read, then the tool refused) the refusal is
 * recorded here too, because cor:agt:070:07 records a refusal in a write of its own. A key that never held `host:operate`
 * records nothing. A failed record is logged and the call's answer stands.
 */
export async function recordedMcpToolCall<T>(
  db: PrismaClient,
  key: { appKeyId: string; appId: string },
  fn: () => Promise<T>,
): Promise<T> {
  const cover: McpCallCover = { separate: { admitted: false, refusal: false }, inCallTx: [] };
  let result: T;
  const settle = async (refusedCode: string | null): Promise<void> => {
    const ids = cover.inCallTx.map((r) => r.id);
    const committed = ids.length === 0 ? new Set<string>() : new Set((await db.hostKeyUse.findMany({ where: { id: { in: ids } }, select: { id: true } }).catch(() => [])).map((r) => r.id));
    const rows = cover.inCallTx.filter((r) => committed.has(r.id));
    const hasRefusal = cover.separate.refusal || rows.some((r) => r.refusal);
    const hasAdmitted = cover.separate.admitted || rows.some((r) => !r.refusal);
    if (refusedCode !== null ? hasRefusal : hasAdmitted || hasRefusal) return;
    await recordHostKeyUseApart(db, key, 'mcp', refusedCode !== null ? { refusedCode } : {});
  };
  try {
    result = await mcpCallCover.run(cover, fn);
  } catch (e) {
    await settle(refusalCodeOf(e) ?? 'INTERNAL_SERVER_ERROR');
    throw e;
  }
  const refused = (result as { isError?: unknown } | null)?.isError === true;
  await settle(refused ? mcpRefusalCodeOf(result) : null);
  return result;
}
