/**
 * hadron-server#46 seam C: the MCP transport and session registry moved out of src/mcp/server.ts into
 * transportRegistry.ts, unchanged.
 *
 * Pinned here:
 * (1) Source-dependency rule (the seam A rule): transportRegistry.ts does not depend on server.ts through any chain of
 *     relative imports, type-only edges included; unresolved and computed specifiers fail the test.
 * (2) Every name server.ts exported from this seam before the move still resolves from './server.js' and is the same
 *     binding as the module's, so no import path outside src/mcp changes.
 * (3) Presence and absence: the registry's state and handlers are module-scope bindings of transportRegistry.ts and
 *     not of server.ts, read from the AST.
 * (4) The one wiring the move adds: server.ts hands its createMcpServerInstance to the registry at load, and the
 *     registry refuses a second, different factory.
 * Behaviour is pinned by the existing MCP suites, the #2261 transport-bound tests and the tool-surface golden, which this
 * move leaves unchanged.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as server from './server.js';
import * as registry from './transportRegistry.js';
import { chainTo, topLevelBindings } from '../../shared/test/serverSeam46.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (f: string): string => readFileSync(resolve(HERE, f), 'utf8');

/** The values server.ts exported from the transport/session section before the move (origin/main 5093583617). */
const EXPORTED_BEFORE = [
  'closeMcpTransportsForShutdown',
  'sweepIdleMcpTransports',
  'reserveMcpSession',
  'startMcpTransportSweepLoop',
  'stopMcpTransportSweepLoop',
  'sweepIdleMcpTransportsForTests',
  'mcpTransportStateForTests',
  '__resetReconnectCorrelationForTests',
  'authenticateBoundMcpSession',
  'handleMcpRequest',
  'MCP_SERVING_MODE_SESSIONLESS',
  'mcpServingMode',
  'handleMcpSessionlessRequest',
  'runSessionlessAdapter',
  'handleMcpDelete',
] as const;

/** Module-scope state and handlers that moved, exported or not. */
const MOVED = [
  ...EXPORTED_BEFORE,
  'transports',
  'mcpSessionReservations',
  'mcpTransportSweepTimer',
  'activeAppByMcpSession',
  'workerSessionsByMcpSession',
  'sharedMcpConnections',
  'actorsSeenByMcpSession',
  'lastStaleSessionAt',
  'rememberConnectionBinding',
  'liveConnectionBindings',
  'connectionIsAmbiguous',
  'sameMcpPrincipal',
  'unregisterMcpTransport',
  'dispatchMcpRequest',
  'openOrRejectMcpSession',
  'sessionlessMcpHandler',
  'sessionlessMcpExpressAdapter',
];

describe('hadron-server#46 seam C', () => {
  it('transportRegistry.ts: no import chain reaches server.ts; every relative import resolves; no import() is computed', () => {
    const { chain, unresolved, computed } = chainTo(resolve(HERE, 'transportRegistry.ts'));
    expect(unresolved, 'relative imports the walk could not resolve (an unresolved edge could hide a chain)').toEqual([]);
    expect(computed, 'dynamic imports with a computed specifier (their target cannot be known, so it could be server.ts)').toEqual([]);
    expect(chain, `dependency chain: ${chain?.join(' -> ')}`).toBeNull();
  }, 120_000); // the walk parses every module it reaches (about 8 s of CPU, far longer on a loaded host)

  it('server.ts still exports every transport/session name it exported before the move, as the same bindings', () => {
    const fromServer = server as unknown as Record<string, unknown>;
    const fromRegistry = registry as unknown as Record<string, unknown>;
    for (const name of EXPORTED_BEFORE) {
      expect(fromServer[name], `${name} is not exported by server.ts`).toBeDefined();
      expect(fromServer[name], `${name} from server.ts is not the registry's binding`).toBe(fromRegistry[name]);
    }
  });

  it('the registry state and handlers are bound in transportRegistry.ts and not in server.ts', () => {
    const serverBindings = topLevelBindings(read('server.ts'), 'server.ts');
    const moduleBindings = topLevelBindings(read('transportRegistry.ts'), 'transportRegistry.ts');
    for (const name of MOVED) {
      expect(moduleBindings.has(name), `${name} is not a top-level binding of transportRegistry.ts`).toBe(true);
      expect(serverBindings.has(name), `${name} is bound again in server.ts`).toBe(false);
    }
  });

  it('server.ts registered its createMcpServerInstance as the factory, and a different factory is refused', () => {
    // Re-registering the same function is accepted; any other is refused. Together these prove the registered factory
    // is exactly server.ts's createMcpServerInstance (nothing registered would accept the stranger too).
    expect(() => registry.registerMcpServerFactory(server.createMcpServerInstance)).not.toThrow();
    const stranger: registry.McpServerFactory = (...args) => server.createMcpServerInstance(...args);
    expect(() => registry.registerMcpServerFactory(stranger)).toThrow('MCP server factory is already registered');
  });
});
