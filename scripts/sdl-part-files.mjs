/**
 * Every file that holds a part of the GraphQL schema text (hadron-server#6153, decision D7: the schema stays schema
 * text, each module holding its part). composition's file holds what is not yet cut by module; a module that has been
 * cut out holds its own; shared's holds the schema base (the scalars). The schema checks read this list, so a part is
 * never checked by one of them and missed by another; scripts/sdl-part-files.test.ts fails when a `typeDefs.ts` under
 * an `api/graphql/schema` folder is not in it. Repo-relative paths.
 */
export const SDL_PART_FILES = [
  'src/composition/api/graphql/schema/typeDefs.ts',
  'src/modules/auth/api/graphql/schema/typeDefs.ts',
  'src/shared/api/graphql/schema/typeDefs.ts',
];
