/** #5645: publish the strict-owner share-list boundary in the real SDL. */
import { describe, expect, it } from 'vitest';
import { Kind, parse, type ObjectTypeDefinitionNode } from 'graphql';
import { typeDefs } from './typeDefs.js';

const memory = parse(typeDefs).definitions.find(
  (definition): definition is ObjectTypeDefinitionNode =>
    definition.kind === Kind.OBJECT_TYPE_DEFINITION && definition.name.value === 'Memory',
);

function description(field: string): string {
  const value = memory?.fields?.find((candidate) => candidate.name.value === field)?.description?.value;
  expect(value, `Memory.${field} must have an SDL description`).toBeTruthy();
  return value!.replace(/\s+/g, ' ');
}

describe('#5645 Memory share descriptions', () => {
  it('shares names the strict owner acting as themselves and explains the empty list', () => {
    const text = description('shares');
    expect(text).toMatch(/only.*strict owner.*memory\.userId.*acting as themselves/i);
    expect(text).toMatch(/no org-admin.*no platform-admin.*no.*impersonation/i);
    expect(text).toMatch(/every other caller.*empty list/i);
    expect(text).toMatch(/empty list does not mean.*unshared/i);
    expect(text).toMatch(/grantee.*own row.*myShare/i);
    expect(text).not.toContain('ADMIN/OWNER');
  });

  it('myShare contrasts the grantee row with the strict-owner-only share list', () => {
    const text = description('myShare');
    expect(text).toMatch(/grantee-readable.*unlike shares \(strict owner only\)/i);
    expect(text).toMatch(/at most the single MemoryShare row/i);
    expect(text).toMatch(/never leaks co-grantees/i);
    expect(text).not.toMatch(/org[- ]admin|ADMIN\/OWNER/i);
  });
});
