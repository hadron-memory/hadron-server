/**
 * hadron-server#6153, slice Y: a module's own schema (decisions D7, D15 and D15a of the backend-module-surface
 * discussion). auth is the first module with a manifest, so these pins read auth's.
 *
 * What must hold for a module's endpoint to be safe beside /graphql:
 * - its schema stands alone and is a part of the whole schema, field for field;
 * - what the whole schema has beyond it, on the module's own types, is exactly the fields that point upward;
 * - every field it serves is answered by the SAME resolver function as at /graphql. A field gate (User.email,
 *   OrgMember.role) lives in a field resolver; a field served without it would read the row's column unguarded;
 * - a deployment switch prunes the module's schema as it prunes the whole one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSchema, getNamedType, isInputObjectType, isObjectType, parse, print, type GraphQLNamedType, type GraphQLSchema,
} from 'graphql';
import { ApolloServer } from '@apollo/server';
import { moduleManifests, modules } from '../../../modules.js';
import { defineModule, moduleGraphqlPath, moduleGraphqlPaths } from '../../../../shared/lib/moduleManifest.js';
import { dateTimeScalar } from '../../../../shared/api/graphql/schema/dateTimeScalar.js';
import { authTypeDefs } from '../../../../modules/auth/api/graphql/schema/typeDefs.js';
import { deploymentSchema, moduleDeploymentSchema, pruneForDeployment } from './deploymentSchema.js';
import { moduleSchemaParts } from './moduleSchema.js';
import { resolvers } from './resolvers.js';
import { typeDefs } from './typeDefs.js';

afterEach(() => vi.unstubAllEnvs());

const auth = moduleManifests.auth.graphql;
const whole = buildSchema(typeDefs);
const own = buildSchema(moduleSchemaParts(auth).typeDefs);

const namedTypes = (schema: GraphQLSchema): GraphQLNamedType[] =>
  Object.values(schema.getTypeMap()).filter((type) => !type.name.startsWith('__'));

/** One line per field of a type, as the schema states it: name, arguments, type. */
function fieldLines(type: GraphQLNamedType): Map<string, string> {
  const lines = new Map<string, string>();
  if (isObjectType(type)) {
    for (const field of Object.values(type.getFields())) {
      const args = field.args.map((arg) => `${arg.name}: ${String(arg.type)}`).join(', ');
      lines.set(field.name, `${field.name}(${args}): ${String(field.type)}`);
    }
  } else if (isInputObjectType(type)) {
    for (const field of Object.values(type.getFields())) lines.set(field.name, `${field.name}: ${String(field.type)}`);
  }
  return lines;
}

/** The fields the whole schema has on auth's own types and auth's endpoint has not: each points to a module above. */
const UPWARD_FIELDS: Record<string, string[]> = {
  Organization: ['agentOrgGrants', 'agents', 'apps', 'exchangeConnections', 'memories', 'subscriptions'],
  User: ['appMemberships'],
};

