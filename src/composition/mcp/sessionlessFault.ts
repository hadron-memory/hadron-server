/**
 * #5480 — what the sessionless `/mcp` error logs say about a failure, and what they never do (cor:api:260:01).
 *
 * An unexpected error's detail goes only to the server's log, where the request id finds it. These lines carry a
 * REDACTED fingerprint: the error's class name, the top stack frame inside the server's own source (a path and a line,
 * plus the function name), and the request's id. Never the error message (an SDK error can quote request content), any
 * other stack text, the body, any header, any key, token or id of a caller.
 */
import { relative, sep } from 'node:path';
import { Prisma } from '../../generated/prisma/index.js';
import { authStoreBusyReason, isAuthStoreBusyError } from '../../modules/auth/lib/authStoreBusy.js';
import { currentRequestId } from '../../shared/lib/requestContext.js';

const FRAME_LINE = /^\s+at (?:(.+?) \()?(.+?):(\d+):\d+\)?\s*$/;
/** A function name is code, so a plain identifier-like token; anything else is dropped rather than logged. */
const SAFE_FUNCTION_NAME = /^[\w$.<>[\] ]{1,80}$/;

/** A path or class label made only of these characters is code, not text a request could have supplied. */
const SAFE_PATH = /^[\w@./+-]+$/;
const SAFE_LABEL = /^[A-Za-z_$][\w$]{0,60}$/;

/**
 * The top frame of `error`'s stack that lies inside this checkout and outside `node_modules`, or undefined.
 *
 * The stack's header (its name and message) is skipped as ONE exact prefix: the stack must start with
 * `<name>: <message>` for the error's current name, its class name or the default `Error`, and only the lines after
 * that header are read. A message or name can span lines and carry a line shaped like a frame, and a stack formatted
 * before the message or name was changed no longer starts with the current header; in every such case provenance
 * cannot be established and no frame is logged (nothing searches the text for the message).
 */
export function sourceFrame(error: unknown, root: string = process.cwd()): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  const message = typeof error.message === 'string' ? error.message : '';
  const names = new Set<string>(['Error']);
  if (typeof error.name === 'string') names.add(error.name);
  if (typeof error.constructor?.name === 'string') names.add(error.constructor.name);
  const stack = error.stack;
  let body: string | undefined;
  for (const name of names) {
    const header = message ? `${name}: ${message}` : name;
    if (stack.startsWith(header) && (stack.length === header.length || stack[header.length] === '\n')) { body = stack.slice(header.length); break; }
  }
  if (body === undefined) return undefined;
  for (const line of body.split('\n')) {
    const m = FRAME_LINE.exec(line);
    if (!m) continue;
    const file = m[2].replace(/^file:\/\//, '');
    if (!file.startsWith(root + sep) || file.includes(`${sep}node_modules${sep}`)) continue;
    const rel = relative(root, file);
    if (!SAFE_PATH.test(rel)) continue;
    const where = `${rel}:${m[3]}`;
    return m[1] && SAFE_FUNCTION_NAME.test(m[1]) ? `${where} ${m[1]}` : where;
  }
  return undefined;
}

/** `outage` for a database connection or availability fault, `bug` for anything else. */
export type SessionlessFaultKind = 'outage' | 'bug';

export function sessionlessFaultKind(error: unknown): SessionlessFaultKind {
  if (isAuthStoreBusyError(error)) return 'outage';
  if (error instanceof Prisma.PrismaClientInitializationError) return 'outage';
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    // P1xxx: the database cannot be reached or authenticated; P2024 a pool timeout; P2028 only when it is the
    // "unable to start a transaction" arm, the one the credential lookup already names (authStoreBusyReason).
    if (/^P1\d{3}$/.test(error.code) || error.code === 'P2024') return 'outage';
    return error.code === 'P2028' && authStoreBusyReason(error) !== null ? 'outage' : 'bug';
  }
  return 'bug';
}

/** The fields of a sessionless error line: `name`, `frame` when one is found, and the request's `requestId`. */
export function sessionlessFaultFields(error: unknown, extra: { kind?: SessionlessFaultKind } = {}): Record<string, string> {
  const fields: Record<string, string> = {};
  // The class's own name, code-defined: `error.name` is a mutable string a message could have been copied into.
  const label = error instanceof Error ? error.constructor?.name : undefined;
  if (typeof label === 'string' && SAFE_LABEL.test(label)) fields.name = label;
  if (extra.kind) fields.kind = extra.kind;
  const frame = sourceFrame(error);
  if (frame) fields.frame = frame;
  const requestId = currentRequestId();
  if (requestId) fields.requestId = requestId;
  return fields;
}
