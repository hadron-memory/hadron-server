#!/usr/bin/env node
// The slot-reader check (#6153): an entry point that can read a slot of a module's register loads the composition.
//
//   node scripts/modules/check-slot-readers.mjs          # exit 0 when every such entry point is composed, 1 otherwise
//   node scripts/modules/check-slot-readers.mjs --list   # also print every entry point that reaches a reader, and how
//
// A module's register (`needs.ts`, `defineNeeds` in `src/shared/lib/needs.ts`) is filled by the composition
// (`src/composition/hooks.ts`). A slot read in a process that did not load the composition is refused
// (`NeedsNotComposedError`), so a script or a hand-run job that reaches a reader and forgot the import fails when it
// is run. This check finds it before that. The server and the tests are composed by their own entry files; what can
// forget is a stand-alone entry point: every file under `scripts/` and `prisma/`, and every file of `src/` that asks
// whether it is the process's entry.
//
// HOW IT READS. Files are read with the compiler's parser. From an entry point's top-level code it follows what can
// run: a top-level declaration reaches every top-level declaration it mentions (through imports to the declaration
// they name, through re-exports and `import()`), and a declaration that runs has loaded its file, so that file's
// top-level statements and static imports count too. It OVER-approximates (shadowing is ignored, a mention counts as
// a call), so it can name an entry point that never reads a slot at run time; the answer to that is the import, which
// costs such a script nothing but start time. It does not under-approximate through a type-only import, which loads
// nothing.
//
// THE TWO SIDES ERR IN OPPOSITE DIRECTIONS, both towards naming a script too often:
//
// - "Can read a slot" is generous. A reader is any top-level declaration that mentions a register other than to fill
//   or list it (`.provide(`, `.providers(`, `.unfilled(`, `.clearForTests(`), so a register read through an alias, a
//   destructuring or a namespace (`ns.coreNeeds.use(...)`) counts. Any import that is not type-only loads its file.
// - "Loads the composition" is strict: a chain of STATIC imports from the entry point to `src/composition/hooks.ts`
//   in which every link is really executed. An `import()` further down does not count: the e2e sign-in script read a
//   slot before it lazily loaded the server (hadron-server#6261). Neither does an import the compiler erases: one
//   whose names are all `type`, or whose names are never used as values in the file (this repository does not set
//   `verbatimModuleSyntax`, so `tsc` and `tsx` both drop those). A bare `import '<path>'` always counts.
//
// ENTRY POINTS, beyond `scripts/` and `prisma/` and the files of `src/` that ask whether they are the process's
// entry: every file the repository itself launches. Those are read off the launch surfaces as text (`package.json`,
// `Dockerfile*`, the shell scripts under `scripts/`, the workflows): a file handed to `tsx` or `node` there, with
// `dist/x.js` read as `src/x.ts`. The server's own entry (`src/composition/index.ts`) is one of them.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { posix, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let ts = null;
try {
  ({ default: ts } = await import('typescript'));
} catch {
  // Reported by `slotReach`, so importing this file for its exports does not fail.
}

