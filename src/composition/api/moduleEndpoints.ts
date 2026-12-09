/**
 * GET /modules: the list of module endpoints this server serves (hadron-server#6153, slice Y; decision D15a of the
 * backend-module-surface discussion, Holger, turn 035: the server serves each module at a path and publishes the
 * list; a client is configured with one address and reads the list from it; a module that is not there is not in
 * the list).
 *
 * The answer, for a server that serves auth's part:
 *
 *     {"modules":{"auth":{"version":"v1","url":"/auth/v1/graphql"}}}
 *
 * - **`url` is a URL reference.** A client resolves it against the address it read the list from. Today every
 *   entry is a path on this server, so the resolved address is always under the address the client was configured
 *   with. A deployment that serves a module elsewhere would state an absolute address here; nothing does yet, and
 *   a client accepts one only when its operator allowed that address (D15a).
 * - **The bridge is not in the list.** `/graphql` serves everything until the portal and the CLI have moved
 *   (decision D15); it is not a module.
 * - **Unauthenticated, like GET /capabilities, and built the same way:** computed once at mount (the list changes
 *   only with the build), no database access, nothing read from the request and nothing echoed, cacheable with a
 *   strong ETag, rate limited per client IP with a bodiless 429. It names modules and paths, which the endpoints
 *   themselves disclose to anyone who asks them; it names no schema, and each endpoint's schema read stays behind
 *   a credential (`<path>/schema`).
 * - GET only (Express answers HEAD from it). Mounted before the global CORS middleware, which allows the portal's
 *   origin with credentials: this route answers `*` without credentials.
 */
import { createHash } from 'node:crypto';
import type { Express } from 'express';
import rateLimit from 'express-rate-limit';
import { moduleGraphqlPath, type ModuleManifest } from '../../shared/lib/moduleManifest.js';

/** Requests a minute per client IP. Generous: a client reads the list once when it starts. */
export const MODULE_ENDPOINTS_RATE_LIMIT_PER_MINUTE = 60;

export const MODULE_ENDPOINTS_PATH = '/modules';

const WINDOW_MS = 60_000;

export interface ModuleEndpointList {
  modules: Record<string, { version: string; url: string }>;
}

/** The list for these manifests: one entry for each module that states a part of the API, in the list's order. */
export function moduleEndpointList(manifests: readonly ModuleManifest[]): ModuleEndpointList {
  const modules: ModuleEndpointList['modules'] = {};
  for (const manifest of manifests) {
    const path = moduleGraphqlPath(manifest);
    if (!path || !manifest.graphql) continue;
    if (manifest.name in modules) throw new Error(`Two modules are named ${JSON.stringify(manifest.name)} in the list of modules.`);
    modules[manifest.name] = { version: manifest.graphql.version, url: path };
  }
  return { modules };
}

export function mountModuleEndpointsRoute(
  app: Express,
  manifests: readonly ModuleManifest[],
  { limitPerMinute = MODULE_ENDPOINTS_RATE_LIMIT_PER_MINUTE }: { limitPerMinute?: number } = {},
): void {
  const body = JSON.stringify(moduleEndpointList(manifests));
  const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
  const limiter = rateLimit({
    windowMs: WINDOW_MS,
    limit: limitPerMinute,
    standardHeaders: false,
    legacyHeaders: false,
    // As GET /capabilities (#1964): readable cross-origin like the 200, the same for every caller.
    handler: (_req, res) => {
      res.set({ 'Access-Control-Allow-Origin': '*', 'Retry-After': String(WINDOW_MS / 1000) }).status(429).end();
    },
  });
  app.get(MODULE_ENDPOINTS_PATH, limiter, (req, res) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=60',
      ETag: etag,
    });
    // Express answers 304 with no body from send() when the request's If-None-Match names this ETag.
    res.type('application/json').send(body);
  });
}
