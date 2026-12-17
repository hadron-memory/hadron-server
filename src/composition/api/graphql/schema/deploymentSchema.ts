import { Kind, parse, print, visit } from 'graphql';
import { typeDefs } from './typeDefs.js';
import { resolvers } from './resolvers.js';
import { extendedRootTypes, moduleSchemaParts } from './moduleSchema.js';
import { moduleGraphqlPath, type ModuleGraphql, type ModuleManifest } from '../../../../shared/lib/moduleManifest.js';
import { SERVER_INFO_SWITCH_FIELDS, serverInfoFieldPresence, signingSurfacePolicy } from '../../../../modules/auth/lib/signing/surface.js';

const signingTypes = new Set([
  'SecretChangeRequest',
  'SigningRequestState', 'SignatureState', 'SigningRequester',
  'SigningRequest', 'SigningRequestsPage', 'NodeSignature', 'NodeSignatureStatus',
  // #3649 slice B: grant signing rides the same switch (ruling 0255, item 17).
  'GrantSigningRequestState', 'GrantSigningRequest',
  // #5001: a selection of grants signed with one touch rides the same switch.
  'GrantSigningSelectionState', 'GrantSigningSelection',
  // #3690 PR 2: creating a grant rides the same switch, so none can be made where it could not be signed.
  'CreateGrantInput', 'IssueSecretReadClientInput', 'SecretReadClientIssued', 'SecretRevealed',
  // #3649 slice D: Grant.signatureStatus goes with them (its type is in this set).
  'GrantSignatureState', 'GrantSignature', 'GrantSignatureStatus',
]);

/** #1631 PR3: the owner's passkey records, a registration-switch read (#1895). */
const registrationTypes = new Set(['PasskeyCredential', 'PasskeyWindow', 'PasskeyCancelRecord']);

/*
 * #6656, Holger's ruling on QMW (2026-12-15; cor:sec:060:02): with signing off, SEEING a secret stops and USING one carries on.
 * `revealSecret`, `issueSecretReadClient` and the types here are removed below, and the passkey reveal page is not mounted. Rows of
 * secret read clients signed while signing was on stay, and an active `secret.use` client still works in `web_request`:
 * `prepareSecretUse` does not read the switch and `web_request` is not in `SIGNING_GATED_TOOLS`. That is the decision, not a gap:
 * do not add a signing check to the use path. Pinned by secretUseWiring4775.test.ts ('#6656') and resolvers.readClientsBC3998.test.ts.
 */

/** #1918: public-reference generators consume the same per-flag field data. */
export const capabilityFields: Readonly<Record<string, Readonly<Record<string, 'signing' | 'registration'>>>> = {
  ServerInfo: SERVER_INFO_SWITCH_FIELDS,
  Mutation: { createGrant: 'signing', setSecretProtected: 'signing', withdrawSecretChangeRequest: 'signing', issueSecretReadClient: 'signing', revealSecret: 'signing' },
};

/** #1895: Apollo execution, introspection and SDL discovery share this schema.
 * Remove the feature before validation, rather than inventing an off-state
 * error that differs from an absent field. Deployment switches require restart.
 */
export function deploymentSchema() {
  return pruneForDeployment({ typeDefs, resolvers });
}

/**
 * #6153 (slice Y): a module's own endpoint is pruned by the same switches as the whole schema, by this one function,
 * so a field a deployment switch removes from /graphql is not served at /<module>/<version>/graphql either.
 */
export function moduleDeploymentSchema(graphql: ModuleGraphql) {
  // The part is pruned first, so its bare root types are decided on what is left (#6362).
  return moduleSchemaParts({ ...graphql, ...pruneForDeployment(graphql) });
}

/**
 * The module endpoints this deployment serves. A module whose every root field the switches turn off gets none: GraphQL
 * has no schema without a root field, so its endpoint is absent, as each of its fields is at /graphql (#6362).
 */
export function moduleEndpoints(manifests: readonly ModuleManifest[]) {
  return manifests.flatMap((manifest) => {
    const path = moduleGraphqlPath(manifest);
    if (!path || !manifest.graphql) return [];
    const parts = moduleDeploymentSchema(manifest.graphql);
    // A part that never declared a root is a mistake, not a switch: it is mounted, and refuses the start.
    const switchedOff = extendedRootTypes(manifest.graphql.typeDefs).length > 0 && extendedRootTypes(parts.typeDefs).length === 0;
    return switchedOff ? [] : [{ path, ...parts }];
  });
}

/** The schema text and resolvers given, without the types and fields this deployment's switches turn off. */
export function pruneForDeployment<R extends Record<string, unknown>>({ typeDefs, resolvers }: { typeDefs: string; resolvers: R }): { typeDefs: string; resolvers: R } {
  const policy = signingSurfacePolicy();
  const present = serverInfoFieldPresence(policy);
  // A module's part may be empty text, which is nothing to prune and does not parse.
  if ((policy.signing && policy.registration) || !typeDefs.trim()) return { typeDefs, resolvers };
  const removedFields = new Map<string, Set<string>>();
  const document = visit(parse(typeDefs), {
    // An `extend type` block whose every field a switch removed is removed with them: printed empty, it would not parse.
    leave(node) {
      if (node.kind === Kind.OBJECT_TYPE_EXTENSION && !node.fields?.length && !node.interfaces?.length && !node.directives?.length) return null;
      return undefined;
    },
    enter(node, _key, parent, _path, ancestors) {
      if (!policy.signing && 'name' in node && node.name && node.kind !== Kind.FIELD_DEFINITION && signingTypes.has(node.name.value)) return null;
      if (!policy.registration && 'name' in node && node.name && node.kind !== Kind.FIELD_DEFINITION && registrationTypes.has(node.name.value)) return null;
      if (node.kind !== Kind.FIELD_DEFINITION) return;
      let type = node.type;
      while (type.kind !== Kind.NAMED_TYPE) type = type.type;
      const owner = [...ancestors, parent].reverse().find(item => item && !Array.isArray(item) && 'kind' in item && (item.kind === Kind.OBJECT_TYPE_DEFINITION || item.kind === Kind.OBJECT_TYPE_EXTENSION));
      const capabilityFlag = owner && !Array.isArray(owner) && 'name' in owner && owner.name
        ? capabilityFields[owner.name.value]?.[node.name.value] : undefined;
      // ServerInfo's presence comes from the same function the resolver uses (#4068); other owners read the switch.
      const capabilityOff = capabilityFlag !== undefined
        && (owner && !Array.isArray(owner) && 'name' in owner && owner.name?.value === 'ServerInfo'
          ? !present[node.name.value as keyof typeof present] : !policy[capabilityFlag]);
      const registrationOff = !policy.registration && registrationTypes.has(type.name.value);
      if (!capabilityOff && !registrationOff && (policy.signing || !signingTypes.has(type.name.value))) return;
      if (owner && !Array.isArray(owner) && 'name' in owner && owner.name) {
        const fields = removedFields.get(owner.name.value) ?? new Set<string>();
        fields.add(node.name.value);
        removedFields.set(owner.name.value, fields);
      }
      return null;
    },
  });
  const filtered = Object.fromEntries(Object.entries(resolvers)
    .filter(([name]) => (policy.signing || !signingTypes.has(name)) && (policy.registration || !registrationTypes.has(name)))
    .map(([name, fields]) => [name, removedFields.has(name)
      ? Object.fromEntries(Object.entries(fields as Record<string, unknown>).filter(([field]) => !removedFields.get(name)!.has(field)))
      : fields]));
  return { typeDefs: print(document), resolvers: filtered as unknown as R };
}