const ROOTS = ['src', 'scripts', 'prisma'];
const SKIP_DIRS = new Set(['node_modules', 'generated', 'migrations']);
const SOURCE = /\.(ts|mts|cts|mjs|cjs|js)$/;
/** A register is filled or listed through these, never read. */
const NOT_A_READ = new Set(['provide', 'providers', 'unfilled', 'clearForTests']);
const COMPOSITION = 'src/composition/hooks.ts';
const ENTRY_GUARD = /isProcessEntry\(|import\.meta\.url\s*===|process\.argv\[1\]|isMainModule|require\.main\s*===/;
const isTest = (f) => /\.test\.(ts|mts|cts|mjs|cjs|js)$/.test(f);

/**
 * Read the tree under `root` and answer which entry points can reach a slot reader and which of those do not load
 * the composition.
 *
 * @returns {{ registers: string[], readers: string[], entries: string[],
 *   launched: string[], reaching: Array<{ entry: string, composed: boolean, path: string[] }>, uncomposed: string[] }}
 */
export function slotReach(root) {
  if (!ts) throw new Error('the `typescript` package is not installed (run `pnpm install`): the check reads files with its parser');
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); } else if (SOURCE.test(e.name) && !e.name.endsWith('.d.ts')) files.push(p);
    }
  };
  for (const r of ROOTS) { try { if (statSync(join(root, r)).isDirectory()) walk(r); } catch { /* a tree without that folder */ } }
  const fileSet = new Set(files);
  const resolve = (from, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = posix.normalize(posix.join(posix.dirname(from), spec));
    for (const c of [base, base.replace(/\.(js|mjs|cjs)$/, '.ts'), base.replace(/\.mjs$/, '.mts'), base.replace(/\.cjs$/, '.cts'), `${base}.ts`, `${base}/index.ts`]) if (fileSet.has(c)) return c;
    return null;
  };
  const texts = new Map(files.map((f) => [f, readFileSync(join(root, f), 'utf8')]));
  const asts = new Map(files.map((f) => [f, ts.createSourceFile(f, texts.get(f), ts.ScriptTarget.Latest, true, /\.(mjs|cjs|js)$/.test(f) ? ts.ScriptKind.JS : ts.ScriptKind.TS)]));

  const declNames = (st) => {
    if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) return [st.name ? st.name.text : 'default'];
    if (ts.isVariableStatement(st)) {
      const out = [];
      const add = (n) => { if (ts.isIdentifier(n)) out.push(n.text); else for (const el of n.elements) if (!ts.isOmittedExpression(el)) add(el.name); };
      for (const d of st.declarationList.declarations) add(d.name);
      return out;
    }
    return null;
  };

  // Per file: its top-level declarations, what its imports bind, what it re-exports, and what it loads.
  const info = new Map();
  const registers = new Set();
  for (const [f, sf] of asts) {
    // `imports`: each static import that is not type-only, with the local names it binds as values (none: a bare import).
    // `used`: the identifiers the file uses as values. `statics`: the files this one really executes (set below).
    const I = { decls: new Set(), bind: new Map(), reexp: new Map(), stars: [], statics: new Set(), loads: new Set(), imports: [], used: new Set() };
    info.set(f, I);
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st)) {
        const tgt = resolve(f, st.moduleSpecifier.text);
        const c = st.importClause;
        if (!tgt || c?.isTypeOnly) continue;
        I.loads.add(tgt);
        // The names bound as values. `import { type A, type B } from` binds none, and is not a bare import: it is erased.
        const locals = [];
        I.imports.push({ tgt, locals, bare: !c });
        if (!c) continue;
        if (c.name) { I.bind.set(c.name.text, [tgt, 'default']); locals.push(c.name.text); }
        if (c.namedBindings) {
          if (ts.isNamespaceImport(c.namedBindings)) { I.bind.set(c.namedBindings.name.text, { ns: tgt }); locals.push(c.namedBindings.name.text); }
          else for (const el of c.namedBindings.elements) if (!el.isTypeOnly) { I.bind.set(el.name.text, [tgt, (el.propertyName ?? el.name).text]); locals.push(el.name.text); }
        }
      } else if (ts.isExportDeclaration(st)) {
        if (st.isTypeOnly || !st.moduleSpecifier) {
          if (st.exportClause && !st.moduleSpecifier && ts.isNamedExports(st.exportClause)) for (const el of st.exportClause.elements) if (el.propertyName) I.reexp.set(el.name.text, [f, el.propertyName.text]);
          continue;
        }
        const tgt = resolve(f, st.moduleSpecifier.text);
        if (!tgt) continue;
        I.loads.add(tgt); I.statics.add(tgt);
        if (!st.exportClause) I.stars.push(tgt);
        else if (ts.isNamedExports(st.exportClause)) for (const el of st.exportClause.elements) I.reexp.set(el.name.text, [tgt, (el.propertyName ?? el.name).text]);
        else I.reexp.set(st.exportClause.name.text, { ns: tgt });
      } else {
        for (const n of declNames(st) ?? []) I.decls.add(n);
        // A register: `const xNeeds = defineNeeds(...)`.
        if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer && ts.isCallExpression(d.initializer) && ts.isIdentifier(d.initializer.expression) && d.initializer.expression.text === 'defineNeeds') registers.add(`${f}#${d.name.text}`);
        }
      }
    }
  }

  const lookup = (file, name, seen = new Set()) => {
    const k = `${file}#${name}`;
    if (seen.has(k)) return null;
    seen.add(k);
    const I = info.get(file);
    if (!I) return null;
    if (I.decls.has(name)) return k;
    const r = I.reexp.get(name);
    if (r && Array.isArray(r)) return lookup(r[0], r[1], seen);
    const b = I.bind.get(name);
    if (b && Array.isArray(b)) return lookup(b[0], b[1], seen);
    for (const s of I.stars) { const x = lookup(s, name, seen); if (x) return x; }
    return null;
  };
  const allDecls = (file) => [...(info.get(file)?.decls ?? [])].map((n) => `${file}#${n}`);

  // Which declaration mentions which, and which declarations read a slot.
  const edges = new Map();
  const add = (a, b) => { if (!b) return; let s = edges.get(a); if (!s) edges.set(a, (s = new Set())); s.add(b); };
  const readers = new Set();
  for (const [f, sf] of asts) {
    if (isTest(f)) continue;
    const I = info.get(f);
    // `node` (an identifier, or `ns.name`) names the register `target`: a read unless it only fills or lists it.
    const noteRegister = (node, target, owners) => {
      if (!target || !registers.has(target)) return;
      const outer = node.parent;
      if (outer && ts.isPropertyAccessExpression(outer) && outer.expression === node && NOT_A_READ.has(outer.name.text)) return;
      for (const o of owners) if (o !== target) readers.add(o);
    };
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) continue;
      const owners = (declNames(st) ?? []).map((n) => `${f}#${n}`);
      if (owners.length === 0) owners.push(`${f}#<top>`);
      const visit = (n) => {
        if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require')) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) {
          const tgt = resolve(f, n.arguments[0].text);
          if (tgt) {
            I.loads.add(tgt);
            for (const o of owners) {
              add(o, `${tgt}#<top>`);
              for (const e of allDecls(tgt)) add(o, e);
              for (const s of info.get(tgt).stars) for (const e of allDecls(s)) add(o, e);
              for (const [name] of info.get(tgt).reexp) add(o, lookup(tgt, name));
            }
          }
        }
        if (ts.isTypeNode(n)) return;
        if (ts.isPropertyAccessExpression(n)) {
          if (ts.isIdentifier(n.expression)) {
            I.used.add(n.expression.text);
            const b = I.bind.get(n.expression.text);
            if (b && !Array.isArray(b)) {
              // `ns.name`: the declaration `name` of the namespace's file; `ns.xNeeds.use(` reads a slot.
              const target = lookup(b.ns, n.name.text);
              noteRegister(n, target, owners);
              for (const o of owners) add(o, target);
              return;
            }
          }
          visit(n.expression);
          return;
        }
        if (ts.isPropertyAssignment(n)) { if (ts.isComputedPropertyName(n.name)) visit(n.name); visit(n.initializer); return; }
        if (ts.isIdentifier(n)) {
          I.used.add(n.text);
          const t = I.decls.has(n.text) ? `${f}#${n.text}` : lookup(f, n.text);
          noteRegister(n, t, owners);
          for (const o of owners) if (t && t !== o) add(o, t);
          const b = I.bind.get(n.text);
          if (b && !Array.isArray(b)) for (const o of owners) for (const e of allDecls(b.ns)) add(o, e);
          return;
        }
        ts.forEachChild(n, visit);
      };
      visit(st);
    }
  }

  // What a file really executes: a bare import, a re-export, or an import of which a name is used as a value. (A test
  // file's uses are not read above; a test is never an entry point nor on the way to the composition.)
  for (const I of info.values()) for (const imp of I.imports) if (imp.bare || imp.locals.some((l) => I.used.has(l))) I.statics.add(imp.tgt);

  // The files the repository itself launches, read off its launch surfaces as text.
  const launched = new Set();
  const surfaces = ['package.json'];
  const listed = (dir, test) => { try { return readdirSync(join(root, dir)).filter(test).map((n) => (dir === '.' ? n : `${dir}/${n}`)); } catch { return []; } };
  surfaces.push(...listed('.', (n) => n.startsWith('Dockerfile')), ...listed('.github/workflows', (n) => /\.ya?ml$/.test(n)));
  const shells = (dir) => { for (const e of (() => { try { return readdirSync(join(root, dir), { withFileTypes: true }); } catch { return []; } })()) { if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) shells(`${dir}/${e.name}`); } else if (e.name.endsWith('.sh')) surfaces.push(`${dir}/${e.name}`); } };
  shells('scripts');
  for (const surface of surfaces) {
    let text;
    try { text = readFileSync(join(root, surface), 'utf8'); } catch { continue; }
    // `tsx <file>`, `tsx watch <file>`, `node [flags] <file>`: a file handed to a runner, not a path a filter mentions.
    for (const m of text.matchAll(/\b(?:tsx|node)\b(?:\s+(?:watch|--?[\w-]+(?:[= ][^\s"']+)?))*\s+["']?((?:src|scripts|prisma|dist)\/[\w./-]+\.(?:ts|mts|cts|mjs|cjs|js))\b/g)) {
      const named = m[1].startsWith('dist/') ? m[1].replace(/^dist\//, 'src/').replace(/\.js$/, '.ts') : m[1];
      if (fileSet.has(named)) launched.add(named);
    }
  }

  const entries = files.filter((f) => !isTest(f) && (f.startsWith('scripts/') || f.startsWith('prisma/') || launched.has(f) || ENTRY_GUARD.test(texts.get(f)))).sort();
  const composedBy = (entry) => {
    const seen = new Set([entry]);
    const q = [entry];
    while (q.length) { const x = q.shift(); if (x === COMPOSITION) return true; for (const y of info.get(x)?.statics ?? []) if (!seen.has(y)) { seen.add(y); q.push(y); } }
    return false;
  };
  const reaching = [];
  for (const entry of entries) {
    const start = `${entry}#<top>`;
    const prev = new Map([[start, null]]);
    const q = [start];
    let hit = null;
    while (q.length) {
      const x = q.shift();
      if (readers.has(x)) { hit = x; break; }
      const next = new Set(edges.get(x) ?? []);
      const file = x.split('#')[0];
      next.add(`${file}#<top>`);
      if (x.endsWith('#<top>')) for (const l of info.get(file)?.loads ?? []) next.add(`${l}#<top>`);
      for (const y of next) if (!prev.has(y)) { prev.set(y, x); q.push(y); }
    }
    if (!hit) continue;
    const path = [];
    for (let x = hit; x; x = prev.get(x)) path.unshift(x);
    reaching.push({ entry, composed: composedBy(entry), path });
  }
  return {
    registers: [...registers].sort(),
    readers: [...readers].sort(),
    entries,
    launched: [...launched].sort(),
    reaching,
    uncomposed: reaching.filter((r) => !r.composed).map((r) => r.entry),
  };
}

function main(argv) {
  const root = join(fileURLToPath(import.meta.url), '..', '..', '..');
  const found = slotReach(root);
  if (argv.includes('--list')) for (const r of found.reaching) console.log(`${r.composed ? 'composed  ' : 'UNCOMPOSED'} ${r.entry}\n   ${r.path.join('\n   ')}`);
  console.log(`Slot readers: ${found.registers.length} register(s), ${found.readers.length} reader(s), ${found.entries.length} entry points, ${found.reaching.length} can reach a reader.`);
  if (found.uncomposed.length === 0) { console.log('Every entry point that can read a slot loads the composition.'); return; }
  console.error('\nThese entry points can read a slot and do not load the composition by a static import:\n');
  for (const r of found.reaching.filter((x) => !x.composed)) console.error(`  ${r.entry}\n     ${r.path.join('\n     ')}`);
  console.error(`\nAdd  import '<path to>/src/composition/hooks.js';  at the top of each (see scripts/modules/README.md).`);
  process.exitCode = 1;
}

const realOf = (p) => { try { return realpathSync(p); } catch { return p; } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
