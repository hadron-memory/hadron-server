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
 * The `args` an `action-run` usage event stores: one string per argument (#5700 A7: the column stays a string map).
 * A caller's own key may be named `toString`, which leaves a value with no text form of its own; that is recorded as
 * any other object is, never a reason to fail the render.
 */
export function usageActionArgs(args: Record<string, unknown> | undefined): Record<string, string> | undefined {
  return args && Object.fromEntries(Object.entries(args).map(([key, value]) => [key, usageText(value)]));
}

function usageText(value: unknown): string {
  try {
    return String(value ?? '');
  } catch {
    return '[object Object]';
  }
}
