/**
 * #2973 PR1 (cor:agt:040:10) — the BIND surface of the signed serve: where the serving organisation has switched
 * signing on and the deployment ships signing, a bind whose boot prompt has no signed revision is refused
 * BOOT_PROMPT_NOT_SIGNED and rolls back whole (no session, no record); a signed one binds and records. The in-transaction
 * resolve (`serveBindInTransaction`, resolvers.worker.ts) runs inside the bind transaction; the only row IT locks is the
 * compiled node (serve.ts's FOR SHARE) — the switch, signature and passkey reads race exactly as every approval-walk
 * read does, and a change there is picked up by the next resolve (Bob item 2, delta review of deef730133).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { insertSoftPasskey, softPasskey } from '../../../../auth/test/softPasskey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { computeApprovalHash } from '../../../../core/lib/approvalHash.js';
import { BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_NODE_TYPE, withCompileWrite } from '../../../lib/bootPrompt.js';
import { sha256Hex, type CompiledProvenance } from '../../../lib/bootCompile/provenance.js';
import { signaturePayloadBytes, SIGNATURE_PAYLOAD_V3 } from '../../../../core/lib/signing/payload.js';
import { clearSignatureVerifyCache } from '../../../../auth/lib/signing/verify.js';
import { completeSigningRequestInTransaction, createSigningRequestInTransaction } from '../../../../core/lib/signing/requests.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveBindInTransaction } from './resolvers.worker.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';

const M = resolvers.Mutation as any;
let org: any, app: any, agent: any, admin: any, worker: any, signerId: string, memoryId: string;
const ctx = (extra: Partial<Context> = {}): Context => ({ db, userId: admin.id, roles: ['READER'], ...extra });
const code = async (p: Promise<unknown>) => { try { await p; return 'RESOLVED'; } catch (e: any) { return e?.extensions?.code ?? e?.message; } };
const bind = () => M.startSession({}, { input: { id: generateId(), tool: 'vitest', appRef: app.id, workerRef: worker.id, force: true, llmModel: 'm-1' } }, ctx());
const records = () => db.servedPrompt.findMany({ orderBy: { servedAt: 'asc' } });

const provenance = (): CompiledProvenance => ({
  version: 1,
  occurrences: [{ order: 0, depth: 0, parent: null, kind: 'source', nodeId: 'src', revNo: 1, hash: sha256Hex('src'), selection: { rev: null, approved: true, signed: false } }],
});
async function compiled(content: string) {
  const node = await withCompileWrite(() => db.node.create({ data: { id: generateId(), memoryId, loc: `boot:${generateId().slice(0, 6)}`, name: 'compiled', content, role: BOOT_PROMPT_COMPILED_ROLE, nodeType: BOOT_PROMPT_NODE_TYPE } }));
  await db.compiledPromptRevision.create({ data: { compiledNodeId: node.id, compiledRevNo: 1, contentHash: sha256Hex(content), targetKind: 'AGENT', targetAgentId: agent.id, provenance: provenance() as never, occurrenceCount: 1 } });
  await approve(node.id);
  return node.id as string;
}
async function approve(nodeId: string) {
  const n = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
  await db.node.update({ where: { id: nodeId }, data: { approvedRevNo: n.revSeq, approvedAt: new Date(), approvedByInfo: 't', approvalHash: computeApprovalHash({ title: n.name, abstract: n.abstract, content: n.content }) } });
}
/** Sign the node's current revision through the real ceremony. */
async function sign(nodeId: string) {
  const key = softPasskey();
  await insertSoftPasskey(db, signerId, key, { label: 'Bind signer', rpId: RP });
  const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, nodeId, {
    memoryId, requester: { userId: signerId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
  }));
  await db.$transaction((tx) => completeSigningRequestInTransaction(tx, req.id, {
    memoryId, signerId, credentialId: key.credentialId,
    assertion: key.assert({
      payload: signaturePayloadBytes(SIGNATURE_PAYLOAD_V3, { nodeId, approvalHash: req.approvalHash, requestId: req.id }),
      origin: ORIGIN, rpId: RP,
    }),
    mayWrite: async () => true,
  }));
}
const pointAgent = (id: string) => db.agent.update({ where: { id: agent.id }, data: { bootPromptNodeId: id, bootPromptUrn: `u:${id}` } });

