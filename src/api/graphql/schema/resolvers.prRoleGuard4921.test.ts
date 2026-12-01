import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('#4921 PR protocol role guard', () => {
  it('the existing CI guard rejects historical team-role literals in the protocol, including refusal text', () => {
    const source = readFileSync('src/api/graphql/schema/resolvers.prProtocol.ts', 'utf8');
    const workflow = readFileSync('.github/workflows/no-agent-specific-code.yml', 'utf8');
    expect(source).not.toMatch(/\b(?:coordinator|qa-engineer)\b/i);
    expect(workflow).toContain("git grep -niP '\\b(coordinator|qa-engineer)\\b' -- src/api/graphql/schema/resolvers.prProtocol.ts");
  });
});
