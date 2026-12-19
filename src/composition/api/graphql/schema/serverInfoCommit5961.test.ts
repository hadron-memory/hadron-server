/**
 * #5961 — `serverInfo.commit`: the commit the running image was built from, for signed-in callers only.
 *
 * Contract: the CHECKED T2 gate on #5961 (issue comment 7663250323) and Holger's QCE answer B (relayed in
 * 7507463135): any authenticated caller, a person OR a key, reads the value; an anonymous caller reads null. Only 40
 * lowercase hex is ever returned; anything else (unset, empty, short, upper-case, padded) answers null and never echoes
 * the raw text. The field is always in the schema (not switch-owned), so GET /capabilities needs no token. GraphQL and
 * MCP `hadron_server_info` stay in parity. The image build records the SHA as the `HADRON_COMMIT_SHA` build argument.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { typeDefs } from './typeDefs.js';
import { resolvers, type Context } from './resolvers.js';
import { formatGraphQLError } from '../../../../modules/core/api/graphql/formatError.js';
import { createTestableMcpServer } from '../../../mcp/server.js';
import type { AuthContext } from '../../../../modules/auth/middleware/auth.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
async function commitAs(ctx: Partial<Context>): Promise<unknown> {
  const res = await server.executeOperation({ query: '{ serverInfo { commit version } }' }, { contextValue: { db, roles: [], ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  const r = res.body.singleResult as { data?: { serverInfo: { commit: unknown } } | null; errors?: unknown[] };
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  return r.data!.serverInfo.commit;
}

let userId: string;
let appId: string;

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { githubId: 59610, githubUsername: 'commit-reader' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), ownerUserId: userId, name: 'probe', urn: '@commit-reader:probe' } })).id;
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('#5961 GraphQL serverInfo.commit', () => {
  it('a signed-in user and an App key read the recorded 40-hex SHA', async () => {
    vi.stubEnv('HADRON_COMMIT_SHA', SHA);
    expect(await commitAs({ userId })).toBe(SHA);
    expect(await commitAs({ appId })).toBe(SHA);
  });

  it('an anonymous caller reads null with the variable set (the control: same request, no principal)', async () => {
    vi.stubEnv('HADRON_COMMIT_SHA', SHA);
    expect(await commitAs({})).toBeNull();
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['the short SHA an image tag carries', SHA.slice(0, 9)],
    ['upper-case hex', SHA.toUpperCase()],
    ['padded with whitespace', ` ${SHA}\n`],
    ['41 hex characters', `${SHA}0`],
    ['not hex', 'z'.repeat(40)],
    ['a branch name', 'main'],
  ])('answers null, never the raw text, when the value is %s', async (_label, value) => {
    vi.stubEnv('HADRON_COMMIT_SHA', value);
    expect(await commitAs({ userId })).toBeNull();
    expect(await commitAs({ appId })).toBeNull();
  });

  it('the field is in the schema for everyone, so no capability token gates it', () => {
    expect(typeDefs).toMatch(/type ServerInfo \{[\s\S]*?\n\s+commit: String\n[\s\S]*?\n  \}/);
  });
});

describe('#5961 MCP hadron_server_info parity', () => {
  const asUser = (): AuthContext => ({ userId, roles: [], clientId: `user:${userId}` });
  const asKey = (): AuthContext => ({ appId, roles: [] });

  it('reports the same commit as GraphQL, for a user and for a key', async () => {
    vi.stubEnv('HADRON_COMMIT_SHA', SHA);
    for (const auth of [asUser(), asKey()]) {
      const text = await createTestableMcpServer(auth).callToolText('hadron_server_info', {});
      expect(text).toMatch(new RegExp(`^commit: ${SHA}$`, 'm'));
    }
  });

  it('reports none, never the raw text, when the value is malformed or unset', async () => {
    for (const value of ['abc123', undefined]) {
      vi.stubEnv('HADRON_COMMIT_SHA', value);
      const text = await createTestableMcpServer(asUser()).callToolText('hadron_server_info', {});
      expect(text).toMatch(/^commit: none$/m);
      expect(text).not.toContain('abc123');
    }
  });

  it('a principal-less context (no user, no key) gets none, as GraphQL answers anonymous null', async () => {
    vi.stubEnv('HADRON_COMMIT_SHA', SHA);
    const text = await createTestableMcpServer({ roles: [] } as AuthContext).callToolText('hadron_server_info', {});
    expect(text).toMatch(/^commit: none$/m);
    expect(text).not.toContain(SHA);
  });
});

describe('#5961 the image build records the SHA', () => {
  const dockerfile = readFileSync(new URL('../../../../../Dockerfile', import.meta.url), 'utf8');

  it('declares the HADRON_COMMIT_SHA build argument and keeps it in the image environment', () => {
    expect(dockerfile).toMatch(/^ARG HADRON_COMMIT_SHA$/m);
    expect(dockerfile).toMatch(/^ENV HADRON_COMMIT_SHA=\$HADRON_COMMIT_SHA$/m);
    // The ENV follows the ARG (an ENV before its ARG reads the empty value).
    expect(dockerfile.indexOf('ENV HADRON_COMMIT_SHA=')).toBeGreaterThan(dockerfile.indexOf('ARG HADRON_COMMIT_SHA'));
  });
});
