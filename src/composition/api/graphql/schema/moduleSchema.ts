/**
 * A module's own schema, as its endpoint serves it (hadron-server#6153, slice Y; decisions D15 and D15a): the schema
 * base (the scalars), the bare root types its part extends, and the module's part of the schema text from its
 * manifest; with the resolvers of that part and the scalar's implementation.
 *
 * The schema stands alone: it names no type of a module above, because the module's part does not (a field that
 * points upward is added to the whole schema by the composition, see ./typeDefs.ts). Building the server fails when
 * the part names a type it does not hold, or when a resolver is given for a field the part does not have.
 */
import { dateTimeScalar } from '../../../../shared/api/graphql/schema/dateTimeScalar.js';
import { baseTypeDefs } from '../../../../shared/api/graphql/schema/typeDefs.js';
import type { ModuleGraphql } from '../../../../shared/lib/moduleManifest.js';

/** A root type is declared only when the part extends it: a root type with no field is not a valid schema. */
function rootTypeDefs(part: string): string {
  return ['Query', 'Mutation'].filter((root) => new RegExp(`\\bextend\\s+type\\s+${root}\\b`).test(part)).map((root) => `type ${root}`).join('\n');
}

export function moduleSchemaParts<R extends Readonly<Record<string, unknown>>>(graphql: ModuleGraphql<R>): { typeDefs: string; resolvers: R & { DateTime: typeof dateTimeScalar } } {
  return {
    typeDefs: [baseTypeDefs, rootTypeDefs(graphql.typeDefs), graphql.typeDefs].join('\n'),
    resolvers: { ...graphql.resolvers, DateTime: dateTimeScalar },
  };
}
