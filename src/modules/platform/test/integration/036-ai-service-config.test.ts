import { captureSetupConsent } from '../../lib/automation/pins.js';
/**
 * 036-ai-service-config — integration tests.
 *
 * Covers, per tasks.md:
 *  - T009  DB invariants: chk_ai_service_config_owner + partial unique
 *          (owner, name) indexes (Constitution S5 regression guard).
 *  - T012  US1: resolveAIConfig precedence matrix (App > Agent > Org >
 *          Host), disabled-skip, absent-level skip, fallback + typed
 *          error, auth gates, effective-org selection.
 *  - T015  US2: CRUD per owner level, duplicate-name rejection, masked
 *          exposure on every management response (SC-003), key-preserve
 *          on update, auth matrix.
 *  - T018  US3: legacy shims (updateAgentAIConfig / clearAgentAIConfig /
 *          agentAIConfig / appAIConfig / field resolvers) over the
 *          registry, incl. the fresh-migration "nothing configured" state.
 *  - T019  US4: consumer name-reference contract (hit, miss→default,
 *          miss→NoAiConfigAvailableError).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { waitForLockWaiters } from '../../../../shared/test/lockWait.js';

import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { decryptToken, encryptToken } from '../../../../shared/lib/tokenCrypto.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import {
  NoAiConfigAvailableError,
  resolveAiConfig,
  resolveAiConfigs,
  resolveAiConfigWithFallback,
} from '../../lib/aiConfig.js';
import { makeProdRunDeps } from '../../jobs/appRunDeps.js';
import type { AppRun } from '../../../../generated/prisma/index.js';

let org: { id: string };
let otherOrg: { id: string };
let admin: { id: string };
let outsider: { id: string };
let agent: { id: string };
let app: { id: string };
let server: { id: string };

function ctxFor(userId: string, overrides: Partial<Context> = {}): Context {
  return { db, roles: [], userId, ...overrides };
}

function platformAdminCtx(): Context {
  return { db, roles: ['ADMIN'], userId: admin.id };
}

async function createConfig(
  owner: { agentId?: string; appId?: string; organizationId?: string; hadronServerId?: string },
  name: string,
  opts: { provider?: string; model?: string; apiKey?: string | null; enabled?: boolean } = {},
) {
  return db.aiServiceConfig.create({
    data: {
      ...owner,
      name,
      provider: opts.provider ?? 'anthropic',
      model: opts.model ?? 'claude-opus-4-6',
      ...(opts.apiKey === null
        ? {}
        : {
            apiKeyEncrypted: encryptToken(opts.apiKey ?? `sk-${name}-${Object.keys(owner)[0]}`),
            apiKeyPreview: '…test',
          }),
      enabled: opts.enabled ?? true,
    },
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const orgRow = await db.organization.create({
    data: { id: generateId(), name: 'Acme', urn: 'acme-036' },
  });
  const otherOrgRow = await db.organization.create({
    data: { id: generateId(), name: 'Rival', urn: 'rival-036' },
  });
  org = { id: orgRow.id };
  otherOrg = { id: otherOrgRow.id };
  admin = await db.user.create({
    data: { id: generateId(), handle: 'cfg-admin', githubId: 36001, name: 'Admin' },
  });
  outsider = await db.user.create({
    data: { id: generateId(), handle: 'cfg-outsider', githubId: 36002, name: 'Outsider' },
  });
  await db.orgMember.createMany({
    data: [
      { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' },
      { id: generateId(), organizationId: otherOrg.id, userId: outsider.id, role: 'ADMIN' },
    ],
  });
  agent = await db.agent.create({
    data: { id: generateId(), name: 'Juno', urn: 'acme-036:juno', organizationId: org.id },
  });
  app = await db.app.create({
    data: { id: generateId(), name: 'Juno @ Acme', urn: 'acme-036:juno-app', organizationId: org.id },
  });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  server = await db.hadronServer.create({
    data: { id: generateId(), url: 'https://test.hadron.local' },
  });
});

// ─────────────────────────────────────────────────────────────────────────
// T009 — DB invariants (Constitution S5)
// ─────────────────────────────────────────────────────────────────────────

describe('DB invariants', () => {
  it('chk_ai_service_config_owner exists in the test schema', async () => {
    const rows = await db.$queryRawUnsafe<{ conname: string }[]>(
      `SELECT conname FROM pg_constraint WHERE conname = 'chk_ai_service_config_owner'`,
    );
    expect(rows).toHaveLength(1);
  });

  it('rejects a config with zero owners', async () => {
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO ai_service_configs (id, name, provider, model) VALUES ('x036a', 'default', 'anthropic', 'm')`,
      ),
    ).rejects.toThrow(/chk_ai_service_config_owner/);
  });

  it('rejects a config with two owners', async () => {
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO ai_service_configs (id, name, provider, model, agent_id, app_id)
         VALUES ('x036b', 'default', 'anthropic', 'm', '${agent.id}', '${app.id}')`,
      ),
    ).rejects.toThrow(/chk_ai_service_config_owner/);
  });

  it('rejects a duplicate (owner, name) via the partial unique index', async () => {
    await createConfig({ agentId: agent.id }, 'fast');
    await expect(createConfig({ agentId: agent.id }, 'fast')).rejects.toThrow();
    // Same name on a different owner is fine.
    await expect(createConfig({ appId: app.id }, 'fast')).resolves.toBeTruthy();
  });

  it('cascades config deletion when the owner entity is deleted (FR-016)', async () => {
    await createConfig({ appId: app.id }, 'default');
    await db.app.delete({ where: { id: app.id } });
    expect(await db.aiServiceConfig.findFirst({ where: { appId: app.id } })).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────
// T012 — US1: resolution precedence
// ─────────────────────────────────────────────────────────────────────────

describe('resolveAIConfig precedence (US1)', () => {
  it('App-level config wins over Agent, Org, and Host for the same name', async () => {
    await createConfig({ appId: app.id }, 'default', { apiKey: 'sk-app' });
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-agent' });
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org' });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host' });

    const resolved = await resolvers.Query.resolveAIConfig(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(resolved.ownerType).toBe('APP');
    expect(resolved.apiKey).toBe('sk-app');
  });

  it('falls back outward level by level as inner configs disappear', async () => {
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-agent' });
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org' });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host' });

    const viaAgent = await resolvers.Query.resolveAIConfig(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(viaAgent.ownerType).toBe('AGENT');
    expect(viaAgent.apiKey).toBe('sk-agent');

    await db.aiServiceConfig.deleteMany({ where: { agentId: agent.id } });
    const viaOrg = await resolvers.Query.resolveAIConfig(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(viaOrg.ownerType).toBe('ORGANIZATION');
    expect(viaOrg.apiKey).toBe('sk-org');

    await db.aiServiceConfig.deleteMany({ where: { organizationId: org.id } });
    expect(await resolvers.Query.resolveAIConfig(
      {}, { appRef: app.id, agentRef: agent.id }, ctxFor(admin.id),
    )).toMatchObject({ ownerType: 'HADRON_SERVER', apiKey: null });
    const viaHost = await resolvers.Query.resolveAIConfig(
      {},
      { appRef: app.id, agentRef: agent.id },
      platformAdminCtx(),
    );
    expect(viaHost.ownerType).toBe('HADRON_SERVER');
    expect(viaHost.apiKey).toBe('sk-host');
  });

  it('skips a disabled config and continues outward (FR-008)', async () => {
    await createConfig({ appId: app.id }, 'default', { apiKey: 'sk-app', enabled: false });
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-agent' });
    const resolved = await resolvers.Query.resolveAIConfig(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(resolved.ownerType).toBe('AGENT');
  });

  it('agent-only context consults the Agent org (FR-017 absent-level skip)', async () => {
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org' });
    const resolved = await resolvers.Query.resolveAIConfig(
      {},
      { agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(resolved.ownerType).toBe('ORGANIZATION');
  });

  it('App context consults the App org, not the Agent builder org (Juno pattern)', async () => {
    // Agent lives in otherOrg (the builder); App installs it in org.
    const foreignAgent = await db.agent.create({
      data: { id: generateId(), name: 'Foreign', urn: 'rival-036:foreign', organizationId: otherOrg.id },
    });
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-install-org' });
    await createConfig({ organizationId: otherOrg.id }, 'default', { apiKey: 'sk-builder-org' });
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: app.id, agentRef: foreignAgent.id }, ctxFor(admin.id),
    // #1946 (ruling A): not installed in the named App answers as absent.
    )).rejects.toThrow(/AGENT_NOT_FOUND/);
    await db.appAgent.create({ data: { appId: app.id, agentId: foreignAgent.id } });
    await db.agentOrgGrant.create({ data: { agentId: foreignAgent.id, orgId: org.id, activatedAt: new Date() } });
    const resolved = await resolvers.Query.resolveAIConfig(
      {},
      { appRef: app.id, agentRef: foreignAgent.id },
      ctxFor(admin.id),
    );
    expect(resolved.apiKey).toBe('sk-install-org');
  });

  it('explicit name miss falls back to default; default miss is the typed error (FR-007)', async () => {
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-default' });
    const fallback = await resolvers.Query.resolveAIConfig(
      {},
      { name: 'fast', agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(fallback.name).toBe('default');

    await db.aiServiceConfig.deleteMany({});
    await expect(
      resolvers.Query.resolveAIConfig({}, { name: 'fast', agentRef: agent.id }, ctxFor(admin.id)),
    ).rejects.toMatchObject({ extensions: { code: 'NoAiConfigAvailableError' } });
  });

  it('a resolvable config without a key is unusable (typed error, no key material)', async () => {
    await createConfig({ agentId: agent.id }, 'default', { apiKey: null });
    await expect(
      resolvers.Query.resolveAIConfig({}, { agentRef: agent.id }, ctxFor(admin.id)),
    ).rejects.toMatchObject({ extensions: { code: 'NoAiConfigAvailableError' } });
  });

  it('denies non-admins of the effective org, and host-only contexts to non-platform-admins', async () => {
    await createConfig({ agentId: agent.id }, 'default');
    await expect(
      resolvers.Query.resolveAIConfig({}, { agentRef: agent.id }, ctxFor(outsider.id)),
    // #1944: an outsider can't read the Agent, so it answers as absent.
    ).rejects.toThrow(/AGENT_NOT_FOUND/);
    await expect(
      resolvers.Query.resolveAIConfig({}, {}, ctxFor(admin.id)),
    ).rejects.toThrow(/Forbidden/);
    // Platform admin may resolve host-only contexts.
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host' });
    const resolved = await resolvers.Query.resolveAIConfig({}, {}, platformAdminCtx());
    expect(resolved.ownerType).toBe('HADRON_SERVER');
  });
});

describe('resolveAIConfig user-owned App decrypt gate (#1487)', () => {
  it('matches appAIConfig: owner succeeds, unrelated org admin and platform admin are denied', async () => {
    const owner = await db.user.create({
      data: { id: generateId(), handle: 'cfg-victim', githubId: 36006, name: 'Victim' },
    });
    const victimApp = await db.app.create({
      data: { id: generateId(), name: 'Private App', urn: 'cfg-victim:private-app', ownerUserId: owner.id },
    });
    await createConfig({ appId: victimApp.id }, 'default', { apiKey: 'sk-victim-only' });

    const ownerCtx = ctxFor(owner.id);
    expect((await resolvers.Query.appAIConfig({}, { appRef: victimApp.id }, ownerCtx))?.apiKey)
      .toBe('sk-victim-only');
    expect((await resolvers.Query.resolveAIConfig({}, { appRef: victimApp.id }, ownerCtx)).apiKey)
      .toBe('sk-victim-only');
    expect((await resolvers.Query.resolveAIConfig(
      {}, { appRef: 'hrn:app:cfg-victim:private-app' }, ownerCtx,
    )).apiKey).toBe('sk-victim-only');

    for (const deniedCtx of [ctxFor(admin.id), platformAdminCtx()]) {
      await expect(resolvers.Query.appAIConfig({}, { appRef: victimApp.id }, deniedCtx))
        .rejects.toThrow(/Forbidden/);
      await expect(resolvers.Query.resolveAIConfig({}, { appRef: victimApp.id }, deniedCtx))
        .rejects.toThrow(/Forbidden/);
    }
    // R1/R1e: an unrelated org ADMIN cannot borrow their own Agent's org
    // as authority for the victim App, by either id or published URN.
    for (const refs of [
      { appRef: victimApp.id, agentRef: agent.id },
      { appRef: 'hrn:app:cfg-victim:private-app', agentRef: 'hrn:agent:acme-036:juno' },
    ]) {
      await expect(resolvers.Query.resolveAIConfig({}, refs, ctxFor(admin.id)))
        .rejects.toThrow(/Forbidden/);
    }
    // Even a real install does not make an org admin the App's owner.
    await db.appAgent.create({ data: { appId: victimApp.id, agentId: agent.id } });
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: victimApp.id, agentRef: agent.id }, ctxFor(admin.id),
    )).rejects.toThrow(/Forbidden/);
  });

  it('rejects a fabricated App-Agent pair before the App key is decrypted', async () => {
    const owner = await db.user.create({
      data: { id: generateId(), handle: 'cfg-install-owner', githubId: 36007, name: 'Owner' },
    });
    const ownAgent = await db.agent.create({
      data: { id: generateId(), name: 'Personal', urn: 'cfg-install-owner:personal', ownerUserId: owner.id },
    });
    const ownApp = await db.app.create({
      data: { id: generateId(), name: 'Personal App', urn: 'cfg-install-owner:app', ownerUserId: owner.id },
    });
    await createConfig({ appId: ownApp.id }, 'default', { apiKey: 'sk-owner-only' });
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: ownApp.id, agentRef: ownAgent.id }, ctxFor(owner.id),
    // #1946 (ruling A): still refused before any decrypt, now as absent.
    )).rejects.toThrow(/AGENT_NOT_FOUND/);
    await db.appAgent.create({ data: { appId: ownApp.id, agentId: ownAgent.id } });
    expect((await resolvers.Query.resolveAIConfig(
      {}, { appRef: ownApp.id, agentRef: ownAgent.id }, ctxFor(owner.id),
    )).apiKey).toBe('sk-owner-only');
  });

  it('does not expose an installed org Agent’s organization key through a user-owned App', async () => {
    await db.agent.update({ where: { id: agent.id }, data: { visibility: 'ORGANIZATION' } });
    const owner = await db.user.create({
      data: { id: generateId(), handle: 'cfg-no-org-owner', githubId: 36008, name: 'Owner' },
    });
    const ownApp = await db.app.create({
      data: { id: generateId(), name: 'User App', urn: 'cfg-no-org-owner:app', ownerUserId: owner.id },
    });
    await db.appAgent.create({ data: { appId: ownApp.id, agentId: agent.id } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'READER' } });
    await db.agentSubscription.create({ data: { agentId: agent.id, userId: owner.id, activatedAt: new Date() } });
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org-private' });

    // #5075: the publisher organization's configuration does not answer in a person's App (cor:dmo:050:10).
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: ownApp.id, agentRef: agent.id }, ctxFor(owner.id),
    )).rejects.toMatchObject({ extensions: { code: 'NoAiConfigAvailableError' } });
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: ownApp.id, agentRef: agent.id }, ctxFor(admin.id),
    )).rejects.toThrow(/Forbidden/);

    await db.aiServiceConfig.deleteMany({ where: { organizationId: org.id } });
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-agent-private' });
    expect(await resolvers.Query.resolveAIConfig(
      {}, { appRef: ownApp.id, agentRef: agent.id }, ctxFor(owner.id),
    )).toMatchObject({ apiKey: null });

    await db.aiServiceConfig.deleteMany({ where: { agentId: agent.id } });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-private' });
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: ownApp.id, agentRef: agent.id }, ctxFor(owner.id),
    )).rejects.toMatchObject({ extensions: { code: 'NoAiConfigAvailableError' } });
  });
});

describe('resolveAIConfig platform key boundary (#4645)', () => {
  it('never decrypts the host key for an org admin through Agent, App, or both', async () => {
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-platform-private' });
    const contexts = [
      { agentRef: agent.id },
      { appRef: app.id },
      { appRef: app.id, agentRef: agent.id },
    ];
    for (const refs of contexts) {
      const identity = await resolvers.Query.resolveAIConfig({}, refs, ctxFor(admin.id));
      expect(identity).toMatchObject({ name: 'default', ownerType: 'HADRON_SERVER', apiKey: null });
      expect(JSON.stringify(identity)).not.toContain('sk-platform-private');

      const platform = await resolvers.Query.resolveAIConfig({}, refs, platformAdminCtx());
      expect(platform).toMatchObject({ name: 'default', ownerType: 'HADRON_SERVER', apiKey: 'sk-platform-private' });
    }
  });

  it('withholds the credential from a READER-created org OWNER while server-side fallback remains available', async () => {
    const reader = await db.user.create({
      data: { id: generateId(), handle: 'host-key-reader', githubId: 36009, name: 'Reader' },
    });
    const readerCtx = ctxFor(reader.id, { roles: ['READER'] });
    const createdOrg = await resolvers.Mutation.createOrganization(
      {}, { name: 'Reader Org', urn: 'reader-host-key.example' }, readerCtx,
    );
    expect(await db.orgMember.findFirst({
      where: { organizationId: createdOrg.id, userId: reader.id, role: 'OWNER' },
    })).not.toBeNull();
    const ownAgent = await db.agent.create({
      data: { id: generateId(), name: 'Reader Agent', urn: 'reader-host-key.example:agent', organizationId: createdOrg.id },
    });
    const ownApp = await db.app.create({
      data: { id: generateId(), name: 'Reader App', urn: 'reader-host-key.example:app', organizationId: createdOrg.id },
    });
    await db.appAgent.create({ data: { appId: ownApp.id, agentId: ownAgent.id } });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-platform-only' });

    expect(await resolvers.Query.resolveAIConfig(
      {}, { appRef: ownApp.id, agentRef: ownAgent.id }, readerCtx,
    )).toMatchObject({ ownerType: 'HADRON_SERVER', apiKey: null });
    const serverSide = await resolveAiConfigWithFallback(db, null, {
      appId: ownApp.id, agentId: ownAgent.id, organizationId: createdOrg.id,
    });
    expect(serverSide.ownerType).toBe('HADRON_SERVER');
    expect(decryptToken(serverSide.config.apiKeyEncrypted!)).toBe('sk-platform-only');
    expect(await resolvers.Query.agentAIConfig({}, { agentRef: ownAgent.id }, readerCtx)).toBeNull();
    expect(await resolvers.Query.appAIConfig({}, { appRef: ownApp.id }, readerCtx)).toBeNull();
  });
});

describe('resolveAIConfig for a user-owned Agent (#1363)', () => {
  it('lets its owner decrypt a user-owned App config before the Agent and host levels', async () => {
    const owner = await db.user.create({
      data: { id: generateId(), handle: 'personal-app-cfg-owner', githubId: 36005, name: 'Owner' },
    });
    const personalAgent = await db.agent.create({
      data: { id: generateId(), name: 'Personal', urn: 'personal-app-cfg-036', ownerUserId: owner.id },
    });
    const personalApp = await db.app.create({
      data: { id: generateId(), name: 'Personal App', urn: 'personal-app-cfg-036', ownerUserId: owner.id },
    });
    await db.appAgent.create({ data: { appId: personalApp.id, agentId: personalAgent.id } });
    await createConfig({ appId: personalApp.id }, 'default', { apiKey: 'sk-personal-app' });
    await createConfig({ agentId: personalAgent.id }, 'default', { apiKey: 'sk-personal-agent' });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host' });

    const resolved = await resolvers.Query.resolveAIConfig(
      {}, { appRef: personalApp.id, agentRef: personalAgent.id }, ctxFor(owner.id),
    );
    expect(resolved.ownerType).toBe('APP');
    expect(resolved.apiKey).toBe('sk-personal-app');
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: personalApp.id, agentRef: personalAgent.id }, platformAdminCtx(),
    )).rejects.toThrow(/Forbidden/);

    const foreignApp = await db.app.create({
      data: { id: generateId(), name: 'Foreign App', urn: 'foreign-app-cfg-036', ownerUserId: outsider.id },
    });
    await createConfig({ appId: foreignApp.id }, 'default', { apiKey: 'sk-foreign-app' });
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: foreignApp.id, agentRef: personalAgent.id }, ctxFor(owner.id),
    )).rejects.toThrow(/Forbidden/);
  });

  it('uses the Agent owner gate for its own key, including admin and impersonation denials', async () => {
    const owner = await db.user.create({
      data: { id: generateId(), handle: 'personal-cfg-owner', githubId: 36003, name: 'Owner' },
    });
    const personalAgent = await db.agent.create({
      data: { id: generateId(), name: 'Personal', urn: 'personal-036', ownerUserId: owner.id },
    });
    const config = await createConfig({ agentId: personalAgent.id }, 'default', { apiKey: 'sk-personal' });

    const masked = await resolvers.Query.aiServiceConfig({}, { ref: config.id }, ctxFor(owner.id));
    expect(masked?.hasApiKey).toBe(true);
    expect(masked).not.toHaveProperty('apiKey');
    expect((await resolvers.Query.agentAIConfig({}, { agentRef: personalAgent.id }, ctxFor(owner.id)))?.apiKey)
      .toBe('sk-personal');

    const resolved = await resolvers.Query.resolveAIConfig(
      {}, { agentRef: personalAgent.id }, ctxFor(owner.id),
    );
    expect(resolved.ownerType).toBe('AGENT');
    expect(resolved.apiKey).toBe('sk-personal');

    const impersonated = ctxFor(owner.id, {
      impersonation: { sessionId: 'synthetic', actorUserId: admin.id, orgId: org.id, expiresAt: new Date(Date.now() + 60_000) },
    });
    // #1944: the outsider and the impersonated session can't read the personal
    // Agent, so it answers as absent; the platform admin can read it (#1787)
    // but the key stays owner-only, so it is refused FORBIDDEN.
    for (const deniedCtx of [ctxFor(outsider.id), impersonated]) {
      await expect(resolvers.Query.resolveAIConfig({}, { agentRef: personalAgent.id }, deniedCtx))
        .rejects.toThrow(/AGENT_NOT_FOUND/);
    }
    await expect(resolvers.Query.resolveAIConfig({}, { agentRef: personalAgent.id }, platformAdminCtx()))
      .rejects.toThrow(/Forbidden/);

    // An App context must not let an org admin bypass strict ownership of
    // the named personal Agent, even if the App has its own config.
    await createConfig({ appId: app.id }, 'default', { apiKey: 'sk-app' });
    // #1946 (Atilla's P2 on #1955): not installed in the named App answers as
    // absent, decided before the owner gate (ruling A)...
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: app.id, agentRef: personalAgent.id }, ctxFor(admin.id),
    )).rejects.toThrow(/AGENT_NOT_FOUND/);
    // ...and once it IS installed there, strict ownership still refuses the
    // org admin: the App context never bypasses the owner gate.
    await db.appAgent.create({ data: { appId: app.id, agentId: personalAgent.id } });
    await db.agentOrgGrant.create({ data: { agentId: personalAgent.id, orgId: org.id, activatedAt: new Date() } });
    await expect(resolvers.Query.resolveAIConfig(
      {}, { appRef: app.id, agentRef: personalAgent.id }, ctxFor(admin.id),
    )).rejects.toThrow(/Forbidden/);
  });

  it('does not expose a host fallback key through the personal Agent', async () => {
    const owner = await db.user.create({
      data: { id: generateId(), handle: 'personal-cfg-fallback', githubId: 36004, name: 'Owner' },
    });
    const personalAgent = await db.agent.create({
      data: { id: generateId(), name: 'Personal', urn: 'personal-fallback-036', ownerUserId: owner.id },
    });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host' });

    await expect(resolvers.Query.resolveAIConfig({}, { agentRef: personalAgent.id }, ctxFor(owner.id)))
      .rejects.toMatchObject({ extensions: { code: 'NoAiConfigAvailableError' } });
    await expect(resolvers.Query.resolveAIConfig({}, { agentRef: personalAgent.id }, platformAdminCtx()))
      .rejects.toThrow(/Forbidden/);

    // An enabled, nearer keyless row is unusable; it cannot fall through to
    // the host's keyed row or expose that key in the error.
    await createConfig({ agentId: personalAgent.id }, 'default', { apiKey: null });
    await expect(resolvers.Query.resolveAIConfig({}, { agentRef: personalAgent.id }, ctxFor(owner.id)))
      .rejects.toMatchObject({ extensions: { code: 'NoAiConfigAvailableError' } });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// resolveAiServiceConfigs — masked resolvable set (chatbot config picker)
// ─────────────────────────────────────────────────────────────────────────

describe('resolveAiServiceConfigs (masked picker)', () => {
  // The picker is gated on APP MEMBERSHIP, not org-admin rights: any member
  // of the App may list the configs their chat context can resolve. `member`
  // is an ordinary App member with no org role; the App installs the Agent
  // (023 N:M join) so agent-only contexts resolve membership too.
  let member: { id: string };
  beforeEach(async () => {
    member = await db.user.create({
      data: { id: generateId(), handle: 'cfg-member', githubId: 36003, name: 'Member' },
    });
    // Role is arbitrary here — the gate is membership, not the member role.
    await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  });

  it('returns the resolvable set deduped by name (innermost wins), masked', async () => {
    await createConfig({ appId: app.id }, 'default', { apiKey: 'sk-app' });
    // Shadowed by the App-level 'default' above:
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-agent' });
    await createConfig({ agentId: agent.id }, 'fast', { apiKey: 'sk-fast' });
    await createConfig({ organizationId: org.id }, 'frontier', { apiKey: 'sk-frontier' });
    await createConfig({ hadronServerId: server.id }, 'cheap', { apiKey: 'sk-host' });

    const list = await resolvers.Query.resolveAiServiceConfigs(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(member.id),
    );

    // One entry per name, sorted; 'default' came from the App (innermost).
    expect(list.map((c) => c.name)).toEqual(['cheap', 'default', 'fast', 'frontier']);
    const byName = Object.fromEntries(list.map((c) => [c.name, c]));
    expect(byName.default.ownerType).toBe('APP');
    expect(byName.fast.ownerType).toBe('AGENT');
    expect(byName.frontier.ownerType).toBe('ORGANIZATION');
    expect(byName.cheap.ownerType).toBe('HADRON_SERVER');

    // Non-managers retain identity and key existence, never preview cargo.
    for (const c of list) {
      expect(c.hasApiKey).toBe(true);
      expect(c.apiKeyPreview).toBeNull();
      expect('apiKey' in c).toBe(false);
      expect('apiKeyEncrypted' in c).toBe(false);
    }
    await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'member' } });
    const managed = await resolvers.Query.resolveAiServiceConfigs(
      {}, { appRef: app.id, agentRef: agent.id }, ctxFor(admin.id),
    );
    for (const c of managed) {
      expect(c.apiKeyPreview).toBe(c.ownerType === 'HADRON_SERVER' ? null : '…test');
    }
  });

  it('withholds an explicit endpoint from members; a public provider default stays visible (#1380 review)', async () => {
    const orgCfg = await createConfig({ organizationId: org.id }, 'lan', { provider: 'glm', apiKey: 'sk-lan' });
    await db.aiServiceConfig.update({ where: { id: orgCfg.id }, data: { endpoint: 'http://10.1.2.3:11434/v1' } });
    await createConfig({ organizationId: org.id }, 'default', { provider: 'glm', apiKey: 'sk-def' });
    const listed = await resolvers.Query.resolveAiServiceConfigs({}, { appRef: app.id }, ctxFor(member.id));
    const lan = listed.find((c) => c.name === 'lan')!;
    const dflt = listed.find((c) => c.name === 'default')!;
    expect([lan.endpoint, lan.effectiveEndpoint]).toEqual([null, null]);
    expect(JSON.stringify(listed)).not.toContain('10.1.2.3');
    expect(dflt.effectiveEndpoint).toBe('https://api.z.ai/api/paas/v4');
    // The owner's admins still see it through the management read.
    expect((await resolvers.Query.aiServiceConfig({}, { ref: orgCfg.id }, ctxFor(admin.id)))!.endpoint).toBe('http://10.1.2.3:11434/v1');
  });

  it('does NOT include configs owned by sibling Agents in the same App', async () => {
    // A second Agent in the same org/App. Resolution always runs for one
    // App+Agent pair, so the sibling's configs must never leak into the list.
    const sibling = await db.agent.create({
      data: { id: generateId(), name: 'Sib', urn: 'acme-036:sib', organizationId: org.id },
    });
    await createConfig({ agentId: sibling.id }, 'sibling-only', { apiKey: 'sk-sib' });
    await createConfig({ agentId: agent.id }, 'mine', { apiKey: 'sk-mine' });

    const list = await resolvers.Query.resolveAiServiceConfigs(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(member.id),
    );
    const names = list.map((c) => c.name);
    expect(names).toContain('mine');
    expect(names).not.toContain('sibling-only');
  });

  it('skips disabled configs', async () => {
    await createConfig({ agentId: agent.id }, 'on', { apiKey: 'sk-on' });
    await createConfig({ agentId: agent.id }, 'off', { apiKey: 'sk-off', enabled: false });
    const list = await resolvers.Query.resolveAiServiceConfigs(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(member.id),
    );
    expect(list.map((c) => c.name)).toEqual(['on']);
  });

  it("includes the App's Org + Host, never another org", async () => {
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-agent' });
    await createConfig({ organizationId: org.id }, 'org-wide', { apiKey: 'sk-org' });
    await createConfig({ organizationId: otherOrg.id }, 'rival', { apiKey: 'sk-rival' });
    await createConfig({ hadronServerId: server.id }, 'host-wide', { apiKey: 'sk-host' });

    const list = await resolvers.Query.resolveAiServiceConfigs(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(member.id),
    );
    const names = list.map((c) => c.name);
    expect(names).toEqual(['default', 'host-wide', 'org-wide']);
    expect(names).not.toContain('rival'); // org is derived from the App, never another org
  });

  it('is visible to any App member (not just org admins)', async () => {
    await createConfig({ appId: app.id }, 'default', { apiKey: 'sk-app' });
    // `member` holds no org role at all — App membership alone grants the read.
    const list = await resolvers.Query.resolveAiServiceConfigs(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(member.id),
    );
    expect(list.map((c) => c.name)).toEqual(['default']);
  });

  it('denies non-members — including an org admin who is not an App member', async () => {
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-agent' });
    // `admin` is an ADMIN of the Agent's org but NOT an App member: the gate
    // is App membership, not org role.
    await expect(
      resolvers.Query.resolveAiServiceConfigs(
        {},
        { appRef: app.id, agentRef: agent.id },
        ctxFor(admin.id),
      ),
    ).rejects.toThrow();
    // `outsider` is unrelated entirely.
    await expect(
      resolvers.Query.resolveAiServiceConfigs({}, { agentRef: agent.id }, ctxFor(outsider.id)),
    ).rejects.toThrow();
  });

  it('denies a member of a DIFFERENT App that installs the same Agent (no cross-App read)', async () => {
    // Regression for the requireAiConfigPickerAccess bypass: when an appId is
    // given, membership of THAT App is required — being a member of another
    // App that shares the Agent must NOT grant a read of the target App's
    // (masked) configs. `app` here owns a config the attacker must not see.
    await createConfig({ appId: app.id }, 'default', { apiKey: 'sk-target-app' });
    const otherApp = await db.app.create({
      data: { id: generateId(), name: 'Other', urn: 'acme-036:other-app', organizationId: org.id },
    });
    await db.appAgent.create({ data: { appId: otherApp.id, agentId: agent.id } });
    const otherMember = await db.user.create({
      data: { id: generateId(), handle: 'cfg-other-member', githubId: 36004, name: 'Other' },
    });
    await db.appMember.create({ data: { appId: otherApp.id, userId: otherMember.id, role: 'member' } });

    // otherMember belongs to otherApp (which installs `agent`) but NOT to `app`.
    await expect(
      resolvers.Query.resolveAiServiceConfigs(
        {},
        { appRef: app.id, agentRef: agent.id },
        ctxFor(otherMember.id),
      ),
    ).rejects.toThrow();
  });

  it('denies an Agent that is not installed in the target App (Finding 1: no cross-Agent read)', async () => {
    // With an appId given, the named Agent must be installed in THAT App, or a
    // member could point the walk at an unrelated Agent's masked configs.
    // `unrelated` shares the org but is NOT installed in `app`.
    const unrelated = await db.agent.create({
      data: { id: generateId(), name: 'Unrelated', urn: 'acme-036:unrelated', organizationId: org.id },
    });
    await createConfig({ agentId: unrelated.id }, 'secret', { apiKey: 'sk-unrelated' });
    await expect(
      resolvers.Query.resolveAiServiceConfigs(
        {},
        { appRef: app.id, agentRef: unrelated.id },
        ctxFor(member.id),
      ),
    ).rejects.toThrow();
  });

  it('denies a non-admin agent-only call without an appId (Finding 2: no Agent-home-org read)', async () => {
    // Without an appId the walk would derive the org from the Agent's HOME org;
    // non-admins must supply an App so the org is always the install org.
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-agent' });
    await expect(
      resolvers.Query.resolveAiServiceConfigs({}, { agentRef: agent.id }, ctxFor(member.id)),
    ).rejects.toThrow();
  });

  it('platform admin bypasses membership (host-only context)', async () => {
    await createConfig({ hadronServerId: server.id }, 'host', { apiKey: 'sk-host' });
    const list = await resolvers.Query.resolveAiServiceConfigs({}, {}, platformAdminCtx());
    expect(list.map((c) => c.name)).toContain('host');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// T015 — US2: CRUD with masked secrets
// ─────────────────────────────────────────────────────────────────────────

describe('#1417 — known provider ranges bind what a write sets, never a stored row', () => {
  it('create refuses an anthropic temperature above 1; 1 is fine', async () => {
    const base = { ownerType: 'AGENT', ownerRef: agent.id, provider: 'anthropic', model: 'claude-haiku-4-5-20251001', apiKey: 'sk-ant-x-1234' };
    await expect(resolvers.Mutation.createAiServiceConfig({}, { ...base, name: 'hot', params: { temperature: 1.5 } } as never, ctxFor(admin.id)))
      .rejects.toThrow(/at most 1/);
    await expect(resolvers.Mutation.createAiServiceConfig({}, { ...base, name: 'ok', params: { temperature: 1 } } as never, ctxFor(admin.id)))
      .resolves.toMatchObject({ name: 'ok' });
  });

  it('a stored legacy row stays updatable when the write leaves params and provider alone; setting a bad value is refused', async () => {
    const legacy = await createConfig({ agentId: agent.id }, 'legacy');
    await db.aiServiceConfig.update({ where: { id: legacy.id }, data: { params: { temperature: 1.5 } } });
    await expect(resolvers.Mutation.updateAiServiceConfig({}, { ref: legacy.id, enabled: false }, ctxFor(admin.id)))
      .resolves.toMatchObject({ enabled: false });
    await expect(resolvers.Mutation.updateAiServiceConfig({}, { ref: legacy.id, params: { temperature: 1.2 } } as never, ctxFor(admin.id)))
      .rejects.toThrow(/at most 1/);
    // Switching an openai row with 1.5 to anthropic judges the resulting pair.
    const oa = await createConfig({ agentId: agent.id }, 'oa', { provider: 'openai', model: 'gpt-4.1' });
    await db.aiServiceConfig.update({ where: { id: oa.id }, data: { params: { temperature: 1.5 } } });
    await expect(resolvers.Mutation.updateAiServiceConfig({}, { ref: oa.id, provider: 'anthropic', model: 'claude-haiku-4-5-20251001' } as never, ctxFor(admin.id)))
      .rejects.toThrow(/at most 1/);
  });
});

describe('AiServiceConfig CRUD (US2)', () => {
  it('creates, lists, updates, deletes on an Agent owner; responses are always masked', async () => {
    const created = await resolvers.Mutation.createAiServiceConfig(
      {},
      {
        ownerType: 'AGENT',
        ownerRef: agent.id,
        name: 'fast',
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
        apiKey: 'sk-ant-secret-1234',
        params: { maxTokens: 2048 },
      },
      ctxFor(admin.id),
    );
    expect(created.ownerType).toBe('AGENT');
    expect(created.ownerId).toBe(agent.id);
    expect(created.hasApiKey).toBe(true);
    expect(created.apiKeyPreview).toBe('…1234');
    expect(created.enabled).toBe(true);
    // SC-003: no management response carries key material.
    expect(JSON.stringify(created)).not.toContain('sk-ant-secret-1234');
    const storedRaw = await db.aiServiceConfig.findUniqueOrThrow({ where: { id: created.id } });
    expect(JSON.stringify(created)).not.toContain(storedRaw.apiKeyEncrypted);

    const listedPage = await resolvers.Query.aiServiceConfigs(
      {},
      { filter: { ownerType: 'AGENT', ownerRef: agent.id } },
      ctxFor(admin.id),
    );
    const listed = listedPage!.items;
    expect(listedPage!.total).toBe(1);
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('sk-ant-secret-1234');
    expect(JSON.stringify(listed)).not.toContain(storedRaw.apiKeyEncrypted);

    const updated = await resolvers.Mutation.updateAiServiceConfig(
      {},
      { ref: created.id, model: 'claude-opus-4-6', enabled: false },
      ctxFor(admin.id),
    );
    expect(updated.model).toBe('claude-opus-4-6');
    expect(updated.enabled).toBe(false);
    // Key preserved when apiKey omitted (FR-010).
    const stored = await db.aiServiceConfig.findUniqueOrThrow({ where: { id: created.id } });
    expect(decryptToken(stored.apiKeyEncrypted!)).toBe('sk-ant-secret-1234');

    expect(
      await resolvers.Mutation.deleteAiServiceConfig({}, { ref: created.id }, ctxFor(admin.id)),
    ).toBe(true);
    expect(await db.aiServiceConfig.findUnique({ where: { id: created.id } })).toBeNull();
  });

  it('supports all four owner levels with the right auth gates', async () => {
    // Org owner — org admin OK.
    const orgCfg = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'ORGANIZATION', ownerRef: org.id, name: 'default', provider: 'openai', model: 'gpt-4o', apiKey: 'sk-org' },
      ctxFor(admin.id),
    );
    expect(orgCfg.ownerType).toBe('ORGANIZATION');

    // App owner — admin of the App's org OK; outsider denied.
    await expect(
      resolvers.Mutation.createAiServiceConfig(
        {},
        { ownerType: 'APP', ownerRef: app.id, name: 'default', provider: 'glm', model: 'glm-4' },
        ctxFor(outsider.id),
      ),
    ).rejects.toThrow(/Forbidden/);

    // HADRON_SERVER — org admin denied, platform admin OK.
    await expect(
      resolvers.Mutation.createAiServiceConfig(
        {},
        { ownerType: 'HADRON_SERVER', ownerRef: server.id, name: 'default', provider: 'bedrock', model: 'claude-3' },
        ctxFor(admin.id),
      ),
    ).rejects.toThrow(/Forbidden/);
    const hostCfg = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'HADRON_SERVER', ownerRef: server.id, name: 'default', provider: 'bedrock', model: 'claude-3' },
      platformAdminCtx(),
    );
    expect(hostCfg.ownerType).toBe('HADRON_SERVER');

    // Listing follows the same gates.
    await expect(
      resolvers.Query.aiServiceConfigs(
        {},
        { filter: { ownerType: 'ORGANIZATION', ownerRef: org.id } },
        ctxFor(outsider.id),
      ),
    ).rejects.toThrow(/Forbidden/);
  });

  it('rejects duplicate names per owner with the typed error', async () => {
    await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'AGENT', ownerRef: agent.id, name: 'fast', provider: 'anthropic', model: 'm', apiKey: 'sk-a' },
      ctxFor(admin.id),
    );
    await expect(
      resolvers.Mutation.createAiServiceConfig(
        {},
        { ownerType: 'AGENT', ownerRef: agent.id, name: 'fast', provider: 'openai', model: 'x', apiKey: 'sk-b' },
        ctxFor(admin.id),
      ),
    ).rejects.toMatchObject({ extensions: { code: 'DuplicateAiServiceConfigNameError' } });
  });

  it('rejects unknown providers, bad params, and bad names with typed errors', async () => {
    await expect(
      resolvers.Mutation.createAiServiceConfig(
        {},
        { ownerType: 'AGENT', ownerRef: agent.id, name: 'bad', provider: 'grok', model: 'm' },
        ctxFor(admin.id),
      ),
    ).rejects.toMatchObject({ extensions: { code: 'UnknownAiProviderError' } });
    await expect(
      resolvers.Mutation.createAiServiceConfig(
        {},
        {
          ownerType: 'AGENT',
          ownerRef: agent.id,
          name: 'bad',
          provider: 'anthropic',
          model: 'm',
          params: { maxTokens: -5 },
        },
        ctxFor(admin.id),
      ),
    ).rejects.toMatchObject({ extensions: { code: 'UnknownAiProviderError' } });
    await expect(
      resolvers.Mutation.createAiServiceConfig(
        {},
        { ownerType: 'AGENT', ownerRef: agent.id, name: 'Not Valid', provider: 'anthropic', model: 'm' },
        ctxFor(admin.id),
      ),
    ).rejects.toMatchObject({ extensions: { code: 'AiConfigValidationError' } });
  });

  it('apiKey update semantics: value replaces; empty string clears, only where a keyless config may run (#1390)', async () => {
    const created = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'AGENT', ownerRef: agent.id, name: 'fast', provider: 'anthropic', model: 'm', apiKey: 'sk-one' },
      ctxFor(admin.id),
    );
    const replaced = await resolvers.Mutation.updateAiServiceConfig(
      {},
      { ref: created.id, apiKey: 'sk-two' },
      ctxFor(admin.id),
    );
    expect(replaced.apiKeyPreview).toBe('…-two');
    const stored = await db.aiServiceConfig.findUniqueOrThrow({ where: { id: created.id } });
    expect(decryptToken(stored.apiKeyEncrypted!)).toBe('sk-two');

    // A tenant (here AGENT) config always needs its own key: clearing is refused.
    await expect(
      resolvers.Mutation.updateAiServiceConfig({}, { ref: created.id, apiKey: '' }, ctxFor(admin.id)),
    ).rejects.toMatchObject({ extensions: { code: 'AiConfigValidationError' } });
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: created.id } })).apiKeyEncrypted).not.toBeNull();
    // The platform's own anthropic config may run on the server credential, so it may clear.
    const host = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'HADRON_SERVER', ownerRef: server.id, name: 'hosted', provider: 'anthropic', model: 'm', apiKey: 'sk-host' },
      platformAdminCtx(),
    );
    const cleared = await resolvers.Mutation.updateAiServiceConfig({}, { ref: host.id, apiKey: '' }, platformAdminCtx());
    expect(cleared.hasApiKey).toBe(false);
    expect(cleared.apiKeyPreview).toBeNull();
  });

  it('update/delete on unknown ids yields the typed not-found error', async () => {
    await expect(
      resolvers.Mutation.updateAiServiceConfig({}, { ref: 'nope', model: 'm' }, ctxFor(admin.id)),
    ).rejects.toMatchObject({ extensions: { code: 'AiServiceConfigNotFoundError' } });
    await expect(
      resolvers.Mutation.deleteAiServiceConfig({}, { ref: 'nope' }, ctxFor(admin.id)),
    ).rejects.toMatchObject({ extensions: { code: 'AiServiceConfigNotFoundError' } });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// T018 — US3: legacy shims over the registry
// ─────────────────────────────────────────────────────────────────────────

describe('legacy surface shims (US3)', () => {
  it('fresh-migration state: legacy reads report "not configured" without errors', async () => {
    expect(
      await resolvers.Query.agentAIConfig({}, { agentRef: agent.id }, ctxFor(admin.id)),
    ).toBeNull();
    expect(
      await resolvers.Query.appAIConfig({}, { appRef: app.id }, ctxFor(admin.id)),
    ).toBeNull();
    const agentRow = await db.agent.findUniqueOrThrow({ where: { id: agent.id } });
    expect(await resolvers.Agent.hasAiApiKey(agentRow, {}, ctxFor(admin.id))).toBe(false);
    expect(await resolvers.Agent.aiProvider(agentRow, {}, ctxFor(admin.id))).toBeNull();
  });

  it('updateAgentAIConfig upserts the default registry row; agentAIConfig returns it decrypted', async () => {
    await resolvers.Mutation.updateAgentAIConfig(
      {},
      { agentRef: agent.id, provider: 'anthropic', model: 'claude-opus-4-6', apiKey: 'sk-legacy' },
      ctxFor(admin.id),
    );
    const row = await db.aiServiceConfig.findFirstOrThrow({
      where: { agentId: agent.id, name: 'default' },
    });
    expect(row.provider).toBe('anthropic');

    // Update without key keeps the stored key (legacy semantics).
    await resolvers.Mutation.updateAgentAIConfig(
      {},
      { agentRef: agent.id, provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
      ctxFor(admin.id),
    );
    const cfg = await resolvers.Query.agentAIConfig({}, { agentRef: agent.id }, ctxFor(admin.id));
    expect(cfg?.model).toBe('claude-haiku-4-5-20251001');
    expect(cfg?.apiKey).toBe('sk-legacy');

    // Auth: outsider denied; #1944: an Agent they can't read answers as absent.
    await expect(
      resolvers.Query.agentAIConfig({}, { agentRef: agent.id }, ctxFor(outsider.id)),
    ).rejects.toThrow(/AGENT_NOT_FOUND/);
  });

  it('clearAgentAIConfig deletes the default registry row', async () => {
    await resolvers.Mutation.updateAgentAIConfig(
      {},
      { agentRef: agent.id, provider: 'anthropic', model: 'm', apiKey: 'sk' },
      ctxFor(admin.id),
    );
    await resolvers.Mutation.clearAgentAIConfig({}, { agentRef: agent.id }, ctxFor(admin.id));
    expect(
      await db.aiServiceConfig.findFirst({ where: { agentId: agent.id, name: 'default' } }),
    ).toBeNull();
  });

  it('updateApp with a partial AI config on a config-less App errors instead of silently dropping args', async () => {
    await expect(
      resolvers.Mutation.updateApp(
        {},
        { ref: app.id, aiProvider: 'anthropic' },
        { db, roles: ['ADMIN'], userId: admin.id },
      ),
    ).rejects.toMatchObject({ extensions: { code: 'AiConfigValidationError' } });
    // Key-only CLEAR on a config-less App stays a tolerated no-op.
    const updated = await resolvers.Mutation.updateApp(
      {},
      { ref: app.id, aiApiKey: '' },
      { db, roles: ['ADMIN'], userId: admin.id },
    );
    expect(updated.id).toBe(app.id);
  });

  it('App-overrides-Agent precedence holds end-to-end through resolveAIConfig', async () => {
    await resolvers.Mutation.updateAgentAIConfig(
      {},
      { agentRef: agent.id, provider: 'openai', model: 'gpt-4o', apiKey: 'sk-agent-default' },
      ctxFor(admin.id),
    );
    await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'APP', ownerRef: app.id, name: 'default', provider: 'anthropic', model: 'claude-opus-4-6', apiKey: 'sk-app-override' },
      ctxFor(admin.id),
    );
    const resolved = await resolvers.Query.resolveAIConfig(
      {},
      { appRef: app.id, agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(resolved.ownerType).toBe('APP');
    expect(resolved.apiKey).toBe('sk-app-override');
    // appAIConfig keeps its single-entity contract (App row only).
    const appCfg = await resolvers.Query.appAIConfig({}, { appRef: app.id }, ctxFor(admin.id));
    expect(appCfg?.apiKey).toBe('sk-app-override');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// T019 — US4: consumer name-reference contract
// ─────────────────────────────────────────────────────────────────────────

describe('consumer name references (US4)', () => {
  it('explicit name hit uses that config', async () => {
    await createConfig({ agentId: agent.id }, 'default', { apiKey: 'sk-default' });
    await createConfig({ agentId: agent.id }, 'fast', {
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      apiKey: 'sk-fast',
    });
    const resolved = await resolvers.Query.resolveAIConfig(
      {},
      { name: 'fast', agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(resolved.name).toBe('fast');
    expect(resolved.apiKey).toBe('sk-fast');
    expect(resolved.model).toBe('claude-haiku-4-5-20251001');
  });

  it('name miss falls back to default via the standard walk', async () => {
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org-default' });
    const resolved = await resolvers.Query.resolveAIConfig(
      {},
      { name: 'frontier', appRef: app.id, agentRef: agent.id },
      ctxFor(admin.id),
    );
    expect(resolved.name).toBe('default');
    expect(resolved.ownerType).toBe('ORGANIZATION');
  });

  it('total miss is a NoAiConfigAvailableError naming the request, without key material', async () => {
    let caught: GraphQLError | null = null;
    try {
      await resolvers.Query.resolveAIConfig(
        {},
        { name: 'frontier', agentRef: agent.id },
        ctxFor(admin.id),
      );
    } catch (e) {
      caught = e as GraphQLError;
    }
    expect(caught?.extensions?.code).toBe('NoAiConfigAvailableError');
    expect(caught?.message).toContain('frontier');
    expect(caught?.message).not.toMatch(/sk-/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// #1373 — AiServiceConfig.endpoint: stored, validated, cleared, resolved
// ─────────────────────────────────────────────────────────────────────────

describe('AiServiceConfig.endpoint (#1373)', () => {
  const mk = (extra: Record<string, unknown>) =>
    resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'ORGANIZATION', ownerRef: org.id, name: 'zai', provider: 'glm', model: 'GLM-5.3', apiKey: 'k-1234', ...extra },
      ctxFor(admin.id),
    );

  it('stores a valid endpoint without its trailing slash, and reports it as the effective endpoint', async () => {
    const c = await mk({ endpoint: 'https://api.z.ai/api/paas/v4/' });
    expect(c).toMatchObject({ endpoint: 'https://api.z.ai/api/paas/v4', effectiveEndpoint: 'https://api.z.ai/api/paas/v4' });
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).endpoint).toBe('https://api.z.ai/api/paas/v4');
  });

  it('with no endpoint the effective endpoint is the provider default, and resolveAIConfig reports the same', async () => {
    const c = await mk({});
    expect(c).toMatchObject({ endpoint: null, effectiveEndpoint: 'https://api.z.ai/api/paas/v4' });
    const resolved = await resolvers.Query.resolveAIConfig({}, { name: 'zai', appRef: app.id }, ctxFor(admin.id));
    expect(resolved).toMatchObject({ effectiveEndpoint: 'https://api.z.ai/api/paas/v4', effectiveApiStyle: 'CHAT_COMPLETIONS' });
  });

  it('refuses an invalid endpoint with the typed validation error and writes nothing', async () => {
    for (const bad of ['http://api.z.ai/v4', 'https://u:p@api.z.ai/v4', 'https://api.z.ai/v4?x=1', 'https://10.0.0.5/v1', 'not a url']) {
      let caught: GraphQLError | null = null;
      try {
        await mk({ endpoint: bad });
      } catch (e) {
        caught = e as GraphQLError;
      }
      expect(caught?.extensions?.code, bad).toBe('AiConfigValidationError');
    }
    expect(await db.aiServiceConfig.count()).toBe(0);
  });

  it('update: omitted keeps the endpoint, a new value replaces it, null and "" clear it', async () => {
    const c = await mk({ endpoint: 'https://api.z.ai/api/paas/v4' });
    const upd = (endpoint?: string | null) =>
      resolvers.Mutation.updateAiServiceConfig({}, { ref: c.id, ...(endpoint === undefined ? {} : { endpoint }) }, ctxFor(admin.id));
    expect((await upd()).endpoint).toBe('https://api.z.ai/api/paas/v4');
    expect((await upd('https://api.z.ai/api/coding/paas/v4')).endpoint).toBe('https://api.z.ai/api/coding/paas/v4');
    expect((await upd(null)).endpoint).toBeNull();
    await upd('https://api.z.ai/api/paas/v4');
    expect((await upd('')).endpoint).toBeNull();
  });

  it('apiStyle round-trips for an OpenAI-compatible provider and is refused for a single-protocol one (D3)', async () => {
    const c = await mk({ apiStyle: 'RESPONSES' });
    expect(c).toMatchObject({ apiStyle: 'RESPONSES', effectiveApiStyle: 'RESPONSES' });
    const cleared = await resolvers.Mutation.updateAiServiceConfig({}, { ref: c.id, apiStyle: null }, ctxFor(admin.id));
    expect(cleared).toMatchObject({ apiStyle: null, effectiveApiStyle: 'CHAT_COMPLETIONS' });
    await resolvers.Mutation.updateAiServiceConfig({}, { ref: c.id, apiStyle: 'RESPONSES' }, ctxFor(admin.id));
    // A provider change is judged with the style it would strand.
    let caught: GraphQLError | null = null;
    try {
      await resolvers.Mutation.updateAiServiceConfig({}, { ref: c.id, provider: 'anthropic' }, ctxFor(admin.id));
    } catch (e) {
      caught = e as GraphQLError;
    }
    expect(caught?.extensions?.code).toBe('AiConfigValidationError');
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).provider).toBe('glm');
  });

  it('a legacy provider change drops a style the new provider cannot use (#1380 review)', async () => {
    const legacy = await createConfig({ agentId: agent.id }, 'default', { provider: 'openai' });
    await db.aiServiceConfig.update({ where: { id: legacy.id }, data: { apiStyle: 'CHAT_COMPLETIONS' } });
    // Same provider: the style survives the legacy write.
    await resolvers.Mutation.updateAgentAIConfig({}, { agentRef: agent.id, provider: 'openai', model: 'gpt-x' }, ctxFor(admin.id));
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: legacy.id } })).apiStyle).toBe('CHAT_COMPLETIONS');
    // A provider with one protocol: the stranded style is cleared.
    await resolvers.Mutation.updateAgentAIConfig({}, { agentRef: agent.id, provider: 'anthropic', model: 'claude-x' }, ctxFor(admin.id));
    const row = await db.aiServiceConfig.findUniqueOrThrow({ where: { id: legacy.id } });
    expect([row.provider, row.apiStyle]).toEqual(['anthropic', null]);
    // …and the modern surface can edit it again without tripping the pair check.
    await expect(resolvers.Mutation.updateAiServiceConfig({}, { ref: legacy.id, enabled: false }, ctxFor(admin.id))).resolves.toMatchObject({ enabled: false });
  });

  it('a legacy provider change clears the endpoint too: the new key never goes to the old host (#1380 review)', async () => {
    const legacy = await createConfig({ agentId: agent.id }, 'default', { provider: 'openai' });
    await db.aiServiceConfig.update({ where: { id: legacy.id }, data: { endpoint: 'https://api.openai.com/v1' } });
    await resolvers.Mutation.updateAgentAIConfig({}, { agentRef: agent.id, provider: 'openai', model: 'gpt-y' }, ctxFor(admin.id));
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: legacy.id } })).endpoint).toBe('https://api.openai.com/v1');
    await resolvers.Mutation.updateAgentAIConfig({}, { agentRef: agent.id, provider: 'anthropic', model: 'claude-x', apiKey: 'sk-new' }, ctxFor(admin.id));
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: legacy.id } })).endpoint).toBeNull();

    const appCfg = await createConfig({ appId: app.id }, 'default', { provider: 'openai' });
    await db.aiServiceConfig.update({ where: { id: appCfg.id }, data: { endpoint: 'https://api.openai.com/v1' } });
    await resolvers.Mutation.updateApp({}, { ref: app.id, aiProvider: 'glm', aiModel: 'GLM-5.3' } as never, ctxFor(admin.id));
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: appCfg.id } })).endpoint).toBeNull();
  });

  it('a legacy provider change resets even a style the new provider supports (#1380 review)', async () => {
    const legacy = await createConfig({ agentId: agent.id }, 'default', { provider: 'openai' });
    await db.aiServiceConfig.update({ where: { id: legacy.id }, data: { apiStyle: 'RESPONSES' } });
    // glm supports apiStyle, but RESPONSES was chosen for OpenAI; Z.ai serves chat.
    await resolvers.Mutation.updateAgentAIConfig({}, { agentRef: agent.id, provider: 'glm', model: 'GLM-5.3', apiKey: 'k' }, ctxFor(admin.id));
    const row = await db.aiServiceConfig.findUniqueOrThrow({ where: { id: legacy.id } });
    expect([row.provider, row.apiStyle]).toEqual(['glm', null]);
  });

  it('the member picker drops a legacy params.baseUrl (#1380 review)', async () => {
    const member = await db.user.create({ data: { id: generateId(), handle: 'cfg-member2', githubId: 36009, name: 'M2' } });
    await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
    const legacy = await createConfig({ organizationId: org.id }, 'legacy-url', { provider: 'glm' });
    await db.aiServiceConfig.update({ where: { id: legacy.id }, data: { params: { baseUrl: 'http://10.9.9.9/v4', maxTokens: 50 } } });
    const listed = await resolvers.Query.resolveAiServiceConfigs({}, { appRef: app.id }, ctxFor(member.id));
    const row = listed.find((c) => c.name === 'legacy-url')!;
    expect(row.params).toBeNull();
    expect(JSON.stringify(listed)).not.toContain('10.9.9.9');
    await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'member' } });
    const managed = await resolvers.Query.resolveAiServiceConfigs({}, { appRef: app.id }, ctxFor(admin.id));
    expect(managed.find((c) => c.id === legacy.id)!.params).toEqual({ maxTokens: 50 });
    expect(JSON.stringify(managed)).not.toContain('10.9.9.9');
  });

  it('the legacy App AI arguments drop a stranded style too (#1380 review)', async () => {
    const legacy = await createConfig({ appId: app.id }, 'default', { provider: 'openai' });
    await db.aiServiceConfig.update({ where: { id: legacy.id }, data: { apiStyle: 'CHAT_COMPLETIONS' } });
    await resolvers.Mutation.updateApp({}, { ref: app.id, aiProvider: 'anthropic', aiModel: 'claude-x' } as never, ctxFor(admin.id));
    const row = await db.aiServiceConfig.findUniqueOrThrow({ where: { id: legacy.id } });
    expect([row.provider, row.apiStyle]).toEqual(['anthropic', null]);
  });

  it('writing params.baseUrl is refused, but a legacy row carrying one can still be edited (D2)', async () => {
    let caught: GraphQLError | null = null;
    try {
      await mk({ params: { baseUrl: 'https://api.z.ai/api/paas/v4' } });
    } catch (e) {
      caught = e as GraphQLError;
    }
    expect(caught?.extensions?.code).toBe('AiConfigValidationError');
    const legacy = await createConfig({ organizationId: org.id }, 'legacy', { provider: 'glm' });
    await db.aiServiceConfig.update({ where: { id: legacy.id }, data: { params: { baseUrl: 'https://legacy.example/v4' } } });
    const edited = await resolvers.Mutation.updateAiServiceConfig({}, { ref: legacy.id, enabled: false }, ctxFor(admin.id));
    expect(edited).toMatchObject({ enabled: false, effectiveEndpoint: 'https://api.z.ai/api/paas/v4' });
  });

  it('openai-compatible needs an endpoint on every write surface (#1373)', async () => {
    const code = async (p: Promise<unknown>) => ((await p.catch((e) => e)) as GraphQLError)?.extensions?.code;
    // Modern create: refused without, accepted with.
    expect(await code(mk({ provider: 'openai-compatible', model: 'llama-3.3-70b', name: 'nope' }))).toBe('AiConfigValidationError');
    const c = await mk({ provider: 'openai-compatible', model: 'llama-3.3-70b', name: 'compat', endpoint: 'https://api.together.xyz/v1', params: { toolCalling: true } });
    expect(c).toMatchObject({ provider: 'openai-compatible', effectiveEndpoint: 'https://api.together.xyz/v1', effectiveApiStyle: 'CHAT_COMPLETIONS' });
    // Clearing its endpoint would strand it.
    expect(await code(resolvers.Mutation.updateAiServiceConfig({}, { ref: c.id, endpoint: null }, ctxFor(admin.id)))).toBe('AiConfigValidationError');
    // Switching another provider to it without one is refused too.
    const other = await mk({ name: 'switch' });
    expect(await code(resolvers.Mutation.updateAiServiceConfig({}, { ref: other.id, provider: 'openai-compatible' }, ctxFor(admin.id)))).toBe('AiConfigValidationError');
    // The legacy surfaces cannot set an endpoint, so they cannot create one.
    expect(await code(resolvers.Mutation.updateAgentAIConfig({}, { agentRef: agent.id, provider: 'openai-compatible', model: 'x', apiKey: 'k' }, ctxFor(admin.id)))).toBe('AiConfigValidationError');
    expect(await code(resolvers.Mutation.updateApp({}, { ref: app.id, aiProvider: 'openai-compatible', aiModel: 'x', aiApiKey: 'k' } as never, ctxFor(admin.id)))).toBe('AiConfigValidationError');
    expect(await db.aiServiceConfig.count({ where: { provider: 'openai-compatible', endpoint: null } })).toBe(0);
    // A key is required too: with none stored, an SDK would reach for the
    // server's own credential and send it to this host (#1389 review).
    expect(await code(mk({ provider: 'openai-compatible', model: 'm', name: 'keyless', endpoint: 'https://api.together.xyz/v1', apiKey: undefined }))).toBe('AiConfigValidationError');
    expect(await code(resolvers.Mutation.updateAiServiceConfig({}, { ref: c.id, apiKey: '' }, ctxFor(admin.id)))).toBe('AiConfigValidationError');
    // The same rule for every provider (usesProcessCredential): glm's default
    // host is Z.ai, and any explicit endpoint is admin-chosen; only a default
    // host that issued the server's credential may run keyless.
    expect(await code(mk({ provider: 'glm', model: 'm', name: 'keyless-glm', apiKey: undefined }))).toBe('AiConfigValidationError');
    expect(await code(mk({ provider: 'openai', model: 'm', name: 'keyless-ep', endpoint: 'https://llm.example.com/v1', apiKey: undefined }))).toBe('AiConfigValidationError');
    // #1390: even at its own host, a keyless ORG config is refused; only the
    // platform's own config may use the server credential.
    expect(await code(mk({ provider: 'openai', model: 'm', name: 'keyless-openai', apiKey: undefined }))).toBe('AiConfigValidationError');
    expect(
      await code(
        resolvers.Mutation.createAiServiceConfig(
          {},
          { ownerType: 'HADRON_SERVER', ownerRef: server.id, name: 'keyless-host', provider: 'openai', model: 'm' },
          platformAdminCtx(),
        ),
      ),
    ).toBeUndefined();
    // params.toolCalling is type-checked.
    expect(await code(mk({ provider: 'openai-compatible', model: 'm', name: 'badtools', endpoint: 'https://api.together.xyz/v1', params: { toolCalling: 'yes' } }))).toBe('UnknownAiProviderError');
  });

  it('aiProviderEndpoints serves the single suggestion list: one default per listed provider, none for bedrock or an unknown provider', async () => {
    const glm = await resolvers.Query.aiProviderEndpoints({}, { provider: 'glm' });
    expect(glm.map((e) => e.url)).toEqual([
      'https://api.z.ai/api/paas/v4',
      'https://api.z.ai/api/coding/paas/v4',
      'https://open.bigmodel.cn/api/paas/v4',
    ]);
    expect(glm[0].isDefault).toBe(true);
    expect(glm.filter((e) => e.isDefault)).toHaveLength(1);
    expect(await resolvers.Query.aiProviderEndpoints({}, { provider: 'bedrock' })).toEqual([]);
    expect(await resolvers.Query.aiProviderEndpoints({}, { provider: 'toString' })).toEqual([]);
  });
});

describe('write-time invariants hold against a concurrent edit (#1389 review)', () => {
  const codeOf = (e: unknown) => (e as GraphQLError | null)?.extensions?.code;

  /**
   * Hold the config's row lock in another transaction while `write` passes its
   * unlocked pre-check and blocks on the lock; then commit `change` and let the
   * write re-judge the row as it is now.
   */
  async function race(id: string, change: Record<string, unknown>, write: () => Promise<unknown>) {
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "ai_service_configs" WHERE "id" = ${id} FOR UPDATE`;
        locked();
        await gate;
        await tx.aiServiceConfig.update({ where: { id }, data: change });
      },
      { timeout: 15_000 },
    );
    // A barrier, not a sleep (#1389 review): the write starts only once the
    // row is held. Whether it then reaches the lock before or after the
    // holder commits, it must judge the committed row: the pre-check read the
    // old one, and the in-transaction check reads under the lock.
    await holding;
    const pending = write().then(() => null, (e: unknown) => e);
    // The write has passed its unlocked pre-check and waits on the lock, so
    // it is the in-transaction check that must refuse (#1389 review).
    await waitForLockWaiters(db);
    release();
    await holder;
    return pending;
  }

  it('updateAgentAIConfig: a provider switch that cleared the endpoint in between is refused, not restored without one', async () => {
    const c = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'AGENT', ownerRef: agent.id, name: 'default', provider: 'openai-compatible', model: 'm', apiKey: 'k-1', endpoint: 'https://api.together.xyz/v1' },
      ctxFor(admin.id),
    );
    const err = await race(c.id, { provider: 'openai', endpoint: null }, () =>
      resolvers.Mutation.updateAgentAIConfig({}, { agentRef: agent.id, provider: 'openai-compatible', model: 'm2', apiKey: 'k-2' }, ctxFor(admin.id)),
    );
    expect(codeOf(err)).toBe('AiConfigValidationError');
    expect(await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ provider: 'openai', endpoint: null });
  });

  it('updateAiServiceConfig: a key cleared in between is judged on the locked row', async () => {
    const c = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'ORGANIZATION', ownerRef: org.id, name: 'compat', provider: 'openai-compatible', model: 'm', apiKey: 'k-1', endpoint: 'https://api.together.xyz/v1' },
      ctxFor(admin.id),
    );
    const err = await race(c.id, { apiKeyEncrypted: null, apiKeyPreview: null }, () =>
      resolvers.Mutation.updateAiServiceConfig({}, { ref: c.id, model: 'm2' }, ctxFor(admin.id)),
    );
    expect(codeOf(err)).toBe('AiConfigValidationError');
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).model).toBe('m');
  });

  it('updateApp (legacy aiProvider): the same re-judgement on the locked row', async () => {
    const c = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'APP', ownerRef: app.id, name: 'default', provider: 'openai-compatible', model: 'm', apiKey: 'k-1', endpoint: 'https://api.together.xyz/v1' },
      ctxFor(admin.id),
    );
    const err = await race(c.id, { provider: 'openai', endpoint: null }, () =>
      resolvers.Mutation.updateApp({}, { ref: app.id, aiProvider: 'openai-compatible', aiModel: 'm2' } as never, ctxFor(admin.id)),
    );
    expect(codeOf(err)).toBe('AiConfigValidationError');
    expect(await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ provider: 'openai', model: 'm' });
  });
});

describe('updateAiServiceConfig judges the provider/style pair on the locked row (#1380 review)', () => {
  it('a concurrent provider switch between the read and the write refuses a style the new provider has no use for', async () => {
    const c = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'ORGANIZATION', ownerRef: org.id, name: 'oa', provider: 'openai', model: 'gpt', apiKey: 'k-1' },
      ctxFor(admin.id),
    );
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // Another admin's update: holds the row, then switches the provider.
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "ai_service_configs" WHERE "id" = ${c.id} FOR UPDATE`;
        locked();
        await gate;
        await tx.aiServiceConfig.update({ where: { id: c.id }, data: { provider: 'anthropic' } });
      },
      { timeout: 15_000 },
    );
    await holding; // the row is locked before our write starts
    const write = resolvers.Mutation.updateAiServiceConfig({}, { ref: c.id, apiStyle: 'RESPONSES' }, ctxFor(admin.id)).then(
      () => null,
      (e: unknown) => e,
    );
    await waitForLockWaiters(db); // the write has passed its pre-check and waits on the lock
    release();
    await holder;
    expect(((await write) as GraphQLError | null)?.extensions?.code).toBe('AiConfigValidationError');
    expect(await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ provider: 'anthropic', apiStyle: null });
  });
});

