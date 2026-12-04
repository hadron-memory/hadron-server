import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
/**
 * #1868 — the MCP modules that delegate to GraphQL carry the presented
 * hdr_user_ key (`auth.apiKeyId`) into their per-call Context, so the shared
 * authorized transaction re-checks it is still unrevoked at the write
 * (authorizedTx.ts). Each pin opens a connection with a real user key, revokes
 * the key, then writes: the write is refused and nothing lands.
 *
 * In production `handleMcpRequest` re-authenticates the bearer per request, so
 * only a revoke landing inside one in-flight request reaches this layer (the
 * residual #1868 hardens). The test drives that layer directly.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirsOf } from '../../../shared/test/layout.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey, type AuthContext } from '../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { signWakeProof } from '../../team/lib/tickers/wakeProof.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const as = (userId: string): Context => ({ db, userId, roles: [] });
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;
const code = (t: string) => /^\[([a-z_]+)\]/.exec(t)?.[1].toUpperCase() ?? 'NO_ERROR';

let admin: { id: string };
let member: { id: string };
let memory: { id: string; urn: string };
let app: { id: string };
let workerId: string;
let rookId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Key Org 1868', urn: `key1868-${generateId().toLowerCase()}.example` } });
  admin = await db.user.create({ data: { githubId: 186801, githubUsername: 'k-admin', handle: 'k-admin', roles: [] } });
  member = await db.user.create({ data: { githubId: 186802, githubUsername: 'k-member', handle: 'k-member', roles: [] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: member.id, role: 'CONTRIBUTOR' },
  ] });
  memory = await M.createMemory(null, { orgRef: org.id, name: 'discussion' }, as(admin.id));
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.id.toLowerCase()}:team` } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, as(admin.id));
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Anne', slug: 'anne', heldByUserId: member.id }, select: { id: true } })).id;
  rookId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Rook', slug: 'rook' }, select: { id: true } })).id;
});

/** A genuine, signed wake proof issued to `userId` for the App's worker: it passes every check before the transaction. */
const proofFor = (userId: string) => signWakeProof({
  v: 2, kind: 'wake-proof', appId: app.id, workerId, requester: { userId },
  channels: [], ticks: [], tasks: [], exempt: false, issuedAt: Date.now(),
});

