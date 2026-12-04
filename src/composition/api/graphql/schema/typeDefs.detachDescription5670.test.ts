/**
 * #5670 (ruling D-2026-12-01-R2, cor:dmo:060:22): `detachMemoryFromApp`'s description names the fourth holder, an
 * administrator of the memory's organization, and only for the organization's shared memories (knowledge, group, app).
 * The fact is pinned against the code that decides it, so a change there fails here. Wording stays free.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { typeDefs } from './typeDefs.js';

const flat = (value: string) => value.replace(/\s+/g, ' ');

function description(field: string): string {
  const at = typeDefs.indexOf(`    ${field}(`);
  expect(at, `${field} must exist`).toBeGreaterThan(0);
  const close = typeDefs.lastIndexOf('"""', at);
  const open = typeDefs.lastIndexOf('"""', close - 1);
  return flat(typeDefs.slice(open, close));
}

describe('#5670 detachMemoryFromApp names the memory-organization administrator, for shared memories only', () => {
  it('the description names the administrator of the memory\'s organization and the three shared classes', () => {
    const d = description('detachMemoryFromApp');
    expect(d).toMatch(/administrator of the memory's organization/);
    expect(d).toMatch(/knowledge, group and app/);
    expect(d).toMatch(/never a personal or private memory/);
  });
  it('the code carries the same three classes', () => {
    const src = readFileSync(new URL('../../../../modules/platform/api/graphql/schema/resolvers.mutation.appMemory.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/ORG_ADMIN_DETACH_CLASSES = \['knowledge', 'group', 'app'\]/);
  });
});