describe('the manifest', () => {
  it('auth states its name, the version of its part of the API, its schema part and its resolvers', () => {
    expect(moduleManifests.auth.name).toBe('auth');
    expect(auth.version).toBe('v1');
    expect(auth.typeDefs).toBe(authTypeDefs);
    expect(moduleGraphqlPath(moduleManifests.auth)).toBe('/auth/v1/graphql');
    expect(modules).toContain(moduleManifests.auth);
    expect(moduleGraphqlPaths(modules)).toEqual(['/auth/v1/graphql']);
  });

  it('a module with no part of the API has no path', () => {
    expect(moduleGraphqlPath(defineModule({ name: 'quiet' }))).toBeNull();
    expect(moduleGraphqlPaths([defineModule({ name: 'quiet' })])).toEqual([]);
  });

  it.each(['Auth', 'a/b', '', '..', 'a b', '1a'])('a name that could not stand in a path is refused: %j', (name) => {
    expect(() => defineModule({ name })).toThrow(/module's name/);
  });

  it.each(['V1', 'v1/x', '', '1'])('a version that could not stand in a path is refused: %j', (version) => {
    expect(() => defineModule({ name: 'm', graphql: { version, typeDefs: '', resolvers: {} } })).toThrow(/API version/);
  });
});

describe("auth's own schema", () => {
  it('stands alone: 19 queries, 28 mutations, 44 types of its own', () => {
    expect(Object.keys(own.getQueryType()!.getFields())).toHaveLength(19);
    expect(Object.keys(own.getMutationType()!.getFields())).toHaveLength(28);
    const builtIn = new Set(['String', 'Int', 'Float', 'Boolean', 'ID', 'Query', 'Mutation']);
    expect(namedTypes(own).filter((type) => !builtIn.has(type.name))).toHaveLength(44);
  });

  it('is a part of the whole schema: every type it has, the whole schema has, and every field reads the same', () => {
    for (const type of namedTypes(own)) {
      const other = whole.getType(type.name);
      expect(other, type.name).toBeDefined();
      expect(other!.constructor, type.name).toBe(type.constructor);
      const theirs = fieldLines(other!);
      for (const [name, line] of fieldLines(type)) expect(theirs.get(name), `${type.name}.${name}`).toBe(line);
    }
  });

  it('what the whole schema adds to its types is exactly the fields that point upward', () => {
    const added: Record<string, string[]> = {};
    for (const type of namedTypes(own)) {
      if (type.name === 'Query' || type.name === 'Mutation') continue;
      const mine = fieldLines(type);
      const more = [...fieldLines(whole.getType(type.name)!).keys()].filter((name) => !mine.has(name)).sort();
      if (more.length) added[type.name] = more;
    }
    expect(added).toEqual(UPWARD_FIELDS);
  });

  it('an upward field names a type auth does not have', () => {
    for (const [typeName, fields] of Object.entries(UPWARD_FIELDS)) {
      const type = whole.getType(typeName);
      if (!isObjectType(type)) throw new Error(`${typeName} is not an object type`);
      for (const field of fields) {
        expect(own.getType(getNamedType(type.getFields()[field].type).name), `${typeName}.${field}`).toBeUndefined();
      }
    }
  });

  it("its root fields are exactly the keys of auth's resolver maps", () => {
    expect(Object.keys(own.getQueryType()!.getFields()).sort()).toEqual(Object.keys(auth.resolvers.Query).sort());
    expect(Object.keys(own.getMutationType()!.getFields()).sort()).toEqual(Object.keys(auth.resolvers.Mutation).sort());
  });

  it('Apollo builds it with its resolvers, and refuses a resolver for a field the part does not have', async () => {
    const good = new ApolloServer(moduleSchemaParts(auth) as never);
    await good.start();
    await good.stop();
    const parts = moduleSchemaParts(auth);
    const withStray = { ...parts, resolvers: { ...parts.resolvers, User: { ...parts.resolvers.User, appMemberships: () => [] } } };
    expect(() => new ApolloServer(withStray as never)).toThrow(/User\.appMemberships/);
  });
});

describe('one resolver for a field, at both endpoints', () => {
  const full = resolvers as unknown as Record<string, Record<string, unknown> | undefined>;
  const mine = moduleSchemaParts(auth).resolvers as unknown as Record<string, Record<string, unknown> | undefined>;

  it("every field of auth's schema has the same resolver function in the whole map, or none in both", () => {
    let withResolver = 0;
    for (const type of namedTypes(own)) {
      if (!isObjectType(type)) continue;
      for (const field of Object.keys(type.getFields())) {
        expect(mine[type.name]?.[field], `${type.name}.${field}`).toBe(full[type.name]?.[field]);
        if (mine[type.name]?.[field]) withResolver += 1;
      }
    }
    // 19 queries, 28 mutations, and the field resolvers of auth's types: a count that fell would mean the loop read nothing.
    expect(withResolver).toBeGreaterThan(19 + 28 + 20);
  });

  it("the field resolvers of auth's types are these, at both endpoints: a gate that left the map would show here", () => {
    // Written out on purpose. The pin above compares the two maps with each other, so a resolver missing from BOTH
    // (the composition takes auth's from the manifest) would pass it; this list is what fails then.
    const expected: Record<string, string[]> = {
      AuthContext: ['apiKey', 'user'],
      ImpersonationInfo: ['actorUser'],
      ImpersonationSession: ['adminUser', 'isActive', 'organization', 'targetUser'],
      OrgMember: ['role'],
      Organization: ['hasGithubAppPrivateKey', 'urn'],
      PublicOrganization: ['publicAgents', 'publicAgentsPage', 'publicMemories', 'publicMemoriesPage', 'urn'],
      User: [
        'appleId', 'email', 'externalAppId', 'externalId', 'githubId', 'googleId', 'identityProvider', 'linkedAt',
        'maxReferrals', 'name', 'policy', 'roles', 'sharedOrganizations', 'urn',
      ],
    };
    const fieldResolversOf = (map: typeof mine): Record<string, string[]> => Object.fromEntries(
      Object.keys(expected).map((type) => [type, Object.keys(map[type] ?? {}).filter((field) => typeof map[type]![field] === 'function').sort()]),
    );
    expect(fieldResolversOf(mine)).toEqual(expected);
    const typesWithResolvers = Object.keys(mine).filter((type) => !['Query', 'Mutation', 'DateTime'].includes(type)).sort();
    expect(typesWithResolvers).toEqual(Object.keys(expected));
    // The whole map has the same ones for these fields (and the upward fields beside them).
    for (const [type, fields] of Object.entries(expected)) {
      for (const field of fields) expect(full[type]?.[field], `${type}.${field}`).toBe(mine[type]![field]);
    }
  });

  it('the scalar is the one implementation', () => {
    expect(mine.DateTime).toBe(dateTimeScalar);
    expect(full.DateTime).toBe(dateTimeScalar);
  });

  it("auth's map holds no resolver for a type or field outside its schema", () => {
    for (const [typeName, fields] of Object.entries(mine)) {
      const type = own.getType(typeName);
      expect(type, typeName).toBeDefined();
      if (!isObjectType(type)) continue;
      for (const field of Object.keys(fields ?? {})) expect(type.getFields()[field], `${typeName}.${field}`).toBeDefined();
    }
  });
});

describe('the deployment switches prune a module endpoint as they prune /graphql', () => {
  const rootFields = (sdl: string, root: 'Query' | 'Mutation'): string[] => {
    const type = buildSchema(sdl).getType(root);
    return isObjectType(type) ? Object.keys(type.getFields()) : [];
  };
  const authQueries = Object.keys(auth.resolvers.Query);

  it.each([
    ['true', 'true', true],
    ['true', 'false', false],
    [undefined, undefined, false],
  ])('signing=%s registration=%s: myPasskeys served=%s, the same at both', (signing, registration, served) => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', signing);
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', registration);
    const all = deploymentSchema();
    const part = moduleDeploymentSchema(auth);
    const atWhole = rootFields(all.typeDefs, 'Query').filter((name) => authQueries.includes(name)).sort();
    const atOwn = rootFields(part.typeDefs, 'Query').sort();
    expect(atOwn).toEqual(atWhole);
    expect(atOwn.includes('myPasskeys')).toBe(served);
    expect('myPasskeys' in (part.resolvers.Query as Record<string, unknown>)).toBe(served);
    expect(buildSchema(part.typeDefs).getType('PasskeyCredential') !== undefined).toBe(served);
    expect(rootFields(part.typeDefs, 'Mutation').sort()).toEqual(Object.keys(auth.resolvers.Mutation).sort());
  });

  it('an extend block that loses its every field is removed with them, and the text still parses', () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    const pruned = pruneForDeployment({
      typeDefs: 'type Query { kept: Int }\ntype PasskeyWindow { n: Int }\nextend type Query { gone: PasskeyWindow }',
      resolvers: { Query: { kept: () => 1, gone: () => null } },
    });
    expect(print(parse(pruned.typeDefs))).toBe(print(parse('type Query { kept: Int }')));
    expect(Object.keys(pruned.resolvers.Query)).toEqual(['kept']);
  });
});

describe('the bare root types', () => {
  it('a part with queries only gets no Mutation type', () => {
    const parts = moduleSchemaParts({ version: 'v1', typeDefs: 'extend type Query { one: Int }', resolvers: {} });
    const schema = buildSchema(parts.typeDefs);
    expect(schema.getQueryType()).toBeDefined();
    expect(schema.getMutationType()).toBeUndefined();
  });
});