describe('the legacy writers clear a stale endpoint/style against the LOCKED row (#1380 review)', () => {
  async function holdAndSwitch(id: string, write: () => Promise<unknown>) {
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // A concurrent modern update: switches the row to GLM with a GLM endpoint and style.
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "ai_service_configs" WHERE "id" = ${id} FOR UPDATE`;
        await tx.aiServiceConfig.update({
          where: { id },
          data: { provider: 'glm', endpoint: 'https://open.bigmodel.cn/api/paas/v4', apiStyle: 'CHAT_COMPLETIONS' },
        });
        locked();
        await gate;
      },
      { timeout: 15_000 },
    );
    await holding;
    const pending = write();
    await waitForLockWaiters(db); // the legacy write has read the OLD row and is now waiting on the lock
    release();
    await holder;
    await pending;
  }

  it('updateAgentAIConfig switching back to openai clears the GLM endpoint and style', async () => {
    const c = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'AGENT', ownerRef: agent.id, name: 'default', provider: 'openai', model: 'gpt', apiKey: 'k-1' },
      ctxFor(admin.id),
    );
    await holdAndSwitch(c.id, () =>
      resolvers.Mutation.updateAgentAIConfig({}, { agentRef: agent.id, provider: 'openai', model: 'gpt-2', apiKey: 'k-2' }, ctxFor(admin.id)),
    );
    expect(await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ provider: 'openai', endpoint: null, apiStyle: null });
  });

  it('updateApp (legacy aiProvider) switching back to openai clears them too', async () => {
    const c = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'APP', ownerRef: app.id, name: 'default', provider: 'openai', model: 'gpt', apiKey: 'k-1' },
      ctxFor(admin.id),
    );
    await holdAndSwitch(c.id, () =>
      resolvers.Mutation.updateApp({}, { ref: app.id, aiProvider: 'openai', aiModel: 'gpt-2' } as never, ctxFor(admin.id)),
    );
    expect(await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ provider: 'openai', endpoint: null, apiStyle: null });
  });
});

describe('updateApp legacy: omitted provider/model come from the LOCKED row (#1380 review)', () => {
  it('a concurrent model change is not overwritten by the value read before the lock', async () => {
    const c = await resolvers.Mutation.createAiServiceConfig(
      {},
      { ownerType: 'APP', ownerRef: app.id, name: 'default', provider: 'openai', model: 'gpt-old', apiKey: 'k-1' },
      ctxFor(admin.id),
    );
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holder = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "ai_service_configs" WHERE "id" = ${c.id} FOR UPDATE`;
        await tx.aiServiceConfig.update({ where: { id: c.id }, data: { model: 'gpt-new' } });
        locked();
        await gate;
      },
      { timeout: 15_000 },
    );
    await holding;
    // Only the key changes; provider and model are omitted.
    const pending = resolvers.Mutation.updateApp({}, { ref: app.id, aiApiKey: 'k-2' } as never, ctxFor(admin.id));
    await waitForLockWaiters(db);
    release();
    await holder;
    await pending;
    expect(await db.aiServiceConfig.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ provider: 'openai', model: 'gpt-new' });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// #1482 — cor:dmo:050:10 (D-2026-09-29-D, clarified in team chat #4542): a
