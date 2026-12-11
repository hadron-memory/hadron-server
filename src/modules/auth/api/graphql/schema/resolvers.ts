/**
 * auth's resolver map (hadron-server#6153, slice Y): the resolvers of auth's part of the schema text
 * (./typeDefs.ts) and of nothing else. Its manifest (src/modules/auth/module.ts) holds it; the composition reads
 * it from there, for the whole schema (/graphql) and for auth's own endpoint (/auth/v1/graphql).
 */
import {
  impersonationMutations, impersonationQueries, impersonationTypeResolvers,
} from './resolvers.impersonation.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { ownerLimitMutations, ownerLimitQueries } from './resolvers.ownerLimits.js';
import { passkeyQueries } from './resolvers.passkeys.js';
import { principalGrantMutations, principalGrantQueries } from './resolvers.principalGrant.js';
import { orgQueries } from './resolvers.query.org.js';
import { rateLimitMutations, rateLimitQueries } from './resolvers.rateLimit.js';
import { authTypeResolvers } from './resolvers.types.js';

export const authResolvers = {
  ...authTypeResolvers,
  ...impersonationTypeResolvers,
  Query: {
    ...passkeyQueries,
    ...orgQueries,
    ...principalGrantQueries,
    ...ownerLimitQueries,
    ...rateLimitQueries,
    ...impersonationQueries,
  },
  Mutation: {
    ...ownerLimitMutations,
    ...rateLimitMutations,
    ...principalGrantMutations,
    ...orgMutations,
    ...impersonationMutations,
  },
};
