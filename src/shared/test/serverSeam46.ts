/**
 * hadron-server#46: the source checks the seam pins share (serverSeamA46.test.ts, serverSeamC46.test.ts), moved here
 * unchanged from the seam A pin so each later seam reuses one reviewed walker instead of a copy.
 *
 * - `chainTo`: the relative-import chain from a module to `src/composition/mcp/server.ts`, every import form followed, resolved by
 *   this project's tsconfig; unresolved and computed specifiers are reported, never skipped (#5986 BLIND F1).
 * - `topLevelBindings`: a module's top-level value bindings, read from the AST (#5986 BLIND F2, deltas F2, F3).
 * - `withFixture`: a scratch directory of fixture modules for the walker's own checks.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), '../../composition/mcp');
const SERVER = resolve(HERE, 'server.ts');

/** This project's compiler options, as tsc reads them, so the walk resolves exactly as the build does. */
export function projectOptions(): ts.CompilerOptions {
  const configPath = ts.findConfigFile(HERE, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) throw new Error('tsconfig.json not found above src/mcp');
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath));
  if (parsed.errors.length) throw new Error(parsed.errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  return parsed.options;
}
export const OPTIONS = projectOptions();

export type Walk = { chain: string[] | null; visited: number; unresolved: string[]; computed: string[] };

/** Every import() or require() in `source` whose specifier is not a string literal: a target the walk cannot know. */
export function computedImports(source: string, fileName: string): string[] {
  // No textual prefilter: every file is parsed and the AST classifies every call. Each regex tried let a valid computed
  // call through ('./' + name, a comment between the keyword and the paren, an escaped identifier: #6092 BLIND P2 and
  // its delta), and a guard that can be bypassed proves nothing.
  // No parent pointers (the visit passes `sf` wherever position or text is read): parsing every walked file is the cost.
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const arg = node.arguments[0];
      if ((isImport || isRequire) && arg && !ts.isStringLiteralLike(arg)) {
        out.push(`${fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: ${node.getText(sf)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Per absolute path: the file's computed specifiers, so the walks of one test file parse each module once. */
const computedCache = new Map<string, { label: string; source: string; found: string[] }>();

/**
 * Breadth-first over every relative import of `start`, resolved with `options`: the import chain to `target` (null when
 * none reaches it) and every relative specifier that resolved to nothing. Package imports are not followed: a package
 * cannot import a file of this repository.
 */
export function chainTo(start: string, target: string = SERVER, options: ts.CompilerOptions = OPTIONS): Walk {
  const parent = new Map<string, string | null>([[start, null]]);
  const unresolved: string[] = [];
  const computed: string[] = [];
  const queue = [start];
  while (queue.length) {
    const file = queue.shift()!;
    const label = relative(dirname(target), file);
    const source = readFileSync(file, 'utf8');
    let parsed = computedCache.get(file);
    // Reused only for the same bytes under the same label: a fixture rewritten in place is parsed again.
    if (!parsed || parsed.label !== label || parsed.source !== source) {
      parsed = { label, source, found: computedImports(source, label) };
      computedCache.set(file, parsed);
    }
    computed.push(...parsed.found);
    // preProcessFile lists import/export-from declarations (side-effect and type-only included), dynamic import() and require().
    for (const { fileName: spec } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!spec.startsWith('.')) continue;
      const hit = ts.resolveModuleName(spec, file, options, ts.sys).resolvedModule;
      if (!hit) {
        unresolved.push(`${relative(dirname(target), file)}: '${spec}'`);
        continue;
      }
      const next = resolve(hit.resolvedFileName);
      if (parent.has(next)) continue;
      parent.set(next, file);
      if (next === target) {
        const chain: string[] = [];
        for (let n: string | null = next; n; n = parent.get(n) ?? null) chain.unshift(relative(dirname(target), n));
        return { chain, visited: parent.size, unresolved, computed };
      }
      queue.push(next);
    }
  }
  return { chain: null, visited: parent.size, unresolved, computed };
}

/** Every top-level value binding a module declares, from the AST: what a second definition of a helper would add. */
export function topLevelBindings(source: string, fileName: string): Set<string> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = new Set<string>();
  const addBinding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) out.add(name.text);
    else for (const el of name.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name);
  };
  // `var` is function-scoped: one inside a module-level block (if, for, try, a bare block) binds at module scope.
  const varsInBlocks = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node)) return;
    if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) for (const d of node.declarations) addBinding(d.name);
    ts.forEachChild(node, varsInBlocks);
  };
  for (const stmt of sf.statements) {
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) out.add(stmt.name.text);
    else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) out.add(stmt.name.text);
    else if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) addBinding(d.name);
    else ts.forEachChild(stmt, varsInBlocks);
  }
  return out;
}

/** A scratch directory of fixture modules, removed after `fn`. */
export function withFixture(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(resolve(tmpdir(), 'seamA46-'));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(resolve(dir, name), body);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
