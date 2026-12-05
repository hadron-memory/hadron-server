/**
 * #1332 — recording a content-validation report (hrn:node:hadronmemory.com:specs:cor:dmo:160:01).
 * Pins follow the issue's acceptance list (1-7, 5a-5e, 6a-6d) and Vera's FIT readings (#80505).
 */
import { readdirSync, readFileSync } from 'fs';
import { inFreshRolledBackSession, shadowTable } from '../../../../platform/test/freshSession5089.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../../generated/prisma/index.js';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { publishAmbiguousActor, runAsActor } from '../../../../../shared/lib/requestActor.js';
import { Client } from 'pg';
import { runContext } from '../../../../platform/jobs/appRunDeps.js';
import { DIRECT_USER_REFERENCES } from '../../../../auth/controller/operations/mergeUsers.js';
import { mergeUsers } from '../../../../../shared/test/mergeConsent.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import {
  ContentValidationRefusal,
  deriveReporter,
  judgeValidationTaskSet,
  recordContentValidationReportInTx,
  VALIDATION_TASK_SELECT,
  type ContentValidationReportInput,
} from '../../../lib/contentValidationReport.js';
import { testRunAgentId } from '../../../../platform/test/runAgent.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

type Fn = (p: unknown, a: unknown, c: Context) => Promise<Record<string, unknown>>;
const M = resolvers.Mutation as unknown as Record<string, Fn>;
const Q = resolvers.Query as unknown as Record<string, Fn>;

let orgId: string;
let appId: string;
let mia: string; // the human author
let leo: string; // another writer
let ann: string; // a reader only
let stranger: string; // no access
let memoryId: string;
let otherMemoryId: string;
let authorTask: string;
let validationTask: string;
let nodeId: string;

const person = (userId: string, extra: Partial<Context> = {}): Context => ({ db, roles: [], userId, ...extra }) as Context;
/** A real user API key (an OAuth grant is one with scopes): the write gate reads the key row. */
async function viaKey(userId: string, oauthScopes: string[] = []): Promise<Context> {
  const key = await db.userApiKey.create({ data: { userId, keyHash: generateId(), keyPreview: 'test', oauthScopes } });
  return person(userId, { apiKeyId: key.id, oauthScopes } as Partial<Context>);
}
const portal = (userId: string): Context => person(userId, { portalHumanUserId: userId } as Partial<Context>);
const asWorker = <T>(workerId: string, userId: string, fn: () => Promise<T>) =>
  runAsActor({ workerId, agentId: 'agent-1', userId }, fn);

async function mintRun(entryNodeId: string | null, userId: string = leo) {
  return db.appRun.create({
    data: {
      id: generateId(), organizationId: orgId, appId, agentId: await testRunAgentId(db, orgId, appId), userId,
      triggerKind: 'MANUAL', entryNodeUrn: 'cv-org:mem:flow', entryNodeId, status: 'RUNNING',
    },
  });
}
const asRun = async <T>(run: { id: string; agentId?: string | null }, fn: (c: Context) => Promise<T>) =>
  runAsActor({ workerId: null, agentId: null, userId: null }, () => fn(runContext(db, run as never)));

const report = (c: Context, extra: Record<string, unknown> = {}) => M.recordNodeContentValidationReport({}, {
  nodeRef: nodeId, nodeRevision: 1, validationTaskRef: validationTask, validationTaskRevision: 1, outcome: 'PASS', ...extra,
}, c);

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error, 'expected a refusal').toBeInstanceOf(GraphQLError);
  return (error as GraphQLError).extensions?.code;
};
const reportCount = () => db.nodeContentValidationReport.count();

/** Stamp the current revision directly: the stamp shapes are #1328/#1336's, not under test here. */
async function stamp(kind: 'HUMAN' | 'TASK' | null) {
  await db.$executeRaw`UPDATE nodes SET
    authorship_kind = ${kind}::"NodeAuthorshipKind",
    authored_by_human = ${kind === 'HUMAN' ? mia : null},
    authored_by_task = ${kind === 'TASK' ? authorTask : null},
    authored_by_revision = ${kind === 'TASK' ? 1 : null},
    authored_at = ${kind ? new Date() : null}
    WHERE id = ${nodeId}`;
  // Keep the revision fingerprint current: authorship is part of it.
  await db.$executeRaw`UPDATE nodes SET revision_content_hash = hadron_node_revision_state_hash(nodes) WHERE id = ${nodeId}`;
}

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'cv-org', urn: 'cv-org' } })).id;
  const mk = async (h: string, role: 'ADMIN' | 'CONTRIBUTOR' | 'READER' | null) => {
    const u = await db.user.create({ data: { handle: h } });
    if (role) await db.orgMember.create({ data: { organizationId: orgId, userId: u.id, role } });
    return u.id;
  };
  mia = await mk('cv-mia', 'CONTRIBUTOR');
  leo = await mk('cv-leo', 'CONTRIBUTOR');
  ann = await mk('cv-ann', 'READER');
  stranger = await mk('cv-stranger', null);
  const mkMem = async (name: string) => (await db.memory.create({
    data: { id: generateId(), organizationId: orgId, urn: `cv-org:${name}`, name, class: 'knowledge', visibility: 'ORGANIZATION' },
  })).id;
  memoryId = await mkMem('mem');
  otherMemoryId = await mkMem('other');
  authorTask = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'author-task', name: 'Author', isRunnable: true, content: 'write' } })).id;
  validationTask = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'validate-task', name: 'Validate', isRunnable: true, content: 'check' } })).id;
  for (const mem of [memoryId, otherMemoryId]) {
    const configId = (await db.memoryConfig.create({ data: { id: generateId(), memoryId: mem } })).id;
    await db.nodeRoleRule.create({ data: { id: generateId(), configId, role: 'guide', validationTaskId: validationTask, validationTaskRequired: true } });
  }
  nodeId = ((await M.createNode({}, { input: { memoryRef: memoryId, loc: 'doc', name: 'Doc', content: 'body', role: 'guide' } }, person(leo))) as { id: string }).id;
  await stamp(null);
  // A run App whose agent may write both memories; runs act on behalf of leo (#3278).
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'cv-app', urn: 'cv-org::cv-app' } })).id;
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'cv-agent', urn: 'cv-org:cv-agent' } });
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  await db.appMember.create({ data: { appId, userId: leo, role: 'member' } });
  await db.appMember.create({ data: { appId, userId: mia, role: 'member' } });
  for (const mem of [memoryId, otherMemoryId]) await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: mem, role: 'read-write' } });
  // #1162: a WORKER reporter is a fenced Worker reference, so the workers the pins act as exist.
  for (const id of ['worker-held-by-mia', 'worker-that-wrote-r', 'w', 'wa', 'wb', 'w-1']) {
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId, agentId: agent.id, name: `cv-${id}`, slug: `cv-${id}` } });
  }
});

