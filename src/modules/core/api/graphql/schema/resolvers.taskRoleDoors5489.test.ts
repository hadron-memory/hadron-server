/**
 * #5489 review (Ella F1, Bob P2, Bindi F4) — the task-role rule at the doors, at head 47f0478f's successor.
 *
 * - A task-family role on a node that is not runnable is refused TYPED (`TASK_ROLE_NOT_RUNNABLE`; MCP
 *   `[task_role_not_runnable]`) before any write, never the raw database error of `chk_nodes_task_role_runnable`. These
 *   writes were accepted on main, so the refusal is the change and its code is the contract.
 * - Every door gives a runnable result with no role the role `task`, create and update alike: what the doors write
 *   matches what the migration made of the rows before it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { isTaskRoleRunnableViolation } from '../../../../platform/lib/instructionRoles.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let memoryId: string;
let adminId: string;
const ctx = (): Context => ({ db, roles: ['ADMIN'], userId: adminId, clientId: `user:${adminId}` });
const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
const at = (loc: string) => db.node.findFirst({ where: { memoryId, loc } });
const mcp = () => createTestableMcpServer({ userId: adminId, roles: ['ADMIN'] as never, clientId: `user:${adminId}` });
const urn = (loc: string) => `hrn:node:door5489-org.test:corpus:${loc}`;
const code = async (p: Promise<unknown>) => { try { await p; return 'OK'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : `RAW ${(e as Error).message.slice(0, 80)}`; } };

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'door5489-org', urn: 'door5489-org.test' } });
  adminId = (await db.user.create({ data: { id: generateId(), githubId: 548911, githubUsername: 'door5489-admin', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: adminId, role: 'ADMIN' } });
  memoryId = (await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'corpus' }, ctx())).id;
});

describe('#5489 a task-family role on a node that is not runnable is refused typed, and nothing is written', () => {
  it('GraphQL createNode with role task and no isRunnable', async () => {
    expect(await code(M.createNode({}, { input: { memoryRef: memoryId, loc: 'a', name: 'a', role: 'task' } }, ctx()))).toBe('TASK_ROLE_NOT_RUNNABLE');
    expect(await at('a')).toBeNull();
  });

  it('GraphQL createTaskNode with isRunnable false and a task.* role', async () => {
    expect(await code(M.createTaskNode({}, { input: { memoryRef: memoryId, loc: 'b', name: 'b', isRunnable: false, role: 'task.x' } }, ctx())))
      .toBe('TASK_ROLE_NOT_RUNNABLE');
    expect(await at('b')).toBeNull();
  });

  it('GraphQL updateNode giving a non-runnable node a task role', async () => {
    await M.createNode({}, { input: { memoryRef: memoryId, loc: 'c', name: 'c' } }, ctx());
    const id = (await at('c'))!.id;
    expect(await code(M.updateNode({}, { input: { ref: id, role: 'task' } }, ctx()))).toBe('TASK_ROLE_NOT_RUNNABLE');
    expect(await at('c')).toMatchObject({ role: null });
  });

  it('MCP hadron_create_node and hadron_update_node answer [task_role_not_runnable]', async () => {
    const created = await mcp().callToolText('hadron_create_node', { urn: urn('d'), name: 'd', role: 'task' });
    expect(created).toMatch(/^\[task_role_not_runnable\]/);
    expect(await at('d')).toBeNull();
    await mcp().callToolText('hadron_create_node', { urn: urn('e'), name: 'e' });
    const updated = await mcp().callToolText('hadron_update_node', { urn: urn('e'), role: 'task.y' });
    expect(updated).toMatch(/^\[task_role_not_runnable\]/);
    expect(await at('e')).toMatchObject({ role: null });
  });
});

describe('#5489 a task door gives a runnable result with no role the role task, on update too (Bindi F4)', () => {
  // A generic door never produces a runnable node (ROLE_GOVERNED: running is reached through the task doors only), so the
  // task doors are where a runnable roleless result can arise; each now writes `task`, as the migration did for the rows before.
  it('updateTaskNode promoting a roleless node to runnable', async () => {
    await M.createNode({}, { input: { memoryRef: memoryId, loc: 'g', name: 'g' } }, ctx());
    expect(await code(M.updateTaskNode({}, { input: { memoryRef: memoryId, loc: 'g', isRunnable: true } }, ctx()))).toBe('OK');
    expect(await at('g')).toMatchObject({ isRunnable: true, role: 'task' });
  });

  it('updateTaskNode on a node that is already runnable with no role (a row written before the doors gave one)', async () => {
    await db.node.create({ data: { id: generateId(), memoryId, loc: 'h', name: 'h', isRunnable: true } });
    expect(await code(M.updateTaskNode({}, { input: { memoryRef: memoryId, loc: 'h', description: 'edited' } }, ctx()))).toBe('OK');
    expect(await at('h')).toMatchObject({ isRunnable: true, role: 'task', description: 'edited' });
  });

  it('a role the caller names is kept', async () => {
    await M.createTaskNode({}, { input: { memoryRef: memoryId, loc: 'j', name: 'j', isRunnable: true, role: 'notes' } }, ctx());
    await M.updateTaskNode({}, { input: { memoryRef: memoryId, loc: 'j', description: 'x' } }, ctx());
    expect(await at('j')).toMatchObject({ isRunnable: true, role: 'notes' });
  });
});

describe('#5489 the net: the CHECK violation itself maps to the same refusal at the GraphQL boundary', () => {
  const engine = (code: string, message: string) => new Prisma.PrismaClientUnknownRequestError(
    `\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${code}", message: "${message}", severity: "ERROR", detail: Some("Failing row contains (task)."), column: None, hint: None }), transient: false })`,
    { clientVersion: 'test' },
  );
  it('matches only SQLSTATE 23514 naming chk_nodes_task_role_runnable in the primary error', () => {
    expect(isTaskRoleRunnableViolation(engine('23514', 'new row for relation \\"nodes\\" violates check constraint \\"chk_nodes_task_role_runnable\\"'))).toBe(true);
    expect(isTaskRoleRunnableViolation(engine('23514', 'new row for relation \\"nodes\\" violates check constraint \\"chk_other\\"'))).toBe(false);
    expect(isTaskRoleRunnableViolation(engine('23505', 'duplicate key chk_nodes_task_role_runnable'))).toBe(false);
    expect(isTaskRoleRunnableViolation(new Error('chk_nodes_task_role_runnable'))).toBe(false);
  });
  it('formats as TASK_ROLE_NOT_RUNNABLE with a fixed message that echoes no row', () => {
    const raw = engine('23514', 'new row for relation \\"nodes\\" violates check constraint \\"chk_nodes_task_role_runnable\\"');
    const out = formatGraphQLError({ message: raw.message, extensions: { code: 'INTERNAL_SERVER_ERROR' } }, new GraphQLError(raw.message, { originalError: raw }));
    expect(out.extensions?.code).toBe('TASK_ROLE_NOT_RUNNABLE');
    expect(out.message).not.toMatch(/Failing row|chk_nodes/);
  });
});
