/**
 * #5595 (parity with #5321/#5404, cor:acl:140:02, :05): `hadron_create_grant` names an APP holder for exactly the actions GraphQL
 * `createGrant` takes one for (memory.read in both forms, memory.write, secret.use), through the same manager arm, so the row is the
 * same and every create-time refusal is the same text. holderRef stays a required string and, for an App holder, is the App's id.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { addAppSecretVersion } from '../lib/secrets/appSecrets.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { dropTestActions, seedWorld, type World } from '../lib/grants/grantFixtures3668.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { SHAPE_CREATE_GRANT } from './grantTools.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let w: World;
let manager: string; // OWNER of `kb`'s own organization, ADMIN of the App's
let outsider: string; // a READER of the App's organization: manages nothing
let kb: { id: string };

const mcp = (userId: string) => createTestableMcpServer(
  { userId, roles: [], clientId: `user:${userId}`, appId: w.appId, organizationId: w.orgId } as AuthContext,
  { sessionId: `g-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const ctxOf = (userId: string): Context => ({ db, userId, roles: [] } as unknown as Context);
const input = (over: Record<string, unknown> = {}): Record<string, unknown> & { startsAt?: string; expiresAt?: string } => ({
  app: w.appId, action: 'memory.read', values: { memory: kb.id }, holderKind: 'APP', holderRef: w.appId, reason: 'r', ...over,
});
const gql = (userId: string, i: ReturnType<typeof input>) => (resolvers.Mutation as any).createGrant({}, {
  input: { appRef: i.app as string, action: i.action, values: i.values, holderKind: i.holderKind, holderRef: i.holderRef, reason: i.reason, startsAt: i.startsAt, expiresAt: i.expiresAt },
}, ctxOf(userId));
/** GraphQL's refusal, spelled as the MCP tool spells it: `[code] message`. */
const gqlRefusal = (userId: string, i: ReturnType<typeof input>) => gql(userId, i).then(() => 'OK', (e: any) => `[${String(e.extensions.code).toLowerCase()}] ${e.message}`);
const row = async (id: string) => {
  const r = await db.$queryRawUnsafe<Record<string, unknown>[]>('SELECT * FROM grants WHERE id = $1', id);
  // Only the row's own identity and write stamps differ between two creates; the terms (starts_at, expires_at) are compared.
  return Object.fromEntries(Object.entries(r[0]).filter(([k]) => !['id', 'created_at', 'updated_at'].includes(k)));
};

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  await cleanDb(db);
  w = await seedWorld();
  await upsertPlatformActions(db);
  const person = async (h: string) => (await db.user.create({ data: { handle: `${h}-${generateId().slice(-6)}` } })).id;
  [manager, outsider] = [await person('mgr'), await person('out')];
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: manager, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: outsider, role: 'READER' } });
  kb = await db.memory.create({ data: { id: generateId(), name: 'kb', urn: `${w.orgUrn}:kb-${generateId().slice(-6)}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: w.orgId } as never });
});
afterAll(async () => { await cleanDb(db); await dropTestActions(); await db.$executeRawUnsafe(`DELETE FROM actions WHERE name IN ('secret.reveal', 'secret.use')`); vi.unstubAllEnvs(); });

/** A real webfetch-auth secret of the App, with a current version a use grant can bind. */
const appSecret = async () => {
  vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32));
  const id = generateId();
  await db.$executeRaw`INSERT INTO secrets (id, owner_type, owner_id, name, kind, metadata, updated_at) VALUES (${id}, 'app', ${w.appId}, 'api', 'webfetch-auth', '{"type":"bearer","urlPrefix":"https://api.example.test/"}'::jsonb, now())`;
  const payload = JSON.stringify({ type: 'bearer', token: 'synthetic' });
  await db.$transaction((tx) => addAppSecretVersion(tx, { id, ownerId: w.appId }, payload, Buffer.byteLength(payload), { userId: manager, workerId: null, sessionId: null }));
  return id;
};

describe('hadron_create_grant with an App holder (#5595)', () => {
  it('the input schema (checked before the handler on a real connection; parsed directly here) admits APP and still refuses USER and junk', () => {
    const kind = SHAPE_CREATE_GRANT.holderKind;
    for (const k of ['WORKER', 'AGENT', 'APP']) expect(kind.safeParse(k).success).toBe(true);
    for (const k of ['USER', 'app', '']) expect(kind.safeParse(k).success).toBe(false);
  });

  it('memory.read form (b), form (a) and memory.write: accepted, and the row equals the one GraphQL makes, field for field', async () => {
    const cases = [
      input(),
      input({ values: { memory: w.orgId } }),
      input({ action: 'memory.write', values: { memory: kb.id, prefix: 'notes' } }),
      { ...input(), startsAt: '2030-01-01T00:00:00.000Z', expiresAt: '2030-02-01T00:00:00.000Z' },
    ];
    for (const c of cases) {
      const viaMcp = JSON.parse(await mcp(manager).callToolText('hadron_create_grant', c));
      expect(viaMcp).toMatchObject({ holderKind: 'APP', holderId: w.appId, requestedByUserId: manager, requestedByWorkerId: null, activatedAt: null, allows: false });
      const viaGql = await gql(manager, c);
      expect(await row(viaMcp.id)).toEqual(await row(viaGql.id));
    }
  });

  it('secret.use is not shut at the door: an App holder reaches the terms check, as on GraphQL', async () => {
    const c = input({ action: 'secret.use', values: { secret: generateId() } });
    const out = await mcp(manager).callToolText('hadron_create_grant', c);
    expect(out).toBe(await gqlRefusal(manager, c));
    expect(out).toMatch(/^\[grant_values_invalid\]/);
  });

  it('secret.use on a real secret of the App: accepted, and the row equals the one GraphQL makes', async () => {
    const secret = await appSecret();
    const c = input({ action: 'secret.use', values: { secret, 'auto-delete': 'keep', 'binding-prefix': 'https://api.example.test/v1', 'binding-header': 'Authorization' } });
    const viaMcp = JSON.parse(await mcp(manager).callToolText('hadron_create_grant', c));
    expect(viaMcp).toMatchObject({ holderKind: 'APP', holderId: w.appId, activatedAt: null, allows: false });
    const viaGql = await gql(manager, c);
    expect(await row(viaMcp.id)).toEqual(await row(viaGql.id));
  });

  it('an App holder for any other action is refused with the GraphQL text, and nothing is written', async () => {
    const secret = await appSecret();
    for (const c of [
      input({ action: 'secret.reveal', values: { secret, 'auto-delete': 'keep' } }),
      input({ action: 'schedule.create', values: { entryNode: generateId() } }),
    ]) {
      const out = await mcp(manager).callToolText('hadron_create_grant', c);
      expect(out.startsWith('[grant_holder_not_allowed]')).toBe(true);
      expect(out).toBe(await gqlRefusal(manager, c));
    }
    expect(await db.grant.count()).toBe(0);
  });

  it('refusals are the GraphQL text, and nothing is written: a non-manager, another App\'s id as holder, memory "*", a worker holder for memory.read', async () => {
    const wrongId = input({ holderRef: w.app2Id });
    const star = input({ values: { memory: '*' } });
    const worker = input({ holderKind: 'WORKER', holderRef: w.workerId });
    for (const [who, c, code] of [
      [outsider, input(), 'grant_not_manager'], [manager, wrongId, 'grant_holder_not_allowed'],
      [manager, star, 'grant_values_invalid'], [manager, worker, 'grant_holder_not_allowed'],
    ] as const) {
      const out = await mcp(who).callToolText('hadron_create_grant', c);
      expect(out.startsWith(`[${code}]`)).toBe(true);
      expect(out).toBe(await gqlRefusal(who, c));
    }
    expect(await db.grant.count()).toBe(0);
  });

  it('the tool description names the App holder, its actions, and the signer each memory.read form needs', async () => {
    const d = mcp(manager).toolDescription('hadron_create_grant');
    expect(d).toMatch(/APP/);
    expect(d).toMatch(/memory\.read/);
    expect(d).toMatch(/memory\.write/);
    expect(d).toMatch(/secret\.use/);
    expect(d).toMatch(/ADMIN or OWNER of the App's organization/);
    expect(d).toMatch(/manager of every named memory/);
  });
});
