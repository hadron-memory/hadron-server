/**
 * #5480 — what the sessionless `/mcp` error logs say about a failure, and what they never do (cor:api:260:01).
 *
 * An unexpected error's detail goes only to the server's log, where the request id finds it. These lines carry a
 * REDACTED fingerprint: the error's class name, the top stack frame inside the server's own source (a path and a line,
 * plus the function name), and the request's id. Never the error message (an SDK error can quote request content), any
 * other stack text, the body, any header, any key, token or id of a caller.
 */
import { relative, sep } from 'node:path';
import { Prisma } from '../generated/prisma/index.js';
import { isAuthStoreBusyError } from '../lib/authStoreBusy.js';
import { currentRequestId } from '../lib/requestContext.js';

const FRAME_LINE = /^\s+at (?:(.+?) \()?(.+?):(\d+):\d+\)?\s*$/;
/** A function name is code, so a plain identifier-like token; anything else is dropped rather than logged. */
const SAFE_FUNCTION_NAME = /^[\w$.<>[\] ]{1,80}$/;

/** The top frame of `error`'s stack that lies inside this checkout and outside `node_modules`, or undefined. */
export function sourceFrame(error: unknown, root: string = process.cwd()): string | undefined {
  const stack = error instanceof Error ? error.stack : undefined;
  if (typeof stack !== 'string') return undefined;
  // The first line(s) hold the message; only lines of the `at` shape are read.
  for (const line of stack.split('\n')) {
    const m = FRAME_LINE.exec(line);
    if (!m) continue;
    const file = m[2].replace(/^file:\/\//, '');
    if (!file.startsWith(root + sep) || file.includes(`${sep}node_modules${sep}`)) continue;
    const where = `${relative(root, file)}:${m[3]}`;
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
    // P1xxx: the database cannot be reached or authenticated; P2024 a pool timeout; P2028 a transaction that did not start in time.
    return /^P1\d{3}$/.test(error.code) || error.code === 'P2024' || error.code === 'P2028' ? 'outage' : 'bug';
  }
  return 'bug';
}

/** The fields of a sessionless error line: `name`, `frame` when one is found, and the request's `requestId`. */
export function sessionlessFaultFields(error: unknown, extra: { kind?: SessionlessFaultKind } = {}): Record<string, string> {
  const fields: Record<string, string> = {};
  const name = (error as Error | undefined)?.name;
  if (typeof name === 'string') fields.name = name;
  if (extra.kind) fields.kind = extra.kind;
  const frame = sourceFrame(error);
  if (frame) fields.frame = frame;
  const requestId = currentRequestId();
  if (requestId) fields.requestId = requestId;
  return fields;
}
