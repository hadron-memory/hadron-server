/**
 * #5733 — refuse a JSON key named `__proto__` on a writer that stores caller JSON as given.
 *
 * Prisma's Json writer drops an OWN `__proto__` key (the shape JSON.parse and graphql-js's inline-literal parser both
 * produce), so the row would silently hold something other than what was sent
 * (hrn:node:hadronmemory.com:hadron-server:findings:prisma-json-drops-own-proto-key). The writer cannot store the key, so
 * the write is refused instead, as `setAppProperties` refuses it (`src/lib/appProperties.ts`, PROPERTIES_KEY_RESERVED,
 * which stays the code for App properties, cor:dmo:050:20).
 *
 * The refusal: code JSON_KEY_RESERVED, `extensions.path` the JSON path starting at the argument (`schema.objectTypes.x`,
 * `data.list[1].__proto__`), a message that names the path and never a value. Call it AFTER the caller's access check, so
 * a caller who may not write keeps today's answer whatever the JSON holds, and before anything is written.
 */
import { GraphQLError } from 'graphql';

export const RESERVED_JSON_KEY = '__proto__';

/**
 * The path of the first object key named `__proto__`, at any depth, relative to `value`; null when there is none.
 * Own keys only, found without recursion (a deep value cannot overflow the stack). Array indices are `[i]`, object keys
 * `.k`; the root is ''. Each object's own keys are checked before its children are visited, then the children depth
 * first in insertion order, so the answer is deterministic for a given input.
 */
export function reservedJsonKeyPath(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  const stack: Array<[object, string]> = [[value, '']];
  while (stack.length > 0) {
    const [node, path] = stack.pop() as [object, string];
    const isArray = Array.isArray(node);
    const children: Array<[object, string]> = [];
    for (const k of Object.keys(node)) {
      const at = isArray ? `${path}[${k}]` : path === '' ? k : `${path}.${k}`;
      if (!isArray && k === RESERVED_JSON_KEY) return at;
      const child = (node as Record<string, unknown>)[k];
      if (child !== null && typeof child === 'object') children.push([child, at]);
    }
    // Reverse so the stack pops the first child first (document order).
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return null;
}

/** The JSON_KEY_RESERVED refusal for `path` (already prefixed with the argument name). */
export function jsonKeyReservedError(path: string): GraphQLError {
  return new GraphQLError(`${path}: the key ${RESERVED_JSON_KEY} cannot be stored. Nothing was changed.`, {
    extensions: { code: 'JSON_KEY_RESERVED', path },
  });
}

/**
 * Throws JSON_KEY_RESERVED when any of `args` holds a `__proto__` key at any depth. `args` maps the argument's path as
 * the caller wrote it (`schema`, `data`, `input.properties`, `nodes[2].data`) to its value; an undefined or null value is
 * skipped. The arguments are judged in the order given, so the first offending one is named.
 */
export function assertNoReservedJsonKey(args: Record<string, unknown>): void {
  for (const [arg, value] of Object.entries(args)) {
    const at = reservedJsonKeyPath(value);
    if (at !== null) throw jsonKeyReservedError(at.startsWith('[') ? `${arg}${at}` : `${arg}.${at}`);
  }
}
