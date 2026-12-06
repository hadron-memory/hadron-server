/**
 * #700: `<urn>@<instance>` is reserved for federation (hrn:node:hadronmemory.com:specs:cor:urn:010:02). A complete URN
 * with that suffix is refused with the typed code FEDERATION_NOT_SUPPORTED: never NOT_FOUND, never resolved, and never
 * stripped back to the local URN. Legacy `@handle` / `user:handle` owner forms are not the suffix and keep their answer.
 */
import { ApolloServer } from '@apollo/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { normalizeUrnForLookup, parseUrn, parseUrnInput } from '../../../../../shared/lib/urn.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
beforeAll(() => server.start());
afterAll(() => server.stop());

let userId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), urn: 'acme.test', name: 'Acme' } });
  const user = await db.user.create({ data: { id: generateId(), handle: 'fed700', email: 'fed700@example.test', roles: ['READER'] } });
  userId = user.id;
  await db.orgMember.create({ data: { userId, organizationId: org.id, role: 'ADMIN' } });
  const memory = await db.memory.create({ data: { id: generateId(), urn: 'acme.test:mem', name: 'mem', class: 'knowledge', organizationId: org.id } });
  // The local node the suffix must never be stripped back to.
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'loc', name: 'Local', nodeType: 'info', content: 'local body' } });
});

async function run(query: string, variables: Record<string, unknown>) {
  const response = await server.executeOperation(
    { query, variables },
    { contextValue: { db, userId, roles: ['READER'] } as unknown as Context },
  );
  if (response.body.kind !== 'single') throw new Error('unexpected incremental response');
  return response.body.singleResult;
}
const readNode = (ref: string, memoryRef?: string) =>
  run('query($ref: ID!, $memoryRef: ID) { node(ref: $ref, memoryRef: $memoryRef) { loc } }', { ref, memoryRef });

const FEDERATED = [
  'hrn:node:acme.test:mem:loc@other.example',
  'urn:node:acme.test::mem::loc@other.example',
  'acme.test:mem:loc@other.example',
  'acme.test::mem::loc@other.example',
  'hrn:node:acme.test:mem:loc#data@other.example',
  // Unknown and unreadable targets answer the same: the refusal is about the text alone.
  'hrn:node:nobody.test:nomem:loc@other.example',
];

describe('node(ref:) on a federated URN (#700)', () => {
  it.each(FEDERATED)('%s is refused FEDERATION_NOT_SUPPORTED and returns no node', async (ref) => {
    const result = await readNode(ref);
    expect(result.data?.node ?? null).toBeNull();
    expect(result.errors?.[0]?.extensions).toMatchObject({ code: 'FEDERATION_NOT_SUPPORTED', reason: 'federation-not-supported' });
    expect(result.errors![0]!.message).toMatch(/[Ff]ederation is not supported yet/);
    // #5168: the refusal never quotes what the caller typed.
    expect(JSON.stringify(result.errors)).not.toContain('other.example');
  });

  it('the same code answers another door that takes a URN (the shared error adapter)', async () => {
    const result = await run('query($ref: ID!) { memory(ref: $ref) { urn } }', { ref: 'hrn:mem:acme.test:mem@other.example' });
    expect(result.errors?.[0]?.extensions?.code).toBe('FEDERATION_NOT_SUPPORTED');
  });
});

describe('what the federation refusal leaves unchanged (#700)', () => {
  it('a plain URN still reads the node', async () => {
    const result = await readNode('hrn:node:acme.test:mem:loc');
    expect(result.errors).toBeUndefined();
    expect(result.data?.node).toEqual({ loc: 'loc' });
  });

  it.each([
    'hrn:node:@holger::mem::loc',
    'hrn:node:user:holger::mem::loc',
    // A suffix that is not a dotted hostname is not an instance.
    'hrn:node:acme.test:mem:ke@y',
  ])('%s does not get the federation code', async (ref) => {
    const result = await readNode(ref);
    expect(result.errors?.[0]?.extensions?.code).not.toBe('FEDERATION_NOT_SUPPORTED');
  });

  it('a bare loc holding "@" is a loc, not a URN', async () => {
    const result = await readNode('someone@other.example', 'hrn:mem:acme.test:mem');
    expect(result.errors).toBeUndefined();
    expect(result.data?.node).toBeNull();
  });

  it('legacy owner forms normalize as before, and a malformed atom keeps its own reason', () => {
    expect(normalizeUrnForLookup(parseUrnInput('hrn:memory:@holger::notes').value)).toBe('@holger:notes');
    expect(normalizeUrnForLookup(parseUrnInput('hrn:memory:user:holger::notes').value)).toBe('user:holger:notes');
    expect(() => parseUrn('hrn:mem:a@b:slug')).toThrow(expect.objectContaining({ reason: expect.not.stringMatching('federation') }));
  });
});
