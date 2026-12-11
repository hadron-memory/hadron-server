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
// `Dockerfile*` and compose files at the root or under `scripts/`, the shell scripts under `scripts/`, the workflows):
// a file handed to `tsx` or `node` there, in shell form or as an array (a Dockerfile's exec form, with a stage's
// ENTRYPOINT read before its CMD; a YAML flow or block sequence). What counts as a launch and how it is resolved to a
// file are in `launchTarget` and `resolveTarget` (and the README): a launch that resolves to no file of the tree fails
// the check rather than being dropped. The server's own entry
// (`src/composition/index.ts`) is one of them.
//
// ONLY RELATIVE SPECIFIERS ARE FOLLOWED. The check refuses to read a tree that sets `paths` in a tsconfig or an
// `imports` map in package.json, since an import through either would be invisible to it. A JavaScript file is not
// compiled, so every import in it counts as executed.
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
const JS_FILE = /\.(mjs|cjs|js)$/;
const isTest = (f) => /\.test\.(ts|mts|cts|mjs|cjs|js)$/.test(f);

/**
 * Read the tree under `root` and answer which entry points can reach a slot reader and which of those do not load
 * the composition.
 *
 * @returns {{ registers: string[], readers: string[], entries: string[],
 *   launched: string[], unresolved: Array<{ surface: string, target: string }>, reaching: Array<{ entry: string, composed: boolean, path: string[] }>, uncomposed: string[] }}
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
  refuseAliases(root);
  const resolve = (from, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = posix.normalize(posix.join(posix.dirname(from), spec));
    for (const c of [base, base.replace(/\.(js|mjs|cjs)$/, '.ts'), base.replace(/\.mjs$/, '.mts'), base.replace(/\.cjs$/, '.cts'), `${base}.ts`, `${base}/index.ts`]) if (fileSet.has(c)) return c;
    return null;
  };
  const texts = new Map(files.map((f) => [f, readFileSync(join(root, f), 'utf8')]));
  const asts = new Map(files.map((f) => [f, ts.createSourceFile(f, texts.get(f), ts.ScriptTarget.Latest, true, JS_FILE.test(f) ? ts.ScriptKind.JS : ts.ScriptKind.TS)]));

  const declNames = (st) => {
    if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) {
      const isDefault = (ts.getModifiers?.(st) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (!st.name) return ['default'];
      return isDefault ? [st.name.text, 'default'] : [st.name.text];
    }
    // `export default <expression>`: the declaration `default`.
    if (ts.isExportAssignment(st) && !st.isExportEquals) return ['default'];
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
        // `export { type A, type B } from` re-exports no value, and the compiler erases it as it does such an import.
        if (st.exportClause && ts.isNamedExports(st.exportClause) && st.exportClause.elements.length > 0 && st.exportClause.elements.every((el) => el.isTypeOnly)) continue;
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
  // A JavaScript file is not compiled, so every import in it runs.
  for (const [f, I] of info) for (const imp of I.imports) if (imp.bare || JS_FILE.test(f) || imp.locals.some((l) => I.used.has(l))) I.statics.add(imp.tgt);

  // The files the repository itself launches, read off its launch surfaces as text.
  const { launched, unresolved } = launchedFiles(root, fileSet);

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
    unresolved,
    reaching,
    uncomposed: reaching.filter((r) => !r.composed).map((r) => r.entry),
  };
}

/**
 * Only relative specifiers are followed. A tree that can also reach its own files by another name (`paths` in a
 * tsconfig, an `imports` map in package.json) would hide imports from the check, so it refuses to read one.
 */
function refuseAliases(root) {
  const json = (f) => { try { return JSON.parse(readFileSync(join(root, f), 'utf8')); } catch { return null; } };
  const pkg = json('package.json');
  if (pkg && pkg.imports) throw new Error('package.json has an `imports` map: the check follows only relative specifiers, so it would miss imports through it');
  for (const f of readdirSync(root).filter((n) => /^tsconfig.*\.json$/.test(n))) {
    // A tsconfig may hold comments; strip whole-line ones before parsing, and refuse on a mention if it still does not parse.
    const text = readFileSync(join(root, f), 'utf8');
    let cfg = null;
    try { cfg = JSON.parse(text.replace(/^\s*\/\/.*$/gm, '')); } catch { if (/"paths"\s*:/.test(text)) cfg = { compilerOptions: { paths: true } }; }
    if (cfg?.compilerOptions?.paths) throw new Error(`${f} sets \`paths\`: the check follows only relative specifiers, so it would miss imports through them`);
  }
}

