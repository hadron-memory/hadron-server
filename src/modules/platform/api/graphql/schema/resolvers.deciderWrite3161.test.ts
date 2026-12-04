/** #3161 / cor:dmo:130:09: every question decider must currently write the log memory. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { canWriteToMemory } from '../../../../core/mcp/access-control.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const M = resolvers.Mutation as any;
let admin: string, candidate: string, orgId: string, memoryId: string;
const ctx = (): Context => ({ db, userId: admin, roles: ['ADMIN'] });
const createLog = (decider = admin) => M.createQuestionLog(null,
  { memoryRef: memoryId, loc: 'questions', defaultDeciders: [decider] }, ctx());
const input = { title: 'Proceed?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } };

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Decider test', urn: `decider-${generateId()}.example` } });
  orgId = org.id;
  admin = (await db.user.create({ data: { handle: `admin-${generateId()}`, roles: ['ADMIN'] } })).id;
  candidate = (await db.user.create({ data: { handle: `candidate-${generateId()}`, roles: ['ADMIN'] } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: orgId, userId: admin, role: 'ADMIN' },
    { organizationId: orgId, userId: candidate, role: 'CONTRIBUTOR' },
  ] });
  memoryId = (await M.createMemory(null, { orgRef: orgId, name: 'Decider memory' }, ctx())).id;
});

describe('#3161 decider write eligibility at all three doors', () => {
  for (const door of ['create', 'replace', 'ask'] as const) {
    for (const state of ['reader', 'writer', 'deleted', 'outsider'] as const) {
      it(`${door}: ${state} is judged as that user without the caller or stored platform-admin bypass`, async () => {
        // For ask, name a valid writer first, then change their authority. This also covers old default-decider rows.
        const log = door === 'create' ? null : await createLog(door === 'ask' ? candidate : admin);
        if (state === 'reader') await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: candidate } }, data: { role: 'READER' } });
        if (state === 'outsider') await db.orgMember.delete({ where: { organizationId_userId: { organizationId: orgId, userId: candidate } } });
        if (state === 'deleted') await db.user.update({ where: { id: candidate }, data: { deletedAt: new Date() } });
        if (state !== 'deleted') expect(await canWriteToMemory(db, { userId: candidate, roles: [] }, memoryId)).toBe(state === 'writer');
        const before = await db.node.findMany({ where: { memoryId }, select: { id: true, data: true, revSeq: true, content: true }, orderBy: { id: 'asc' } });
        const act = () => door === 'create' ? createLog(candidate)
          : door === 'replace' ? M.setQuestionLogDeciders(null, { logRef: log.row.id, defaultDeciders: [candidate], expectedRevision: log.row.revSeq, reason: 'change deciders' }, ctx())
          : M.askQuestion(null, { logRef: log.row.id, input: { ...input, deciders: [candidate] } }, ctx());
        if (state === 'writer') {
          const result = await act();
          expect((door === 'ask' ? result.shown.deciders : result.data.defaultDeciders)).toEqual([candidate]);
        } else {
          await expect(act()).rejects.toMatchObject({ extensions: { code: 'QUESTION_DECIDER_NOT_ELIGIBLE' } });
          expect(await db.node.findMany({ where: { memoryId }, select: { id: true, data: true, revSeq: true, content: true }, orderBy: { id: 'asc' } })).toEqual(before);
        }
      });
    }
  }
});
