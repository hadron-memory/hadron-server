/**
 * #4003 (S8 of #3991) — the App key rotation tool: usage, a refused root writes nothing, a good run mints n+1.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { createDbAppWithKey } from '../../src/modules/platform/test/appWithKey.js';
import { generateId } from '../../src/shared/lib/id.js';
import { appKeyCache, ensureAppKey } from '../../src/modules/platform/lib/secrets/appKeys.js';
import { addAppSecretVersion } from '../../src/modules/platform/lib/secrets/appSecrets.js';
import { main } from './rotate-app-key.js';

const ROOT = 'a1'.repeat(32);
let appId: string;
let lines: string[] = [];
const io = (env: NodeJS.ProcessEnv = process.env) => ({ env, log: (l: string) => lines.push(l) });
const keys = () => db.secretAppKey.findMany({ where: { appId }, orderBy: { keyVersion: 'asc' } });

beforeEach(async () => {
  await cleanDb(db);
  process.env.SECRET_ROOT_KEY = ROOT;
  appKeyCache.clear();
  const org = await db.organization.create({ data: { id: generateId(), name: 'rotate tool org', urn: 'rotate-tool-org.test' } });
  appId = (await createDbAppWithKey(db, 'rotate-tool', org.id)).app.id;
  await db.$transaction((tx) => ensureAppKey(tx, appId));
  lines = [];
});
afterEach(() => { delete process.env.SECRET_ROOT_KEY; appKeyCache.clear(); });

describe('rotate-app-key tool', () => {
  it.each([[[]], [['--app']], [['--app', '--x']], [['some-app-id']], [['--app', 'a', 'b']], [['--reencrypt', '--app', 'a']], [['--app', 'a', '--reencrypt', '--reencrypt']]])('usage %j exits 2', async (argv) => {
    expect(await main(argv as string[], io())).toBe(2);
  });

  it('no DATABASE_URL exits 2', async () => {
    expect(await main(['--app', appId], io({}))).toBe(2);
  });

  it('rotates: exits 0 and leaves key 2 active, key 1 retired', async () => {
    expect(await main(['--app', appId], io())).toBe(0);
    expect(lines.some((l) => l.includes('key_version=2'))).toBe(true);
    expect((await keys()).map((k) => [k.keyVersion, k.retiredAt === null])).toEqual([[1, false], [2, true]]);
  });

  it('a root other than the recorded one exits 1 and writes nothing', async () => {
    process.env.SECRET_ROOT_KEY = 'f6'.repeat(32);
    expect(await main(['--app', appId], io())).toBe(1);
    expect(lines.some((l) => l.includes('refused'))).toBe(true);
    expect((await keys()).map((k) => [k.keyVersion, k.retiredAt === null])).toEqual([[1, true]]);
    expect(lines.join('\n')).not.toContain('f6f6');
  });

  it('reports how many versions are still under older keys, of this App only (#4573)', async () => {
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'rotate-tool-org.test' } });
    const other = (await createDbAppWithKey(db, 'rotate-other', org.id)).app.id;
    for (const [owner, n] of [[appId, 2], [other, 1]] as const) {
      const s = await db.secret.create({ data: { ownerType: 'app', ownerId: owner, name: `s-${n}`, kind: 'generic' } });
      for (let i = 0; i < n; i++) {
        await db.$transaction((tx) => addAppSecretVersion(tx, { id: s.id, ownerId: owner }, JSON.stringify('x'), 3, { userId: null, workerId: null, sessionId: null }));
      }
    }
    expect(await main(['--app', appId], io())).toBe(0);
    expect(lines.at(-1)).toMatch(/key_version=2 under_older_keys=2$/);
    expect(await main(['--app', appId, '--reencrypt'], io())).toBe(0);
    expect(lines.at(-1)).toMatch(/key_version=3 reencrypted=2 under_older_keys=0$/);
  });

  it('--reencrypt rotates and moves every version to the new key in one transaction, and prints only counts', async () => {
    const secret = await db.secret.create({ data: { ownerType: 'app', ownerId: appId, name: 'tool-reenc', kind: 'generic' } });
    await db.$transaction((tx) => addAppSecretVersion(tx, { id: secret.id, ownerId: appId }, JSON.stringify('TOOL-CANARY'), 13,
      { userId: null, workerId: null, sessionId: null }));
    expect(await main(['--app', appId, '--reencrypt'], io())).toBe(0);
    expect(lines.some((l) => l.includes('key_version=2') && l.includes('reencrypted=1'))).toBe(true);
    expect((await db.secretVersion.findFirstOrThrow({ where: { secretId: secret.id } })).keyVersion).toBe(2);
    expect(lines.join('\n')).not.toContain('TOOL-CANARY');
  });
});
