/**
 * #5751 — a JSON-object input that keeps a top-level `__proto__` key, in place of `z.record(z.string(), z.unknown())`.
 *
 * zod 4's record parse skips an own `__proto__` key (`$ZodRecord`), so a caller's `{"__proto__": …}` never reached the
 * #5733 guard (`src/shared/lib/jsonKeyReserved.ts`): the call answered success and the stored value lacked what was sent. This
 * schema accepts the same values as that record (a plain object; anything else is the same `invalid_type` issue, expected
 * `record`) and returns the input object itself, own keys untouched, so the writer behind it refuses the key
 * JSON_KEY_RESERVED after its access check (cor:dmo:050:20, cor:acl:040:07 as precedents).
 *
 * The published JSON Schema is the record's, byte for byte (`type: object`, string property names, values unconstrained),
 * so no tool's advertised input changes (cor:api:020:01; pinned by `src/modules/platform/mcp/server.sharedToolShapes2260.test.ts`).
 * Wrap it with `.optional()`, `.nullable()` or `.nullish()` exactly as the record was, so the null branch is advertised
 * where it was.
 */
import { z } from 'zod';

const RECORD_JSON_SCHEMA = { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} } as const;

export function jsonObjectInput(): z.ZodType<Record<string, unknown>, Record<string, unknown>> {
  // `z.unknown()`, not `z.custom()`: the MCP SDK converts tool inputs with `unrepresentable: 'throw'`, and a custom type
  // cannot be represented, while `unknown` is `{}`, which the meta below completes to the record's schema.
  const base = z.unknown().check((ctx) => {
    if (!z.core.util.isPlainObject(ctx.value)) {
      // The record's own issue, key for key, so a refused non-object reads exactly as before.
      ctx.issues.push({ expected: 'record', code: 'invalid_type', input: ctx.value, inst: base } as never);
    }
  }).meta(RECORD_JSON_SCHEMA as never);
  // The check admits only a plain object, so the parsed value is one.
  return base as unknown as z.ZodType<Record<string, unknown>, Record<string, unknown>>;
}
