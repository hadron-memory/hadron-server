/**
 * #6153: no `Query` or `Mutation` field of the composed resolver map is defined twice.
 *
 * The composed map (`src/composition/api/graphql/schema/resolvers.ts`) builds `Query` and `Mutation` by spreading the
 * maps of many modules into one object. A key that two of those maps define is not an error there: the later spread
 * silently wins, and the earlier resolver is never served. This test reads the composed map's source with the
 * TypeScript parser, takes every spread and every key written directly inside `Query: { … }` and `Mutation: { … }`,
 * loads each spread object the way the composed map does (an imported name from its module, `auth` through its
 * manifest), and fails naming the key and every object that defines it.
 *
 * A spread the test cannot resolve (another expression form, a name that is neither imported nor `auth`) fails the
 * test, so a new form of spread is never skipped.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { moduleManifests } from '../modules.js';

const RESOLVERS_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../api/graphql/schema/resolvers.ts');

/** Keys that are defined twice on purpose, with the reason. None today. */
const KNOWN_OVERRIDES: Record<'Query' | 'Mutation', Record<string, string>> = { Query: {}, Mutation: {} };

type Definer = { label: string; keys: string[] };

const source = ts.createSourceFile(RESOLVERS_FILE, readFileSync(RESOLVERS_FILE, 'utf8'), ts.ScriptTarget.Latest, true);

/** Every imported name of the composed map's file, with the specifier it is imported from. */
function importedNames(): Map<string, string> {
  const out = new Map<string, string>();
  for (const st of source.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const bindings = st.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) out.set(el.name.text, st.moduleSpecifier.text);
    }
  }
  return out;
}

/** The `resolvers` object literal the file exports. */
function resolversLiteral(): ts.ObjectLiteralExpression {
  for (const st of source.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === 'resolvers' && d.initializer && ts.isObjectLiteralExpression(d.initializer)) {
        return d.initializer;
      }
    }
  }
  throw new Error('the composed map exports no `resolvers` object literal');
}

function rootBlock(root: 'Query' | 'Mutation'): ts.ObjectLiteralExpression {
  for (const p of resolversLiteral().properties) {
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === root && ts.isObjectLiteralExpression(p.initializer)) {
      return p.initializer;
    }
  }
  throw new Error(`the composed map has no \`${root}: { … }\` block`);
}

async function definersOf(root: 'Query' | 'Mutation'): Promise<Definer[]> {
  const imports = importedNames();
  const definers: Definer[] = [];
  const direct: string[] = [];
  for (const p of rootBlock(root).properties) {
    if (ts.isSpreadAssignment(p)) {
      const label = p.expression.getText(source);
      let obj: unknown;
      if (ts.isPropertyAccessExpression(p.expression) && ts.isIdentifier(p.expression.expression) && p.expression.expression.text === 'auth') {
        // `const auth = moduleManifests.auth.graphql.resolvers` in the composed map.
        obj = (moduleManifests.auth.graphql.resolvers as Record<string, unknown>)[p.expression.name.text];
      } else if (ts.isIdentifier(p.expression) && imports.has(p.expression.text)) {
        const spec = imports.get(p.expression.text)!;
        const mod = await import(pathToFileURL(resolve(dirname(RESOLVERS_FILE), spec.replace(/\.js$/, '.ts'))).href);
        obj = mod[p.expression.text];
      } else {
        throw new Error(`${root}: the spread \`...${label}\` is of a form this test does not resolve; teach it the form`);
      }
      if (!obj || typeof obj !== 'object') throw new Error(`${root}: the spread \`...${label}\` resolved to no object`);
      definers.push({ label, keys: Object.keys(obj) });
    } else if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isShorthandPropertyAssignment(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      direct.push(p.name.text);
    } else {
      throw new Error(`${root}: a member \`${p.getText(source)}\` this test does not read; teach it the form`);
    }
  }
  definers.push({ label: '(written directly in resolvers.ts)', keys: direct });
  return definers;
}

describe('the composed resolver map defines each Query and Mutation field once', () => {
  for (const root of ['Query', 'Mutation'] as const) {
    it(`${root}: no key has more than one definer`, async () => {
      const definers = await definersOf(root);
      const byKey = new Map<string, string[]>();
      for (const d of definers) for (const k of d.keys) byKey.set(k, [...(byKey.get(k) ?? []), d.label]);
      const twice = [...byKey].filter(([k, labels]) => labels.length > 1 && !(k in KNOWN_OVERRIDES[root]));
      expect(twice.map(([k, labels]) => `${root}.${k} is defined by ${labels.join(', ')}`)).toEqual([]);
      // Every known override is still one, so the list cannot go stale.
      for (const k of Object.keys(KNOWN_OVERRIDES[root])) expect([k, (byKey.get(k) ?? []).length > 1]).toEqual([k, true]);
      // The definers read here are the whole map: their keys are exactly the composed map's keys.
      expect([...byKey.keys()].sort()).toEqual(Object.keys(resolvers[root]).sort());
    });
  }
});
