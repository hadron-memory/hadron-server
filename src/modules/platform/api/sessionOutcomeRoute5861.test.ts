/**
 * #5861 item 2 — the REAL `POST /sessions/:id/outcome` route (src/server.ts, through `createServer`), pinned for the
 * `JSON_KEY_RESERVED` refusal. The REST describe of resolvers.jsonKeyReservedMore5733.test.ts mounts its own handler on
 * `recordSessionOutcome`, so a regression in the route itself (it stops passing `outcomeMeta`, or judges the key before
 * the caller's access check) would pass there. Here: an unauthorised caller keeps today's answer whatever the JSON holds,
 * an authorised caller with a `__proto__` key gets 400 JSON_KEY_RESERVED with the path and no write, a clean body gets 200.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from '../../../composition/server.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { signJwt } from '../../auth/auth/jwt.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';

const SECRET = 'SECRETVALUE5861R';
let server: Server | undefined;
let base: string;
let sessionId: string;
let memberToken: string;
let outsiderToken: string;

beforeEach(async () => {
  await cleanDb(db);
  const { org } = await createDbOrgAndGraph(db, { orgName: 'so-org', graphName: 'so' });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'so-app', urn: `${org.urn}:so-app` } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'so-agent', urn: `${org.urn}:so-agent` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const member = await db.user.create({ data: { handle: 'so-member', roles: ['READER'] } });
  const outsider = await db.user.create({ data: { handle: 'so-outsider', roles: ['READER'] } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Anne', slug: 'anne', heldByUserId: member.id } });
  sessionId = (await db.session.create({ data: { id: generateId(), appId: app.id, workerId: worker.id, agentId: agent.id, userId: member.id }, select: { id: true } })).id;
  memberToken = await signJwt({ sub: member.id, roles: ['READER'] });
  outsiderToken = await signJwt({ sub: outsider.id, roles: ['READER'] });
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
});

const post = async (token: string | null, rawBody: string) => {
  const res = await fetch(`${base}/sessions/${sessionId}/outcome`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: rawBody,
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};
const CLEAN = '{"outcome":0.5,"outcomeMeta":{"note":"fine"}}';
const PROTO = `{"outcome":0.5,"outcomeMeta":{"list":[{"ok":1},{"__proto__":{"p":"${SECRET}"}}]}}`;
const stored = () => db.session.findUniqueOrThrow({ where: { id: sessionId }, select: { outcome: true, outcomeMeta: true } });

describe('#5861 POST /sessions/:id/outcome through createServer', () => {
  it('an unauthorised caller keeps today\'s answer whatever the JSON holds', async () => {
    const anon = await post(null, CLEAN);
    expect(anon.status).toBe(401);
    expect(await post(null, PROTO)).toEqual(anon);
    const outsider = await post(outsiderToken, CLEAN);
    expect(outsider.status).toBe(403);
    expect(await post(outsiderToken, PROTO)).toEqual(outsider);
    expect(await stored()).toEqual({ outcome: null, outcomeMeta: null });
  });

  it('an authorised caller with a __proto__ key gets 400 JSON_KEY_RESERVED with the path, and nothing is written', async () => {
    const res = await post(memberToken, PROTO);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'JSON_KEY_RESERVED', path: 'outcomeMeta.list[1].__proto__' });
    expect(String(res.body.error)).toContain('outcomeMeta.list[1].__proto__');
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(await stored()).toEqual({ outcome: null, outcomeMeta: null });
  });

  it('a clean body gets 200 and is stored', async () => {
    expect(await post(memberToken, CLEAN)).toEqual({ status: 200, body: { ok: true } });
    expect(await stored()).toEqual({ outcome: 0.5, outcomeMeta: { note: 'fine' } });
  });

  it('a deep path is bounded on the route: at most 256 units, ending in __proto__, the same text in error and path', async () => {
    const deep = `{"outcome":0.5,"outcomeMeta":${'{"level":'.repeat(200)}{"__proto__":1}${'}'.repeat(200)}}`;
    const res = await post(memberToken, deep);
    expect(res.status).toBe(400);
    const path = String(res.body.path);
    expect(path.length).toBeLessThanOrEqual(256);
    expect(path.endsWith('.__proto__')).toBe(true);
    expect(String(res.body.error)).toContain(path);
  });
});
