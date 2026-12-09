/**
 * auth's manifest (hadron-server#6153, slice Y; decision D7): what auth contributes to a server. The composition
 * reads it from its list of modules (src/composition/modules.ts).
 */
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { authResolvers } from './api/graphql/schema/resolvers.js';
import { authTypeDefs } from './api/graphql/schema/typeDefs.js';

export const authModule = defineModule({
  name: 'auth',
  graphql: { version: 'v1', typeDefs: authTypeDefs, resolvers: authResolvers },
});
