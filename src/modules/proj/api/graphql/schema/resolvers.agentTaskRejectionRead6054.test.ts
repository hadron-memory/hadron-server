import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
/** #6054: assignee rejection parks the task and records its reason. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { pendingTaskWakes } from '../../../lib/agentTasks/taskWakes.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;

const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function expectCode(p: Promise<unknown>, code: string) {
  try {
    await p;
    expect.fail(`expected rejection with extensions.code=${code}`);
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe(code);
  }
}

let teamAgent: { id: string };
let app: { id: string };
let mia: { id: string };
let anne: { id: string };
let liam: { id: string };
let rook: { id: string };

const asWorker = <T>(w: { id: string }, fn: () => Promise<T>): Promise<T> => runAsActor({ workerId: w.id, agentId: teamAgent.id }, fn);
const events = (taskId: string) => db.agentTeamEvent.findMany({ where: { taskId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const row = (id: string) => db.agentTask.findUniqueOrThrow({ where: { id } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'HandBack', urn: `hb-${n}.example` } });
  const admin = await db.user.create({ data: { githubId: 2_651_000 + n, githubUsername: `hb-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 2_652_000 + n, githubUsername: `hb-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  teamAgent = { id: (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id))).id };
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `hb-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  const worker = (name: string) =>
    db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: teamAgent.id, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: mia.id },
      select: { id: true },
    });
  anne = await worker('Anne');
  liam = await worker('Liam');
  rook = await worker('Rook');
});

/** A task owned by Mia, assigned to Anne; started unless `start: false`. */
async function anneTask(opts: { start?: boolean } = {}) {
  const t = await M.createAgentTask({}, { input: { appRef: app.id, title: 'Fix the widget', assignee: { worker: anne.id } } }, ctx(mia.id));
  if (opts.start !== false) await asWorker(anne, () => M.startAgentTask({}, { taskRef: t.id }, ctx(mia.id)));
  return t as { id: string };
}

/** Bind `w` in a live session of `family`, driven now, so the event-driven matcher sees it free for work. */
async function bind(w: { id: string }, family = 'codex') {
  const now = new Date();
  await db.session.create({ data: { id: generateId(), appId: app.id, workerId: w.id, agentId: teamAgent.id, family, startedAt: now, updatedAt: now } });
}

/** The comparable state of a task row plus its events: what "nothing changed" means. */
async function snapshot(id: string) {
  const { updatedAt: _u, ...r } = await row(id);
  return { r, ev: (await events(id)).map((e) => e.id) };
}

describe('#6054 rejection reason read field', () => {
  it('stores the latest reason on the task and keeps every event and wake free of text', async () => {
    const t = await anneTask({ start: false });
    const reject = (text: string, code: string) => asWorker(anne, () => M.rejectAgentTask({}, { taskRef: t.id, reason: { code, text } }, ctx(mia.id)));
    await reject('first private reason', 'REFUSED');
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    await server.start();
    const query = `query($t: ID!) { agentTask(ref: $t) { id rejection { code text rejectedAt } } }`;
    try {
      const read = async (c: Context) => {
        const res = await server.executeOperation({ query, variables: { t: t.id } }, { contextValue: c });
        if (res.body.kind !== 'single') throw new Error('expected single result');
        expect(res.body.singleResult.errors).toBeUndefined();
        return res.body.singleResult.data?.agentTask as any;
      };
      expect(await read(ctx(mia.id))).toMatchObject({ rejection: { code: 'REFUSED', text: 'first private reason', rejectedAt: expect.any(String) } });
      const outsider = await db.user.create({ data: { githubId: 7_000_000 + Math.floor(Math.random() * 1_000_000), roles: ['READER'] } });
      expect(await read(ctx(outsider.id))).toBeNull();
      await M.assignAgentTask({}, { taskRef: t.id, assignee: { worker: anne.id } }, ctx(mia.id));
      await reject('second private reason', 'DUPLICATE');
      expect(await read(ctx(mia.id))).toMatchObject({ rejection: { code: 'DUPLICATE', text: 'second private reason', rejectedAt: expect.any(String) } });
      const rejected = (await events(t.id)).filter(e => e.type === 'task.rejected');
      expect(rejected.map(e => (e.payload as any).code)).toEqual(['refused', 'duplicate']);
      expect(JSON.stringify(await events(t.id))).not.toContain('private reason');
    } finally { await server.stop(); }
  });
});