beforeEach(async () => {
  await cleanDb(db);
  clearSignatureVerifyCache();
  process.env.SIGNING_CEREMONY_ORIGINS = ORIGIN;
  process.env.PASSKEY_RP_ID = RP;
  process.env.PASSKEY_SIGNING_ENABLED = 'true'; // the deployment ships signing (G2)
  const n = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'Serve', urn: `serve-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 297332, githubUsername: `serve-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Role', personaRole: 'tester', description: 'LEGACY {{worker.name}}' }, ctx());
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const made = await M.castWorker({}, { appRef: app.id, agentRef: agent.id, name: 'Iris' }, ctx());
  worker = await db.worker.findUniqueOrThrow({ where: { id: made.id } });
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'sys', urn: `${org.urn}:sys`, organizationId: org.id } })).id;
  signerId = (await db.user.create({ data: { githubId: 297333, githubUsername: `signer-${n}`, roles: [] } })).id;
  // The compiled prompt lives in `memoryId`; the stamp's fence resolves the memory's Agent, so the agent's system
  // memory must BE that memory, and the signer must manage it (org ADMIN → the stamp's manager grade).
  await db.agent.update({ where: { id: agent.id }, data: { systemMemoryId: memoryId } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: signerId, role: 'ADMIN' } });
});
afterEach(() => {
  delete process.env.SIGNING_CEREMONY_ORIGINS;
  delete process.env.PASSKEY_RP_ID;
  delete process.env.PASSKEY_SIGNING_ENABLED;
});

describe('#2973 bind surface', () => {
  it('an approved but unsigned prompt refuses the bind BOOT_PROMPT_NOT_SIGNED and rolls back whole (no session, no record)', async () => {
    await db.organization.update({ where: { id: org.id }, data: { bootPromptSigningRequired: true } });
    const node = await compiled('unsigned');
    await pointAgent(node);
    const sessions = await db.session.count();
    expect(await code(bind())).toBe('BOOT_PROMPT_NOT_SIGNED');
    expect(await db.session.count()).toBe(sessions);
    expect(await records()).toEqual([]);
  });

  it('a signed prompt binds and records the served revision', async () => {
    await db.organization.update({ where: { id: org.id }, data: { bootPromptSigningRequired: true } });
    const node = await compiled('signed for {{worker.name}}');
    await sign(node);
    await pointAgent(node);
    const session = await bind();
    const [rec] = await records();
    expect(rec).toMatchObject({ kind: 'BIND', sessionId: session.id, appId: app.id, agentId: agent.id, pointerLevel: 'AGENT', compiledNodeId: node, servedRevSeq: 1 });
  });

  it('the in-transaction resolve refuses with the same typed refusal, so the bind transaction rolls back whole', async () => {
    await db.organization.update({ where: { id: org.id }, data: { bootPromptSigningRequired: true } });
    const node = await compiled('unsigned');
    await pointAgent(node);
    // The real bind shape: the session row is created INSIDE the same transaction whose
    // serveBindInTransaction leg then refuses (resolvers.worker.ts) — the rollback must take the
    // session row with it, not only the record (Bob old-12, delta review of 77c9fda85b: the session
    // used to be made outside the transaction, so the refusal proved nothing about the row that
    // matters, and the row leaked).
    const sessions = await db.session.count();
    await expect(db.$transaction(async (tx) => {
      const session = await tx.session.create({ data: { id: generateId(), appId: app.id, userId: admin.id, agentId: agent.id } });
      await serveBindInTransaction(tx as never, ctx(), { sessionId: session.id, workerId: worker.id, appId: app.id, agentId: agent.id, llmModel: 'm-1' });
    })).rejects.toMatchObject({ extensions: { code: 'BOOT_PROMPT_NOT_SIGNED' } });
    expect(await records()).toEqual([]);
    expect(await db.session.count()).toBe(sessions); // the in-transaction session row rolled back too
  });
});
