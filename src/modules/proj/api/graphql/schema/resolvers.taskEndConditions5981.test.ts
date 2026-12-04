/** #5981: exercise GraphQL's list-input coercion at the real schema boundary, not a direct resolver call. */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { endConditionFromName } from '../../../lib/agentTasks/endConditions.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn() }));
let appId: string, userId: string, api: ApolloServer<Context>;
const ctx = (): Context => ({ db, userId, roles: ['READER'] }) as Context;
const calls = {
  create: 'mutation($input: CreateAgentTaskInput!) { createAgentTask(input: $input) { id endConditions } }',
  update: 'mutation($id: ID!, $input: UpdateAgentTaskInput!) { updateAgentTask(taskRef: $id, input: $input) { id endConditions } }',
  clone: 'mutation($id: ID!, $input: CloneAgentTaskInput!) { cloneAgentTask(taskRef: $id, input: $input) { id endConditions } }',
} as const;
async function gql(query: string, variables: Record<string, unknown>) {
  const result = await api.executeOperation({ query, variables }, { contextValue: ctx() });
  if (result.body.kind !== 'single') throw new Error('single response required');
  return result.body.singleResult;
}
beforeEach(async () => {
  await cleanDb(db);
  const user = await db.user.create({ data: { handle: `owner-${generateId().slice(-6)}` } });
  const org = await db.organization.create({ data: { name: 'End conditions', urn: `ec5981-${generateId()}.test` } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  appId = app.id; userId = user.id;
  api = new ApolloServer<Context>({ typeDefs, resolvers });
});

describe('#5981 GraphQL input and storage', () => {
  it.each(['create', 'update', 'clone'] as const)('%s coerces a singleton enum to a list and stores the lowercase word', async (operation) => {
    await api.start();
    try {
      const source = operation === 'create' ? null : await gql(calls.create, { input: { appRef: appId, title: 'Source' } });
      if (source) expect(source.errors).toBeUndefined();
      const id = (source?.data as any)?.createAgentTask.id;
      const input = operation === 'create' ? { appRef: appId, title: 'New', endConditions: 'PR_FROZEN' } : { endConditions: 'PR_FROZEN' };
      const result = await gql(calls[operation], { id, input });
      expect(result.errors).toBeUndefined();
      const task = (result.data as any)[`${operation}AgentTask`];
      expect(task.endConditions).toEqual(['PR_FROZEN']);
      expect((await db.agentTask.findUniqueOrThrow({ where: { id: task.id } })).endConditions).toEqual(['pr_frozen']);
    } finally { await api.stop(); }
  });

  it.each(['create', 'update', 'clone'] as const)('%s rejects an invalid enum and a repeated condition without writing', async (operation) => {
    await api.start();
    try {
      const source = operation === 'create' ? null : await gql(calls.create, { input: { appRef: appId, title: 'Source', endConditions: ['SEATS_STARTED'] } });
      if (source) expect(source.errors).toBeUndefined();
      const id = (source?.data as any)?.createAgentTask.id;
      const before = await db.agentTask.findMany({ where: { appId }, select: { id: true, endConditions: true }, orderBy: { id: 'asc' } });
      for (const [value, message] of [['NOT_A_CONDITION', /TaskEndCondition/], [['PR_FROZEN', 'PR_FROZEN'], /repeat/i]] as const) {
        const input = operation === 'create' ? { appRef: appId, title: 'New', endConditions: value } : { endConditions: value };
        const result = await gql(calls[operation], { id, input });
        expect(result.errors?.[0]?.message).toMatch(message);
        expect(await db.agentTask.findMany({ where: { appId }, select: { id: true, endConditions: true }, orderBy: { id: 'asc' } })).toEqual(before);
      }
    } finally { await api.stop(); }
  });
});

describe('#5981 explicit enum-to-storage boundary', () => {
  it('converts only the public enum names to stored words', () => {
    const convert = endConditionFromName;
    expect(convert('PR_FROZEN')).toBe('pr_frozen');
    expect(convert('SEATS_STARTED')).toBe('seats_started');
    expect(convert('pr_frozen')).toBeNull();
    expect(convert('NOT_A_CONDITION')).toBeNull();
  });
});
