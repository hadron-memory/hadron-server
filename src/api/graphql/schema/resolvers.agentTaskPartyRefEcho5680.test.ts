/**
 * #5680 — the TASK_OWNER_INVALID / TASK_ASSIGNEE_INVALID refusal must not quote or relay the ref the caller sent,
 * in its message or its extensions (cor:api:140:01, Decided: Holger, answer A on #5225). Codes are unchanged.
 * Every door goes through `resolveParty`: create (owner, assignee), assign and reassign.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from './resolvers.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(GraphQLError); return e as GraphQLError; }
  return expect.fail('expected a refusal');
}

let app: { id: string };
let otherApp: { id: string };
let member: { id: string };
let outsider: { id: string; handle: string | null };
let agentId: string;

const UNKNOWN_WORKER = 'Zorblax-Ghost-5680';
const UNKNOWN_USER = 'nobody-5680-handle';

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'pe-org', urn: `pe-org-${suffix}.com` } });
  const mkUser = (n: number, handle?: string) => db.user.create({
    data: { id: generateId(), githubId: 98_500 + n, githubUsername: `pe-${n}-${suffix}`, roles: ['READER'], ...(handle ? { handle } : {}) },
    select: { id: true, handle: true },
  });
  const admin = await mkUser(1);
  member = await mkUser(2);
  outsider = await mkUser(3, `out-${suffix.replace(/[^a-z0-9]/gi, '')}`);
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name: 'Anne', slug: 'anne' } });
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: otherApp.id, agentId, name: 'Zed', slug: 'zed' } });
});

const create = (input: Record<string, unknown>) =>
  M.createAgentTask({}, { input: { appRef: app.id, title: 'T', ...input } }, ctx(member.id));

/** The refusal carries its code, and neither its message nor any extension holds the ref the caller sent. */
function expectNoEcho(e: GraphQLError, code: string, refs: string[]) {
  expect(e.extensions?.code).toBe(code);
  expect(e.extensions).not.toHaveProperty('ref');
  const wire = JSON.stringify({ message: e.message, extensions: e.extensions });
  for (const r of refs) expect(wire.toLowerCase()).not.toContain(r.toLowerCase());
}

describe('#5680 the party refusals never quote the ref', () => {
  it.each<[string, string, () => Record<string, unknown>, () => string[]]>([
    ['create owner, unknown worker', 'TASK_OWNER_INVALID', () => ({ owner: { worker: UNKNOWN_WORKER } }), () => [UNKNOWN_WORKER]],
    ['create owner, unknown user', 'TASK_OWNER_INVALID', () => ({ owner: { user: `@${UNKNOWN_USER}` } }), () => [UNKNOWN_USER]],
    ['create owner, other-App worker', 'TASK_OWNER_INVALID', () => ({ owner: { worker: 'Zed' } }), () => ['Zed']],
    ['create owner, non-participant', 'TASK_OWNER_INVALID', () => ({ owner: { user: outsider.id } }), () => [outsider.id]],
    ['create assignee, unknown worker', 'TASK_ASSIGNEE_INVALID', () => ({ assignee: { worker: UNKNOWN_WORKER } }), () => [UNKNOWN_WORKER]],
    ['create assignee, non-participant by handle', 'TASK_ASSIGNEE_INVALID', () => ({ assignee: { user: outsider.handle } }), () => [outsider.handle as string]],
  ])('%s', async (_n, code, input, refs) => {
    expectNoEcho(await refusal(create(input())), code, refs());
  });

  it('assign and reassign', async () => {
    const t = await create({});
    expectNoEcho(
      await refusal(M.assignAgentTask({}, { taskRef: t.id, assignee: { worker: UNKNOWN_WORKER } }, ctx(member.id))),
      'TASK_ASSIGNEE_INVALID', [UNKNOWN_WORKER],
    );
    const s = await create({ assignee: { worker: 'Anne' } });
    await db.agentTask.update({ where: { id: s.id }, data: { status: 'started' } as any }).catch(() => undefined);
    const e = await refusal(M.reassignAgentTask({}, { taskRef: s.id, assignee: { user: UNKNOWN_USER } }, ctx(member.id)));
    expectNoEcho(e, 'TASK_ASSIGNEE_INVALID', [UNKNOWN_USER]);
  });
});
