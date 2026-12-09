/**
 * #6153: what `auth` asks of the modules above it (`src/modules/auth/needs.ts`), with the fillers a server has
 * (`src/composition/hooks.ts`) and with none.
 *
 * Holds what the two slots' contract states and the doors rest on: which module fills which slot, that a filled slot answers as the direct call did before the slot existed
 * (the team tag prefix refuses a handle with its own code; an organization's old name resolves, a second claimant
 * makes it ambiguous, the caller's own liveness filter decides), and that a server with no filler (no module above
 * `auth`) reserves no handle and knows no old name. Last: a process that never loaded the composition reads neither
 * slot, so those defaults are never the answer of a script that forgot it.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { AmbiguousLegacyUrnError, OrganizationNotFoundError } from '../../shared/lib/entityRef/errors.js';
import { UrnParseError } from '../../shared/lib/urn.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { normalizeHandle } from '../../modules/auth/lib/userHandle.js';
import { resolveOrgRef } from '../../modules/auth/lib/entityRef/orgRef.js';
import { provideAuthNeeds } from '../hooks.js';

const tag = `needs6153-${generateId().slice(-8).toLowerCase()}`;
const teamTags = process.env.TEAM_TAGS_ENABLED;
let restore: (() => void) | null = null;

const org = (name: string, extra: Record<string, unknown> = {}) =>
  db.organization.create({ data: { name: `${tag}-${name}`, urn: `${tag}-${name}.example`, ...extra } });
const oldName = (urn: string, entityId: string) =>
  db.urnAlias.create({ data: { urn, entityType: 'ORGANIZATION', entityId, reason: 'RENAME' } });

/** What a refusal carries, for a comparison that does not depend on the error's class alone. */
const refusalOf = (fn: () => unknown): { code?: string; message: string; parse: boolean } => {
  try { fn(); } catch (e) {
    const err = e as Error & { extensions?: { code?: string } };
    return { code: err.extensions?.code, message: err.message, parse: e instanceof UrnParseError };
  }
  throw new Error('not refused');
};

beforeEach(() => { process.env.TEAM_TAGS_ENABLED = 'true'; });
afterEach(() => {
  restore?.(); restore = null;
  if (teamTags === undefined) delete process.env.TEAM_TAGS_ENABLED; else process.env.TEAM_TAGS_ENABLED = teamTags;
});
afterAll(async () => {
  await db.urnAlias.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.organization.deleteMany({ where: { name: { startsWith: tag } } });
});

describe('who fills what `auth` asks', () => {
  // Importing `../hooks.js` has already filled the slots, over what the test setup provided under the same names. A
  // different name in either place would not get this far: a one-provider slot refuses a second module, so this
  // file would fail to load. What the test setup alone provides is pinned where no composition is loaded
  // (`auth/lib/userHandle.test.ts`, `auth/lib/entityRef/orgRef.test.ts`).
  it('the composition names one module for each slot, and fills them again after they were emptied', () => {
    // The slots for deleting an owner are pinned in `ownerDeletionNeeds6153.test.ts`.
    const filled = { refuseReservedHandle: ['platform'], organizationsOnceNamed: ['core'] };
    expect(authNeeds.providers()).toMatchObject(filled);
    restore = authNeeds.clearForTests();
    expect(authNeeds.providers()).toMatchObject({ refuseReservedHandle: [], organizationsOnceNamed: [] });
    provideAuthNeeds();
    expect(authNeeds.providers()).toMatchObject(filled);
  });

  it('these two slots are optional: neither is among the slots a server cannot start without', () => {
    restore = authNeeds.clearForTests();
    expect(authNeeds.unfilled()).not.toContain('refuseReservedHandle');
    expect(authNeeds.unfilled()).not.toContain('organizationsOnceNamed');
  });

  it('refuses a second module for a slot that has one', () => {
    expect(() => authNeeds.provide('refuseReservedHandle', 'team', () => {})).toThrow(/platform/);
    expect(() => authNeeds.provide('organizationsOnceNamed', 'team', async () => [])).toThrow(/core/);
  });
});

