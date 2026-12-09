/**
 * #4003 (S8 of #3991; R17, R18, R21) — App key rotation and the root re-wrap, the parts that need only S1's
 * `secret_app_keys`. The version-level rows (re-encrypt, a key a version still uses) are pinned beside S2's tables.
 *
 * - `rotateAppKey` mints key n+1 and retires n in one transaction; retired keys still unwrap.
 * - FIT delta 2 — an old-root instance fails closed: the database holds a key-check value of the active root, and a
 *   mint (first key or rotation) under any other root refuses `SECRET_KEY_UNAVAILABLE` and writes nothing.
 * - `rewrapSecretRootKeys` moves every wrapped key from the old root to the new one in one transaction, moves the
 *   key-check value with them, is idempotent, and on any row that unwraps under neither root changes nothing.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../test/appWithKey.js';
import { generateId } from '../../../../shared/lib/id.js';
import { decryptBytesAad, encryptBytesAad } from '../../../../shared/lib/tokenCrypto.js';
import { appKeyAad, appKeyCache, ensureAppKey, lockAppKeyMint, rootCheckValue, unwrapAppKey } from './appKeys.js';
import { rewrapSecretRootKeys, rotateAppKey } from './rotation.js';

const ROOT = 'a1'.repeat(32);
const NEW_ROOT = 'c3'.repeat(32);
const STRANGER = 'd4'.repeat(32);
let appA: string;
let appB: string;

const ensure = (appId: string) => db.$transaction((tx) => ensureAppKey(tx, appId));
const unwrap = (appId: string, v: number) => db.$transaction((tx) => unwrapAppKey(tx, appId, v));
const rotate = (appId: string) => db.$transaction((tx) => rotateAppKey(tx, appId));
const refused = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ extensions: { code: 'SECRET_KEY_UNAVAILABLE' } });
const keysOf = (appId: string) => db.secretAppKey.findMany({ where: { appId }, orderBy: { keyVersion: 'asc' } });
const useRoot = (hex: string) => { process.env.SECRET_ROOT_KEY = hex; appKeyCache.clear(); };

beforeEach(async () => {
  await cleanDb(db);
  useRoot(ROOT);
  const org = await db.organization.create({ data: { id: generateId(), name: 'rotation org', urn: 'rotation-org.test' } });
  appA = (await createDbAppWithKey(db, 'rot-a', org.id)).app.id;
  appB = (await createDbAppWithKey(db, 'rot-b', org.id)).app.id;
});
afterEach(() => { delete process.env.SECRET_ROOT_KEY; appKeyCache.clear(); });

describe('rotateAppKey', () => {
  it('mints key n+1, retires n, and new work uses n+1 while n still unwraps', async () => {
    const v1 = await ensure(appA);
    const v2 = await rotate(appA);
    expect(v2.keyVersion).toBe(2);
    expect(v2.encryptionKey.equals(v1.encryptionKey)).toBe(false);
    expect((await ensure(appA)).keyVersion).toBe(2);
    const rows = await keysOf(appA);
    expect(rows.map((r) => [r.keyVersion, r.retiredAt === null])).toEqual([[1, false], [2, true]]);
    appKeyCache.clear();
    expect((await unwrap(appA, 1)).encryptionKey.equals(v1.encryptionKey)).toBe(true);
  });

  it('rotating twice leaves exactly one active key, the newest', async () => {
    await ensure(appA);
    await rotate(appA);
    await rotate(appA);
    const rows = await keysOf(appA);
    expect(rows.map((r) => r.keyVersion)).toEqual([1, 2, 3]);
    expect(rows.filter((r) => r.retiredAt === null).map((r) => r.keyVersion)).toEqual([3]);
  });

  it('two concurrent rotations serialize: no version is skipped and one key stays active', async () => {
    await ensure(appA);
    await Promise.all([rotate(appA), rotate(appA)]);
    const rows = await keysOf(appA);
    expect(rows.map((r) => r.keyVersion)).toEqual([1, 2, 3]);
    expect(rows.filter((r) => r.retiredAt === null)).toHaveLength(1);
  });

  it('touches only the named App', async () => {
    await ensure(appA);
    await ensure(appB);
    await rotate(appA);
    expect((await keysOf(appB)).map((r) => [r.keyVersion, r.retiredAt === null])).toEqual([[1, true]]);
  });

  it('a rotation that rolls back leaves the old key active and no new row', async () => {
    await ensure(appA);
    await expect(db.$transaction(async (tx) => { await rotateAppKey(tx, appA); throw new Error('abort'); })).rejects.toThrow('abort');
    expect((await keysOf(appA)).map((r) => [r.keyVersion, r.retiredAt === null])).toEqual([[1, true]]);
    expect((await ensure(appA)).keyVersion).toBe(1);
  });

  it('refuses an App that does not exist, and writes nothing', async () => {
    await refused(rotate(generateId()));
    expect(await db.secretAppKey.count()).toBe(0);
  });
});

describe('an old-root instance fails closed (FIT delta 2)', () => {
  it('a first mint under a root other than the recorded one refuses and writes no key', async () => {
    await ensure(appA); // records ROOT's check value
    useRoot(STRANGER);
    await refused(ensure(appB));
    expect(await db.secretAppKey.count({ where: { appId: appB } })).toBe(0);
  });

  it('a rotation under a root other than the recorded one refuses and retires nothing', async () => {
    await ensure(appA);
    useRoot(STRANGER);
    await refused(rotate(appA));
    expect((await keysOf(appA)).map((r) => [r.keyVersion, r.retiredAt === null])).toEqual([[1, true]]);
  });

  it('after a re-wrap, an instance still on the OLD root mints nothing', async () => {
    await ensure(appA);
    await rewrapSecretRootKeys(db, ROOT, NEW_ROOT);
    useRoot(ROOT); // the instance nobody restarted
    await refused(ensure(appB));
    await refused(rotate(appA));
    expect(await db.secretAppKey.count({ where: { appId: appB } })).toBe(0);
    useRoot(NEW_ROOT);
    expect((await ensure(appB)).keyVersion).toBe(1);
  });

  it('a later mint under the same root as the recorded one succeeds', async () => {
    await ensure(appA);
    useRoot(ROOT);
    expect((await ensure(appB)).keyVersion).toBe(1);
  });
});

const recorded = async () => (await db.secretRootCheck.findUnique({ where: { id: 1 } }))?.checkValue ?? null;

describe('a store with keys but no recorded check (made before the check existed) (#4553 F2)', () => {
  it('an instance on another root refuses, and records nothing and mints nothing', async () => {
    await ensure(appA);
    await db.secretRootCheck.deleteMany();
    useRoot(STRANGER);
    await refused(ensure(appB));
    expect(await recorded()).toBeNull();
    expect(await db.secretAppKey.count({ where: { appId: appB } })).toBe(0);
  });

  it('an instance on the root the keys are under records that root and mints', async () => {
    await ensure(appA);
    await db.secretRootCheck.deleteMany();
    useRoot(ROOT);
    expect((await ensure(appB)).keyVersion).toBe(1);
    expect(await recorded()).toBe(rootCheckValue(Buffer.from(ROOT, 'hex')));
  });

  it('an empty store records the root of its first mint', async () => {
    expect(await recorded()).toBeNull();
    await ensure(appA);
    expect(await recorded()).toBe(rootCheckValue(Buffer.from(ROOT, 'hex')));
  });

  it('two concurrent first mints under one root both succeed and leave one recorded row', async () => {
    const [a, b] = await Promise.all([ensure(appA), ensure(appB)]);
    expect([a.keyVersion, b.keyVersion]).toEqual([1, 1]);
    expect(await db.secretRootCheck.count()).toBe(1);
    expect(await recorded()).toBe(rootCheckValue(Buffer.from(ROOT, 'hex')));
  });
});

describe('the re-wrap and a mint never interleave (#4553 local F1)', () => {
  it('a re-wrap waits for a transaction holding the mint locks, then runs', async () => {
    await ensure(appA);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockedSignal = new Promise<void>((r) => { locked = r; });
    const minter = db.$transaction(async (tx) => {
      await lockAppKeyMint(tx, appB);
      locked();
      await held;
    }, { timeout: 20_000 });
    await lockedSignal;
    let done = false;
    const rewrap = rewrapSecretRootKeys(db, ROOT, NEW_ROOT).then((r) => { done = true; return r; });
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false); // the exclusive root lock waits for the mint's shared one
    release();
    await minter;
    await expect(rewrap).resolves.toMatchObject({ rows: 1, rewrapped: 1 });
  });
});

describe('the re-wrap honours the recorded check (#4553 F3)', () => {
  it('with no App keys, a --from that is not the recorded root refuses and the check stays', async () => {
    await ensure(appA);
    await db.secretAppKey.deleteMany();
    await refused(rewrapSecretRootKeys(db, STRANGER, NEW_ROOT));
    expect(await recorded()).toBe(rootCheckValue(Buffer.from(ROOT, 'hex')));
  });

  it('a re-run after the switch (the recorded root is --to) still succeeds', async () => {
    await ensure(appA);
    await db.secretAppKey.deleteMany();
    await rewrapSecretRootKeys(db, ROOT, NEW_ROOT);
    await expect(rewrapSecretRootKeys(db, ROOT, NEW_ROOT)).resolves.toMatchObject({ rows: 0, rewrapped: 0 });
    expect(await recorded()).toBe(rootCheckValue(Buffer.from(NEW_ROOT, 'hex')));
  });

  it('refuses --from equal to --to, and changes nothing', async () => {
    await ensure(appA);
    await refused(rewrapSecretRootKeys(db, ROOT, ROOT));
    expect(await recorded()).toBe(rootCheckValue(Buffer.from(ROOT, 'hex')));
  });
});

describe('rewrapSecretRootKeys (the root re-wrap)', () => {
  it('re-wraps every App key, retired ones too, so every key unwraps under the new root only', async () => {
    const a1 = await ensure(appA);
    const a2 = await rotate(appA);
    const b1 = await ensure(appB);
    const out = await rewrapSecretRootKeys(db, ROOT, NEW_ROOT);
    expect(out).toMatchObject({ rows: 3, rewrapped: 3 });
    useRoot(NEW_ROOT);
    expect((await unwrap(appA, 1)).encryptionKey.equals(a1.encryptionKey)).toBe(true);
    expect((await unwrap(appA, 2)).encryptionKey.equals(a2.encryptionKey)).toBe(true);
    expect((await unwrap(appB, 1)).encryptionKey.equals(b1.encryptionKey)).toBe(true);
    useRoot(ROOT);
    await refused(unwrap(appA, 1));
  });

  it('is idempotent: a re-run after the switch rewraps nothing and still succeeds', async () => {
    await ensure(appA);
    await rewrapSecretRootKeys(db, ROOT, NEW_ROOT);
    expect(await rewrapSecretRootKeys(db, ROOT, NEW_ROOT)).toMatchObject({ rows: 1, rewrapped: 0 });
  });

  it('a row under neither root aborts the whole re-wrap: every key stays readable under the old root', async () => {
    await ensure(appA);
    const before = (await keysOf(appA))[0].wrappedKey;
    await db.secretAppKey.create({
      data: { appId: appB, keyVersion: 1, wrappedKey: encryptBytesAad(Buffer.alloc(32, 7), appKeyAad(appB, 1), Buffer.from(STRANGER, 'hex')) },
    });
    await expect(rewrapSecretRootKeys(db, ROOT, NEW_ROOT)).rejects.toMatchObject({ extensions: { code: 'SECRET_KEY_UNAVAILABLE' } });
    expect((await keysOf(appA))[0].wrappedKey).toBe(before);
    expect(decryptBytesAad(before, appKeyAad(appA, 1), Buffer.from(ROOT, 'hex'))).toHaveLength(32);
    useRoot(ROOT);
    expect((await ensure(appA)).keyVersion).toBe(1); // the check value did not move either
  });

  it('keeps each row bound to its own App and version (the AAD is unchanged)', async () => {
    await ensure(appA);
    await rewrapSecretRootKeys(db, ROOT, NEW_ROOT);
    const wrapped = (await keysOf(appA))[0].wrappedKey;
    expect(() => decryptBytesAad(wrapped, appKeyAad(appB, 1), Buffer.from(NEW_ROOT, 'hex'))).toThrow();
    expect(decryptBytesAad(wrapped, appKeyAad(appA, 1), Buffer.from(NEW_ROOT, 'hex'))).toHaveLength(32);
  });
});

describe('deployment files (#4003)', () => {
  const file = (rel: string) => readFileSync(new URL(`../../../../../${rel}`, import.meta.url), 'utf8');
  it('the migration and post-push carry the root-check invariants verbatim', () => {
    const inv = file('prisma/secret-rotation-invariants.sql');
    expect(file('prisma/migrations/20261120090000_secret_root_check/migration.sql')).toContain(inv);
    expect(file('prisma/post-push.sql')).toContain('\\ir secret-rotation-invariants.sql');
  });
  it('the prod snapshot leaves out secret_root_check: prod\'s value would make every local mint refuse (R18)', () => {
    // The snapshot has no App keys (secret_app_keys is excluded), so a copied check value names a root no developer
    // holds, and assertRootCheck refuses the first local mint with SECRET_KEY_UNAVAILABLE.
    expect(file('scripts/dev-from-prod-snapshot.sh')).toMatch(/--exclude-table='secret_root_check'/);
  });
});

describe('two stores never wait on each other (#4573; #4553 local F1)', () => {
  it('two transactions hold the active key row\'s share lock at once, and a rotation waits for both', async () => {
    await ensure(appA);
    const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { open, p }; };
    const [release, firstIn] = [gate(), gate()];
    const first = db.$transaction(async (tx) => {
      await ensureAppKey(tx, appA);
      firstIn.open();
      await release.p;
    }, { timeout: 20_000 });
    await firstIn.p;
    try {
      // With the first store still open, the second gets through: lock_timeout turns a wait into a named failure, never a hang.
      const second = await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '2s'`);
        return (await ensureAppKey(tx, appA)).keyVersion;
      }, { timeout: 20_000 });
      expect(second).toBe(1);
      // The share lock is really held: retiring the row does wait.
      await expect(db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '300ms'`);
        await rotateAppKey(tx, appA);
      }, { timeout: 20_000 })).rejects.toThrow(/55P03|lock timeout/);
    } finally {
      release.open();
      await first;
    }
    expect((await rotate(appA)).keyVersion).toBe(2);
  });
});