/** A connection authenticated by `userId`'s user API key, and a way to revoke that key. */
async function keyedConnection(userId: string) {
  const { userApiKey } = await mintUserApiKey(db, { userId, createdBy: userId, label: 'presented key', issuedVia: 'portal' });
  const auth = { userId, apiKeyId: userApiKey.id, roles: ['READER'], clientId: `user:${userId}` } as AuthContext;
  const mcp = createTestableMcpServer(auth, { sessionId: `k-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
  // #3082: hadron_task_create / hadron_ack_wakes / hadron_set_worker_reports_to are disabled on MCP, so those pins call the
  // resolver with the same Context the MCP wrapper built (userId + apiKeyId, the presented session as sessionId).
  const gql = (sessionId?: string): Context => ({ db, userId, apiKeyId: userApiKey.id, roles: ['READER'], ...(sessionId ? { sessionId } : {}) });
  return { mcp, gql, revoke: () => M.revokeUserApiKey(null, { id: userApiKey.id }, as(userId)) };
}

const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return (e as { extensions?: { code?: string } }).extensions?.code ?? String(e); }
};

describe('#1868: a revoked hdr_user_ key cannot write through the delegating MCP tools', () => {
  it('commentTools: hadron_create_comment is refused and writes no comment', async () => {
    const target = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 't:1', name: 'Target', content: 'Body' } });
    const { mcp, revoke } = await keyedConnection(member.id);
    await revoke();
    const t = text(await mcp.callTool('hadron_create_comment', { targetRef: target.id, body: 'after revocation' }));
    expect(code(t)).toBe('FORBIDDEN');
    expect(await db.node.count({ where: { nodeType: 'comment' } })).toBe(0);
  });

  it('agentTaskTools: createAgentTask with a revoked key is refused and creates no task (resolver; #3082 moved from MCP)', async () => {
    const plain = await db.session.create({ data: { id: generateId(), userId: member.id }, select: { id: true } });
    const { gql, revoke } = await keyedConnection(member.id);
    await revoke();
    // The agent-task resolvers conceal an authority denial as the App being unknown.
    expect(await codeOf(M.createAgentTask({}, { input: { appRef: app.id, title: 'after revocation' } }, gql(plain.id)))).toBe('APP_NOT_FOUND');
    expect(await db.agentTask.count()).toBe(0);
  });

  it('tickerTools: acknowledgeWakes with a genuine proof is refused at the key check (resolver; #3082 moved from MCP)', async () => {
    const plain = await db.session.create({ data: { id: generateId(), userId: member.id }, select: { id: true } });
    const { gql, revoke } = await keyedConnection(member.id);
    await revoke();
    // acknowledgeWakes maps the transaction's denial to the requester-mismatch refusal.
    expect(await codeOf(M.acknowledgeWakes({}, { proofs: [proofFor(member.id)] }, gql(plain.id)))).toBe('WAKE_PROOF_REQUESTER_MISMATCH');
  });

  it('worker tools: setWorkerReportsTo with a revoked key is refused and changes nothing (Anne #1872 sweep; resolver, #3082)', async () => {
    const { gql, revoke } = await keyedConnection(admin.id);
    await revoke();
    await expect(M.setWorkerReportsTo({}, { workerRef: workerId, reportsTo: rookId }, gql())).rejects.toThrow(/may change who it reports to/);
    expect((await db.worker.findUniqueOrThrow({ where: { id: workerId } })).reportsToWorkerId).toBeNull();
  });

  it('a live key still writes through the same paths (the control)', async () => {
    const target = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 't:2', name: 'Target', content: 'Body' } });
    const plain = await db.session.create({ data: { id: generateId(), userId: member.id }, select: { id: true } });
    const { mcp, gql } = await keyedConnection(member.id);
    expect(code(text(await mcp.callTool('hadron_create_comment', { targetRef: target.id, body: 'live key' })))).toBe('NO_ERROR');
    expect(await codeOf(M.createAgentTask({}, { input: { appRef: app.id, title: 'live key' } }, gql(plain.id)))).toBe('NO_ERROR');
    expect((await M.acknowledgeWakes({}, { proofs: [proofFor(member.id)] }, gql(plain.id))).acknowledged).toBeGreaterThanOrEqual(0);
  });

  it('a live key sets reports-to (the worker-tool control)', async () => {
    const { gql } = await keyedConnection(admin.id);
    expect(await codeOf(M.setWorkerReportsTo({}, { workerRef: workerId, reportsTo: rookId }, gql()))).toBe('NO_ERROR');
    expect((await db.worker.findUniqueOrThrow({ where: { id: workerId } })).reportsToWorkerId).toBe(rookId);
  });
});

describe('#1868: no MCP GraphQL context drops the presented key (source audit)', () => {
  // Every Context literal the MCP surface builds from the connection's auth
  // carries auth.apiKeyId, so a new builder cannot silently skip the shared
  // transaction's key re-check (Anne's #1872 sweep found ten that did).
  it('every `userId: auth.userId ?? undefined` context in src/mcp also sets apiKeyId', () => {
    const missing: string[] = [];
    for (const dir of dirsOf('mcp')) for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))) {
      const lines = readFileSync(`${dir}/${file}`, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (!/^\s*userId: auth\.userId \?\? undefined,/.test(line)) return;
        // The literal's own lines: up to its closing brace.
        const end = lines.findIndex((l, j) => j > i && /^\s*}\)?[,;)]*\s*$/.test(l));
        const body = lines.slice(Math.max(0, i - 8), end === -1 ? i + 20 : end + 1).join('\n');
        if (!/apiKeyId: auth\.apiKeyId/.test(body)) missing.push(`${dir}/${file}:${i + 1}`);
      });
    }
    expect(missing).toEqual([]);
  });
});
