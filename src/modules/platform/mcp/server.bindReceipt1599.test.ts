import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
/** #1599: real MCP receipts identify the session argument separately from the worker. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import * as workerResolvers from '../api/graphql/schema/resolvers.worker.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { startWorkerSessionGql } from '../test/startWorkerSessionGql.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

let userId: string;
let appId: string;
let workerId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Receipt', urn: `receipt-${generateId()}.example` } });
  const user = await db.user.create({ data: { githubId: 159901, githubUsername: 'receipt-user' } });
  userId = user.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Engineer', urn: `${org.urn}:engineer` } });
  await serveAgentBootPrompt(db, agent.id, 'You are {{worker.name}}.');
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  appId = app.id;
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  await db.appMember.create({ data: { appId, userId, role: 'owner' } });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'Iris', slug: 'iris' } })).id;
});

afterEach(() => vi.restoreAllMocks());

const server = () => createTestableMcpServer({ userId, appId, roles: ['READER'], clientId: `user:${userId}` }, { sessionId: generateId() });

/** Read the committed identity independently of the receipt being checked. */
async function boundSessionId() {
  return (await db.session.findFirstOrThrow({ where: { workerId, endedAt: null }, orderBy: { startedAt: 'desc' } })).id;
}

// #3082: MCP no longer binds a worker, so the start / briefing-failure / resume / get-worker / compose-under-session
// receipt tests were deleted: the bind refusal is pinned in server.mcpTeamCut3082.test.ts, and get-worker / resume are
// disabled tools. The two receipt shapes that survive on the enabled tools are kept below; the worker session is
// started through GraphQL (startWorkerSessionGql, as the CLI does) and presented via the session header.
describe('#1599 bound identity labels', () => {
  it('whoami labels each id on its own bound row', async () => {
    const sessionId = await startWorkerSessionGql({ workerRef: workerId, force: true, userId, appId });
    expect(sessionId).not.toBe(workerId);
    const srv = createTestableMcpServer({ userId, appId, roles: ['READER'], clientId: `user:${userId}`, sessionId } as never, { sessionId: generateId() });
    const text = await srv.callToolText('hadron_whoami', {});
    expect(text).toContain(`- session ${sessionId} (worker session id; pass as \`session\``);
    expect(text).toContain(`worker id: ${workerId}`);
    expect(text).not.toContain(`worker id: ${sessionId}`);
  });

  it('a plain session labels its session id without inventing a worker identity', async () => {
    const srv = server();
    const text = await srv.callToolText('hadron_start_session', { description: 'plain work' });
    const session = await db.session.findFirstOrThrow({ where: { userId, workerId: null } });
    expect(text).toContain(`Session started: ${session.id}`);
    expect(text).toContain(`Session id: ${session.id} (pass as \`session\``);
    expect(text).not.toContain('Worker session id:');
    expect(text).not.toContain('worker id:');
    expect((await srv.callToolText('hadron_whoami', {}))).toContain('working as: nobody');
  });
});
