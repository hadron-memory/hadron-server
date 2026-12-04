/**
 * #5751 (gate ruling on the builder question, option A): `hadron_create_grant.values` is a CLOSED shape. A top-level `__proto__`
 * in it, no longer dropped by the input parse, reaches `createGrant`'s values check, which refuses any undeclared key after the
 * manager, holder and action gates: `[grant_values_invalid]`, no row. The answer stays the one the GraphQL door gives the same
 * JSON, so the grant door keeps its one values answer (not `[json_key_reserved]`). On main the parse stripped the key and the
 * grant was created.
 *
 * The call goes through a real MCP client over the linked in-memory transport, so the SDK's own zod parse runs, with the
 * arguments from `JSON.parse` (an own `__proto__` key, as a JSON-RPC body has it).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { dropTestActions, seedReadableNodes, seedWorld, type World } from '../lib/grants/grantFixtures3668.js';
import { createMcpServerInstance } from '../../../composition/mcp/server.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

beforeAll(() => { vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); });
afterAll(async () => { await cleanDb(db); await dropTestActions(); vi.unstubAllEnvs(); });

let w: World;
let pubNode: string;
let managerId: string;
let memberId: string;
let holderWorkerId: string;

async function call(userId: string, json: string): Promise<{ isError: boolean; text: string }> {
  const auth = { userId, roles: ['READER'], clientId: `user:${userId}`, appId: w.appId, organizationId: w.orgId };
  const server = createMcpServerInstance(auth as never, () => undefined, { kind: 'multi-app' });
  const client = new Client({ name: 'grant-proto-5751', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const r = await client.callTool({ name: 'hadron_create_grant', arguments: JSON.parse(json) });
    const text = ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? '').join('\n');
    return { isError: (r as { isError?: boolean }).isError === true, text };
  } finally {
    await client.close();
    await server.close();
  }
}
const input = (values: string) =>
  `{"app":"${w.appId}","action":"schedule.create","values":${values},"holderKind":"WORKER","holderRef":"${holderWorkerId}","reason":"r"}`;
const rows = () => db.$queryRawUnsafe<unknown[]>('SELECT id FROM grants');

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  [pubNode] = await seedReadableNodes(w.orgId);
  await upsertPlatformActions(db);
  memberId = w.userId; managerId = w.user2Id;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: memberId, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  holderWorkerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: 'p', slug: `p-${generateId().slice(0, 6)}` } })).id;
});

describe('#5751 hadron_create_grant values: a top-level __proto__ is refused by the closed-shape check', () => {
  // A string value is one the terms encoder would accept, so only the closed-shape key check refuses it; an object value is
  // refused by that check first and, past it, by the encoder (both GRANT_VALUES_INVALID).
  it.each([['a string', '"x"'], ['an object', '{"x":1}']])('a manager gets [grant_values_invalid] for %s under __proto__, and no row is written', async (_l, v) => {
    const r = await call(managerId, input(`{"__proto__":${v},"entryNode":"${pubNode}"}`));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^\[grant_values_invalid\]/);
    expect(await rows()).toHaveLength(0);
  });

  it('a member who does not manage the App gets the same answer with and without the key (the manager gate runs first)', async () => {
    const withKey = await call(memberId, input(`{"__proto__":{"x":1},"entryNode":"${pubNode}"}`));
    const without = await call(memberId, input(`{"entryNode":"${pubNode}"}`));
    expect(withKey.text).toMatch(/^\[grant_not_manager\]/);
    expect(withKey).toEqual(without);
    expect(await rows()).toHaveLength(0);
  });

  it('control: the same values without the key create the grant', async () => {
    const r = await call(managerId, input(`{"entryNode":"${pubNode}"}`));
    expect(r.isError, r.text).toBe(false);
    expect(await rows()).toHaveLength(1);
  });
});
