/**
 * #6153 — `Query.installMemory`'s record gate, pinned for an EXISTING install memory, through the composed resolver.
 *
 * The resolver moved from core to platform (`resolvers.query.installMemory.ts`); with its `canReadMemoryRecord` removed,
 * the lifecycle and appRef-door tests still passed. These cases fail if the gate goes, or if the memory is returned
 * before it. The callers follow the decision table's `gRec` column on `install:app1`
 * (src/composition/test/accessGateDecisions6153.golden.txt): admitted are the App's members, the organization's
 * contributors and its admins; refused are an organization READER, a user of no organization, the App's own pure key and
 * an anonymous caller. A refused caller gets exactly what any caller gets for a target that names no install memory
 * (an Agent the App has not customised, or an Agent ref that names nothing): null, so the answer is no existence oracle.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Request } from 'express';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveAuthContext } from '../../../lib/requestSessionBinding.js';


const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

const userCtx = (userId: string) => ({ db, userId, roles: [], clientId: `user:${userId}` }) as unknown as Context;
const anonCtx = () => ({ db, roles: [] }) as unknown as Context;
const bearerReq = (token: string): Request =>
  ({ headers: { authorization: `Bearer ${token}` }, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } }) as unknown as Request;

/** The whole answer of one call: the value, or the error's class, code and message. */
async function answer(ctx: Context, target: { appRef: string; agentRef: string }): Promise<unknown> {
  try {
    return { value: await Q.installMemory({}, target, ctx) };
  } catch (err) {
    const e = err as { name?: string; message?: string; extensions?: { code?: unknown } };
    return { error: { name: e.name, code: e.extensions?.code ?? null, message: e.message } };
  }
}

let f: Awaited<ReturnType<typeof fixture>>;

async function fixture() {
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'rg-org', urn: 'rg-org' } })).id;
  const otherOrgId = (await db.organization.create({ data: { id: generateId(), name: 'rg-other', urn: 'rg-other' } })).id;
  const user = async (name: string) => db.user.create({ data: { id: generateId(), name } });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'Team Agent', urn: `${orgId}:rg-agent`, organizationId: orgId } });
  const plainAgent = await db.agent.create({ data: { id: generateId(), name: 'Plain Agent', urn: `${orgId}:rg-plain`, organizationId: orgId } });
  const { app, rawKey } = await createDbAppWithKey(db, 'rg-app', orgId);
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppAgent(db, app.id, plainAgent.id);
  const admin = await user('admin'); await db.orgMember.create({ data: { organizationId: orgId, userId: admin.id, role: 'ADMIN' } });
  const member = await user('member'); await createDbAppMember(db, app.id, member.id, 'member');
  const contributor = await user('contributor'); await db.orgMember.create({ data: { organizationId: orgId, userId: contributor.id, role: 'CONTRIBUTOR' } });
  const reader = await user('reader'); await db.orgMember.create({ data: { organizationId: orgId, userId: reader.id, role: 'READER' } });
  const outsider = await user('outsider'); await db.orgMember.create({ data: { organizationId: otherOrgId, userId: outsider.id, role: 'CONTRIBUTOR' } });
  const nobody = await user('nobody');
  const install = { appRef: app.id, agentRef: agent.id };
  // The admin's first customisation creates the install memory (#2044 lazy creation).
  const node = await M.createNode({}, { input: { install, loc: 'prompts:lane', name: 'Lane', content: 'replacement' } }, userCtx(admin.id));
  const appKeyCtx = { db, ...(await resolveAuthContext(bearerReq(rawKey), db)), credentialStatus: 'authenticated' } as unknown as Context;
  return {
    app, agent, admin, member, contributor, reader, outsider, nobody, install, appKeyCtx,
    installMemoryId: node.memoryId as string,
    /** Targets that name no install memory: an installed Agent the App never customised, and an Agent ref that names nothing. */
    namesNothing: [{ appRef: app.id, agentRef: plainAgent.id }, { appRef: app.id, agentRef: generateId() }],
  };
}

beforeEach(async () => {
  await cleanDb(db);
  f = await fixture();
});

describe('#6153 Query.installMemory record gate on an existing install memory', () => {
  it('the install memory exists (the fixture is not vacuous)', async () => {
    const row = await db.memory.findUnique({ where: { id: f.installMemoryId } });
    expect(row).toMatchObject({ class: 'system', isInstallMemory: true, appId: f.app.id, installOfAgentId: f.agent.id, deletedAt: null });
  });

  it.each(['admin', 'member', 'contributor'] as const)('an admitted reader (%s) gets the memory', async (who) => {
    const got = await Q.installMemory({}, f.install, userCtx(f[who].id));
    expect(got?.id).toBe(f.installMemoryId);
  });

  it.each(['reader', 'outsider', 'nobody'] as const)('a refused user (%s) gets null, the same whole answer as a target that names nothing', async (who) => {
    const ctx = userCtx(f[who].id);
    const existing = await answer(ctx, f.install);
    expect(existing).toEqual({ value: null });
    for (const target of f.namesNothing) expect(await answer(ctx, target)).toEqual(existing);
    // An admitted caller gets the same null for the targets that name nothing, so null carries no existence bit.
    for (const target of f.namesNothing) expect(await answer(userCtx(f.admin.id), target)).toEqual(existing);
  });

  it("the App's own pure key is refused: null, the same whole answer as a target that names nothing", async () => {
    expect(f.appKeyCtx.appId).toBe(f.app.id);
    expect(f.appKeyCtx.userId ?? null).toBeNull();
    const existing = await answer(f.appKeyCtx, f.install);
    expect(existing).toEqual({ value: null });
    for (const target of f.namesNothing) expect(await answer(f.appKeyCtx, target)).toEqual(existing);
  });

  it('an anonymous caller is refused: null, the same whole answer as a target that names nothing', async () => {
    const existing = await answer(anonCtx(), f.install);
    expect(existing).toEqual({ value: null });
    for (const target of f.namesNothing) expect(await answer(anonCtx(), target)).toEqual(existing);
  });
});
