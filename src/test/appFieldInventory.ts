/**
 * The App field walk of #5636 / #5744, shared by the member-projection pins (#5636 for a user-owned App, #5761 for an
 * organization's App): every field of `type App` is probed, and a field counts as withheld only as a successful null or the
 * authorization refusal at its own response path.
 */
export type ProbeResult = { data?: any; errors?: readonly { path?: readonly (string | number)[]; extensions?: Record<string, unknown> }[] };

/**
 * The member-visible verdict of ONE probed App field: 'withheld' (a successful null, or the FORBIDDEN refusal at its own path),
 * 'leak', or 'unproven' (nothing was actually answered: no `app` object or no such key, so a null proves nothing, #5744 blind F1).
 */
export function classifyAppFieldProbe(field: string, r: ProbeResult): 'withheld' | 'leak' | 'unproven' {
  const errors = r.errors ?? [];
  const app = r.data?.app;
  const answered = app !== null && typeof app === 'object' && Object.prototype.hasOwnProperty.call(app, field);
  if (answered && app[field] !== null) return 'leak';
  const refusedHere = errors.length > 0 && errors.every((e) => e.path?.length === 2 && e.path[0] === 'app' && e.path[1] === field && e.extensions?.code === 'FORBIDDEN');
  if (errors.length === 0) return answered ? 'withheld' : 'unproven'; // a null parent with no error reads nothing
  if (refusedHere) return 'withheld'; // a refused non-null field nulls its parent: no value is visible either way
  return 'leak'; // an error at another path, or another code, withholds nothing
}

/** Per-field required arguments for a field of `type App` (e.g. `'(code: "x")'`); a required-argument field with no entry fails the walk. */
export const REQUIRED_ARG_FIXTURES: Record<string, string> = {};

export async function appFieldInventory(
  sdl: string,
  probe: (selection: string) => Promise<ProbeResult>,
  projection: ReadonlySet<string>,
  argFixtures: Record<string, string>,
) {
  const { buildSchema, isCompositeType, isNonNullType, getNamedType } = await import('graphql');
  const App_ = (buildSchema(sdl) as any).getType('App');
  const leaks: string[] = [];
  const unproven: string[] = [];
  const missingFixture: string[] = [];
  let checked = 0;
  for (const f of Object.values(App_.getFields()) as any[]) {
    const needsArgs = f.args.some((a: any) => isNonNullType(a.type) && a.defaultValue === undefined); // a default makes the argument omittable
    if (needsArgs && argFixtures[f.name] === undefined) { missingFixture.push(f.name); continue; }
    const call = `${f.name}${needsArgs ? argFixtures[f.name] : ''}`;
    const sel = isCompositeType(getNamedType(f.type)) ? `${call} { __typename }` : call;
    const r = await probe(sel);
    checked++;
    const verdict = classifyAppFieldProbe(f.name, r);
    if (verdict === 'unproven') unproven.push(f.name);
    else if (!projection.has(f.name) && verdict === 'leak') leaks.push(f.name);
  }
  return { checked, leaks, unproven, missingFixture };
}

