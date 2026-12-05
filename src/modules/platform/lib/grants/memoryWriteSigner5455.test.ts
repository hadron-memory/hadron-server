/**
 * #5455 coverage pins (Notes 10 and 11 of #5447's blind review), for the SIGNER of a `memory.write` grant
 * (`requireActionIssuer`, rule MEMORY_WRITE_APPROVER):
 *  - an organization value is refused at signing, for an OWNER of that organization too (creation refuses it as well, pinned in
 *    src/api/graphql/schema/resolvers.memoryWriteGrant5404.test.ts); `memory.read` admits that form, so the control is the same OWNER on it;
 *  - a worker (request actor or session row), a headless run and an App key cannot sign, however much authority their user id carries.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import type { Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { upsertPlatformActions } from './actions.js';
import { requireActionIssuer } from './issuers.js';
import { seedWorld, type World } from './grantFixtures3668.js';

let w: World;
let admin: string;
let kb: { id: string };
const ctxOf = (userId: string, extra: Record<string, unknown> = {}) => ({ db, userId, roles: [], ...extra }) as unknown as Context;
const outcome = (p: Promise<unknown>) => p.then(() => 'OK', (e: any) => e?.extensions?.code ?? String(e));

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  w = await seedWorld();
  admin = (await db.user.create({ data: { handle: `adm-${generateId().slice(-6)}` } })).id;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: admin, role: 'OWNER' } });
  kb = await db.memory.create({
    data: { name: 'kb', urn: `${w.orgUrn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: w.orgId } as never,
  });
});

describe('#5455: who may sign a memory.write grant', () => {
  it('control: an organization OWNER signs a grant naming the organization\'s memory', async () => {
    expect(await outcome(requireActionIssuer(ctxOf(admin), 'memory.write', w.appId, { memory: kb.id, prefix: '*' }))).toBe('OK');
  });

  it('an organization value is refused at signing, for an OWNER of that organization; memory.read admits it', async () => {
    expect(await outcome(requireActionIssuer(ctxOf(admin), 'memory.write', w.appId, { memory: w.orgId, prefix: '*' }))).toBe('FORBIDDEN');
    expect(await outcome(requireActionIssuer(ctxOf(admin), 'memory.write', w.appId, { memory: [w.orgId], prefix: '*' }))).toBe('FORBIDDEN');
    expect(await outcome(requireActionIssuer(ctxOf(admin), 'memory.read', w.appId, { memory: w.orgId }))).toBe('OK');
  });

  const values = () => ({ memory: kb.id, prefix: '*' });
  it('a worker-bound request actor cannot sign, whatever user id it carries', async () => {
    expect(await outcome(runAsActor({ workerId: w.workerId, agentId: w.agentId }, () => requireActionIssuer(ctxOf(admin), 'memory.write', w.appId, values())))).toBe('FORBIDDEN');
  });
  it('a session that names a worker cannot sign', async () => {
    expect(await outcome(requireActionIssuer(ctxOf(admin, { sessionId: w.sessionId }), 'memory.write', w.appId, values()))).toBe('FORBIDDEN');
  });
  it('a headless run principal cannot sign', async () => {
    expect(await outcome(requireActionIssuer(ctxOf(admin, { clientId: 'run:abc' }), 'memory.write', w.appId, values()))).toBe('FORBIDDEN');
  });
  it('an App key cannot sign', async () => {
    expect(await outcome(requireActionIssuer(ctxOf(admin, { appKeyId: generateId() }), 'memory.write', w.appId, values()))).toBe('FORBIDDEN');
  });
});
