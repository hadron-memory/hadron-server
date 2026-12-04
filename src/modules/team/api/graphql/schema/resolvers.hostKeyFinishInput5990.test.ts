/**
 * #5990 (cor:agt:070:07, "every call counts as a use, refused calls included"): `finishAgentTask` judges its input before
 * `mutateTask`, where a host key's task-write refusals are recorded, so a host key refused for its input left no row.
 * Each pin: exactly one `task_write` row carrying the call's own code, no count, and the task unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { TASK_EVIDENCE_MAX, TASK_SUMMARY_MAX } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;

let org: { id: string; urn: string };
let app: { id: string };
let manager: { id: string };
let hostKey: { id: string };
let plainKey: { id: string };
let taskId: string;

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }): Context => ({ db, appId: app.id, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const personCtx = (): Context => ({ db, userId: manager.id, roles: ['READER'] }) as Context;
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Fin', urn: `fin5990-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 59 * 1_000_000 + n, githubUsername: `fin-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  hostKey = await mkKey(app.id, 'orca1');
  plainKey = await mkKey(app.id, 'plain');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, personCtx());
  taskId = (await M.createAgentTask({}, { input: { appRef: app.id, title: 'T', closeSessionWhenDone: false } }, personCtx())).id;
  await db.hostKeyUse.deleteMany({});
});

/** Every input refusal `finishAgentTask` raises before `mutateTask`. */
const BAD: Array<[string, Record<string, unknown>]> = [
  ['an outcome that is not one word', { outcome: 'not one word' }],
  ['an empty outcome', { outcome: '  ' }],
  ['a summary over the limit', { outcome: 'succeeded', summary: 'x'.repeat(TASK_SUMMARY_MAX + 1) }],
  ['evidence over the limit', { outcome: 'succeeded', evidence: 'x'.repeat(TASK_EVIDENCE_MAX + 1) }],
  ['findings that are not a list', { outcome: 'succeeded', findings: 'none' }],
];

describe('#5990 a host key refused by finishAgentTask for its input leaves one task_write use row', () => {
  for (const [name, result] of BAD) {
    it(name, async () => {
      await expect(M.finishAgentTask({}, { taskRef: taskId, result }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode, r.count])).toEqual([['task_write', 'BAD_USER_INPUT', null]]);
      await expect(db.agentTask.findUniqueOrThrow({ where: { id: taskId }, select: { status: true } })).resolves.toEqual({ status: 'pending' });
    });
  }

  it('a valid input is still refused once, by the task write itself (one row, not two)', async () => {
    await expect(M.finishAgentTask({}, { taskRef: taskId, result: { outcome: 'succeeded' } }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'TASK_NOT_FOUND' } });
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['task_write', 'TASK_NOT_FOUND']]);
  });

  it('a key that never held host:operate records nothing, and neither does a person', async () => {
    await expect(M.finishAgentTask({}, { taskRef: taskId, result: { outcome: 'not one word' } }, keyCtx(plainKey))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(M.finishAgentTask({}, { taskRef: taskId, result: { outcome: 'not one word' } }, personCtx())).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});