describe('#1332 who may record (cor:dmo:160:01 table)', () => {
  it('1. a HUMAN author is refused through every credential; a worker they hold is CHECKED', async () => {
    await stamp('HUMAN');
    expect(await refusal(report(person(mia)))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    expect(await refusal(report(portal(mia)))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    expect(await refusal(report(await viaKey(mia)))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    expect(await refusal(report(await viaKey(mia, ['mcp'])))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    expect(await reportCount()).toBe(0);
    const ok = await asWorker('worker-held-by-mia', mia, () => report(person(mia)));
    expect((ok.report as Record<string, unknown>).authorCheck).toBe('CHECKED');
    expect(await db.nodeContentValidationReport.findFirstOrThrow()).toMatchObject({ reporterKind: 'WORKER', reporterWorkerId: 'worker-held-by-mia', reporterUserId: null });
  });

  it('S4b. a run on the HUMAN author\'s behalf is not the author acting as themselves: CHECKED', async () => {
    await stamp('HUMAN');
    const run = await mintRun(validationTask, mia);
    const ok = await asRun(run, (c) => report(c));
    expect((ok.report as Record<string, unknown>).authorCheck).toBe('CHECKED');
    expect(await db.nodeContentValidationReport.findFirstOrThrow()).toMatchObject({ reporterKind: 'RUN', reporterRunId: run.id, reporterUserId: null });
  });

  it('2/6b. TASK: a run of the author task is refused, a run of another task is CHECKED, others AUTHOR_UNKNOWN', async () => {
    await stamp('TASK');
    expect(await refusal(asRun(await mintRun(authorTask), (c) => report(c)))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    expect(await reportCount()).toBe(0);
    const checked = await asRun(await mintRun(validationTask), (c) => report(c, { runId: 'r-checked' }));
    expect((checked.report as Record<string, unknown>).authorCheck).toBe('CHECKED');
    // The worker that wrote R is admitted, never compared (0191); agents are not compared either.
    const worker = await asWorker('worker-that-wrote-r', leo, () => report(person(leo), { runId: 'r-worker' }));
    expect((worker.report as Record<string, unknown>).authorCheck).toBe('AUTHOR_UNKNOWN');
    const nullEntry = await asRun(await mintRun(null), (c) => report(c, { runId: 'r-null' }));
    expect((nullEntry.report as Record<string, unknown>).authorCheck).toBe('AUTHOR_UNKNOWN');
    const direct = await report(person(mia), { runId: 'r-person' });
    expect((direct.report as Record<string, unknown>).authorCheck).toBe('AUTHOR_UNKNOWN');
  });

  it('6c. author task = validation task: every run of it is refused, a worker session is AUTHOR_UNKNOWN', async () => {
    await db.$executeRaw`UPDATE nodes SET authorship_kind = 'TASK', authored_by_task = ${validationTask}, authored_by_revision = 1, authored_at = now() WHERE id = ${nodeId}`;
    await db.$executeRaw`UPDATE nodes SET revision_content_hash = hadron_node_revision_state_hash(nodes) WHERE id = ${nodeId}`;
    expect(await refusal(asRun(await mintRun(validationTask), (c) => report(c)))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    const worker = await asWorker('w', leo, () => report(person(leo)));
    expect((worker.report as Record<string, unknown>).authorCheck).toBe('AUTHOR_UNKNOWN');
  });

  it('3. no stamp: every writer is admitted as AUTHOR_UNKNOWN', async () => {
    const ok = await report(person(mia));
    expect((ok.report as Record<string, unknown>).authorCheck).toBe('AUTHOR_UNKNOWN');
    expect(ok.state).toBe('PASS');
  });

  it('(3) a pruned past revision has no recorded stamp: AUTHOR_UNKNOWN, not refused', async () => {
    await stamp('HUMAN');
    await M.updateNode({}, { input: { memoryRef: memoryId, loc: 'doc', content: 'two' } }, person(leo));
    await db.nodeRevision.deleteMany({ where: { nodeId, revNo: 1 } });
    const ok = await report(person(mia), { nodeRevision: 1 });
    expect((ok.report as Record<string, unknown>).authorCheck).toBe('AUTHOR_UNKNOWN');
  });

  it('a past revision is judged by its own snapshot stamp, not the current one', async () => {
    await stamp('HUMAN');
    await M.updateNode({}, { input: { memoryRef: memoryId, loc: 'doc', content: 'two' } }, person(leo));
    // Revision 2 is leo's unstamped edit; revision 1 was mia's.
    expect(await refusal(report(person(mia), { nodeRevision: 1 }))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    const ok = await report(person(mia), { nodeRevision: 2 });
    expect((ok.report as Record<string, unknown>).authorCheck).toBe('AUTHOR_UNKNOWN');
  });

  it('(2) a caller that is none of the four reporter kinds is refused; the kinds take precedence run > worker > person > App key', async () => {
    const { deriveReporter } = await import('../../../lib/contentValidationReport.js');
    const unknown = await deriveReporter(db, { appId, clientId: 'agent-session-client' }).then(() => null, (e: GraphQLError) => e.extensions?.code);
    expect(unknown).toBe('CONTENT_VALIDATION_REPORTER_UNKNOWN');
    expect(await deriveReporter(db, { appId, appKeyId: 'ak', userId: mia })).toEqual({ kind: 'PERSON', userId: mia });
    expect(await deriveReporter(db, { appId, appKeyId: 'ak' })).toEqual({ kind: 'APP_KEY', appKeyId: 'ak' });
    expect(await asWorker('w', mia, () => deriveReporter(db, { userId: mia, appKeyId: 'ak' }))).toEqual({ kind: 'WORKER', workerId: 'w', agentId: 'agent-1' });
    const run = await mintRun(validationTask, mia);
    expect(await asWorker('w', mia, () => deriveReporter(db, runContext(db, run)))).toEqual({ kind: 'RUN', runId: run.id, entryNodeId: validationTask });
    // A run principal naming a run of another App, or none, is unknown.
    const foreign = await deriveReporter(db, { ...runContext(db, run), appId: 'other-app' }).then(() => null, (e: GraphQLError) => e.extensions?.code);
    expect(foreign).toBe('CONTENT_VALIDATION_REPORTER_UNKNOWN');
    const impersonating = await deriveReporter(db, { userId: mia, impersonation: { orgId } }).then(() => null, (e: GraphQLError) => e.extensions?.code);
    expect(impersonating).toBe('CONTENT_VALIDATION_REPORTER_UNKNOWN');
  });
});

describe('#1332 state and history', () => {
  it('4. a late report for N after the content reached N+1 is stored and leaves N+1 unvalidated', async () => {
    await M.updateNode({}, { input: { memoryRef: memoryId, loc: 'doc', content: 'two' } }, person(leo));
    const late = await report(person(mia), { nodeRevision: 1, outcome: 'PASS' });
    expect(late.state).toBe('STALE');
    expect(await reportCount()).toBe(1);
    const node = await Q.node({}, { ref: nodeId }, person(mia)) as Record<string, unknown>;
    const { typeResolvers } = await import('../../../../../composition/api/graphql/schema/resolvers.types.js');
    const cv = await (typeResolvers.Node.contentValidation as unknown as (n: unknown, a: unknown, c: Context) => Promise<{ state: string }>)(node, {}, person(mia));
    expect(cv.state).not.toBe('PASS');
  });

  it('#3762: an older FAIL is history after the current revision already has PASS', async () => {
    await M.updateNode({}, { input: { memoryRef: memoryId, loc: 'doc', content: 'two' } }, person(leo));
    const pass = await report(person(mia), { nodeRevision: 2, outcome: 'PASS' });
    expect(pass.state).toBe('PASS');
    const late = await report(person(mia), { nodeRevision: 1, outcome: 'FAIL' });
    expect(late.report).toMatchObject({ nodeRevision: 1, outcome: 'FAIL' });
    expect(late.state).toBe('PASS');
    expect(await reportCount()).toBe(2);
    const cur = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    const { resolveContentValidation } = await import('../../../../../composition/api/graphql/schema/resolvers.types.js');
    expect((await resolveContentValidation(cur, person(mia))).state).toBe('PASS');
    expect(cur.revSeq).toBe(2);
  });

  it('7. end to end: author, then a separate context, then PASS, FAIL and STALE are visible', async () => {
    await stamp('TASK');
    const pass = await asRun(await mintRun(validationTask), (c) => report(c, { outcome: 'PASS' }));
    expect(pass.state).toBe('PASS');
    const fail = await asRun(await mintRun(validationTask), (c) => report(c, { outcome: 'FAIL' }));
    expect(fail.state).toBe('FAIL');
    await M.updateNode({}, { input: { memoryRef: memoryId, loc: 'doc', content: 'edited' } }, person(leo));
    const cur = await db.node.findUniqueOrThrow({ where: { id: nodeId }, select: { revSeq: true } });
    const { resolveContentValidation } = await import('../../../../../composition/api/graphql/schema/resolvers.types.js');
    expect((await resolveContentValidation({ nodeId, memoryId, revSeq: cur.revSeq }, person(mia))).state).toBe('STALE');
    // The report never edited the node.
    expect(cur.revSeq).toBe(2);
  });
});

describe('#1332 refusal order and the report\'s own checks', () => {
  it('6a. a reader posting as the author gets FORBIDDEN, a non-reader NODE_NOT_FOUND', async () => {
    await db.$executeRaw`UPDATE nodes SET authorship_kind = 'HUMAN', authored_by_human = ${ann}, authored_at = now() WHERE id = ${nodeId}`;
    await db.$executeRaw`UPDATE nodes SET revision_content_hash = hadron_node_revision_state_hash(nodes) WHERE id = ${nodeId}`;
    expect(await refusal(report(person(ann)))).toBe('FORBIDDEN');
    expect(await refusal(report(person(stranger)))).toBe('NODE_NOT_FOUND');
    // Even with a bogus task, revision and run id, nothing past the gate is disclosed.
    expect(await refusal(report(person(stranger), { validationTaskRef: 'nope', nodeRevision: 99, runId: 'x' }))).toBe('NODE_NOT_FOUND');
    expect(await refusal(report(person(ann), { validationTaskRef: 'nope', nodeRevision: 99, runId: 'x' }))).toBe('FORBIDDEN');
    expect(await reportCount()).toBe(0);
  });

  it('6d. task and revision checks refuse with nothing written; older revisions are accepted', async () => {
    expect(await refusal(report(person(leo), { nodeRevision: 2 }))).toBe('CONTENT_VALIDATION_NODE_REVISION_INVALID');
    expect(await refusal(report(person(leo), { validationTaskRef: authorTask }))).toBe('CONTENT_VALIDATION_WRONG_TASK');
    expect(await refusal(report(person(leo), { validationTaskRevision: 2 }))).toBe('CONTENT_VALIDATION_TASK_REVISION_INVALID');
    expect(await reportCount()).toBe(0);
    // The task the rule named before is refused once the rule names another.
    const fresh = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'validate-2', name: 'V2', isRunnable: true, content: 'c' } })).id;
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskId: fresh } });
    expect(await refusal(report(person(leo)))).toBe('CONTENT_VALIDATION_WRONG_TASK');
    // A broken reference (the task deleted) fails closed.
    await db.node.update({ where: { id: fresh }, data: { deletedAt: new Date() } });
    expect(await refusal(report(person(leo), { validationTaskRef: fresh }))).toBe('CONTENT_VALIDATION_TASK_BROKEN');
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskId: null } });
    expect(await refusal(report(person(leo)))).toBe('CONTENT_VALIDATION_TASK_BROKEN');
    // No validation task configured for the kind.
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskRequired: false } });
    expect(await refusal(report(person(leo)))).toBe('CONTENT_VALIDATION_NOT_CONFIGURED');
    expect(await reportCount()).toBe(0);
  });

  it('6d. a task revision older than current and an older node revision are accepted (late)', async () => {
    await db.node.update({ where: { id: validationTask }, data: { revSeq: 3 } });
    await M.updateNode({}, { input: { memoryRef: memoryId, loc: 'doc', content: 'two' } }, person(leo));
    const ok = await report(person(leo), { validationTaskRef: 'hrn:node:cv-org:mem:validate-task', validationTaskRevision: 2, nodeRevision: 1 });
    expect(ok.report).toMatchObject({ nodeRevision: 1, validationTaskRevision: 2 });
  });

  it('(4) a raw-writer drift that races the reconcile is a retryable CONFLICT that writes nothing', async () => {
    const { recordContentValidationReportInTx } = await import('../../../lib/contentValidationReport.js');
    await db.$executeRaw`UPDATE nodes SET content = 'raw edit' WHERE id = ${nodeId}`;
    const error = await db.$transaction((tx) => recordContentValidationReportInTx(tx, {
      nodeId, memoryId, nodeRevision: 1, validationTaskRef: validationTask, validationTaskRevision: 1,
      outcome: 'PASS', runId: null, reporter: { kind: 'PERSON', userId: leo },
    })).then(() => null, (e: unknown) => e);
    expect((error as GraphQLError).extensions?.code).toBe('CONFLICT');
    expect(await reportCount()).toBe(0);
    expect((await db.node.findUniqueOrThrow({ where: { id: nodeId } })).revSeq).toBe(1);
  });

  it('(4) access lost between the gate and the reconcile fence: not found, and nothing is reconciled or written', async () => {
    await db.$executeRaw`UPDATE nodes SET content = 'raw edit' WHERE id = ${nodeId}`;
    let revoked = false;
    // The first transaction of the call is the reconcile's: revoke leo's membership just before it, after the gate passed.
    const racing = new Proxy(db, {
      get(target, key, receiver) {
        if (key === '$transaction' && !revoked) {
          return async (...a: unknown[]) => {
            revoked = true;
            await db.orgMember.deleteMany({ where: { organizationId: orgId, userId: leo } });
            return (target.$transaction as (...x: unknown[]) => unknown)(...a);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    expect(await refusal(report({ ...person(leo), db: racing } as Context))).toBe('NODE_NOT_FOUND');
    expect(revoked).toBe(true);
    expect((await db.node.findUniqueOrThrow({ where: { id: nodeId } })).revSeq).toBe(1);
    expect(await reportCount()).toBe(0);
  });

  it('BAD_USER_INPUT for malformed arguments, before any read', async () => {
    expect(await refusal(report(person(stranger), { runId: ' padded ' }))).toBe('BAD_USER_INPUT');
    expect(await refusal(report(person(stranger), { runId: 'x'.repeat(201) }))).toBe('BAD_USER_INPUT');
    expect(await refusal(report(person(stranger), { nodeRevision: 0 }))).toBe('BAD_USER_INPUT');
  });
});

describe('#1332 runId replay (refusal 5)', () => {
  it('5. same reporter, node, revision and task revision replays one row; any other match conflicts with no content', async () => {
    const first = await report(person(leo), { runId: 'run-x', outcome: 'PASS' });
    const again = await report(person(leo), { runId: 'run-x', outcome: 'FAIL' });
    expect(again.replayed).toBe(true);
    expect(again.report).toEqual(first.report);
    expect(await reportCount()).toBe(1);
    const conflict = await report(person(mia), { runId: 'run-x' }).then(() => null, (e: GraphQLError) => e);
    expect(conflict!.extensions).toEqual({ code: 'CONTENT_VALIDATION_RUN_ID_CONFLICT' });
    expect(conflict!.message).not.toMatch(/leo|PASS|run-x/);
    await db.node.update({ where: { id: validationTask }, data: { revSeq: 2 } });
    expect(await refusal(report(person(leo), { runId: 'run-x', validationTaskRevision: 2 }))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    expect(await reportCount()).toBe(1);
  });

  it('5a. reporter separation: user id alone never matches across kinds or workers', async () => {
    await report(person(mia), { runId: 'p' });
    // The same person through their user key: the person, so it replays.
    expect((await report(await viaKey(mia), { runId: 'p' })).replayed).toBe(true);
    // The same user through a worker they hold: another reporter.
    expect(await refusal(asWorker('wa', mia, () => report(person(mia), { runId: 'p' })))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    await asWorker('wa', mia, () => report(person(mia), { runId: 'w' }));
    expect(await refusal(asWorker('wb', mia, () => report(person(mia), { runId: 'w' })))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    // Two runs of the same task.
    await asRun(await mintRun(validationTask), (c) => report(c, { runId: 'r' }));
    expect(await refusal(asRun(await mintRun(validationTask), (c) => report(c, { runId: 'r' })))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    // An App key then a person.
    await db.$executeRaw`INSERT INTO node_content_validation_reports (id, node_id, memory_id, node_rev_seq, validation_task_id, validation_task_rev_seq, outcome, run_id, author_check, reporter_kind, reporter_app_key_id)
      VALUES (${generateId()}, ${nodeId}, ${memoryId}, 1, ${validationTask}, 1, 'PASS', 'k', 'AUTHOR_UNKNOWN', 'APP_KEY', 'app-key-1')`;
    expect(await refusal(report(person(mia), { runId: 'k' }))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    expect(await reportCount()).toBe(4);
  });

  it('5b. a run\'s reporter is its server AppRun id, never the runId it sends', async () => {
    const runA = await mintRun(validationTask);
    await asRun(runA, (c) => report(c, { runId: runA.id }));
    const runB = await mintRun(validationTask);
    // B sends A's AppRun id as its runId: it is B, so it conflicts.
    expect(await refusal(asRun(runB, (c) => report(c, { runId: runA.id })))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    expect(await db.nodeContentValidationReport.findFirstOrThrow({ where: { runId: runA.id } })).toMatchObject({ reporterRunId: runA.id });
  });

  it('5c. no cross-node or cross-memory oracle: a runId elsewhere is a fresh insert', async () => {
    await report(person(leo), { runId: 'shared' });
    const other = ((await M.createNode({}, { input: { memoryRef: otherMemoryId, loc: 'doc', name: 'Doc', content: 'b', role: 'guide' } }, person(leo))) as { id: string }).id;
    const fresh = await report(person(mia), { nodeRef: other, runId: 'shared' });
    expect(fresh.replayed).toBe(false);
    // The node moves from mem to other: the old report stays in mem's snapshot.
    await db.node.delete({ where: { id: other } });
    // BLIND P3: the public move, with no fallback.
    await M.moveNode({}, { sourceRef: nodeId, targetMemoryRef: otherMemoryId }, person(leo));
    expect((await db.node.findUniqueOrThrow({ where: { id: nodeId } })).memoryId).toBe(otherMemoryId);
    const moved = await report(person(mia), { runId: 'shared', nodeRevision: (await db.node.findUniqueOrThrow({ where: { id: nodeId } })).revSeq });
    expect(moved.replayed).toBe(false);
    expect(await db.nodeContentValidationReport.count({ where: { nodeId, runId: 'shared' } })).toBe(2);
  });

  it('5d. a null reporter never replays; a deleted reporter keeps its ids; a merged user\'s survivor replays', async () => {
    await db.nodeContentValidationReport.create({ data: { nodeId, memoryId, nodeRevSeq: 1, validationTaskId: validationTask, validationTaskRevSeq: 1, outcome: 'PASS', runId: 'legacy' } });
    expect(await refusal(report(person(leo), { runId: 'legacy' }))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');

    const gone = await db.user.create({ data: { handle: 'cv-gone' } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: gone.id, role: 'CONTRIBUTOR' } });
    await report(person(gone.id), { runId: 'gone' });
    await db.orgMember.deleteMany({ where: { userId: gone.id } });
    await db.user.delete({ where: { id: gone.id } });
    expect(await db.nodeContentValidationReport.findFirstOrThrow({ where: { runId: 'gone' } })).toMatchObject({ reporterUserId: gone.id });
    expect(await refusal(report(person(leo), { runId: 'gone' }))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');

    // The merge rewrites reporter_user_id with the other direct user references (mergeUsers).
    expect(DIRECT_USER_REFERENCES).toContainEqual(['node_content_validation_reports', 'reporter_user_id']);
    // BLIND P2-2: the real merge, which records itself before it reassigns; then a chained merge follows it.
    await report(await viaKey(mia), { runId: 'merged' });
    await mergeUsers(db, { sourceUserId: mia, targetUserId: leo });
    expect((await report(await viaKey(leo), { runId: 'merged' })).replayed).toBe(true);
    const cleo = (await db.user.create({ data: { handle: 'cv-cleo' } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: cleo, role: 'CONTRIBUTOR' } });
    await mergeUsers(db, { sourceUserId: leo, targetUserId: cleo });
    expect(await db.nodeContentValidationReport.findFirstOrThrow({ where: { runId: 'merged' } })).toMatchObject({ reporterUserId: cleo });
    expect((await report(await viaKey(cleo), { runId: 'merged' })).replayed).toBe(true);
  });

  it('5e. concurrent identical reports make one row; different reporters get one row and a conflict', async () => {
    const [a, b] = await Promise.all([report(person(leo), { runId: 'c1' }), report(person(leo), { runId: 'c1' })]);
    expect(a.report).toEqual(b.report);
    expect(await db.nodeContentValidationReport.count({ where: { runId: 'c1' } })).toBe(1);
    const results = await Promise.allSettled([report(person(leo), { runId: 'c2' }), report(person(mia), { runId: 'c2' })]);
    const codes = results.map((r) => (r.status === 'fulfilled' ? 'ok' : (r.reason as GraphQLError).extensions?.code));
    expect(codes.sort()).toEqual(['CONTENT_VALIDATION_RUN_ID_CONFLICT', 'ok']);
    expect(await db.nodeContentValidationReport.count({ where: { runId: 'c2' } })).toBe(1);
  });
});

describe('#1332 mutant pins (every reporter id, every broken-task shape, impersonation)', () => {
  type Reporter = Parameters<typeof import('../../../lib/contentValidationReport.js').recordContentValidationReportInTx>[1]['reporter'];
  const inTx = async (reporter: Reporter, runId = 'm1') => {
    const { recordContentValidationReportInTx } = await import('../../../lib/contentValidationReport.js');
    return db.$transaction((tx) => recordContentValidationReportInTx(tx, {
      nodeId, memoryId, nodeRevision: 1, validationTaskRef: validationTask, validationTaskRevision: 1, outcome: 'PASS', runId, reporter,
      canReadTaskMemory: async () => true,
    }));
  };

  it('the same worker under another agent, and another App key, are other reporters: a conflict, never a replay', async () => {
    await inTx({ kind: 'WORKER', workerId: 'w-1', agentId: 'agent-a' });
    expect((await inTx({ kind: 'WORKER', workerId: 'w-1', agentId: 'agent-a' })).replayed).toBe(true);
    expect(await refusal(inTx({ kind: 'WORKER', workerId: 'w-1', agentId: 'agent-b' }))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    await inTx({ kind: 'APP_KEY', appKeyId: 'key-a' }, 'm2');
    expect((await inTx({ kind: 'APP_KEY', appKeyId: 'key-a' }, 'm2')).replayed).toBe(true);
    expect(await refusal(inTx({ kind: 'APP_KEY', appKeyId: 'key-b' }, 'm2'))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    expect(await reportCount()).toBe(2);
  });

  it('#1162: a WORKER reporter naming no Worker is refused by the reference fence and writes nothing', async () => {
    const error = await inTx({ kind: 'WORKER', workerId: 'no-such-worker', agentId: null }).then(() => null, (e: unknown) => e);
    expect((error as GraphQLError).extensions?.code).toBe('WORKER_REFERENCE_NOT_FOUND');
    expect(await reportCount()).toBe(0);
  });

  it('a task in a deleted memory, or no longer runnable, is broken: refused, nothing written', async () => {
    await db.node.update({ where: { id: validationTask }, data: { isRunnable: false } });
    expect(await refusal(report(person(leo)))).toBe('CONTENT_VALIDATION_TASK_BROKEN');
    await db.node.update({ where: { id: validationTask }, data: { isRunnable: true } });
    // The task lives in another memory, which is deleted.
    const elsewhere = (await db.node.create({ data: { id: generateId(), memoryId: otherMemoryId, loc: 'v-elsewhere', name: 'V', isRunnable: true, content: 'c' } })).id;
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskId: elsewhere } });
    await db.memory.update({ where: { id: otherMemoryId }, data: { deletedAt: new Date() } });
    expect(await refusal(report(person(leo), { validationTaskRef: elsewhere }))).toBe('CONTENT_VALIDATION_TASK_BROKEN');
    expect(await reportCount()).toBe(0);
  });

  it('impersonation is FORBIDDEN (read-only on every surface), before any reporter is derived', async () => {
    expect(await refusal(report(person(leo, { impersonation: { orgId } } as Partial<Context>)))).toBe('FORBIDDEN');
    expect(await reportCount()).toBe(0);
  });
});

describe('#1332 fix head (LOCAL Bruno P2 on 21c79c2c; QA Charles observation)', () => {
  it('the receipt never projects state from a memory the node moved into after commit', async () => {
    // An org the caller (leo) is not a member of; its memory carries a FAIL for this node.
    const hiddenOrg = (await db.organization.create({ data: { id: generateId(), name: 'cv-hidden', urn: 'cv-hidden' } })).id;
    const hidden = (await db.memory.create({ data: { id: generateId(), organizationId: hiddenOrg, urn: 'cv-hidden:secret', name: 'Secret', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
    let moved = false;
    // Move the node at the first post-commit read, after the authorized write committed.
    const racing = new Proxy(db, { get(target, key, receiver) {
      if (key !== 'node') return Reflect.get(target, key, receiver);
      return new Proxy(target.node, { get(model, op, r) {
        if (op !== 'findUnique') return Reflect.get(model, op, r);
        return async (a: { where?: { id?: string }; select?: Record<string, boolean> }) => {
          if (!moved && a.where?.id === nodeId && a.select?.revSeq && (await reportCount()) === 1) {
            moved = true;
            // An edit there (revSeq 2) must not surface either: the receipt would read STALE.
            await db.node.update({ where: { id: nodeId }, data: { memoryId: hidden, revSeq: 2 } });
            await db.nodeContentValidationReport.create({ data: { nodeId, memoryId: hidden, nodeRevSeq: 1, validationTaskId: validationTask, validationTaskRevSeq: 1, outcome: 'FAIL' } });
          }
          return (model.findUnique as (x: unknown) => unknown)(a);
        };
      } });
    } });
    const result = await report(person(leo, { db: racing as typeof db }));
    expect(moved).toBe(true);
    expect(await Q.node({}, { ref: nodeId }, person(leo))).toBeNull();
    // The authorized (node, memory, revision) snapshot: the caller's own PASS, nothing of the destination.
    expect(result.state).toBe('PASS');
    expect((result.report as Record<string, unknown>).outcome).toBe('PASS');
  });

  it('§10 P3-6: a replayed receipt answers from the authorized snapshot too, never the memory the node moved into', async () => {
    const hiddenOrg = (await db.organization.create({ data: { id: generateId(), name: 'cv-hidden-r', urn: 'cv-hidden-r' } })).id;
    const hidden = (await db.memory.create({ data: { id: generateId(), organizationId: hiddenOrg, urn: 'cv-hidden-r:secret', name: 'Secret', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
    const first = await report(person(leo), { runId: 'replay-move' });
    expect(first.replayed).toBe(false);
    let moved = false;
    // Move the node at the replay's first post-commit read (the only node read selecting revSeq).
    const racing = new Proxy(db, { get(target, key, receiver) {
      if (key !== 'node') return Reflect.get(target, key, receiver);
      return new Proxy(target.node, { get(model, op, r) {
        if (op !== 'findUnique') return Reflect.get(model, op, r);
        return async (a: { where?: { id?: string }; select?: Record<string, boolean> }) => {
          if (!moved && a.where?.id === nodeId && a.select?.revSeq) {
            moved = true;
            await db.node.update({ where: { id: nodeId }, data: { memoryId: hidden, revSeq: 2 } });
            await db.nodeContentValidationReport.create({ data: { nodeId, memoryId: hidden, nodeRevSeq: 1, validationTaskId: validationTask, validationTaskRevSeq: 1, outcome: 'FAIL' } });
          }
          return (model.findUnique as (x: unknown) => unknown)(a);
        };
      } });
    } });
    const replay = await report(person(leo, { db: racing as typeof db }), { runId: 'replay-move' });
    expect(moved).toBe(true);
    expect(replay.replayed).toBe(true);
    expect(replay.state).toBe('PASS');
    expect((replay.report as Record<string, unknown>).outcome).toBe('PASS');
  });

  it('§10 P3-6: the snapshot is the LOCKED revision (a late report) on fresh and replay, and a node deleted after commit answers from it', async () => {
    const hiddenOrg = (await db.organization.create({ data: { id: generateId(), name: 'cv-hidden-l', urn: 'cv-hidden-l' } })).id;
    const hidden = (await db.memory.create({ data: { id: generateId(), organizationId: hiddenOrg, urn: 'cv-hidden-l:secret', name: 'Secret', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
    /** A db whose first post-commit node read (the only one selecting revSeq) first applies `change`. */
    const racingWith = (change: () => Promise<unknown>) => {
      let fired = false;
      const proxy = new Proxy(db, { get(target, key, receiver) {
        if (key !== 'node') return Reflect.get(target, key, receiver);
        return new Proxy(target.node, { get(model, op, r) {
          if (op !== 'findUnique') return Reflect.get(model, op, r);
          return async (a: { where?: { id?: string }; select?: Record<string, boolean> }) => {
            if (!fired && a.where?.id === nodeId && a.select?.revSeq) { fired = true; await change(); }
            return (model.findUnique as (x: unknown) => unknown)(a);
          };
        } });
      } });
      return { db: proxy as typeof db, fired: () => fired };
    };
    // The content reached revision 2; a late PASS for revision 1 leaves revision 2 STALE.
    await M.updateNode({}, { input: { memoryRef: memoryId, loc: 'doc', content: 'two' } }, person(leo));
    const moveOut = () => db.node.update({ where: { id: nodeId }, data: { memoryId: hidden, revSeq: 3 } });
    const fresh = racingWith(moveOut);
    const late = await report(person(mia, { db: fresh.db }), { nodeRevision: 1, runId: 'late' });
    expect(fresh.fired()).toBe(true);
    expect([late.replayed, late.state]).toEqual([false, 'STALE']);
    // Back in the authorized memory at revision 2, the replay of that late report, moved again.
    await db.node.update({ where: { id: nodeId }, data: { memoryId, revSeq: 2 } });
    const again = racingWith(moveOut);
    const replay = await report(person(mia, { db: again.db }), { nodeRevision: 1, runId: 'late' });
    expect(again.fired()).toBe(true);
    expect([replay.replayed, replay.state]).toEqual([true, 'STALE']);
    // Deleted after commit, in place, with a later revision: the receipt answers from the
    // locked revision, not the deleted row's.
    await db.node.update({ where: { id: nodeId }, data: { memoryId, revSeq: 2 } });
    const del = racingWith(() => db.node.update({ where: { id: nodeId }, data: { deletedAt: new Date(), revSeq: 3 } }));
    const onTwo = await report(person(mia, { db: del.db }), { nodeRevision: 2, runId: 'on-two' });
    expect(del.fired()).toBe(true);
    expect([onTwo.replayed, onTwo.state]).toEqual([false, 'PASS']);
  });

  it('P3-1 (Vera, Proposed 160:01 r4): a caller who cannot read the validation task gets one WRONG_TASK for any ref and revision', async () => {
    const hiddenOrg = (await db.organization.create({ data: { id: generateId(), name: 'cv-hidden-t', urn: 'cv-hidden-t' } })).id;
    const hiddenMem = (await db.memory.create({ data: { id: generateId(), organizationId: hiddenOrg, urn: 'cv-hidden-t:tasks', name: 'Tasks', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
    const hiddenTask = (await db.node.create({ data: { id: generateId(), memoryId: hiddenMem, loc: 'validate', name: 'V', isRunnable: true, content: 'check' } })).id;
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskId: hiddenTask } });
    // The named task with a revision past its current one, the named task's URN, and a wrong ref:
    // one answer, so a refusal confirms neither which task the rule names nor its revSeq.
    for (const extra of [
      { validationTaskRef: hiddenTask, validationTaskRevision: 99 },
      { validationTaskRef: 'hrn:node:cv-hidden-t:tasks:validate', validationTaskRevision: 99 },
      { validationTaskRef: generateId(), validationTaskRevision: 99 },
      { validationTaskRef: generateId(), validationTaskRevision: 1 },
    ]) {
      expect(await refusal(report(person(leo), extra)), JSON.stringify(extra)).toBe('CONTENT_VALIDATION_WRONG_TASK');
    }
    expect(await reportCount()).toBe(0);
    // A caller who can read the task keeps the precise refusal (the 6d pin covers the readable case
    // in the node's own memory); here a member of the task's org reads it.
    await db.orgMember.create({ data: { organizationId: hiddenOrg, userId: leo, role: 'READER' } });
    expect(await refusal(report(person(leo), { validationTaskRef: hiddenTask, validationTaskRevision: 99 }))).toBe('CONTENT_VALIDATION_TASK_REVISION_INVALID');
    expect(await reportCount()).toBe(0);
  });

  it('ruling 0199 (160:01 r6): a writer who cannot read the validation task gets one byte-identical WRONG_TASK on EVERY report, before the author and run-id checks', async () => {
    const hiddenOrg = (await db.organization.create({ data: { id: generateId(), name: 'cv-hidden-0199', urn: 'cv-hidden-0199' } })).id;
    const hiddenMem = (await db.memory.create({ data: { id: generateId(), organizationId: hiddenOrg, urn: 'cv-hidden-0199:tasks', name: 'Tasks', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
    const hiddenTask = (await db.node.create({ data: { id: generateId(), memoryId: hiddenMem, loc: 'validate', name: 'V', isRunnable: true, content: 'check' } })).id;
    await db.node.update({ where: { id: hiddenTask }, data: { revSeq: 3 } });
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskId: hiddenTask } });
    // While leo can read the task he records a run id, so (c) has one on record.
    const membership = await db.orgMember.create({ data: { organizationId: hiddenOrg, userId: leo, role: 'READER' } });
    await report(person(leo), { validationTaskRef: hiddenTask, validationTaskRevision: 3, runId: 'on-record' });
    // R is leo's own revision, so (d) would be REPORTER_IS_AUTHOR for a reader of the task.
    await db.$executeRaw`UPDATE nodes SET authorship_kind = 'HUMAN'::"NodeAuthorshipKind", authored_by_human = ${leo}, authored_at = now() WHERE id = ${nodeId}`;
    await db.$executeRaw`UPDATE nodes SET revision_content_hash = hadron_node_revision_state_hash(nodes) WHERE id = ${nodeId}`;
    const cases: Array<[string, Record<string, unknown>]> = [
      ['(a) current task revision', { validationTaskRef: hiddenTask, validationTaskRevision: 3, runId: 'a' }],
      ['(b) old valid task revision', { validationTaskRef: hiddenTask, validationTaskRevision: 1, runId: 'b' }],
      ['(b) by URN', { validationTaskRef: 'hrn:node:cv-hidden-0199:tasks:validate', validationTaskRevision: 2, runId: 'b2' }],
      ['(c) run id on record', { validationTaskRef: hiddenTask, validationTaskRevision: 3, runId: 'on-record' }],
      ['(d) own-authored revision, no run id', { validationTaskRef: hiddenTask, validationTaskRevision: 3 }],
      ['wrong ref', { validationTaskRef: generateId(), validationTaskRevision: 1 }],
    ];
    const answer = (extra: Record<string, unknown>) => report(person(leo), extra).then(
      () => 'NO_ERROR',
      (e: unknown) => e instanceof GraphQLError ? JSON.stringify({ message: e.message, extensions: e.extensions }) : `untyped: ${(e as Error).message}`,
    );
    // Control first: a reader of the task gets the precise answers (so the cases are live probes).
    expect(await refusal(report(person(leo), cases[0][1]))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    expect(await refusal(report(person(leo), cases[3][1]))).toBe('CONTENT_VALIDATION_REPORTER_IS_AUTHOR');
    await stamp(null);
    expect(await refusal(report(person(leo), { ...cases[3][1], validationTaskRevision: 2 }))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    await db.$executeRaw`UPDATE nodes SET authorship_kind = 'HUMAN'::"NodeAuthorshipKind", authored_by_human = ${leo}, authored_at = now() WHERE id = ${nodeId}`;
    await db.$executeRaw`UPDATE nodes SET revision_content_hash = hadron_node_revision_state_hash(nodes) WHERE id = ${nodeId}`;
    const before = await reportCount();
    expect(before).toBe(1);
    // Now leo cannot read the task: one answer, byte for byte, and nothing written.
    await db.orgMember.delete({ where: { organizationId_userId: { organizationId: membership.organizationId, userId: leo } } });
    const answers = new Set<string>();
    for (const [label, extra] of cases) {
      const a = await answer(extra);
      expect(a, label).toContain('CONTENT_VALIDATION_WRONG_TASK');
      answers.add(a);
    }
    expect([...answers]).toHaveLength(1);
    expect(await reportCount()).toBe(before);
    // Without the author stamp, (a) and (b) would otherwise be accepted inserts: still refused.
    await stamp(null);
    expect(await refusal(report(person(leo), cases[0][1]))).toBe('CONTENT_VALIDATION_WRONG_TASK');
    expect(await refusal(report(person(leo), cases[1][1]))).toBe('CONTENT_VALIDATION_WRONG_TASK');
    expect(await reportCount()).toBe(before);
  });

  it('a named session that failed to bind (#1705) is SESSION_NOT_BOUND, never recorded as the bare credential', async () => {
    const refused = (extra: Partial<Context> = {}) => person(leo, { sessionBindingRefused: true, ...extra } as Partial<Context>);
    expect(await refusal(report(refused()))).toBe('SESSION_NOT_BOUND');
    expect(await refusal(asWorker('w', leo, () => report(refused())))).toBe('SESSION_NOT_BOUND');
    expect(await refusal(report(refused({ appKeyId: 'ak' } as Partial<Context>)))).toBe('SESSION_NOT_BOUND');
    // Refusals 1-2 still come first: a non-reader learns nothing from a refused binding.
    expect(await refusal(report(person(stranger, { sessionBindingRefused: true } as Partial<Context>)))).toBe('NODE_NOT_FOUND');
    // LOCAL Bruno P2 on c6aaa739: a reader who is not a writer gets FORBIDDEN, as without a
    // session; the refused binding never answers ahead of the writer gate.
    expect(await refusal(report(person(ann, { sessionBindingRefused: true } as Partial<Context>)))).toBe('FORBIDDEN');
    expect(await refusal(report(person(leo, { sessionBindingRefused: true, impersonation: { orgId } } as Partial<Context>)))).toBe('FORBIDDEN');
    expect(await reportCount()).toBe(0);
    // The reporter derivation refuses it too, for any other caller of the rule.
    const { deriveReporter } = await import('../../../lib/contentValidationReport.js');
    const code = await deriveReporter(db, { userId: leo, sessionBindingRefused: true }).then(() => null, (e: GraphQLError) => e.extensions?.code);
    expect(code).toBe('CONTENT_VALIDATION_REPORTER_UNKNOWN');
  });

  it('§10 P3-2: write access lost before the transaction is refused by its own gate, nothing written', async () => {
    let demoted = false;
    const racing = new Proxy(db, { get(target, key, receiver) {
      if (key !== '$transaction') return Reflect.get(target, key, receiver);
      return async (...a: unknown[]) => {
        if (!demoted) {
          demoted = true;
          await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: leo } }, data: { role: 'READER' } });
        }
        return (target.$transaction as (...x: unknown[]) => unknown).apply(target, a);
      };
    } });
    expect(await refusal(report(person(leo, { db: racing as typeof db })))).toBe('FORBIDDEN');
    expect(demoted).toBe(true);
    expect(await reportCount()).toBe(0);
  });

  it('§10 P3-3: a runId replays only for the same node revision and the same task', async () => {
    await report(person(leo), { runId: 'r' });
    await M.updateNode({}, { input: { memoryRef: memoryId, loc: 'doc', content: 'two' } }, person(mia));
    expect(await refusal(report(person(leo), { runId: 'r', nodeRevision: 2 }))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    // The rule now names another task: the same runId with it conflicts, never replays.
    const next = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'validate-2', name: 'V2', isRunnable: true, content: 'c' } })).id;
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskId: next } });
    expect(await refusal(report(person(leo), { runId: 'r', validationTaskRef: next }))).toBe('CONTENT_VALIDATION_RUN_ID_CONFLICT');
    expect(await reportCount()).toBe(1);
  });
});

describe('#1332 §10 delta at 864efb6d (Ralion)', () => {
  it('P2-9: the task readability check reads on the report\'s own transaction, so concurrent reports above the pool size all record', async () => {
    // Each report holds its transaction's connection. A check asked on ctx.db would wait for a
    // second one, so more concurrent reports than connections stall until the pool timeout
    // (the #1360 failure, resolvers.helpers.ts withoutRequestCaches).
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('connection_limit', '2');
    url.searchParams.set('pool_timeout', '3');
    const limitedDb = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      const results = await Promise.allSettled(Array.from({ length: 4 }, (_, i) =>
        report(person(leo, { db: limitedDb } as Partial<Context>), { runId: `pool-${i}` })));
      expect(results.map((r) => r.status === 'fulfilled' ? 'OK' : String((r.reason as Error).message).slice(0, 120))).toEqual(['OK', 'OK', 'OK', 'OK']);
      expect(await reportCount()).toBe(4);
    } finally {
      await limitedDb.$disconnect();
    }
  });

  it('P3-11: the readability check runs before the reference is matched, so a wrong ref costs the same check as a right one', async () => {
    const asked: string[] = [];
    const run = (validationTaskRef: string) => db.$transaction((tx) => recordContentValidationReportInTx(tx, {
      nodeId, memoryId, nodeRevision: 1, validationTaskRef, validationTaskRevision: 1, outcome: 'PASS', runId: null,
      reporter: { kind: 'PERSON', userId: leo },
      canReadTaskMemory: async (id) => { asked.push(id); return false; },
    }));
    for (const ref of [validationTask, generateId()]) {
      asked.length = 0;
      const error = await run(ref).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(ContentValidationRefusal);
      expect((error as ContentValidationRefusal).code, ref).toBe('CONTENT_VALIDATION_WRONG_TASK');
      expect(asked, ref).toEqual([memoryId]);
    }
    expect(await reportCount()).toBe(0);
  });

  it('P3-10 (ruling 0199 "every report", Vera 6672675613): a hidden live task that is broken answers WRONG_TASK; a reference that no longer resolves stays TASK_BROKEN', async () => {
    const hiddenOrg = (await db.organization.create({ data: { id: generateId(), name: 'cv-hidden-b', urn: 'cv-hidden-b' } })).id;
    const hiddenMem = (await db.memory.create({ data: { id: generateId(), organizationId: hiddenOrg, urn: 'cv-hidden-b:tasks', name: 'Tasks', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
    const hiddenTask = (await db.node.create({ data: { id: generateId(), memoryId: hiddenMem, loc: 'validate', name: 'V', isRunnable: false, content: 'check' } })).id;
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskId: hiddenTask } });
    for (const validationTaskRef of [hiddenTask, generateId()]) {
      expect(await refusal(report(person(leo), { validationTaskRef })), validationTaskRef).toBe('CONTENT_VALIDATION_WRONG_TASK');
    }
    // Control: a reader of the task gets the precise TASK_BROKEN.
    await db.orgMember.create({ data: { organizationId: hiddenOrg, userId: leo, role: 'READER' } });
    expect(await refusal(report(person(leo), { validationTaskRef: hiddenTask }))).toBe('CONTENT_VALIDATION_TASK_BROKEN');
    await db.orgMember.delete({ where: { organizationId_userId: { organizationId: hiddenOrg, userId: leo } } });
    // A reference that no longer resolves has no task left to hide: TASK_BROKEN for every caller
    // (Vera's reading, 6672675613). First the task itself deleted, then its memory.
    await db.node.update({ where: { id: hiddenTask }, data: { isRunnable: true, deletedAt: new Date() } });
    expect(await refusal(report(person(leo), { validationTaskRef: hiddenTask }))).toBe('CONTENT_VALIDATION_TASK_BROKEN');
    await db.node.update({ where: { id: hiddenTask }, data: { deletedAt: null } });
    await db.memory.update({ where: { id: hiddenMem }, data: { deletedAt: new Date() } });
    expect(await refusal(report(person(leo), { validationTaskRef: hiddenTask }))).toBe('CONTENT_VALIDATION_TASK_BROKEN');
    expect(await reportCount()).toBe(0);
  });
});

describe('#1332 storage invariants', () => {
  it('the report is append-only except a recorded merge moving the person reporter', async () => {
    await report(person(leo), { runId: 'imm' });
    await expect(db.$executeRaw`UPDATE node_content_validation_reports SET outcome = 'FAIL' WHERE run_id = 'imm'`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`UPDATE node_content_validation_reports SET reporter_kind = 'APP_KEY', reporter_user_id = NULL, reporter_app_key_id = 'k' WHERE run_id = 'imm'`).rejects.toThrow();
    // BLIND P2-2: an ordinary reassignment, with no merge recorded, is refused.
    await expect(db.$executeRaw`UPDATE node_content_validation_reports SET reporter_user_id = ${mia} WHERE run_id = 'imm'`).rejects.toThrow(/append-only/);
    // A merge recorded for another pair does not admit this one.
    await db.userMerge.create({ data: { sourceUserId: ann, targetUserId: mia } });
    await expect(db.$executeRaw`UPDATE node_content_validation_reports SET reporter_user_id = ${mia} WHERE run_id = 'imm'`).rejects.toThrow(/append-only/);
    // Exactly the recorded source to its target is admitted.
    await db.userMerge.create({ data: { sourceUserId: leo, targetUserId: mia } });
    // §10 P3-12: the receipt names the target too. With leo -> mia on record, leo's row may not
    // move to anyone else.
    await expect(db.$executeRaw`UPDATE node_content_validation_reports SET reporter_user_id = ${ann} WHERE run_id = 'imm'`).rejects.toThrow(/append-only/);
    await db.$executeRaw`UPDATE node_content_validation_reports SET reporter_user_id = ${mia} WHERE run_id = 'imm'`;
    expect(await db.nodeContentValidationReport.findFirstOrThrow({ where: { runId: 'imm' } })).toMatchObject({ reporterUserId: mia });
  });

  it('#5089: a session temp table named user_merges cannot forge the merge proof', async () => {
    await report(person(leo), { runId: 'shadow' });
    await expect(inFreshRolledBackSession(async (c) => {
      await shadowTable(c, 'user_merges');
      await c.query('INSERT INTO pg_temp.user_merges (source_user_id, target_user_id) VALUES ($1, $2)', [leo, mia]);
      await c.query(`UPDATE node_content_validation_reports SET reporter_user_id = $1 WHERE run_id = 'shadow'`, [mia]);
    })).rejects.toThrow(/append-only/);
    expect(await db.nodeContentValidationReport.findFirstOrThrow({ where: { runId: 'shadow' } })).toMatchObject({ reporterUserId: leo });
  });

  it('the migration carries the shared invariants file verbatim', () => {
    const shared = readFileSync('prisma/content-validation-report-invariants.sql', 'utf8');
    // #5089: the newest migration to carry the file (it ends with it) is the carrier; the original one carried the older text.
    const first = shared.split('\n')[0]!;
    const dir = readdirSync('prisma/migrations').sort().reverse()
      .find((d) => { try { return readFileSync(`prisma/migrations/${d}/migration.sql`, 'utf8').includes(first); } catch { return false; } });
    expect(dir).toBeTruthy();
    expect(readFileSync(`prisma/migrations/${dir}/migration.sql`, 'utf8').endsWith(shared)).toBe(true);
    expect(readFileSync('prisma/post-push.sql', 'utf8')).toContain('\\ir content-validation-report-invariants.sql');
  });
});

/**
 * #3567: pins for the eight #3534 mutants that survived Ralion's §10 campaign (r8, r11, l3, l10, l11, l12, l15,
 * v5_break). Tests only: production code is unchanged. Gate: Xavier (CHECKED T0 Light); scope: Liam 6680388409;
 * FIT: Vera 6684068839. Where a pin pins built behavior rather than a spec rule, its name says so.
 */
describe('#3567 pins for the surviving #3534 mutants', () => {
  /** A task in another org that leo can read only while he is a member there. */
  async function taskInOtherOrg(urn: string, opts: { runnable?: boolean } = {}) {
    const org = (await db.organization.create({ data: { id: generateId(), name: urn, urn } })).id;
    const mem = (await db.memory.create({ data: { id: generateId(), organizationId: org, urn: `${urn}:tasks`, name: 'Tasks', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
    const task = (await db.node.create({ data: { id: generateId(), memoryId: mem, loc: 'validate', name: 'V', isRunnable: opts.runnable ?? true, content: 'check' } })).id;
    return { org, mem, task, urn: `hrn:node:${urn}:tasks:validate` };
  }
  /** The direct in-transaction write, as the authorized transaction calls it. */
  const inTx = (extra: Partial<ContentValidationReportInput> = {}) => db.$transaction((tx) => recordContentValidationReportInTx(tx, {
    nodeId, memoryId, nodeRevision: 1, validationTaskRef: validationTask, validationTaskRevision: 1,
    outcome: 'PASS', runId: null, reporter: { kind: 'PERSON', userId: leo },
    canReadTaskMemory: async () => true,
    ...extra,
  }));
  const codeOf = (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: unknown) => (e instanceof GraphQLError ? String(e.extensions?.code) : `untyped: ${(e as Error).message}`));

  it('r11: a writer sending an outcome outside PASS, FAIL and ERROR to a direct call is BAD_USER_INPUT, nothing written (GraphQL and MCP refuse it by schema first)', async () => {
    const error = await report(person(leo), { outcome: 'MAYBE' }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(GraphQLError);
    expect((error as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
    expect((error as GraphQLError).message).toBe('outcome must be PASS, FAIL or ERROR.');
    expect(await reportCount()).toBe(0);
  });

  it('r8 (built behavior, injected race): the receipt hides the task when the caller loses read access to it after the commit; without the revocation it names the task', async () => {
    // The task sits in a different memory from the node, so no readability answer for it is cached on ctx.
    const t = await taskInOtherOrg('cv-r8');
    const membership = { organizationId: t.org, userId: leo };
    await db.orgMember.create({ data: { ...membership, role: 'READER' } });
    await db.nodeRoleRule.updateMany({ where: { config: { memoryId } }, data: { validationTaskId: t.task } });
    const run = async (revoke: boolean, runId: string) => {
      let revoked = false;
      const racing = new Proxy(db, { get(target, key, receiver) {
        if (key !== 'node') return Reflect.get(target, key, receiver);
        return new Proxy(target.node, { get(model, op, r) {
          if (op !== 'findFirst') return Reflect.get(model, op, r);
          return async (a: { where?: { id?: string } }) => {
            // The post-commit receipt read of the task: revoke leo's read access to it just before.
            if (revoke && !revoked && a.where?.id === t.task && (await db.nodeContentValidationReport.count({ where: { runId } })) === 1) {
              revoked = true;
              await db.orgMember.deleteMany({ where: membership });
            }
            return (model.findFirst as (x: unknown) => unknown)(a);
          };
        } });
      } });
      const out = await report(person(leo, { db: racing as typeof db }), { validationTaskRef: t.task, runId });
      return { out, revoked };
    };
    // Control: no revocation, the receipt names the task and its revision.
    const control = await run(false, 'r8-control');
    expect((control.out.report as Record<string, unknown>)).toMatchObject({ validationTaskRef: t.urn, validationTaskRevision: 1 });
    const raced = await run(true, 'r8-raced');
    expect(raced.revoked).toBe(true);
    expect((raced.out.report as Record<string, unknown>)).toMatchObject({ validationTaskRef: null, validationTaskRevision: null });
    // The report itself was recorded: only the receipt's view of the task is hidden.
    expect(await reportCount()).toBe(2);
  });

  it('l3 (defense in depth, unreachable through the shipped doors: MCP refuses an ambiguous session before the handler): an ambiguous actor is REPORTER_UNKNOWN, never a person', async () => {
    const ambiguous = await runAsActor({ workerId: null, agentId: null }, async () => {
      publishAmbiguousActor(['s1', 's2']);
      return deriveReporter(db, { userId: leo }).then(() => 'NO_ERROR', (e: unknown) => (e as ContentValidationRefusal).code);
    });
    expect(ambiguous).toBe('CONTENT_VALIDATION_REPORTER_UNKNOWN');
    // Control: the same person with no ambiguity is the PERSON reporter.
    expect(await runAsActor({ workerId: null, agentId: null }, () => deriveReporter(db, { userId: leo }))).toEqual({ kind: 'PERSON', userId: leo });
  });

  it('l10 (injected race: the node moved after the gate): the in-transaction lock is scoped to the authorized memory, so a write under another memory is NODE_NOT_FOUND, nothing written', async () => {
    // otherMemoryId has the same guide rule naming the readable, runnable validation task: only the scope stops the write.
    expect(await codeOf(inTx({ memoryId: otherMemoryId }))).toBe('NODE_NOT_FOUND');
    expect(await reportCount()).toBe(0);
    // Control: under the node's own memory the same call records.
    expect(await codeOf(inTx())).toBe('NO_ERROR');
    expect(await reportCount()).toBe(1);
  });

  it('l11 (injected race: the node was soft-deleted after the gate): the in-transaction lock excludes a deleted node, NODE_NOT_FOUND, nothing written', async () => {
    await db.node.update({ where: { id: nodeId }, data: { deletedAt: new Date() } });
    await db.$executeRaw`UPDATE nodes SET revision_content_hash = hadron_node_revision_state_hash(nodes) WHERE id = ${nodeId}`;
    expect(await codeOf(inTx())).toBe('NODE_NOT_FOUND');
    expect(await reportCount()).toBe(0);
  });

  /**
   * l12 and l15 (built behavior): the locks the write holds, observed from a SECOND real connection on the
   * per-worker DATABASE_URL while the transaction is inside the task-readability callback (after both locks).
   * NOWAIT and try-lock only: the probe never waits, and the probe connection is always closed.
   */
  async function probeInsideTx(probe: (c: Client) => Promise<unknown>): Promise<unknown> {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    let seen: unknown = 'NOT_CALLED';
    try {
      await inTx({ canReadTaskMemory: async () => { seen = await probe(client); return true; } });
    } finally {
      await client.end();
    }
    return seen;
  }

  it('l12 (built behavior): the node row is held FOR SHARE, so a concurrent FOR UPDATE NOWAIT fails with 55P03', async () => {
    const seen = await probeInsideTx(async (c) => c.query('SELECT 1 FROM nodes WHERE id = $1 FOR UPDATE NOWAIT', [nodeId])
      .then(() => 'LOCK_TAKEN', (e: { code?: string }) => e.code));
    expect(seen).toBe('55P03');
    expect(await reportCount()).toBe(1);
  });

  it('l15 (built behavior): the memory-config advisory lock is held SHARED, so the exclusive try-lock a rule write takes is refused', async () => {
    const seen = await probeInsideTx(async (c) => {
      await c.query('BEGIN');
      try {
        const r = await c.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('memory-config'), hashtext($1)) AS ok", [memoryId]);
        return r.rows[0].ok;
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(seen).toBe(false);
    // Control: after the write's transaction ends, the same try-lock succeeds.
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      await c.query('BEGIN');
      expect((await c.query<{ ok: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('memory-config'), hashtext($1)) AS ok", [memoryId])).rows[0].ok).toBe(true);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  });

  it('v5 (cor:dmo:160:01 refusal 3, ruling 0199): a deleted task listed before a hidden live one still answers WRONG_TASK, not TASK_BROKEN', async () => {
    // The deleted task is created in its final state (deleted), so no UPDATE moves its row version.
    const deletedTask = (await db.node.create({ data: { id: generateId(), memoryId, loc: 'deleted-task', name: 'Gone', isRunnable: true, content: 'x', deletedAt: new Date() } })).id;
    const hidden = await taskInOtherOrg('cv-v5');
    // A runnable guide node is judged under two rule keys: 'guide' and 'task'.
    await db.node.update({ where: { id: nodeId }, data: { isRunnable: true } });
    await db.$executeRaw`UPDATE nodes SET revision_content_hash = hadron_node_revision_state_hash(nodes) WHERE id = ${nodeId}`;
    const config = await db.memoryConfig.findUniqueOrThrow({ where: { memoryId } });
    await db.nodeRoleRule.updateMany({ where: { configId: config.id, role: 'guide' }, data: { validationTaskId: deletedTask } });
    await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'task', validationTaskId: hidden.task, validationTaskRequired: true } });
    // #4943: the recorder's task read is unordered, and the planner returns either order (it flipped on CI twice on
    // 2026-11-23), so the order this pin needs is DRIVEN, not hoped for. The recorder's own judgement runs over the real
    // rows with the deleted task listed first (the order v5_break, `break` for `continue`, turns into BROKEN), and then
    // listed second. Nothing here depends on heap or planner order.
    const rows = await db.node.findMany({ where: { id: { in: [deletedTask, hidden.task] } }, select: VALIDATION_TASK_SELECT });
    const deletedRow = rows.find((t) => t.id === deletedTask);
    const hiddenRow = rows.find((t) => t.id === hidden.task);
    expect(deletedRow?.deletedAt, 'the deleted task is deleted').toBeInstanceOf(Date);
    expect(hiddenRow?.deletedAt, 'the hidden task is live').toBeNull();
    const node = await db.node.findUniqueOrThrow({ where: { id: nodeId }, select: { role: true, isRunnable: true } });
    const rules = await db.nodeRoleRule.findMany({ where: { configId: config.id } });
    const canReadTaskMemory = async (m: string) => m !== hidden.mem; // leo is not a member of the hidden task's org
    for (const listed of [[deletedRow!, hiddenRow!], [hiddenRow!, deletedRow!]]) {
      const judged = await judgeValidationTaskSet({ role: node.role, runnable: node.isRunnable, rules, loadTasks: async () => listed, canReadTaskMemory });
      expect(judged.state, `listed ${listed.map((t) => (t.id === deletedTask ? 'deleted' : 'hidden')).join(', ')}`).toBe('UNAVAILABLE');
    }
    // End to end, in whatever order the planner returns: WRONG_TASK, and nothing recorded.
    expect(await refusal(report(person(leo), { validationTaskRef: hidden.task }))).toBe('CONTENT_VALIDATION_WRONG_TASK');
    expect(await reportCount()).toBe(0);
  });
});
