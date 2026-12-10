/**
 * A module's manifest: what the module contributes to a server (#6153; decision D7 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`, Holger, turn 031: a typed
 * manifest per module, one list of modules in the composition, and the providing module fills the manifest itself).
 *
 * A module writes its manifest in its own `module.ts`. The composition reads the manifests from its one list
 * (`src/composition/modules.ts`) and builds the server from them; it does not import a module's resolver files by
 * name. The manifest states today:
 *
 * | Field | What it is |
 * |---|---|
 * | `name` | The module's name, as in `src/modules/<name>`; it is the first part of the endpoint's path |
 * | `graphql` | The module's part of the public API (decisions D15 and D15a): the version of that part, its part of the schema text, and the resolvers of exactly that part |
 *
 * What the schema part may hold: the module's own types, and the queries and mutations it answers, written as
 * `extend type Query` and `extend type Mutation`. It may name a type of a module below it, never one above it: a
 * field that points upward is added by the upper module with `extend type`, so a module's own endpoint does not
 * have it. The scalars come from the schema base (`shared/api/graphql/schema/typeDefs.ts`).
 *
 * Further contributions (MCP tools, routes, timed jobs, start checks) get a field here when the first module's
 * move needs one; none is declared before it is used.
 *
 * `shared` holds this because it belongs to no module. It imports nothing.
 */

/** A resolver map: type name to field name to resolver, or a scalar's implementation. */
export type ModuleResolvers = Readonly<Record<string, unknown>>;

/** A module's part of the GraphQL API. */
export interface ModuleGraphql<R extends ModuleResolvers = ModuleResolvers> {
  /** The version of this part of the API, as it stands in the endpoint's path (`v1`). */
  readonly version: string;
  /** The module's part of the schema text. */
  readonly typeDefs: string;
  /** The resolvers of that part, and of nothing else. */
  readonly resolvers: R;
}

export interface ModuleManifest<R extends ModuleResolvers = ModuleResolvers> {
  readonly name: string;
  readonly graphql?: ModuleGraphql<R>;
}

/** One path segment: lower-case letters and digits, starting with a letter. */
const SEGMENT = /^[a-z][a-z0-9]*$/;

/**
 * States a module's manifest. The manifest is returned as given, with its exact types, so the composition reads a
 * module's resolvers with the types the module wrote. Refuses a name or a version that could not stand in a path.
 */
export function defineModule<const M extends ModuleManifest>(manifest: M): M {
  if (!SEGMENT.test(manifest.name)) throw new Error(`A module's name must be one lower-case path segment: ${JSON.stringify(manifest.name)}`);
  if (manifest.graphql && !SEGMENT.test(manifest.graphql.version)) {
    throw new Error(`Module ${manifest.name}: the API version must be one lower-case path segment: ${JSON.stringify(manifest.graphql.version)}`);
  }
  return manifest;
}

/** The path a module's part of the API is served at (decision D15a): `/<name>/<version>/graphql`. */
export function moduleGraphqlPath(manifest: ModuleManifest): string | null {
  return manifest.graphql ? `/${manifest.name}/${manifest.graphql.version}/graphql` : null;
}

/** The paths of every module in the list that states a part of the API. */
export function moduleGraphqlPaths(manifests: readonly ModuleManifest[]): string[] {
  return manifests.map(moduleGraphqlPath).filter((path): path is string => path !== null);
}
