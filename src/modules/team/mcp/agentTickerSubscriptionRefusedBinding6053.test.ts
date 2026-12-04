/**
 * #6053, MCP parity: the Agent ticker-subscription tools delegate to the GraphQL doors with the request's session
 * projection (`mcpRequestSessionContext`). A refused session binding there (the initialization binding of a user
 * transport, or this request's named session) is judged as a worker and refused, never served as the holder; the same
 * person with no session acts as themselves.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let userId: string;
let agentId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Rb6053 mcp', urn: 'rb6053mcp.example' } });
  userId = (await db.user.create({ data: { handle: 'rb6053-mcp', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'Coordinator role', urn: 'rb6053mcp.example:agent' } })).id;
});

const person = (): AuthContext => ({ userId, roles: ['READER'], clientId: `user:${userId}` });
const add = (auth: AuthContext) =>
  createTestableMcpServer(auth).callToolText('hadron_agent_ticker_subscription_add', { agentRef: agentId, name: 'fresh' });

describe('#6053 MCP hadron_agent_ticker_subscription_add', () => {
  it.each<[string, Partial<AuthContext>]>([
    ['the transport\'s session binding was refused', { sessionBindingRefused: true }],
    ['this request named a session that was refused', { requestSession: { sessionId: 'ended-session', refused: true } }],
  ])('is refused when %s, and writes nothing', async (_label, binding) => {
    const out = await add({ ...person(), ...binding });
    expect(out).toMatch(/agent_management_worker_session_refused|AGENT_MANAGEMENT_WORKER_SESSION_REFUSED/);
    expect(await db.agentTickerSubscription.count()).toBe(0);
  });

  it('the same person with no session adds it', async () => {
    expect(await add(person())).toMatch(/Added\./);
    expect(await db.agentTickerSubscription.count()).toBe(1);
  });
});
