/**
 * #5956: a reader of a question log cannot use grant's reserved key to bypass
 * the write gate's refusal. The key must survive parsing as an own JSON key.
 * hrn:node:hadronmemory.com:specs:cor:dmo:020:05
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const as = (userId: string): Context => ({ db, userId, roles: [] } as Context);
let adminId: string;
let readerId: string;
let memoryId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Question reader', urn: `qreader-${generateId()}` } });
  adminId = (await db.user.create({ data: { handle: `admin-${generateId()}`, roles: [] } })).id;
  readerId = (await db.user.create({ data: { handle: `reader-${generateId()}`, roles: [] } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: adminId, role: 'ADMIN' },
    { organizationId: org.id, userId: readerId, role: 'READER' },
  ] });
  memoryId = (await M.createMemory(null, { orgRef: org.id, name: 'Questions' }, as(adminId))).id;
});

describe('#5956 askQuestion grant after the question write gate', () => {
  it('gives a log reader the same write refusal with and without a reserved grant key, writing nothing', async () => {
    const log = await M.createQuestionLog(null, { memoryRef: memoryId, loc: 'questions', defaultDeciders: [adminId], eligibleDeciders: [] }, as(adminId));
    // Prove this is the intermediate reader, not the outsider who cannot resolve the log.
    expect(await Q.questionLog(null, { ref: log.row.id }, as(readerId))).toMatchObject({ row: { id: log.row.id } });
    const snapshot = async () => ({
      nodes: await db.node.findMany({ where: { memoryId }, orderBy: { id: 'asc' } }),
      revisions: await db.nodeRevision.count(),
    });
    const before = await snapshot();
    const ask = async (grant: string) => {
      const input = JSON.parse(`{"title":"Go?","yesno":true,"noRecommendation":{"reason":"r"},"authorizes":true,"tier":"SIGNED","grant":${grant}}`);
      try {
        await M.askQuestion(null, { logRef: log.row.id, input }, as(readerId));
        throw new Error('ask unexpectedly succeeded');
      } catch (e) {
        const error = e as Error & { extensions?: unknown };
        return { message: error.message, extensions: error.extensions };
      }
    };
    const ordinary = await ask('{"keep":1}');
    expect(ordinary.extensions).toMatchObject({ code: 'QUESTION_FORBIDDEN' });
    expect(await snapshot()).toEqual(before);
    expect(await ask('{"__proto__":{"x":1},"keep":1}')).toEqual(ordinary);
    expect(await snapshot()).toEqual(before);
  });
});