describe('refuseReservedHandle', () => {
  it('filled by `platform`: a handle with the team tag prefix is refused with platform\'s refusal, and only while team tags are on', () => {
    provideAuthNeeds();
    expect(refusalOf(() => normalizeHandle('  TEAM.Head '))).toEqual({
      code: 'USER_HANDLE_RESERVED_TEAM_PREFIX', message: 'Handle mention tokens starting with team. are reserved.', parse: false,
    });
    expect(normalizeHandle('Teamster')).toBe('teamster');
    process.env.TEAM_TAGS_ENABLED = 'false';
    // With team tags off the prefix is not reserved; `auth`'s own rule (no dot in a handle) is what refuses it.
    expect(refusalOf(() => normalizeHandle('team.head'))).toMatchObject({ code: undefined, parse: true });
  });

  it('the filler sees the handle trimmed and lowercased, before `auth`\'s own checks', () => {
    restore = authNeeds.clearForTests();
    const seen: string[] = [];
    authNeeds.provide('refuseReservedHandle', 'probe', (handle) => { seen.push(handle); });
    expect(() => normalizeHandle('  Not A Handle! ')).toThrow(UrnParseError);
    expect(normalizeHandle(' Fine-One ')).toBe('fine-one');
    expect(seen).toEqual(['not a handle!', 'fine-one']);
  });

  it('with no filler no handle is reserved: `auth`\'s own checks decide', () => {
    restore = authNeeds.clearForTests();
    expect(refusalOf(() => normalizeHandle('team.head'))).toMatchObject({ code: undefined, parse: true });
    expect(normalizeHandle('teamster')).toBe('teamster');
  });
});

describe('organizationsOnceNamed', () => {
  it('filled by `core`: an old name resolves to the organization that had it', async () => {
    provideAuthNeeds();
    const renamed = await org('renamed');
    await oldName(`${tag}-before.example`, renamed.id);
    expect(await resolveOrgRef(db, `hrn:org:${tag}-before.example`)).toEqual({ id: renamed.id });
    expect(await resolveOrgRef(db, `${tag}-before.example`)).toEqual({ id: renamed.id });
    // The current name still wins without the slot being asked.
    expect(await resolveOrgRef(db, renamed.urn)).toEqual({ id: renamed.id });
  });

  it('filled by `core`: the caller\'s liveness filter decides, and two live claimants are ambiguous', async () => {
    provideAuthNeeds();
    const gone = await org('gone', { deletedAt: new Date() });
    await oldName(`${tag}-gone-before.example`, gone.id);
    await expect(resolveOrgRef(db, `${tag}-gone-before.example`)).rejects.toBeInstanceOf(OrganizationNotFoundError);
    expect(await resolveOrgRef(db, `${tag}-gone-before.example`, { includeDeleted: true })).toEqual({ id: gone.id });

    const first = await org('first');
    const second = await org('second');
    await oldName(`${tag}-shared.example`, first.id);
    await oldName(`${tag}-shared.example`, second.id);
    await expect(resolveOrgRef(db, `${tag}-shared.example`)).rejects.toBeInstanceOf(AmbiguousLegacyUrnError);
  });

  it('runs on the client it is given: an old name written in a transaction is seen inside it', async () => {
    provideAuthNeeds();
    const renamed = await org('in-tx');
    await db.$transaction(async (tx) => {
      await tx.urnAlias.create({ data: { urn: `${tag}-in-tx-before.example`, entityType: 'ORGANIZATION', entityId: renamed.id, reason: 'RENAME' } });
      expect(await resolveOrgRef(tx, `${tag}-in-tx-before.example`)).toEqual({ id: renamed.id });
      await expect(resolveOrgRef(db, `${tag}-in-tx-before.example`)).rejects.toBeInstanceOf(OrganizationNotFoundError);
      throw new Error('roll back');
    }).catch((e: Error) => { if (e.message !== 'roll back') throw e; });
  });

  it('with no filler no organization has an old name', async () => {
    const renamed = await org('unfilled');
    await oldName(`${tag}-unfilled-before.example`, renamed.id);
    restore = authNeeds.clearForTests();
    await expect(resolveOrgRef(db, `${tag}-unfilled-before.example`)).rejects.toBeInstanceOf(OrganizationNotFoundError);
    expect(await resolveOrgRef(db, renamed.urn)).toEqual({ id: renamed.id });
  });
});

