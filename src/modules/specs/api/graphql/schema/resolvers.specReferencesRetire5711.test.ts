/**
 * #5711 (hrn:node:hadronmemory.com:specs:cor:api:120:04, Holger's ruling R1 = A) — the unbounded `specBacklinks` and
 * `specUnresolvedReferences` are removed. Their paged siblings stay; `resolvers.specReferencePages2213S3.test.ts` pins
 * their gate, refusals, order and totals.
 *
 * Red before #5711 merged: both fields were in the SDL, had a resolver, answered a query over HTTP and had golden rows.
 */
import { readFileSync } from 'node:fs';
import { ApolloServer } from '@apollo/server';
import { startStandaloneServer } from '@apollo/server/standalone';
import { buildSchema, parse, validate } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const REMOVED = [
  { field: 'specBacklinks', query: '{ specBacklinks(memoryRef: "x", loc: "y") { kind } }' },
  { field: 'specUnresolvedReferences', query: '{ specUnresolvedReferences(memoryRef: "x") { kind } }' },
];
const KEPT = [
  '{ specBacklinksPage(memoryRef: "x", loc: "y") { total } }',
  '{ specUnresolvedReferencesPage(memoryRef: "x") { total } }',
];

describe('#5711 the unbounded spec reference fields are removed', () => {
  const schema = buildSchema(typeDefs);

  it.each(REMOVED)('$field fails schema validation as an unknown field', ({ field, query }) => {
    const errors = validate(schema, parse(query));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain(`Cannot query field "${field}" on type "Query"`);
  });

  it('CONTROL: both page fields still validate', () => {
    for (const query of KEPT) expect(validate(schema, parse(query)), query).toEqual([]);
  });

  it.each(REMOVED)('$field has no resolver left', ({ field }) => {
    expect(field in resolvers.Query).toBe(false);
    expect(`${field}Page` in resolvers.Query).toBe(true); // CONTROL
  });

  it.each(REMOVED)('$field has no refEcho golden row left', ({ field }) => {
    const golden = readFileSync(new URL('../../../../../composition/api/graphql/schema/__fixtures__/refEcho5168.codes.json', import.meta.url), 'utf8');
    expect(golden).toContain(`query.${field}Page(`); // CONTROL
    expect(golden).not.toContain(`query.${field}(`);
  });
});

describe('#5711 over HTTP', () => {
  const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
  let url: string;
  beforeAll(async () => {
    ({ url } = await startStandaloneServer(server, { listen: { port: 0 }, context: async () => ({ db, roles: [] }) as Context }));
  });
  afterAll(async () => { await server.stop(); });

  const post = async (query: string) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
    return { status: res.status, body: await res.json() as { data?: unknown; errors?: Array<{ extensions?: { code?: string } }> } };
  };

  it.each(REMOVED)('$field answers GRAPHQL_VALIDATION_FAILED (400) and runs no resolver', async ({ query }) => {
    const { status, body } = await post(query);
    expect(status).toBe(400);
    expect(body.errors?.map((e) => e.extensions?.code)).toEqual(['GRAPHQL_VALIDATION_FAILED']);
    expect(body).not.toHaveProperty('data');
  });
});
