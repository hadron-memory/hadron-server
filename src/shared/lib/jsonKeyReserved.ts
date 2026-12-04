/**
 * #5733 — refuse a JSON key named `__proto__` on a writer that stores caller JSON as given.
 *
 * Prisma's Json writer drops an OWN `__proto__` key (the shape JSON.parse and graphql-js's inline-literal parser both
 * produce), so the row would silently hold something other than what was sent
 * (hrn:node:hadronmemory.com:hadron-server:findings:prisma-json-drops-own-proto-key). The writer cannot store the key, so
 * the write is refused instead, as `setAppProperties` refuses it (`src/modules/platform/lib/appProperties.ts`, PROPERTIES_KEY_RESERVED,
 * which stays the code for App properties, cor:dmo:050:20).
 *
 * The refusal: code JSON_KEY_RESERVED, `extensions.path` the JSON path starting at the argument (`schema.objectTypes.x`,
 * `data.list[1].__proto__`), a message that names the path and never a value. Call it AFTER the caller's access check, so
 * a caller who may not write keeps today's answer whatever the JSON holds, and before anything is written.
 */
import { GraphQLError } from 'graphql';

export const RESERVED_JSON_KEY = '__proto__';

/** A key printed as `.k` when it is a plain identifier, else as `["k"]` (JSON-quoted), so no key can read as a path. */
const PLAIN_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

type Step = { parent: Step | null; key: string; index: boolean };

function formatPath(step: Step): string {
  const parts: string[] = [];
  for (let s: Step | null = step; s !== null; s = s.parent) {
    parts.push(s.index ? `[${s.key}]` : PLAIN_KEY.test(s.key) ? `.${s.key}` : `[${JSON.stringify(s.key)}]`);
  }
  const path = parts.reverse().join('');
  return path.startsWith('.') ? path.slice(1) : path;
}

/**
 * The path of the first object key named `__proto__`, at any depth, relative to `value`; null when there is none.
 * Own keys only, found without recursion (a deep value cannot overflow the stack). Array indices are `[i]`; an object key
 * is `.k` when it is a plain identifier and `["k"]` (JSON-quoted) otherwise, so an empty, dotted or bracketed key cannot
 * be mistaken for a different path (#5733 PR 2, BLIND F3). Each object's own keys are checked before its children are
 * visited, then the children depth first in insertion order, so the answer is deterministic for a given input. The path
 * is built only for the hit.
 *
 * Request JSON is a tree, but the walk does not rely on it: an object already visited (a shared reference, or a cycle in
 * an internal object graph) is not walked again, so the walk ends and stays linear (#5733 PR 2, BLIND F2).
 */
export function reservedJsonKeyPath(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  const seen = new WeakSet<object>([value]);
  const stack: Array<[object, Step | null]> = [[value, null]];
  while (stack.length > 0) {
    const [node, at] = stack.pop() as [object, Step | null];
    const isArray = Array.isArray(node);
    const children: Array<[object, Step]> = [];
    for (const k of Object.keys(node)) {
      if (!isArray && k === RESERVED_JSON_KEY) return formatPath({ parent: at, key: k, index: false });
      const child = (node as Record<string, unknown>)[k];
      if (child !== null && typeof child === 'object' && !seen.has(child)) {
        seen.add(child);
        children.push([child, { parent: at, key: k, index: isArray }]);
      }
    }
    // Reverse so the stack pops the first child first (document order).
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return null;
}

/** #5861 — the most UTF-16 code units of a path the refusal reflects (message and `extensions.path` alike), marker included. */
export const MAX_REFLECTED_PATH = 256;
/** What stands for the cut middle of a bounded path. */
export const REFLECTED_PATH_MARKER = '…';

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * #5861 — `path` bounded to {@link MAX_REFLECTED_PATH} UTF-16 code units, the whole path counted, the marker included.
 * A path at or under the bound is returned as it is. Otherwise the start (the argument name and as much of the route as
 * fits) and the last `tailUnits` units (the offending key, which the refusal exists to name) are kept, the middle is
 * replaced by the marker, and the tail is never cut short unless it alone exceeds the bound, in which case its END is
 * kept. A cut never splits a surrogate pair: a half left at either edge is dropped, so the result may be a unit or
 * two shorter than the bound, never longer.
 */
export function boundReflectedPath(path: string, tailUnits: number): string {
  if (path.length <= MAX_REFLECTED_PATH) return path;
  const room = MAX_REFLECTED_PATH - REFLECTED_PATH_MARKER.length;
  const tailLen = Math.min(Math.max(tailUnits, 0), room);
  let head = path.slice(0, room - tailLen);
  let tail = path.slice(path.length - tailLen);
  if (head.length > 0 && isHighSurrogate(head.charCodeAt(head.length - 1))) head = head.slice(0, -1);
  if (tail.length > 0 && isLowSurrogate(tail.charCodeAt(0))) tail = tail.slice(1);
  return `${head}${REFLECTED_PATH_MARKER}${tail}`;
}

/** The JSON_KEY_RESERVED refusal for `path` (already prefixed with the argument name). */
export function jsonKeyReservedError(path: string): GraphQLError {
  return new GraphQLError(jsonKeyReservedMessage(path), {
    extensions: { code: 'JSON_KEY_RESERVED', path },
  });
}

/**
 * The full refusal path of the first `__proto__` key in `args`, or null. `args` maps a name to its value: the GraphQL
 * argument (`schema`, `data`, `widgets[2].config`, `toolResponse.data`), or, for an input object, the input field the
 * caller set (`properties` for `input.properties`, `eventData` for `input.eventData`). One exception, kept from PR 1: the
 * object doors (`createObject`/`updateObject`) store their `fields` argument as node `properties` and are named so. An
 * undefined or null value is skipped; the entries are judged in the order given, so the first offending one is named.
 */
export function reservedJsonKeyArgPath(args: Record<string, unknown>): string | null {
  for (const [arg, value] of Object.entries(args)) {
    const at = reservedJsonKeyPath(value);
    // #5861: the one producer of the reflected path, so the GraphQL error, the MCP text and both REST bodies carry the same
    // bounded text. The offending key is always the last segment, `.__proto__`.
    if (at !== null) return boundReflectedPath(at.startsWith('[') ? `${arg}${at}` : `${arg}.${at}`, RESERVED_JSON_KEY.length + 1);
  }
  return null;
}

/** Throws JSON_KEY_RESERVED when any of `args` holds a `__proto__` key at any depth ({@link reservedJsonKeyArgPath}). */
export function assertNoReservedJsonKey(args: Record<string, unknown>): void {
  const path = reservedJsonKeyArgPath(args);
  if (path !== null) throw jsonKeyReservedError(path);
}

/** The refusal text, shared by the GraphQL error and the MCP and REST answers so the three cannot drift. */
export function jsonKeyReservedMessage(path: string): string {
  return `${path}: the key ${RESERVED_JSON_KEY} cannot be stored. Nothing was changed.`;
}
