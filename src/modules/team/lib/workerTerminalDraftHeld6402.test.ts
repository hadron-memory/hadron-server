/**
 * #6402 (hadron-cli#3782) — `WorkerTerminalReason` gains `draft_held`: the host holds a chat delivery because the
 * prompt holds a draft. One new closed reason and nothing else (Holger ruled QGO B: the roster shows the hold, no
 * alarm): accepted with `locked` or `dark`, as every reason is, and refused for `busy` and `idle`.
 *
 * Holding a draft means an agent IS on the terminal, so the reason stays out of `AGENT_ABSENT_REASONS`; that decision
 * is pinned by the table in desiredStartAlreadyRunning4933.test.ts.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError, buildASTSchema, parse } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { randomBytes } from 'node:crypto';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../auth/middleware/auth.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { deploymentSchema } from '../../../composition/api/graphql/schema/deploymentSchema.js';
import { joinHostForKey } from '../test/agentTeamHost.js';
import { TERMINAL_REASONS } from './workerTerminal.js';

const M = resolvers.Mutation as any;

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let app: { id: string };
let manager: { id: string };
let kit: { id: string };
let hostCtx: Context;

// Report times strictly increase within a test, so acceptance never rests on two `new Date()` calls differing.
let clock = 0;
const NOW = () => new Date((clock += 1000));
const rep = (status: string, reason: string | null) => ({
  worker: kit.id, status, prompt: 'not_empty', reason, lastTurnAt: null, checkedAt: NOW(),
});
const send = (report: unknown) => M.setHostWorkerTerminals({}, { input: { appRef: app.id, reports: [report] } }, hostCtx);
const stored = () => db.worker.findUniqueOrThrow({ where: { id: kit.id }, select: { terminal: true } }).then((w) => w.terminal as any);
const rawWrite = (v: unknown) => db.$executeRaw`UPDATE workers SET terminal = ${JSON.stringify(v)}::jsonb WHERE id = ${kit.id}`;
const row = (status: string) => ({
  host: { id: 'orca1', label: 'Orca' }, status, prompt: 'not_empty', reason: 'draft_held',
  lastTurnAt: null, checkedAt: new Date().toISOString(), reportedAt: new Date().toISOString(),
});

beforeEach(async () => {
  clock = Date.now() - 50_000;
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Drafts', urn: `dft-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 82_000_000 + n, githubUsername: `dft-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(manager.id));
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  kit = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Kit', slug: 'kit' }, select: { id: true } });
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label: 'orca1' }, select: { id: true } });
  hostCtx = { db, appId: app.id, appKeyId: key.id, organizationId: org.id, roles: [] } as Context;
  await joinHostForKey(db, key.id, 'orca1');
  await M.grantAppKeyScope({}, { id: key.id, scope: 'host:operate', hostId: 'orca1' }, ctx(manager.id));
  await M.registerHost({}, { input: { appRef: app.id, label: 'Orca One', pollIntervalSeconds: 60, workers: [{ worker: kit.id, family: 'glm' }] } }, hostCtx);
});

describe('#6402 setHostWorkerTerminals takes draft_held as it takes every reason', () => {
  it.each(['locked', 'dark'])('stores it with status %s', async (status) => {
    const r = await send(rep(status, 'draft_held'));
    expect(r.refused).toEqual([]);
    expect(r.stored).toHaveLength(1);
    expect(await stored()).toMatchObject({ status, reason: 'draft_held' });
  });

  it.each(['busy', 'idle'])('refuses it with status %s', async (status) => {
    const error = await send(rep(status, 'draft_held')).then(() => null, (e: GraphQLError) => e);
    expect(error?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(await stored()).toBeNull();
  });
});

describe('#6402 the CHECK on workers.terminal (a write that bypasses the resolver)', () => {
  it.each(['locked', 'dark'])('admits draft_held with status %s', async (status) => {
    await expect(rawWrite(row(status))).resolves.toBe(1);
    expect((await stored()).reason).toBe('draft_held');
  });

  it.each(['busy', 'idle'])('refuses draft_held with status %s', async (status) => {
    await expect(rawWrite(row(status))).rejects.toThrow(/chk_workers_terminal_shape/);
  });
});

describe('#6402 the reason reads where no_screen does, through the assembled schema', () => {
  it('the SDL lists it, and the enum literal goes in and comes back on Worker.terminal and the roster', async () => {
    const sdl = (buildASTSchema(parse(typeDefs)).getType('WorkerTerminalReason') as any).getValues().map((v: { name: string }) => v.name);
    expect(sdl).toContain('draft_held');
    expect([...sdl].sort()).toEqual([...TERMINAL_REASONS].sort());

    const wired = deploymentSchema();
    const server = new ApolloServer<Context>({ typeDefs: wired.typeDefs, resolvers: wired.resolvers });
    await server.start();
    const run = async (query: string, contextValue: Context, variables: Record<string, unknown>) => {
      const r = await server.executeOperation({ query, variables }, { contextValue });
      if (r.body.kind !== 'single') throw new Error('expected a single result');
      expect(r.body.singleResult.errors).toBeUndefined();
      return r.body.singleResult.data as any;
    };
    try {
      const set = await run(`mutation($app: String!, $kit: String!, $at: DateTime!) {
        setHostWorkerTerminals(input: { appRef: $app, reports: [
          { worker: $kit, status: locked, prompt: not_empty, reason: draft_held, checkedAt: $at }
        ] }) { refused { worker } }
      }`, hostCtx, { app: app.id, kit: kit.id, at: NOW().toISOString() });
      expect(set.setHostWorkerTerminals.refused).toEqual([]);
      const read = await run(`query($kit: ID!, $app: ID!) {
        worker(ref: $kit) { terminal { status reason } }
        teamRoster(appRef: $app) { workers { worker { id } terminal { status reason } } }
      }`, ctx(manager.id), { kit: kit.id, app: app.id });
      const expected = { status: 'locked', reason: 'draft_held' };
      expect(read.worker.terminal).toEqual(expected);
      expect(read.teamRoster.workers.find((w: { worker: { id: string } }) => w.worker.id === kit.id)?.terminal).toEqual(expected);
    } finally {
      await server.stop();
    }
  });
});
