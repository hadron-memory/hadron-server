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
 * src/lib/specDocument/__fixtures__/bareCr6022.json, which unterminatedHtmlBareCr6022.test.ts re-checks entry by entry.
 */
import { writeFileSync } from 'node:fs';
import { bareCrAsLf, bareCrAsLfWhenEscapeMeetsCrLedType1, differential, unionWithBareCrAsLf, type Escaper } from '../src/test/specDocumentDifferential.js';
import { escapeUnterminatedHtml } from '../src/lib/specDocument/unterminatedHtml.js';

const VARIANTS: Record<string, Escaper> = {
  'bare-cr-as-lf': bareCrAsLf,
  'narrow-type1': bareCrAsLfWhenEscapeMeetsCrLedType1,
  union: unionWithBareCrAsLf,
};
const arg = (name: string, dflt: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? dflt : process.argv[i + 1];
};
const variant = arg('variant', 'bare-cr-as-lf');
const candidate = VARIANTS[variant];
if (candidate === undefined) { console.error(`unknown --variant ${variant}; one of ${Object.keys(VARIANTS).join(', ')}`); process.exit(2); }
const seeds = arg('seeds', '1,2,3').split(',').map(Number);
const count = Number(arg('count', '8000'));
const maxLen = Number(arg('max-len', '8'));
const show = Number(arg('show', '20'));
const fixture = arg('fixture', '');
if (seeds.some((s) => !Number.isInteger(s)) || !Number.isInteger(count) || count < 1 || !Number.isInteger(maxLen) || maxLen < 1) { console.error('bad --seeds, --count or --max-len'); process.exit(2); }

const res = differential(seeds, count, escapeUnterminatedHtml, candidate, maxLen);
const distinct = (ps: { body: string }[]): string[] => [...new Set(ps.map((p) => p.body))];
console.log(JSON.stringify({
  variant, seeds, count, maxLen, bodies: res.bodies,
  regressionPairs: res.regressions.length, regressionBodies: distinct(res.regressions).length,
  fixedPairs: res.fixed.length, fixedBodies: distinct(res.fixed).length,
  newOverEscapes: res.newOverEscapes.length,
  sampleRegressions: res.regressions.slice(0, show),
  sampleNewOverEscapes: res.newOverEscapes.slice(0, show),
}, null, 2));

if (fixture !== '') {
  const command = `pnpm tsx scripts/spec-document-differential.ts --variant ${variant} --seeds ${seeds.join(',')} --count ${count} --max-len ${maxLen} --fixture <path>`;
  const regressions = res.regressions.map(({ body, reader }) => ({ body, reader, lfTwin: body.replace(/\r(?!\n)/g, '\n') }));
  writeFileSync(fixture, `${JSON.stringify({ command, variant, seeds, count, maxLen, bodies: res.bodies, fixedPairs: res.fixed.length, newOverEscapes: res.newOverEscapes.length, regressions }, null, 2)}\n`);
}