/**
 * A command written as an array, as a Dockerfile's exec form (`CMD ["node", "dist/main.js"]`) or a YAML flow sequence
 * (`command: [node, src/x.ts]`), rewritten as the words it runs, so the launch pattern reads it like a shell line.
 */
const ARRAY = /\[((?:\s*(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s,"'[\]]+)\s*,)*\s*(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s,"'[\]]+)\s*)\]/g;
const WORD = /"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'|([^\s,"'[\]]+)/g;
const unquote = (w) => { try { return JSON.parse(`"${w}"`); } catch { return w; } };
const arrayWords = (body) => [...body.matchAll(WORD)].map((w) => (w[1] !== undefined ? unquote(w[1]) : w[2] ?? w[3]));
const flattenArrays = (text) => text.replace(ARRAY, (_, body) => arrayWords(body).join(' '));

/**
 * A YAML block sequence under `command:`, `entrypoint:` or `args:` (one `- word` per line), rewritten as one line of
 * those words after the original text, so the launch reading sees it like a flow sequence.
 */
function blockSequences(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*(?:-\s+)?(?:command|entrypoint|args):\s*(?:#.*)?$/.test(lines[i])) continue;
    const words = [];
    for (let j = i + 1; j < lines.length; j++) {
      const item = /^\s*-\s+(.*?)\s*$/.exec(lines[j]);
      if (!item) { if (/^\s*(?:#.*)?$/.test(lines[j])) continue; break; }
      words.push(arrayWords(item[1]).join(' '));
    }
    if (words.length) out.push(words.join(' '));
  }
  return out.join('\n');
}

/**
 * A Dockerfile runs its ENTRYPOINT with its CMD as the arguments, so `ENTRYPOINT ["node"]` with `CMD ["dist/x.js"]`
 * launches `dist/x.js`. Per build stage, the stage's last ENTRYPOINT is read with its last CMD. A stage built `FROM`
 * an earlier stage starts with that stage's ENTRYPOINT and CMD; a stage built from the `node` image with no
 * ENTRYPOINT runs a CMD that starts with a script path through `node` (the image's own entrypoint does that).
 */
function dockerfileCommands(text) {
  const out = [];
  const stages = new Map();
  let stage = null;
  const flush = () => {
    if (!stage) return;
    if (stage.entry && stage.cmd) out.push(`${stage.entry} ${stage.cmd}`);
    else if (!stage.entry && stage.nodeImage && SCRIPT_WORD.test(stage.cmd)) out.push(`node ${stage.cmd}`);
  };
  // Continuations are joined first, so a HEALTHCHECK's CMD stays on the HEALTHCHECK line and is not the stage's CMD.
  for (const line of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    const m = /^\s*(FROM|ENTRYPOINT|CMD)\b\s*(.*)$/i.exec(line);
    if (!m) continue;
    const kind = m[1].toUpperCase();
    if (kind === 'FROM') {
      flush();
      const f = /^(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(m[2]) ?? [];
      const parent = stages.get((f[1] ?? '').toLowerCase());
      stage = parent ? { ...parent } : { entry: '', cmd: '', nodeImage: /^(?:[\w.-]+(?::\d+)?\/)*(?:library\/)?node(?:[:@]|$)/.test(f[1] ?? '') };
      if (f[2]) stages.set(f[2].toLowerCase(), stage);
      continue;
    }
    if (!stage) stage = { entry: '', cmd: '', nodeImage: false };
    const words = flattenArrays(m[2]);
    if (kind === 'ENTRYPOINT') stage.entry = words; else stage.cmd = words;
  }
  flush();
  return out.join('\n');
}

/** A word that starts with a script path: what a `node` image hands to `node` itself. */
const SCRIPT_WORD = /^\s*["']?(?:\.{0,2}\/|\/)?[\w./-]*\.(?:ts|mts|cts|mjs|cjs|js)["']?(?:\s|$)/;
/** `tsx` or `node` as a command word: not a part of another word (`setup-node`, `node-version`, `node_modules`). */
const RUNNER = /(?<![\w.@$-])(tsx|node)(?=[ \t])/g;
/** Options after which `node` runs no file. */
const NO_FILE = new Set(['-e', '--eval', '-p', '--print', '-v', '--version', '-h', '--help', '-i', '--interactive', '--test', '--run', '--check', '-c']);
/** Options of `node` and `tsx` that take the next word as their value. */
const VALUED = new Set(['--import', '--require', '-r', '--loader', '--experimental-loader', '--env-file', '--conditions', '-C', '--title', '--tsconfig', '--input-type', '--watch-path', '--inspect-port']);
const SHELL_WORD = /"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s;&|()<>`'"]+)|([;&|()<>`])/g;
/** A command substitution, `$(...)` with one level of nesting: read as a variable. */
const SUBSTITUTION = /\$\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g;
const SCRIPT_EXT = /\.(?:ts|mts|cts|mjs|cjs|js)$/;
const TRY_EXT = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '/index.ts', '/index.js'];

/**
 * The word a runner at `index` of `line` hands a file to, or null when the runner runs no file (an inline script, a
 * version query) or the word after it is no path (prose: "set up node 22"). A word counts as a path when it holds a
 * `/`, ends in a script extension, is `.`, or is a shell variable (which can name any file).
 */
function launchTarget(line, index, runner) {
  const rest = line.slice(index).replace(SUBSTITUTION, '$$SUB').replace(/\$\{(\w+)[^}]*\}/g, '$$$1');
  const words = [...rest.matchAll(SHELL_WORD)].map((w) => (w[4] ? null : w[1] ?? w[2] ?? w[3]));
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === null) return null;
    if (runner === 'tsx' && w === 'watch') continue;
    if (w === '--') continue;
    if (w.startsWith('-')) {
      const flag = w.split('=')[0];
      if (NO_FILE.has(flag)) return null;
      if (!w.includes('=') && VALUED.has(flag)) i++;
      continue;
    }
    return w === '.' || w === './' || w.includes('/') || SCRIPT_EXT.test(w) || w.startsWith('$') ? w : null;
  }
  return null;
}

/** The file of the tree `p` names: as written, with `dist/` read as `src/`, or with the extensions a runner tries. */
function fileOf(p, fileSet) {
  let q = posix.normalize(p).replace(/^\.\//, '');
  if (q.startsWith('../') || q === '..') return null;
  if (q.startsWith('dist/')) q = `src/${q.slice(5)}`;
  if (fileSet.has(q)) return q;
  const stem = q.replace(/\.(?:mjs|cjs|js)$/, '');
  for (const ext of TRY_EXT) if (fileSet.has(stem + ext)) return stem + ext;
  return null;
}

/**
 * The file of the tree a launch target names, or null. `.` is package.json's `main`. A relative path is read from the
 * tree's root, then from the launching file's folder (a script beside its helper, a Dockerfile's build context). A path
 * under a root the check cannot know (an absolute path in an image or a mount, `$here/x.mjs`, `$ROOT/scripts/x.mjs`,
 * a command substitution) is matched by its LONGEST tail that names a file, read the same two ways; two files with the
 * same tail would be confused, the longer tail winning. `dist/x.js` is `src/x.ts` (tsconfig's `rootDir` is `src`); a
 * path with no extension, or a `.js` path, is tried with the extensions a runner resolves.
 */
function resolveTarget(target, surface, fileSet, main) {
  const here = posix.dirname(surface);
  const both = (p) => fileOf(p, fileSet) ?? (here === '.' ? null : fileOf(posix.join(here, p), fileSet));
  if (target === '.' || target === './') return main ? fileOf(main, fileSet) : null;
  if (!target.startsWith('/') && !target.startsWith('$')) return both(target);
  const segments = target.split('/');
  for (let i = 1; i < segments.length; i++) {
    const tail = segments.slice(i).join('/');
    if (tail) { const f = both(tail); if (f) return f; }
  }
  return null;
}

/**
 * The files the repository itself launches: a file handed to `tsx` or `node` in `package.json`, a `Dockerfile*`, a
 * compose file, a workflow or a shell script under `scripts/`. A runner followed by a path (see `launchTarget`) is a
 * launch: the path is resolved to a file of the tree (`resolveTarget`) or returned in `unresolved`, never dropped.
 */
export function launchedFiles(root, fileSet) {
  const surfaces = ['package.json'];
  const listed = (dir, test) => { try { return readdirSync(join(root, dir)).filter(test).map((n) => (dir === '.' ? n : `${dir}/${n}`)); } catch { return []; } };
  const isCompose = (n) => /compose[\w.-]*\.ya?ml$/.test(n);
  surfaces.push(...listed('.', (n) => n.startsWith('Dockerfile') || isCompose(n)), ...listed('.github/workflows', (n) => /\.ya?ml$/.test(n)));
  const walk = (dir) => {
    let ents = [];
    try { ents = readdirSync(join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(`${dir}/${e.name}`); }
      else if (e.name.endsWith('.sh') || e.name.startsWith('Dockerfile') || isCompose(e.name)) surfaces.push(`${dir}/${e.name}`);
    }
  };
  walk('scripts');
  let main = null;
  let scripts = null;
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (typeof pkg.main === 'string') main = pkg.main;
    // The scripts are read as the commands they are, not as JSON text, so an escaped quote is a quote.
    if (pkg.scripts && typeof pkg.scripts === 'object') scripts = Object.values(pkg.scripts).filter((v) => typeof v === 'string').join('\n');
  } catch { /* no package.json, or not JSON: read as text below */ }
  const launched = new Set();
  const unresolved = [];
  for (const surface of surfaces) {
    let text;
    try { text = surface === 'package.json' && scripts !== null ? scripts : readFileSync(join(root, surface), 'utf8'); } catch { continue; }
    const base = surface.split('/').pop();
    const parts = [flattenArrays(text)];
    if (base.startsWith('Dockerfile')) parts.push(dockerfileCommands(text));
    if (/\.ya?ml$/.test(base)) parts.push(blockSequences(text));
    for (const line of parts.join('\n').split(/\r?\n/)) {
      for (const m of line.matchAll(RUNNER)) {
        const target = launchTarget(line, m.index + m[0].length, m[1]);
        if (target === null) continue;
        const named = resolveTarget(target, surface, fileSet, main);
        if (named) launched.add(named);
        else if (!unresolved.some((u) => u.surface === surface && u.target === target)) unresolved.push({ surface, target });
      }
    }
  }
  return { launched, unresolved };
}

function main(argv) {
  const root = join(fileURLToPath(import.meta.url), '..', '..', '..');
  const found = slotReach(root);
  if (argv.includes('--list')) for (const r of found.reaching) console.log(`${r.composed ? 'composed  ' : 'UNCOMPOSED'} ${r.entry}\n   ${r.path.join('\n   ')}`);
  console.log(`Slot readers: ${found.registers.length} register(s), ${found.readers.length} reader(s), ${found.entries.length} entry points, ${found.reaching.length} can reach a reader.`);
  if (argv.includes('--list')) for (const f of found.launched) console.log(`launched   ${f}`);
  if (found.unresolved.length) {
    console.error('\nThese launch commands name a file the check cannot find in the tree (a variable, a path outside it, `node .` with no `main`, or a file that is gone; a dist/ path is read as src/ with .ts):\n');
    for (const u of found.unresolved) console.error(`  ${u.surface}: ${u.target}`);
    console.error('\nFix the command or the path; the check cannot tell whether such a file reads a slot.');
    process.exitCode = 1;
  }
  if (found.uncomposed.length === 0) {
    if (!found.unresolved.length) console.log('Every entry point that can read a slot loads the composition.');
    return;
  }
  console.error('\nThese entry points can read a slot and do not load the composition by a static import:\n');
  for (const r of found.reaching.filter((x) => !x.composed)) console.error(`  ${r.entry}\n     ${r.path.join('\n     ')}`);
  console.error(`\nAdd  import '<path to>/src/composition/hooks.js';  at the top of each (see scripts/modules/README.md).`);
  process.exitCode = 1;
}

const realOf = (p) => { try { return realpathSync(p); } catch { return p; } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
