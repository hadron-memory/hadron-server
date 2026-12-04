import { withTestOperationKey } from '../../../../../shared/test/operationKey.js';
/** #1644: encryption transitions retain strict ownership (cor:acl:010:02, DT). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateDataKey, parseDataKey } from '../../../../../shared/lib/crypto.js';
import { makeKeyVerifier } from '../../../lib/memoryUnlock.js';
import { isAuthenticatedStringEnvelope } from '../../../lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../lib/sessionKeyCache.js';
import { memoryMutations } from './resolvers.mutation.memory.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { encryptWithSecret } from '../../../../platform/test/encryptMemoryWithSecret.js';

let orgId: string;
let ownerId: string;
let otherId: string;
let appId: string;
let otherAppId: string;
let memoryId: string;
let nodeId: string;
let sessionId: string;
const dataKey = Buffer.alloc(32, 17).toString('base64');

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { name: 'Encryption owner', urn: 'enc-owner.test' } });
  orgId = org.id;
  const owner = await db.user.create({ data: { handle: 'enc-owner', roles: ['READER'] } });
  const other = await db.user.create({ data: { handle: 'enc-admin', roles: ['READER'] } });
  ownerId = owner.id;
  otherId = other.id;
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: ownerId, role: 'READER' },
    { organizationId: org.id, userId: otherId, role: 'ADMIN' },
  ] });
  const app = await db.app.create({ data: { name: 'Owner App', urn: 'enc-owner.test:app', organizationId: org.id } });
  appId = app.id;
  const otherApp = await db.app.create({ data: { name: 'Sibling App', urn: 'enc-owner.test:sibling', organizationId: org.id } });
  otherAppId = otherApp.id;
  await db.appMember.create({ data: { appId, userId: otherId, role: 'member' } });
  const memory = await db.memory.create({ data: { name: 'Private', urn: 'enc-owner.test:private', class: 'private', organizationId: org.id, userId: ownerId } });
  memoryId = memory.id;
  const node = await db.node.create({ data: { memoryId, loc: 'note', name: 'Note', content: 'current private note', abstract: 'private abstract', data: { value: 'private data' } } });
  nodeId = node.id;
  await db.nodeRevision.create({ data: { nodeId, memoryId, loc: 'note', name: 'Note', content: 'historical private note' } });
  const session = await db.session.create({ data: { id: generateId(), appId, userId: ownerId, memoryId } });
  sessionId = session.id;
});

/** Ciphertext and key metadata must stay unchanged when authority is refused. */
async function snapshot() {
  return {
    memory: await db.memory.findUniqueOrThrow({ where: { id: memoryId } }),
    node: await db.node.findUniqueOrThrow({ where: { id: nodeId } }),
    revisions: await db.nodeRevision.findMany({ where: { nodeId }, orderBy: { id: 'asc' } }),
  };
}

const ownerCtx = (overrides: Partial<Context> = {}): Context => ({ db, userId: ownerId, roles: ['READER'], ...overrides });

