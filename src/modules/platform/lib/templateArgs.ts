/**
 * #5750 (F3; hrn:node:hadronmemory.com:specs:cor:api:060:05): how deep a caller's `args` may nest. A top-level
 * argument's value is level 1, and each object or array inside it adds one. A fixed constant, not configuration.
 */
export const TEMPLATE_ARGS_MAX_DEPTH = 32;

/**
 * `args` nested deeper than `TEMPLATE_ARGS_MAX_DEPTH`. A caller's input, not a fault: GraphQL `BAD_USER_INPUT`
 * (`formatError.ts`), MCP `[bad_user_input]` (`toolError.ts`). The message is fixed and echoes nothing of the payload.
 */
export class TemplateArgsTooDeepError extends Error {
  constructor() {
    super(`args nest deeper than ${TEMPLATE_ARGS_MAX_DEPTH} levels`);
    this.name = 'TemplateArgsTooDeepError';
  }
}

/**
 * Refuse `args` nested past `TEMPLATE_ARGS_MAX_DEPTH` (#5750). Without it `templateValue`'s recursion threw `RangeError`
 * at a few thousand levels, a body of about 10 KB. The walk is iterative and stops at the first value past the bound,
 * so it never recurses itself and never reads more than the bound admits. Anything that is not an object is no
 * arguments at all (as `templateArgs` reads it: a null, a primitive or a root array) and passes.
 *
 * Called by the one assembly (`assembleRunNodePrompt`) and, for `runTask(appRef:)`, before the run is minted. Each
 * caller runs it after its access check, so an unreadable node keeps its not-found.
 */
export function assertTemplateArgsDepth(args: unknown): void {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return;
  const pending: Array<[unknown, number]> = Object.values(args).map((value) => [value, 1]);
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [value, level] = next;
    if (level > TEMPLATE_ARGS_MAX_DEPTH) throw new TemplateArgsTooDeepError();
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) pending.push([child, level + 1]);
    }
  }
}

/**
 * A caller's `args` as a prompt template sees them (#5700; hrn:node:hadronmemory.com:specs:cor:api:060:05, one assembly
 * for every render surface; hrn:node:hadronmemory.com:specs:cor:agt:010:04 rule 3, the templating a script node's
 * arguments follow).
 *
 *   - `{{a.b}}` resolves a nested value, at any depth; `{{list.0}}` an array element.
 *   - A whole object or array renders as compact JSON (`{{a}}` HTML-escaped, `{{{a}}}` raw, as for any value).
 *   - A string, number or boolean renders as its text, and a section tests that text: `false` and `0` are not empty.
 *   - A null or absent value renders empty. A prompt never refuses; a script node's argument does (`scriptArgs.ts`).
 *   - A section (`{{#a}}`) over an object or an array renders once and does not iterate; the names inside it resolve
 *     against that value first. `[]` and `{}` are values too, so their section renders.
 */
export function templateArgs(args: unknown): Record<string, unknown> | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  // `__proto__` is dropped: assigned onto the render view it would replace the view's prototype.
  return Object.fromEntries(
    Object.entries(args)
      .filter(([key]) => key !== '__proto__')
      .map(([key, value]) => [key, templateValue(value)]),
  );
}

/**
 * An object or array becomes a prototype-less map of its own keys, so a dotted name finds only the caller's data (never
 * `constructor` or `length`), and its text form is its JSON. The hook is a symbol, which no argument key can name.
 */
function templateValue(value: unknown): unknown {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return String(value);
  const view = Object.create(null) as Record<string, unknown>;
  for (const [key, child] of Object.entries(value)) {
    Object.defineProperty(view, key, { value: templateValue(child), enumerable: true });
  }
  Object.defineProperty(view, Symbol.toPrimitive, { value: () => JSON.stringify(value) });
  return view;
}

/**
 * #5749 (ruling QAP A): how much of the JSON form of an object or array argument the `action-run` event keeps: a prefix of
 * this many UTF-16 code units, after which {@link USAGE_ACTION_ARG_CUT_MARKER} is appended (so a cut value is a little
 * longer than this). A cut never splits a surrogate pair, so it may keep one unit fewer.
 */
export const USAGE_ACTION_ARG_JSON_MAX = 1000;
/** Appended to a JSON form that was cut at {@link USAGE_ACTION_ARG_JSON_MAX}, so a reader can see it is not whole. */
export const USAGE_ACTION_ARG_CUT_MARKER = '…[cut]';

/**
 * The `args` an `action-run` usage event stores: one string per argument (#5700 A7: the column stays a string map).
 * #5749 (cor:dmo:080:02, Holger's ruling QAP A): an object or array is stored as compact JSON, cut at
 * USAGE_ACTION_ARG_JSON_MAX characters with a visible marker. Any other value records as its text, and a plain string
 * is not bounded here (the ruling bounds the JSON form; the string cut, QBN, is a separate question).
 * A caller's own key may be named `toString`, which leaves a value with no text form of its own; that is recorded as
 * its JSON like any other object, never a reason to fail the render.
 */
export function usageActionArgs(args: Record<string, unknown> | undefined): Record<string, string> | undefined {
  return args && Object.fromEntries(Object.entries(args).map(([key, value]) => [key, usageText(value)]));
}

function usageText(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    const json = jsonText(value);
    if (json.length <= USAGE_ACTION_ARG_JSON_MAX) return json;
    // A lone surrogate is not valid in the jsonb column (Postgres refuses it) and the recorder swallows that failure, so
    // the whole event would be lost: do not cut between the two halves of a pair.
    let end = USAGE_ACTION_ARG_JSON_MAX;
    const last = json.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    return json.slice(0, end) + USAGE_ACTION_ARG_CUT_MARKER;
  }
  return String(value ?? '');
}

/**
 * JSON of an object or array argument. The caller's `args` is parsed JSON, so it has no cycle and no BigInt; a value that
 * still has no JSON form (a throwing `toJSON`, or `undefined`) records the placeholder `[object Object]`, never a failure.
 */
function jsonText(value: object): string {
  try {
    return JSON.stringify(value) ?? '[object Object]';
  } catch {
    return '[object Object]';
  }
}
