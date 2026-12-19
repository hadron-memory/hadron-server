/**
 * #7052 (cor:api:260:01): deleting an Agent's system memory is a refusal the platform raises on purpose, so it carries its own code
 * (`BAD_USER_INPUT`) and its message through the response formatter; a plain Error is masked as INTERNAL_SERVER_ERROR.
 *   1. an organization OWNER, through the GraphQL server (formatter included), gets BAD_USER_INPUT with the text;
 *   2. `deleteMemoryInTx` (the check that runs again under the row lock) gives the same code, and writes nothing;
 *   3. a caller who cannot open the memory still gets MEMORY_NOT_FOUND, and never learns it is a system memory;
 *   4. an install memory is unaffected (whoever manages the App still deletes it) — see the existing install-memory pins.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../api/graphql/formatError.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { deleteMemoryInTx } from '../../modules/core/api/graphql/schema/memoryDelete.js';


const MESSAGE = 'Cannot delete an agent system memory directly. Delete the owning agent instead.';

let orgId: string;
let ownerId: string;
let strangerId: string;
let systemMemoryId: string;

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: `org-${sfx}`, urn: `org7052-${sfx}` } });
  orgId = org.id;
  const mk = (p: string) => db.user.create({ data: { id: generateId(), handle: `${p}7052-${sfx}`, githubUsername: `${p}7052-${sfx}`, roles: ['READER'] } });
  ownerId = (await mk('o')).id;
  strangerId = (await mk('s')).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'OWNER' } });
  const agent = await (resolvers.Mutation as any).createAgent({}, { orgRef: orgId, name: `agent-${sfx}` }, ctx(ownerId));
  systemMemoryId = agent.systemMemoryId!;
});

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
async function run(ref: string, c: Context) {
  const res = await server.executeOperation(
    { query: 'mutation($ref: ID!) { deleteMemory(ref: $ref) }', variables: { ref } },
    { contextValue: c },
  );
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return res.body.singleResult;
}

describe('#7052 deleting an Agent system memory', () => {
  it('an organization OWNER, through the server, gets BAD_USER_INPUT and the text', async () => {
    const r = await run(systemMemoryId, ctx(ownerId));
    expect(r.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(r.errors?.[0]?.message).toBe(MESSAGE);
    const row = await db.memory.findUniqueOrThrow({ where: { id: systemMemoryId } });
    expect(row.deletedAt).toBeNull();
  });

  it('deleteMemoryInTx, called directly, refuses with the same code and writes nothing', async () => {
    const err: any = await db
      .$transaction((tx) => deleteMemoryInTx(tx, ctx(ownerId), systemMemoryId, async () => undefined))
      .then(() => null, (e) => e);
    expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err?.message).toBe(MESSAGE);
    expect((await db.memory.findUniqueOrThrow({ where: { id: systemMemoryId } })).deletedAt).toBeNull();
  });

  it('a caller who cannot open the memory gets MEMORY_NOT_FOUND, not the system-memory refusal', async () => {
    const r = await run(systemMemoryId, ctx(strangerId));
    expect(r.errors?.[0]?.extensions?.code).toBe('MEMORY_NOT_FOUND');
    expect(r.errors?.[0]?.message).not.toContain('system memory');
  });
});
