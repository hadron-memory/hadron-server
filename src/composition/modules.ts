/**
 * The one list of modules (hadron-server#6153, slice Y; decision D7). The composition builds the server from the
 * manifests named here: the whole schema that /graphql serves, each module's own endpoint, and the published list
 * of those endpoints. A module that has no manifest yet is still composed by name, in the files that import it.
 */
import type { ModuleManifest } from '../shared/lib/moduleManifest.js';
import { authModule } from '../modules/auth/module.js';

/** Each manifest under its module's name, with its exact types. */
export const moduleManifests = { auth: authModule } as const;

/** The same manifests as a list, lowest module first. */
export const modules: readonly ModuleManifest[] = Object.values(moduleManifests);