describe('#1644 encryption authority', () => {
  it.each(['same-org App key', 'bound App key', 'sibling App key', 'org admin', 'platform admin', 'App member', 'impersonated owner'])('%s cannot convert a registered private memory', async kind => {
    const callers: Record<string, Context> = {
      'same-org App key': { db, appId, roles: [] },
      'bound App key': { db, appId, sessionId, roles: [] },
      'sibling App key': { db, appId: otherAppId, roles: [] },
      'org admin': { db, userId: otherId, roles: ['READER'] },
      'platform admin': { db, userId: otherId, roles: ['ADMIN'] },
      'App member': { db, userId: otherId, appId, roles: ['READER'] },
      'impersonated owner': ownerCtx({ impersonation: { orgId, actorUserId: otherId } as Context['impersonation'] }),
    };
    const before = await snapshot();
    await expect(encryptWithSecret({}, { memoryRef: memoryId, dataKey }, callers[kind]))
      .rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await snapshot()).toEqual(before);
    expect(sessionKeyCache.getByMemoryId(memoryId)).toBeNull();
  });

  it.each(['plain owner', 'owner with App selection', 'owner with platform role'])('%s can encrypt and complete history under the same key', async kind => {
    const ctx = ownerCtx(kind === 'owner with App selection' ? { appId: otherAppId } : kind === 'owner with platform role' ? { roles: ['ADMIN'] } : {});
    const result = await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ctx);
    expect(result).toMatchObject({ userId: ownerId, isEncrypted: true });
    const key = parseDataKey(dataKey);
    const after = await snapshot();
    expect(isAuthenticatedStringEnvelope(after.node.content, key)).toBe(true);
    expect(isAuthenticatedStringEnvelope(after.node.abstract, key)).toBe(true);
    for (const revision of after.revisions) expect(isAuthenticatedStringEnvelope(revision.content, key)).toBe(true);
    const beforeCompletion = await snapshot();
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ctx);
    expect(await snapshot()).toEqual(beforeCompletion);
  });

  it("an owning App's operation key never first-encrypts its own plaintext private memory (#1796 step 2, §10)", async () => {
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'Owner agent', urn: `enc-owner.test:agent-${generateId()}` } });
    await db.memory.update({ where: { id: memoryId }, data: { appId, userMemoryOfAgentId: agent.id } });
    const before = await snapshot();
    // appCompletionOnly needs memory.isEncrypted: with the argument gone, that arm is the only thing that
    // keeps an operation key (completion only) from becoming a first encryption.
    await expect(withTestOperationKey(dataKey, appId, () => resolvers.Mutation.encryptMemory({}, { memoryRef: memoryId }, { db, appId, roles: [] } as Context)))
      .rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await snapshot()).toEqual(before);
    expect(before.memory.isEncrypted).toBe(false);
  });

  it('an App key cannot complete a free-standing encrypted holding even with the correct key', async () => {
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ownerCtx());
    const before = await snapshot();
    await expect(encryptWithSecret({}, { memoryRef: memoryId, dataKey }, { db, appId, roles: [] }))
      .rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await snapshot()).toEqual(before);
  });

  it.each([false, true])('owner changes after preflight; locked encryption recheck refuses (already encrypted=%s)', async encrypted => {
    if (encrypted) await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ownerCtx());
    const before = await snapshot();
    const original = db.memory.findUniqueOrThrow.bind(db.memory);
    let changed = false;
    const read = vi.spyOn(db.memory, 'findUniqueOrThrow').mockImplementation((async (args: any) => {
      const row = await original(args);
      if (!changed && args.where.id === memoryId) {
        changed = true;
        await db.memory.update({ where: { id: memoryId }, data: { userId: otherId } });
      }
      return row;
    }) as typeof db.memory.findUniqueOrThrow);
    try {
      await expect(encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ownerCtx())).rejects.toThrow();
    } finally { read.mockRestore(); }
    expect(changed).toBe(true);
    const after = await snapshot();
    expect(after.memory).toMatchObject({ userId: otherId, isEncrypted: before.memory.isEncrypted, keyVerifier: before.memory.keyVerifier, kdfSalt: before.memory.kdfSalt, kdfParams: before.memory.kdfParams });
    expect(after.node).toEqual(before.node);
    expect(after.revisions).toEqual(before.revisions);
  });

  it.each([undefined, dataKey])('promotion cannot be used on a registered private holding (key=%s)', async promotionKey => {
    const agent = await db.agent.create({ data: { name: 'Registered agent', urn: 'enc-owner.test:registered-agent', organizationId: orgId } });
    await db.memory.update({ where: { id: memoryId }, data: { appId, userMemoryOfAgentId: agent.id } });
    const before = await snapshot();
    const usersBefore = await db.user.count();
    await expect(withTestOperationKey(promotionKey, ({ db, appId, roles: [] }).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'new-user' }, { db, appId, roles: [] })))
      .rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await snapshot()).toEqual(before);
    expect(await db.user.count()).toBe(usersBefore);
  });

  it.each([undefined, dataKey])('anonymous promotion stays within its own App (key=%s)', async promotionKey => {
    const agent = await db.agent.create({ data: { name: 'Anonymous agent', urn: 'enc-owner.test:anon-agent', organizationId: orgId } });
    const anon = await db.memory.create({ data: { name: 'Anonymous', urn: 'enc-owner.test:anon', organizationId: orgId, appId, userMemoryOfAgentId: agent.id, anonymousExpiresAt: new Date(Date.now() + 86400000), class: 'app' } });
    const before = await db.memory.findUniqueOrThrow({ where: { id: anon.id } });
    const usersBefore = await db.user.count();
    await expect(withTestOperationKey(promotionKey, ({ db, appId: otherAppId, roles: [] }).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: anon.id, externalUserId: 'sibling-user' }, { db, appId: otherAppId, roles: [] })))
      .rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await db.memory.findUniqueOrThrow({ where: { id: anon.id } })).toEqual(before);
    expect(await db.user.count()).toBe(usersBefore);
  });
  it.each(['owner', 'key', 'App'])('conversion refuses a changed %s before writing enumerated nodes', async change => {
    await db.memory.update({ where: { id: memoryId }, data: {
      isEncrypted: true, keyVerifier: makeKeyVerifier(parseDataKey(dataKey)),
      ...(change === 'App' ? { appId, userMemoryOfAgentId: (await db.agent.create({ data: { name: 'Fence agent', urn: 'enc-owner.test:fence-agent', organizationId: orgId } })).id } : {}),
    } });
    const before = await snapshot();
    const original = db.node.findMany.bind(db.node);
    let changed = false;
    const scan = vi.spyOn(db.node, 'findMany').mockImplementation((async (args: any) => {
      const rows = await original(args);
      if (!changed && args.where.memoryId === memoryId) {
        changed = true;
        await db.memory.update({ where: { id: memoryId }, data: change === 'owner'
          ? { userId: otherId } : change === 'App' ? { appId: otherAppId } : { keyVerifier: makeKeyVerifier(generateDataKey()) } });
      }
      return rows;
    }) as typeof db.node.findMany);
    try {
      await expect(encryptWithSecret({}, { memoryRef: memoryId, dataKey }, change === 'App' ? { db, appId, roles: [] } : ownerCtx())).rejects.toThrow();
    } finally { scan.mockRestore(); }
    expect(changed).toBe(true);
    const after = await snapshot();
    if (change === 'owner') expect(after.memory.userId).toBe(otherId);
    else if (change === 'App') expect(after.memory.appId).toBe(otherAppId);
    else expect(after.memory.keyVerifier).not.toBe(before.memory.keyVerifier);
    expect(after.node).toEqual(before.node);
    expect(after.revisions).toEqual(before.revisions);
  });

  it.each([[undefined, 'app'], [dataKey, 'app'], [undefined, 'expiry'], [dataKey, 'expiry'], [undefined, 'cleared'], [dataKey, 'cleared']] as const)('promotion rechecks anonymous scope under its transaction lock (key=%s, change=%s)', async (promotionKey, change) => {
    const agent = await db.agent.create({ data: { name: 'Race agent', urn: 'enc-owner.test:race-agent', organizationId: orgId } });
    const anon = await db.memory.create({ data: { name: 'Race anonymous', urn: 'enc-owner.test:race', organizationId: orgId, appId, userMemoryOfAgentId: agent.id, anonymousExpiresAt: new Date(Date.now() + 86400000), class: 'app' } });
    const original = db.memory.findUniqueOrThrow.bind(db.memory);
    let changed = false;
    const read = vi.spyOn(db.memory, 'findUniqueOrThrow').mockImplementation((async (args: any) => {
      const row = await original(args);
      if (!changed && args.where.id === anon.id) {
        changed = true;
        await db.memory.update({ where: { id: anon.id }, data: change === 'app' ? { appId: otherAppId } : { anonymousExpiresAt: change === 'cleared' ? null : new Date(0) } });
      }
      return row;
    }) as typeof db.memory.findUniqueOrThrow);
    try {
      await expect(withTestOperationKey(promotionKey, ({ db, appId, roles: [] }).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: anon.id, externalUserId: 'race-user' }, { db, appId, roles: [] })))
        .rejects.toMatchObject({ extensions: { code: 'MEMORY_WRITE_CONFLICT' } });
    } finally { read.mockRestore(); }
    expect(await db.memory.findUniqueOrThrow({ where: { id: anon.id } })).toMatchObject({
      urn: anon.urn, appId: change === 'app' ? otherAppId : appId,
      anonymousExpiresAt: change === 'expiry' ? new Date(0) : change === 'cleared' ? null : anon.anonymousExpiresAt,
      userId: null, isEncrypted: false, keyVerifier: null,
    });
  });

  it.each([[undefined, 'impersonation'], [dataKey, 'impersonation'], [undefined, 'deleted'], [dataKey, 'deleted']] as const)('anonymous promotion refuses %s / %s', async (promotionKey, denial) => {
    const agent = await db.agent.create({ data: { name: 'Denied agent', urn: 'enc-owner.test:denied-agent', organizationId: orgId } });
    await db.memory.update({ where: { id: memoryId }, data: {
      class: 'app', userId: null, appId, userMemoryOfAgentId: agent.id,
      anonymousExpiresAt: new Date(Date.now() + 86400000),
      deletedAt: denial === 'deleted' ? new Date() : null,
    } });
    const before = await snapshot();
    const usersBefore = await db.user.count();
    const ctx: Context = { db, appId, roles: [], ...(denial === 'impersonation'
      ? { impersonation: { orgId, actorUserId: otherId } as Context['impersonation'] } : {}) };
    await expect(withTestOperationKey(promotionKey, (ctx).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'denied-user' }, ctx))).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await db.user.count()).toBe(usersBefore);
  });

  it.each([undefined, dataKey])('expired anonymous promotion is refused before provisioning (key=%s)', async promotionKey => {
    const agent = await db.agent.create({ data: { name: 'Expired agent', urn: 'enc-owner.test:expired-agent', organizationId: orgId } });
    await db.memory.update({ where: { id: memoryId }, data: {
      class: 'app', userId: null, appId, userMemoryOfAgentId: agent.id,
      anonymousExpiresAt: new Date(0),
    } });
    const before = await snapshot();
    const usersBefore = await db.user.count();
    await expect(withTestOperationKey(promotionKey, ({ db, appId, roles: [] }).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'expired-user' }, { db, appId, roles: [] }))).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await db.user.count()).toBe(usersBefore);
  });

  it.each([undefined, dataKey])('expiry crossed after locked validation rolls back the final claim (key=%s)', async promotionKey => {
    const agent = await db.agent.create({ data: { name: 'Claim agent', urn: 'enc-owner.test:claim-agent', organizationId: orgId } });
    await db.memory.update({ where: { id: memoryId }, data: {
      class: 'app', userId: null, appId, userMemoryOfAgentId: agent.id,
      anonymousExpiresAt: new Date(Date.now() + 86400000),
    } });
    const before = await snapshot();
    const aliasesBefore = await db.urnAlias.count();
    const usersBefore = await db.user.count();
    const transaction = db.$transaction.bind(db) as any;
    let crossed = false;
    const intercept = vi.spyOn(db, '$transaction').mockImplementation((async (input: any, options: any) => {
      if (typeof input !== 'function') return transaction(input, options);
      return transaction(async (tx: any) => input(new Proxy(tx, {
        get(target, property) {
          if (property !== '$executeRaw') return Reflect.get(target, property);
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            if (strings.join('').includes('UPDATE memories SET urn')) {
              crossed = true;
              // The entry and locked checks have already passed. Move expiry
              // into the past immediately before executing the real claim SQL.
              await target.memory.update({ where: { id: memoryId }, data: { anonymousExpiresAt: new Date(0) } });
            }
            return target.$executeRaw(strings, ...values);
          };
        },
      })), options);
    }) as typeof db.$transaction);
    try {
      await expect(withTestOperationKey(promotionKey, ({ db, appId, roles: [] }).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'late-expiry-user' }, { db, appId, roles: [] })))
        .rejects.toMatchObject({ extensions: { code: 'MEMORY_WRITE_CONFLICT' } });
    } finally { intercept.mockRestore(); }
    expect(crossed).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(await db.urnAlias.count()).toBe(aliasesBefore);
    // Existing provisioning occurs outside the claim transaction. A late
    // refusal preserves memory/alias/history but retains the external user.
    expect(await db.user.count()).toBe(usersBefore + 1);
  });

  it.each(['owning App', 'wrong key', 'sibling App', 'impersonation', 'user selecting App', 'plaintext', 'no verifier', 'passphrase'])('App completion authority: %s', async kind => {
    const agent = await db.agent.create({ data: { name: 'Completion agent', urn: 'enc-owner.test:completion-agent', organizationId: orgId } });
    await db.memory.update({ where: { id: memoryId }, data: {
      appId, userMemoryOfAgentId: agent.id,
      isEncrypted: kind !== 'plaintext',
      keyVerifier: kind === 'plaintext' || kind === 'no verifier' ? null : makeKeyVerifier(parseDataKey(dataKey)),
    } });
    const before = await snapshot();
    const ctx: Context = { db, appId: kind === 'sibling App' ? otherAppId : appId, roles: [],
      ...(kind === 'user selecting App' ? { userId: otherId } : {}),
      ...(kind === 'impersonation' ? { impersonation: { orgId, actorUserId: otherId } as Context['impersonation'] } : {}),
    };
    const call = encryptWithSecret({}, kind === 'passphrase' ? { memoryRef: memoryId, passphrase: 'app-key-must-use-existing-data-key' } : { memoryRef: memoryId, dataKey: kind === 'wrong key' ? generateDataKey().raw.toString('base64') : dataKey }, ctx);
    if (kind === 'owning App') {
      await call;
      const after = await snapshot();
      expect(after.memory.keyVerifier).toBe(before.memory.keyVerifier);
      expect(after.memory.userId).toBe(ownerId);
      expect(isAuthenticatedStringEnvelope(after.node.content, parseDataKey(dataKey))).toBe(true);
      for (const revision of after.revisions) expect(isAuthenticatedStringEnvelope(revision.content, parseDataKey(dataKey))).toBe(true);
    } else {
      await expect(call).rejects.toThrow();
      expect(await snapshot()).toEqual(before);
    }
  });

  it.each([false, true])('legacy personal rows retain the existing class refusal (encrypted=%s)', async encrypted => {
    await db.memory.update({ where: { id: memoryId }, data: {
      class: 'personal', isEncrypted: encrypted,
      keyVerifier: encrypted ? makeKeyVerifier(parseDataKey(dataKey)) : null,
    } });
    const before = await snapshot();
    await expect(encryptWithSecret({}, { memoryRef: memoryId, dataKey }, ownerCtx()))
      .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await snapshot()).toEqual(before);
  });

  it.each([undefined, null, ''])('a missing or empty user identity never owns an ownerless memory (%s)', async userId => {
    await db.memory.update({ where: { id: memoryId }, data: { class: 'knowledge', userId: null } });
    const before = await snapshot();
    await expect(encryptWithSecret({}, { memoryRef: memoryId, dataKey }, { db, userId, roles: [] } as Context))
      .rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });

  it.each([undefined, dataKey])('ambiguous legacy holdings without App scope or expiry fail closed (key=%s)', async promotionKey => {
    const agent = await db.agent.create({ data: { name: 'Legacy agent', urn: 'enc-owner.test:legacy-agent', organizationId: orgId } });
    await db.memory.update({ where: { id: memoryId }, data: { class: 'knowledge', userId: null, appId: null, userMemoryOfAgentId: agent.id, anonymousExpiresAt: null } });
    const before = await snapshot();
    const usersBefore = await db.user.count();
    await expect(withTestOperationKey(promotionKey, ({ db, appId, roles: [] }).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'legacy-user' }, { db, appId, roles: [] })))
      .rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await db.user.count()).toBe(usersBefore);
  });

  it('an ownerless anonymous memory never grants public encryption to an App key', async () => {
    const anon = await db.memory.create({ data: { name: 'Ownerless', urn: 'enc-owner.test:ownerless', organizationId: orgId, appId, class: 'app' } });
    await expect(encryptWithSecret({}, { memoryRef: anon.id, dataKey }, { db, appId, roles: [] }))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await db.memory.findUniqueOrThrow({ where: { id: anon.id } })).toEqual(anon);
  });

  it('the owning App recovers committed promotion with its existing key after interrupted completion', async () => {
    const agent = await db.agent.create({ data: { name: 'Recovery agent', urn: 'enc-owner.test:recovery-agent', organizationId: orgId } });
    await db.memory.update({ where: { id: memoryId }, data: { class: 'app', userId: null, appId, userMemoryOfAgentId: agent.id, anonymousExpiresAt: new Date(Date.now() + 86400000) } });
    const completion = vi.spyOn(memoryMutations, 'encryptMemory').mockRejectedValueOnce(new Error('ENCRYPTION_INCOMPLETE'));
    try {
      await expect(withTestOperationKey(dataKey, ({ db, appId, roles: [] }).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'recovery-owner' }, { db, appId, roles: [] })))
        .rejects.toThrow('ENCRYPTION_INCOMPLETE');
    } finally { completion.mockRestore(); }
    const claimed = await snapshot();
    expect(claimed.memory.isEncrypted).toBe(true);
    expect(claimed.memory.userId).toBeTruthy();
    await expect(withTestOperationKey(dataKey, ({ db, appId, roles: [] }).appId, () => resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'recovery-owner' }, { db, appId, roles: [] })))
      .rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await snapshot()).toEqual(claimed);
    await encryptWithSecret({}, { memoryRef: memoryId, dataKey }, { db, appId, roles: [] });
    const recovered = await snapshot();
    for (const revision of recovered.revisions) expect(isAuthenticatedStringEnvelope(revision.content, parseDataKey(dataKey))).toBe(true);
  });

  it('a plaintext-linked holding cannot be linked again to another external user', async () => {
    const agent = await db.agent.create({ data: { name: 'Link once agent', urn: 'enc-owner.test:link-once', organizationId: orgId } });
    await db.memory.update({ where: { id: memoryId }, data: {
      class: 'app', userId: null, appId, userMemoryOfAgentId: agent.id,
      anonymousExpiresAt: new Date(Date.now() + 86400000),
    } });
    const linked = await resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'first-owner' }, { db, appId, roles: [] });
    const firstUser = await db.user.findFirstOrThrow({ where: { externalAppId: appId, externalId: 'first-owner' } });
    expect(linked).toMatchObject({ createdBy: firstUser.id, anonymousExpiresAt: null, class: 'app', userId: null });
    const before = await snapshot();
    const usersBefore = await db.user.count();
    await expect(resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId: 'second-owner' }, { db, appId, roles: [] }))
      .rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(await snapshot()).toEqual(before);
    expect(await db.user.count()).toBe(usersBefore);
  });

});
