/**
 * #6022 — run the spec document escaper's seeded differential (src/test/specDocumentDifferential.ts) and print the result as JSON.
 *
 *   pnpm tsx scripts/spec-document-differential.ts [--variant bare-cr-as-lf|narrow-type1|union] [--seeds 1,2,3] [--count 8000] [--max-len 8] [--show 20]
 *
 * Compares main's `escapeUnterminatedHtml` (the baseline) with the named variant, body x reader, under the #5369 oracle (three Markdown
 * readers x linkedom and parse5). `regressions` are pairs main keeps and the variant loses; `fixed` the reverse; `newOverEscapes` bodies
 * every reader keeps as written that main leaves alone and the variant changes. Read-only; no database, no network.
 *
 * `--fixture <path>` also writes every regressing body (with its reader and its LF twin) as JSON, the shape of
 * src/lib/specDocument/__fixtures__/bareCr6022.<variant>.json (bareCrAsLf, narrow, union), which unterminatedHtmlBareCr6022.test.ts
 * re-checks entry by entry and regenerates whole.
 */
import { writeFileSync } from 'node:fs';
import { alphabetHash, bareCrAsLf, bareCrAsLfWhenEscapeMeetsCrLedType1, differential, unionWithBareCrAsLf, type Escaper } from '../src/modules/specs/test/specDocumentDifferential.js';
import { escapeUnterminatedHtml } from '../src/modules/specs/lib/specDocument/unterminatedHtml.js';

const VARIANTS: Record<string, Escaper> = {
  'bare-cr-as-lf': bareCrAsLf,
  'narrow-type1': bareCrAsLfWhenEscapeMeetsCrLedType1,
  union: unionWithBareCrAsLf,
};
const fail = (msg: string): never => { console.error(msg); process.exit(2); };
const arg = (name: string, dflt: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return dflt;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? fail(`--${name} needs a value`) : v;
};
const variant = arg('variant', 'bare-cr-as-lf');
if (!Object.hasOwn(VARIANTS, variant)) fail(`unknown --variant ${variant}; one of ${Object.keys(VARIANTS).join(', ')}`);
const candidate = VARIANTS[variant];
const int = (name: string, dflt: string, min: number): number => {
  const raw = arg(name, dflt);
  const n = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(n) && n >= min ? n : fail(`--${name} must be a whole number >= ${min}`);
};
const seedsRaw = arg('seeds', '1,2,3');
if (!/^\d+(?:,\d+)*$/.test(seedsRaw)) fail('--seeds must be comma-separated whole numbers');
const seeds = seedsRaw.split(',').map(Number);
const count = int('count', '8000', 1);
const maxLen = int('max-len', '8', 1);
const show = int('show', '20', 0);
const fixture = arg('fixture', '');

const res = differential(seeds, count, escapeUnterminatedHtml, candidate, maxLen);
const distinct = (ps: { body: string }[]): string[] => [...new Set(ps.map((p) => p.body))];
console.log(JSON.stringify({
  variant, alphabet: alphabetHash(), seeds, count, maxLen, bodies: res.bodies,
  regressionPairs: res.regressions.length, regressionBodies: distinct(res.regressions).length,
  fixedPairs: res.fixed.length, fixedBodies: distinct(res.fixed).length,
  newOverEscapes: res.newOverEscapes.length,
  sampleRegressions: res.regressions.slice(0, show),
  sampleNewOverEscapes: res.newOverEscapes.slice(0, show),
}, null, 2));

if (fixture !== '') {
  const command = `pnpm tsx scripts/spec-document-differential.ts --variant ${variant} --seeds ${seeds.join(',')} --count ${count} --max-len ${maxLen} --fixture <path>`;
  const regressions = res.regressions.map(({ body, reader }) => ({ body, reader, lfTwin: body.replace(/\r(?!\n)/g, '\n') }));
  writeFileSync(fixture, `${JSON.stringify({ command, variant, alphabet: alphabetHash(), seeds, count, maxLen, bodies: res.bodies, fixedPairs: res.fixed.length, newOverEscapes: res.newOverEscapes.length, regressions }, null, 2)}\n`);
}