// personal Agent with no organization in play never reaches the platform's
// config. Enforced in the shared walk, so every entry point inherits it; one
// regression per entry point, plus the org-in-play control.
// ─────────────────────────────────────────────────────────────────────────

describe('#1482 — an org-less personal Agent never falls back to the host config', () => {
  let owner: { id: string };
  let personalAgent: { id: string };
  let personalApp: { id: string };

  beforeEach(async () => {
    owner = await db.user.create({
      data: { id: generateId(), handle: 'no-host-1482', githubId: 1482001, name: 'Owner' },
    });
    personalAgent = await db.agent.create({
      data: { id: generateId(), name: 'Personal', urn: 'no-host-1482:agent', ownerUserId: owner.id },
    });
    personalApp = await db.app.create({
      data: { id: generateId(), name: 'Personal App', urn: 'no-host-1482:app', ownerUserId: owner.id },
    });
    await db.appAgent.create({ data: { appId: personalApp.id, agentId: personalAgent.id } });
    await db.appMember.create({ data: { appId: personalApp.id, userId: owner.id, role: 'owner' } });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-1482' });
  });

  it('single-name walk: no host row for the Agent alone or through its user-owned App', async () => {
    expect(await resolveAiConfig(db, 'default', { agentId: personalAgent.id })).toBeNull();
    expect(await resolveAiConfig(db, 'default', { appId: personalApp.id, agentId: personalAgent.id })).toBeNull();
    await expect(resolveAiConfigWithFallback(db, null, { agentId: personalAgent.id }))
      .rejects.toBeInstanceOf(NoAiConfigAvailableError);
    // An explicit name misses, then the 'default' fallback misses too.
    await expect(resolveAiConfigWithFallback(db, 'fast', { agentId: personalAgent.id }))
      .rejects.toBeInstanceOf(NoAiConfigAvailableError);
  });

  it('the Agent\'s own and its user-owned App\'s configs still answer (only the host level closes)', async () => {
    await createConfig({ agentId: personalAgent.id }, 'default', { apiKey: 'sk-agent-1482' });
    expect((await resolveAiConfig(db, 'default', { agentId: personalAgent.id }))?.ownerType).toBe('AGENT');
    await createConfig({ appId: personalApp.id }, 'default', { apiKey: 'sk-app-1482' });
    expect((await resolveAiConfig(db, 'default', { appId: personalApp.id, agentId: personalAgent.id }))?.ownerType)
      .toBe('APP');
  });

  it('list walk offers no host config', async () => {
    await createConfig({ appId: personalApp.id }, 'mine', { apiKey: 'sk-app-mine' });
    const listed = await resolveAiConfigs(db, { appId: personalApp.id, agentId: personalAgent.id });
    expect(listed.map((r) => `${r.ownerType}:${r.config.name}`)).toEqual(['APP:mine']);
  });

  it('masked picker (resolveAiServiceConfigs) offers no host config to the owner', async () => {
    await createConfig({ appId: personalApp.id }, 'mine', { apiKey: 'sk-app-mine' });
    const picked = await resolvers.Query.resolveAiServiceConfigs(
      {}, { appRef: personalApp.id, agentRef: personalAgent.id }, ctxFor(owner.id),
    );
    expect(picked.map((c: { name: string; ownerType: string }) => `${c.ownerType}:${c.name}`)).toEqual(['APP:mine']);
  });

  it('decrypt query (resolveAIConfig) refuses with NoAiConfigAvailableError, never the host key', async () => {
    const err = await resolvers.Query.resolveAIConfig({}, { agentRef: personalAgent.id }, ctxFor(owner.id))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GraphQLError);
    expect((err as GraphQLError).extensions.code).toBe('NoAiConfigAvailableError');
    expect(JSON.stringify(err)).not.toContain('sk-host-1482');
  });

  it('server-side run config: an org-less run context gets no host config (latent path, pinned)', async () => {
    // Every AppRun has an organization today (NOT NULL; mintAppRun requires the
    // App's org), so this context can't be minted yet. Pinned so the day
    // user-owned Apps get runs, the rule already holds on the run path.
    const run = { appId: personalApp.id, agentId: personalAgent.id, organizationId: null, ownerUserId: owner.id, eventData: null } as unknown as AppRun;
    await expect(makeProdRunDeps(db).resolveConfig(run)).rejects.toBeInstanceOf(NoAiConfigAvailableError);
  });

  it('control: with an organization in play the host level stays open, for the walk and for runs', async () => {
    const orgApp = await db.app.create({
      data: { id: generateId(), name: 'Org App', urn: 'acme-036:app-1482', organizationId: org.id },
    });
    await db.appAgent.create({ data: { appId: orgApp.id, agentId: personalAgent.id } });
    const viaOrg = await resolveAiConfig(db, 'default', { appId: orgApp.id, agentId: personalAgent.id });
    expect(viaOrg?.ownerType).toBe('HADRON_SERVER');
    // This config-path control now carries real adopted execution identity.
    const flow = await db.memory.create({ data: { name: 'Run config control', urn: 'acme-036:run-config-control', class: 'app', organizationId: org.id, appId: orgApp.id } });
    await db.node.create({ data: { memoryId: flow.id, loc: 'entry', name: 'Entry', content: 'Host fallback', isRunnable: true } });
    const automationPin = await captureSetupConsent(db, orgApp.id, null, 'hrn:node:acme-036:run-config-control:entry', { organizationId: org.id }, { appId: orgApp.id, organizationId: org.id }, { agentId: personalAgent.id });
    const run = { appId: orgApp.id, agentId: personalAgent.id, organizationId: org.id, eventData: null, automationPin } as unknown as AppRun;
    expect((await makeProdRunDeps(db).resolveConfig(run)).ownerType).toBe('HADRON_SERVER');
    // An org Agent with no org config still falls back to the host, as before.
    expect((await resolveAiConfig(db, 'default', { agentId: agent.id }))?.ownerType).toBe('HADRON_SERVER');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// #5075 (Billing F2a) — cor:dmo:050:10, cor:dmo:170:05: ONE tenant rule. The owner of the App decides the tenant;
// a person's App consults its own configurations and the named Agent's own, and nothing else (no organization level,
// no platform level). Every organization context is unchanged, query for query.
// ─────────────────────────────────────────────────────────────────────────

describe('#5075 — a person\'s App never borrows an organization\'s or the platform\'s configuration', () => {
  let owner: { id: string };
  let member2: { id: string };
  let personApp: { id: string };
  let orgAgent: { id: string };
  let personAgent: { id: string };

  beforeEach(async () => {
    owner = await db.user.create({ data: { id: generateId(), handle: 'tenant-5075', githubId: 5075001, name: 'Owner' } });
    member2 = owner;
    personApp = await db.app.create({ data: { id: generateId(), name: 'Mine', urn: 'tenant-5075:app', ownerUserId: owner.id } });
    await db.appMember.create({ data: { appId: personApp.id, userId: owner.id, role: 'owner' } });
    personAgent = await db.agent.create({ data: { id: generateId(), name: 'Personal', urn: 'tenant-5075:agent', ownerUserId: owner.id } });
    await db.appAgent.create({ data: { appId: personApp.id, agentId: personAgent.id } });
    // `agent` (beforeEach above) is an organization's Agent published by `org`.
    orgAgent = agent;
    await db.agent.update({ where: { id: orgAgent.id }, data: { visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: personApp.id, agentId: orgAgent.id } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'READER' } });
    await db.agentSubscription.create({ data: { agentId: orgAgent.id, userId: owner.id, activatedAt: new Date() } });
  });

  it('P1: a person\'s App with no Agent: only the platform `default` exists -> null / []', async () => {
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-5075' });
    expect(await resolveAiConfig(db, 'default', { appId: personApp.id })).toBeNull();
    expect(await resolveAiConfigs(db, { appId: personApp.id })).toEqual([]);
  });

  it('P3: an organization Agent in a person\'s App: neither the publisher\'s organization nor the platform answers', async () => {
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org-5075' });
    expect(await resolveAiConfig(db, 'default', { appId: personApp.id, agentId: orgAgent.id })).toBeNull();
    expect(await resolveAiConfigs(db, { appId: personApp.id, agentId: orgAgent.id })).toEqual([]);
    await db.aiServiceConfig.deleteMany({ where: { organizationId: org.id } });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-5075' });
    expect(await resolveAiConfig(db, 'default', { appId: personApp.id, agentId: orgAgent.id })).toBeNull();
    expect(await resolveAiConfigs(db, { appId: personApp.id, agentId: orgAgent.id })).toEqual([]);
  });

  it('step 1 of the tenant rule: an explicit organization never overrides a person\'s App', async () => {
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org-5075' });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-5075' });
    expect(await resolveAiConfig(db, 'default', { appId: personApp.id, organizationId: org.id })).toBeNull();
    expect(await resolveAiConfigs(db, { appId: personApp.id, organizationId: org.id })).toEqual([]);
    // Control: the same explicit organization with no App is the organization's tenant, as before.
    expect((await resolveAiConfig(db, 'default', { organizationId: org.id }))?.ownerType).toBe('ORGANIZATION');
  });

  it('a missing App id is no App (as before): the platform level stays open; an ownerless Agent row closes it', async () => {
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-5075' });
    expect((await resolveAiConfig(db, 'default', { appId: generateId() }))?.ownerType).toBe('HADRON_SERVER');
    // An Agent row that names no owner cannot be written (owner XOR), so the unowned arm is pinned in owner5075.test.ts.
  });

  it('P3 on the run path: the same answers through makeProdRunDeps(db).resolveConfig', async () => {
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org-5075' });
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-5075' });
    const run = { appId: personApp.id, agentId: orgAgent.id, organizationId: null, ownerUserId: owner.id, eventData: null } as unknown as AppRun;
    await expect(makeProdRunDeps(db).resolveConfig(run)).rejects.toBeInstanceOf(NoAiConfigAvailableError);
  });

  it('P3, the ruled pin: a `default` on the Agent itself answers AGENT, in the walk, the list walk, the picker and the run path', async () => {
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org-5075' });
    await createConfig({ agentId: orgAgent.id }, 'default', { apiKey: 'sk-agent-5075' });
    expect((await resolveAiConfig(db, 'default', { appId: personApp.id, agentId: orgAgent.id }))?.ownerType).toBe('AGENT');
    expect((await resolveAiConfigs(db, { appId: personApp.id, agentId: orgAgent.id })).map((r) => `${r.ownerType}:${r.config.name}`)).toEqual(['AGENT:default']);
    const picked = await resolvers.Query.resolveAiServiceConfigs({}, { appRef: personApp.id, agentRef: orgAgent.id }, ctxFor(owner.id));
    expect(picked.map((c: { name: string; ownerType: string }) => `${c.ownerType}:${c.name}`)).toEqual(['AGENT:default']);
    const run = { appId: personApp.id, agentId: orgAgent.id, organizationId: null, ownerUserId: owner.id, eventData: null } as unknown as AppRun;
    // The walk answered the Agent's configuration: the run then stops at the automation pin's identity check
    // (this fixture adopts no automation), never at NoAiConfigAvailableError.
    const reached = await makeProdRunDeps(db).resolveConfig(run).catch((e: unknown) => e);
    expect(reached).not.toBeInstanceOf(NoAiConfigAvailableError);
    expect((reached as Error).message).toMatch(/no valid setup pin/);
  });

  it('the picker as the owner of P1 lists no HADRON_SERVER row', async () => {
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-5075' });
    const picked = await resolvers.Query.resolveAiServiceConfigs({}, { appRef: personApp.id }, ctxFor(owner.id));
    expect(picked).toEqual([]);
  });

  it('P3 decrypt query with an organization `default`: NoAiConfigAvailableError naming neither the publisher\'s organization id nor its URN', async () => {
    await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org-5075' });
    const err = await resolvers.Query.resolveAIConfig({}, { appRef: personApp.id, agentRef: orgAgent.id }, ctxFor(owner.id)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GraphQLError);
    expect((err as GraphQLError).extensions.code).toBe('NoAiConfigAvailableError');
    const text = JSON.stringify(err) + (err as Error).message;
    expect(text).not.toContain(org.id);
    expect(text).not.toContain('acme-036');
  });

  it('P2 and P4 answer as before (the personal Agent alone, and with the person\'s App, never reach the platform)', async () => {
    await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host-5075' });
    expect(await resolveAiConfig(db, 'default', { appId: personApp.id, agentId: personAgent.id })).toBeNull();
    expect(await resolveAiConfig(db, 'default', { agentId: personAgent.id })).toBeNull();
    await expect(resolvers.Query.resolveAIConfig({}, { agentRef: personAgent.id }, ctxFor(owner.id)))
      .rejects.toMatchObject({ extensions: { code: 'NoAiConfigAvailableError' } });
  });

  it('access unchanged: the person\'s App key is refused FORBIDDEN to a platform admin, an impersonated session and an App key; the owner gets it', async () => {
    await createConfig({ appId: personApp.id }, 'default', { apiKey: 'sk-app-5075' });
    await expect(resolvers.Query.resolveAIConfig({}, { appRef: personApp.id }, platformAdminCtx())).rejects.toThrow(/Forbidden/);
    const impersonated = ctxFor(owner.id, {
      impersonation: { sessionId: 'synthetic', actorUserId: admin.id, orgId: org.id, expiresAt: new Date(Date.now() + 60_000) },
    });
    await expect(resolvers.Query.resolveAIConfig({}, { appRef: personApp.id }, impersonated)).rejects.toThrow(/Forbidden/);
    await expect(resolvers.Query.resolveAIConfig({}, { appRef: personApp.id }, { db, roles: [], appId: personApp.id, appKeyId: 'k-5075' } as Context))
      .rejects.toThrow(/Forbidden/);
    expect((await resolvers.Query.resolveAIConfig({}, { appRef: personApp.id }, ctxFor(owner.id))).apiKey).toBe('sk-app-5075');
  });

  describe('byte-identical for organization contexts', () => {
    // The walk's answer (level + configuration id) and the list walk's names for six contexts, plus the queries
    // issued, in order. Recorded on main before the change; the organization contexts must not move.
    it('freezes the answers and the query order of the organization contexts', async () => {
      const host = await createConfig({ hadronServerId: server.id }, 'default', { apiKey: 'sk-host' });
      await createConfig({ hadronServerId: server.id }, 'hostonly', { apiKey: 'sk-hostonly' });
      const orgCfg = await createConfig({ organizationId: org.id }, 'default', { apiKey: 'sk-org' });
      await createConfig({ organizationId: org.id }, 'orgonly', { apiKey: 'sk-orgonly' });
      const orgApp = await db.app.create({ data: { id: generateId(), name: 'Org App', urn: 'acme-036:app-5075', organizationId: org.id } });
      const otherAgent = await db.agent.create({ data: { id: generateId(), name: 'Other', urn: 'other-036:agent-5075', organizationId: otherOrg.id } });
      const ctxs: Array<[string, { appId?: string; agentId?: string }]> = [
        ['org App alone', { appId: orgApp.id }],
        ['org App + its own Agent', { appId: orgApp.id, agentId: agent.id }],
        ['org App + another organization\'s Agent', { appId: orgApp.id, agentId: otherAgent.id }],
        ['org App + a person\'s Agent', { appId: orgApp.id, agentId: personAgent.id }],
        ['org Agent alone', { agentId: agent.id }],
        ['server context', {}],
      ];
      const calls: string[] = [];
      const wrap = <T extends object>(d: T, key: keyof T & string, tag: string) => {
        const real = (d as any)[key].bind(d);
        return vi.spyOn(d as any, key).mockImplementation(((...a: unknown[]) => { calls.push(tag); return real(...a); }) as never);
      };
      const spies = [wrap(db.app, 'findUnique', 'app'), wrap(db.agent, 'findUnique', 'agent'), wrap(db.aiServiceConfig, 'findFirst', 'cfg1'), wrap(db.aiServiceConfig, 'findMany', 'cfgN')];
      const out: Record<string, unknown> = {};
      try {
        for (const [label, c] of ctxs) {
          calls.length = 0;
          const one = await resolveAiConfig(db, 'default', c);
          const single = [...calls];
          // #5075 (SEC10 P3-1): a platform-only name falls through the organization level to the platform level.
          calls.length = 0;
          const fall = await resolveAiConfig(db, 'hostonly', c);
          const fallThrough = { level: fall?.ownerType ?? null, calls: [...calls] };
          calls.length = 0;
          const many = await resolveAiConfigs(db, c);
          out[label] = {
            level: one?.ownerType ?? null,
            configId: one ? (one.config.id === orgCfg.id ? 'org' : one.config.id === host.id ? 'host' : 'other') : null,
            names: many.map((r) => `${r.ownerType}:${r.config.name}`),
            single,
            fallThrough,
            list: [...calls],
          };
        }
      } finally { spies.forEach((sp) => sp.mockRestore()); }
            expect(out).toEqual({
        'org App alone': {
          'level': 'ORGANIZATION',
          'configId': 'org',
          'names': [
            'ORGANIZATION:default',
            'HADRON_SERVER:hostonly',
            'ORGANIZATION:orgonly'
          ],
          'single': [
            'app',
            'cfg1'
          ],
          'fallThrough': {
            'level': 'HADRON_SERVER',
            'calls': [
              'app',
              'cfg1',
              'cfg1'
            ]
          },
          'list': [
            'app',
            'cfgN',
            'cfgN'
          ]
        },
        'org App + its own Agent': {
          'level': 'ORGANIZATION',
          'configId': 'org',
          'names': [
            'ORGANIZATION:default',
            'HADRON_SERVER:hostonly',
            'ORGANIZATION:orgonly'
          ],
          'single': [
            'app',
            'agent',
            'cfg1'
          ],
          'fallThrough': {
            'level': 'HADRON_SERVER',
            'calls': [
              'app',
              'agent',
              'cfg1',
              'cfg1'
            ]
          },
          'list': [
            'app',
            'agent',
            'cfgN',
            'cfgN'
          ]
        },
        "org App + another organization's Agent": {
          'level': 'ORGANIZATION',
          'configId': 'org',
          'names': [
            'ORGANIZATION:default',
            'HADRON_SERVER:hostonly',
            'ORGANIZATION:orgonly'
          ],
          'single': [
            'app',
            'agent',
            'cfg1'
          ],
          'fallThrough': {
            'level': 'HADRON_SERVER',
            'calls': [
              'app',
              'agent',
              'cfg1',
              'cfg1'
            ]
          },
          'list': [
            'app',
            'agent',
            'cfgN',
            'cfgN'
          ]
        },
        "org App + a person's Agent": {
          'level': 'ORGANIZATION',
          'configId': 'org',
          'names': [
            'ORGANIZATION:default',
            'HADRON_SERVER:hostonly',
            'ORGANIZATION:orgonly'
          ],
          'single': [
            'app',
            'agent',
            'cfg1'
          ],
          'fallThrough': {
            'level': 'HADRON_SERVER',
            'calls': [
              'app',
              'agent',
              'cfg1',
              'cfg1'
            ]
          },
          'list': [
            'app',
            'agent',
            'cfgN',
            'cfgN'
          ]
        },
        'org Agent alone': {
          'level': 'ORGANIZATION',
          'configId': 'org',
          'names': [
            'ORGANIZATION:default',
            'HADRON_SERVER:hostonly',
            'ORGANIZATION:orgonly'
          ],
          'single': [
            'agent',
            'cfg1'
          ],
          'fallThrough': {
            'level': 'HADRON_SERVER',
            'calls': [
              'agent',
              'cfg1',
              'cfg1'
            ]
          },
          'list': [
            'agent',
            'cfgN',
            'cfgN'
          ]
        },
        'server context': {
          'level': 'HADRON_SERVER',
          'configId': 'host',
          'names': [
            'HADRON_SERVER:default',
            'HADRON_SERVER:hostonly'
          ],
          'single': [
            'cfg1'
          ],
          'fallThrough': {
            'level': 'HADRON_SERVER',
            'calls': [
              'cfg1'
            ]
          },
          'list': [
            'cfgN'
          ]
        }
      });
    });
  });
});
