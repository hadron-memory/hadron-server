/**
 * #5887 (cor:api:140:00, :01, :02) — askQuestion / amendQuestion take the assignee as a user id or an `hrn:user:` URN.
 * Shape first (a bare handle, a malformed user URN, a relative URN and a non-user URN are URN_NOT_QUALIFIED); a
 * well-formed ref that names no decider folds into QUESTION_ASSIGNEE_NOT_DECIDER, byte-identical to an unknown id and
 * carrying no user id or ref; the log write gate answers before the assignee is resolved; the `questions(assigneeRef:)`
 * filter refuses a bare handle.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { UrnNotQualifiedError } from '../../../../../shared/lib/urn.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let admin: { id: string }; let writer: { id: string }; let decider: { id: string }; let stranger: { id: string };
let outsider: { id: string }; let gone: { id: string }; let memory: { id: string }; let logId: string;

const as = (userId = admin.id): Context => ({ db, userId, roles: [] });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const outcome = async (p: Promise<unknown>) => {
  try { await p; return { code: 'NO_ERROR' }; } catch (e) {
    return e instanceof GraphQLError ? { code: String(e.extensions.code), message: e.message, extensions: JSON.stringify(e.extensions) } : { code: e instanceof UrnNotQualifiedError ? 'URN_NOT_QUALIFIED' : (e as Error).message };
  }
};
const base = { title: 'Ship the codec?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } };
const ask = (assignee: string, userId = writer.id) => M.askQuestion(null, { logRef: logId, input: { ...base, assignee } }, as(userId));
const rowOf = (id: string) => db.node.findUniqueOrThrow({ where: { id } });
const dataOf = async (id: string) => (await rowOf(id)).data as any;
const askPlain = async () => (await M.askQuestion(null, { logRef: logId, input: base }, as(writer.id))).row.id as string;
const amend = async (id: string, assignee: string | null, userId = writer.id) =>
  M.amendQuestion(null, { ref: id, input: { assignee }, expectedRevision: (await rowOf(id)).revSeq, reason: 'reassign' }, as(userId));
const urn = (h: string) => `hrn:user:${h}`;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'AssRef Org', urn: 'assref.example' } });
  const mk = (n: number, h: string) => db.user.create({ data: { githubId: 588700 + n, githubUsername: h, handle: h, roles: [] } });
  admin = await mk(1, 'ar-admin'); writer = await mk(2, 'ar-writer'); decider = await mk(3, 'ar-decider');
  stranger = await mk(4, 'ar-stranger'); outsider = await mk(5, 'ar-outsider'); gone = await mk(6, 'ar-gone');
  await db.orgMember.createMany({ data: [admin, writer, decider, stranger, gone].map((u, i) => ({ organizationId: org.id, userId: u.id, role: i === 0 ? 'ADMIN' as const : 'CONTRIBUTOR' as const })) });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as());
  logId = (await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'questions', defaultDeciders: [decider.id] }, as())).row.id;
});

describe('#5887 askQuestion assignee ref', () => {
  it('a user URN naming a decider is stored as that user\'s id; the id path is unchanged', async () => {
    expect((await dataOf((await ask(urn('ar-decider'))).row.id)).assignee).toBe(decider.id);
    expect((await dataOf((await ask(decider.id)).row.id)).assignee).toBe(decider.id);
    expect((await dataOf((await ask(` ${decider.id} `)).row.id)).assignee).toBe(decider.id);
    expect((await dataOf((await ask(` ${urn('ar-decider')} `)).row.id)).assignee).toBe(decider.id);
  });

  it('every miss on a well-formed ref is the one decider refusal, byte-identical, with no user id or ref in it', async () => {
    await db.user.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const unknownId = await outcome(ask(generateId()));
    expect(unknownId.code).toBe('QUESTION_ASSIGNEE_NOT_DECIDER');
    for (const ref of [urn('ar-nobody'), urn('ar-gone'), urn('ar-stranger'), stranger.id, gone.id, ` ${gone.id} `, ` ${urn('ar-nobody')} `]) {
      const got = await outcome(ask(ref));
      expect(got.code).toBe('QUESTION_ASSIGNEE_NOT_DECIDER');
      expect(got.message).toBe(unknownId.message);
      expect(got.extensions).toBe(unknownId.extensions);
      expect(got.extensions).not.toMatch(/userId|ar-|hrn:user/);
    }
  });

  it('a bare handle (even one naming a decider), a malformed user URN, a relative URN and a non-user URN are URN_NOT_QUALIFIED', async () => {
    for (const ref of ['', '   ', 'ar-decider', 'hrn:user:', 'hrn:user', 'user:ar-decider', `hrn:node:assref.example:team-shared:questions`]) {
      expect((await outcome(ask(ref))).code, ref).toBe('URN_NOT_QUALIFIED');
    }
  });
});

describe('#5887 amendQuestion assignee ref', () => {
  it('stores a URN\'s user id; the id path and a clear still work', async () => {
    const id = await askPlain();
    await amend(id, urn('ar-decider'));
    expect((await dataOf(id)).assignee).toBe(decider.id);
    await amend(id, null);
    expect((await dataOf(id)).assignee ?? null).toBeNull();
    await amend(id, decider.id);
    expect((await dataOf(id)).assignee).toBe(decider.id);
  });

  it('answers the same refusals as ask', async () => {
    const id = await askPlain();
    const unknownId = await outcome(amend(id, generateId()));
    expect(unknownId.code).toBe('QUESTION_ASSIGNEE_NOT_DECIDER');
    for (const ref of [urn('ar-nobody'), urn('ar-stranger')]) expect(await outcome(amend(id, ref))).toEqual(unknownId);
    for (const ref of ['ar-decider', 'hrn:user:', 'hrn:node:assref.example:team-shared:questions']) {
      expect((await outcome(amend(id, ref))).code, ref).toBe('URN_NOT_QUALIFIED');
    }
    expect((await dataOf(id)).assignee ?? null).toBeNull();
  });
});

describe('#5887 soft-deleted assignee', () => {
  it('a URN naming a soft-deleted user who IS a decider is still refused (the lookup excludes deleted users)', async () => {
    const log2 = (await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'questions-two', defaultDeciders: [decider.id, gone.id] }, as())).row.id as string;
    const id = (await M.askQuestion(null, { logRef: log2, input: base }, as(writer.id))).row.id as string;
    await db.user.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const unknownId = await outcome(amend(id, generateId()));
    expect(unknownId.code).toBe('QUESTION_ASSIGNEE_NOT_DECIDER');
    expect(await outcome(amend(id, urn('ar-gone')))).toEqual(unknownId);
    expect((await dataOf(id)).assignee ?? null).toBeNull();
  });
});

describe('#5887 order: the log write gate answers before the assignee is resolved', () => {
  it('a caller the log refuses gets the log refusal whatever the assignee is, on ask and on amend', async () => {
    const id = await askPlain();
    const refused = await outcome(M.askQuestion(null, { logRef: logId, input: { ...base } }, as(outsider.id)));
    expect(refused.code).toBe('QUESTION_LOG_NOT_FOUND');
    for (const ref of ['ar-decider', urn('ar-nobody')]) {
      expect(await outcome(M.askQuestion(null, { logRef: logId, input: { ...base, assignee: ref } }, as(outsider.id)))).toEqual(refused);
    }
    const amendRefused = await outcome(M.amendQuestion(null, { ref: id, input: { title: 'x' }, expectedRevision: (await rowOf(id)).revSeq, reason: 'r' }, as(outsider.id)));
    expect(amendRefused.code).toBe('QUESTION_NOT_FOUND');
    for (const ref of ['ar-decider', urn('ar-nobody')]) {
      expect(await outcome(M.amendQuestion(null, { ref: id, input: { assignee: ref }, expectedRevision: (await rowOf(id)).revSeq, reason: 'r' }, as(outsider.id)))).toEqual(amendRefused);
    }
  });
});

describe('#5887 questions(assigneeRef:) read side', () => {
  it('refuses a bare handle; an id and a user URN still filter', async () => {
    const id = (await ask(decider.id)).row.id as string;
    expect((await outcome(Q.questions(null, { logRef: logId, assigneeRef: 'ar-decider' }, as()))).code).toBe('URN_NOT_QUALIFIED');
    for (const ref of [decider.id, urn('ar-decider'), ` ${decider.id} `, ` ${urn('ar-decider')} `]) {
      const page = await Q.questions(null, { logRef: logId, assigneeRef: ref }, as());
      expect(JSON.stringify(page)).toContain(id);
    }
  });
});

describe('#5887 MCP twin passes the ref through', () => {
  it('hadron_ask_question and hadron_amend_question accept an hrn:user: URN and refuse a bare handle', async () => {
    const mcp = createTestableMcpServer({ userId: writer.id, roles: [] as never, clientId: `user:${writer.id}` });
    const args = { logRef: logId, yesno: true, recommendation: { key: 'yes', reason: 'r' } };
    await mcp.callToolText('hadron_ask_question', { ...args, title: 'Via MCP?', assignee: urn('ar-decider') });
    const viaMcp = await db.node.findMany({ where: { memoryId: memory.id, loc: { startsWith: 'questions:' } } });
    expect(viaMcp.map((r) => (r.data as any)?.assignee)).toEqual([decider.id]);
    const bare = await mcp.callToolText('hadron_ask_question', { ...args, title: 'Bare?', assignee: 'ar-decider' });
    expect(bare).toMatch(/not a fully qualified URN/);
    expect(await db.node.count({ where: { memoryId: memory.id, loc: { startsWith: 'questions:' } } })).toBe(1);

    const id = await askPlain();
    const rev = (await rowOf(id)).revSeq;
    await mcp.callToolText('hadron_amend_question', { ref: id, expectedRevision: rev, reason: 'reassign', assignee: urn('ar-decider') });
    expect((await dataOf(id)).assignee).toBe(decider.id);
    const bareAmend = await mcp.callToolText('hadron_amend_question', { ref: id, expectedRevision: (await rowOf(id)).revSeq, reason: 'x', assignee: 'ar-stranger' });
    expect(bareAmend).toMatch(/not a fully qualified URN/);
    expect((await dataOf(id)).assignee).toBe(decider.id);
  });
});