describe('a process that did not load the composition', () => {
  afterEach(() => { vi.resetModules(); });

  it('reads neither slot until it has loaded `composition/hooks.ts`, which fills them and then says so', async () => {
    // A fresh copy of every module: what a script's own process has, with no test setup having stood in.
    vi.resetModules();
    const fresh = await import('../../shared/lib/needs.js');
    const handles = await import('../../modules/auth/lib/userHandle.js');
    const orgs = await import('../../modules/auth/lib/entityRef/orgRef.js');
    const freshDb = (await import('../../shared/integrations/db/client.js')).db;
    expect(fresh.needsComposed()).toBe(false);

    let refusal: unknown;
    try { handles.normalizeHandle('fine'); } catch (e) { refusal = e; }
    expect(refusal).toBeInstanceOf(fresh.NeedsNotComposedError);
    expect((refusal as { slot: string }).slot).toBe('auth.refuseReservedHandle');
    // The lookup of an old name is `auth`'s own slot, refused under its own name.
    const freshAuth = (await import('../../modules/auth/needs.js')).authNeeds;
    refusal = undefined;
    try { freshAuth.use('organizationsOnceNamed'); } catch (e) { refusal = e; }
    expect(refusal).toMatchObject({ name: 'NeedsNotComposedError', slot: 'auth.organizationsOnceNamed' });
    // A door that reaches the database is refused sooner, at its first statement: the client reads its own slots
    // before it runs one (`shared/integrations/db/needs.ts`), so the live lookup never runs here.
    await expect(orgs.resolveOrgRef(freshDb, `hrn:org:${tag}-nobody.example`)).rejects.toMatchObject({
      name: 'NeedsNotComposedError', slot: 'shared/db.authoredNodeFields',
    });

    // The handle helpers that answer "no legal handle" for a refused candidate do not take this refusal for one:
    // it reaches the caller under its own name (the e2e seed met it as "could not find a free handle").
    expect(() => handles.sanitizeHandleSeed('Fine Name')).toThrow(fresh.NeedsNotComposedError);
    await expect(handles.generateUniqueHandle(freshDb, { seeds: ['fine'] })).rejects.toMatchObject({ name: 'NeedsNotComposedError' });
    // With no seed the generator checks its own random candidates: the same refusal, not "could not find a free handle".
    await expect(handles.generateUniqueHandle(freshDb)).rejects.toMatchObject({ name: 'NeedsNotComposedError' });

    await import('../hooks.js');
    expect(fresh.needsComposed()).toBe(true);
    expect(handles.sanitizeHandleSeed('Fine Name')).toBe('fine-name');
    expect(handles.sanitizeHandleSeed('team.red')).toBe('team-red');
    expect(await handles.generateUniqueHandle(freshDb, { seeds: [`${tag}-fine`] })).toMatch(new RegExp(`^${tag}-fine`));
    expect(handles.normalizeHandle(' Fine ')).toBe('fine');
    expect(refusalOf(() => handles.normalizeHandle('team.red')).code).toBe('USER_HANDLE_RESERVED_TEAM_PREFIX');
    await expect(orgs.resolveOrgRef(freshDb, `hrn:org:${tag}-nobody.example`)).rejects.toMatchObject({ name: 'OrganizationNotFoundError' });
    await freshDb.$disconnect();
  });
});
