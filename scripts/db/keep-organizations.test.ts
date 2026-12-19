/**
 * Epic #7095: the rehearsal of the keep-organizations tool on made-up data, in a database of its own. Two organizations
 * stay (`client.test`, `base.test`), one goes (`gone.test`).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { apply, beginLocked, check, MARKER, markCopy, plan, refuseOtherSessions, type Safety } from './keep-organizations/apply.js';
import { type KeepInput, readCatalog } from './keep-organizations/engine.js';
import { RULES } from './keep-organizations/rules.js';

// Every test plans or wipes a whole database, several statements per table over 208 tables: more than the default 5 s
// on a loaded CI runner (hadron-server#7146, first head).
vi.setConfig({ testTimeout: 60_000 });

// vitest.config.ts always sets it, to the test cluster. This file only makes and drops databases of its own there.
const admin = new URL(process.env.DATABASE_URL!);
const run = randomBytes(5).toString('hex');
const TEMPLATE = `keep_orgs_${run}_tpl`;
const NAME = `keep_orgs_${run}`;
const at = (db: string) => Object.assign(new URL(admin), { pathname: `/${db}`, search: '' }).toString();
const url = at(NAME);

async function sql<T = Record<string, unknown>>(to: string, text: string, params: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: to });
  await c.connect();
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}
const column = async (text: string) => (await sql<{ v: string }>(url, text)).map((r) => r.v);

const INPUT: KeepInput = {
  keepOrganizations: ['client.test', 'base.test'], fullPeopleOf: ['client.test'], people: ['owner'], admins: ['owner'], removeApps: [],
  uninstallApps: ['base.test:team'], keepCredentialsOfApps: ['client.test:team'], serverOrganization: 'client.test', serverUrl: 'https://new.test',
};
const SAFE: Safety = { liveClusters: ['1111111111111111111'], confirm: NAME };

const SEED = `
INSERT INTO hadron_server (id, url) VALUES ('srv', 'https://old.test');
INSERT INTO principals (id, name, kind, updated_at) VALUES ('p-client', 'client.test', 'org', now()), ('p-gone', 'gone.test', 'org', now()), ('p-eve', 'eve', 'user', now());
INSERT INTO organizations (id, name, urn, principal_id, github_installation_id, updated_at) VALUES
  ('client', 'Client', 'client.test', 'p-client', 7, now()), ('base', 'Base', 'base.test', NULL, 8, now()), ('gone', 'Gone', 'gone.test', 'p-gone', 9, now());
-- cara: client only. both: client and gone. staff: base only. eve: gone only. owner: base, named as a person to keep.
INSERT INTO users (id, handle, email, name, roles, principal_id, updated_at) VALUES
  ('cara', 'cara', 'cara@x.test', 'Cara', '{ADMIN}', NULL, now()), ('both', 'both', 'both@x.test', 'Both', '{READER}', NULL, now()),
  ('staff', 'staff', 'staff@x.test', 'Staff', '{ADMIN}', NULL, now()), ('eve', 'eve', 'eve@x.test', 'Eve', '{READER}', 'p-eve', now()),
  ('owner', 'owner', 'owner@x.test', 'Owner', '{ADMIN}', NULL, now());
INSERT INTO org_members (id, organization_id, user_id, role) VALUES ('m1', 'client', 'cara', 'OWNER'), ('m2', 'client', 'both', 'READER'), ('m3', 'gone', 'both', 'OWNER'),
  ('m4', 'base', 'staff', 'OWNER'), ('m5', 'gone', 'eve', 'OWNER'), ('m6', 'base', 'owner', 'OWNER');
INSERT INTO apps (id, name, urn, organization_id) VALUES ('a-client', 'C', 'client.test:team', 'client'), ('a-base', 'B', 'base.test:team', 'base'), ('a-gone', 'G', 'gone.test:team', 'gone');
INSERT INTO memories (id, name, urn, class, organization_id, owner_user_id, app_id, user_id, user_memory_of_agent_id, source, write_branch, updated_at) VALUES
  ('s-root', 'r', 'base.test:root-sys', 'system', 'base', NULL, NULL, NULL, NULL, NULL, NULL, now()),
  ('s-personal', 'p', 'owner:mid-sys', 'system', NULL, 'owner', NULL, NULL, NULL, NULL, NULL, now()),
  ('s-child', 'c', 'client.test:child-sys', 'system', 'client', NULL, NULL, NULL, NULL, NULL, NULL, now()),
  ('s-gone', 'g', 'gone.test:agent-sys', 'system', 'gone', NULL, NULL, NULL, NULL, NULL, NULL, now()),
  ('k-client', 'k', 'client.test:docs', 'knowledge', 'client', NULL, NULL, NULL, NULL, 'github.com/x/y', 'main', now()),
  ('k-gone', 'k', 'gone.test:docs', 'knowledge', 'gone', NULL, NULL, NULL, NULL, 'github.com/x/z', 'main', now());
INSERT INTO agents (id, urn, name, organization_id, owner_user_id, visibility, type, system_memory_id) VALUES
  ('root', 'base.test:root', 'Root', 'base', NULL, 'PUBLIC', 'ASSISTANT', 's-root'), ('gone-agent', 'gone.test:agent', 'G', 'gone', NULL, 'ORGANIZATION', 'ASSISTANT', 's-gone');
INSERT INTO agents (id, urn, name, owner_user_id, visibility, type, system_memory_id, extends_agent_id) VALUES ('mid', 'owner:mid', 'Mid', 'owner', 'PERSONAL', 'ASSISTANT', 's-personal', 'root');
INSERT INTO agents (id, urn, name, organization_id, visibility, type, system_memory_id, extends_agent_id) VALUES
  ('child', 'client.test:child', 'Child', 'client', 'ORGANIZATION', 'ASSISTANT', 's-child', 'mid'), ('gone-child', 'gone.test:child', 'GC', 'gone', 'ORGANIZATION', 'ASSISTANT', NULL, 'gone-agent');
INSERT INTO memories (id, name, urn, class, organization_id, app_id, user_id, user_memory_of_agent_id, updated_at) VALUES
  ('pm-cara', 'm', 'client.test:cara-mem', 'personal', 'client', 'a-client', 'cara', 'child', now()), ('pm-staff', 'm', 'base.test:staff-mem', 'personal', 'base', 'a-base', 'staff', 'root', now()),
  ('pm-both', 'm', 'gone.test:both-mem', 'personal', 'gone', 'a-gone', 'both', 'gone-agent', now());
INSERT INTO nodes (id, memory_id, node_type, name, loc, content, created_by, updated_at) SELECT 'n-' || id, id, 'info', 'N', 'topic', 'text of ' || id, CASE WHEN id = 's-root' THEN 'staff' ELSE 'cara' END, now() FROM memories;
INSERT INTO edges (id, memory_id, source_id, target_id, loc) VALUES ('e-kept', 'k-client', 'n-k-client', 'n-s-root', 'a'), ('e-lost', 'k-client', 'n-k-client', 'n-k-gone', 'b'), ('e-gone', 'k-gone', 'n-k-gone', 'n-s-gone', 'c');
INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason) SELECT 'al-' || id, 'old:' || id, 'MEMORY', id, 'RENAME' FROM memories WHERE id IN ('k-client', 'k-gone');
INSERT INTO app_agents (app_id, agent_id) VALUES ('a-client', 'child'), ('a-base', 'root'), ('a-gone', 'gone-agent');
INSERT INTO workers (id, app_id, agent_id, name, slug, signature, trailer, held_by_user_id, held_at) VALUES ('w-client', 'a-client', 'child', 'W', 'w', '', '', 'cara', now()), ('w-base', 'a-base', 'root', 'W', 'w', '', '', 'staff', now()), ('w-gone', 'a-gone', 'gone-agent', 'W', 'w', '', '', 'eve', now());
INSERT INTO sessions (id, app_id, user_id, worker_id, agent_id, started_at) VALUES ('ses-client', 'a-client', 'cara', 'w-client', 'child', now()), ('ses-base', 'a-base', 'staff', 'w-base', 'root', now()), ('ses-gone', 'a-gone', 'eve', 'w-gone', 'gone-agent', now());
INSERT INTO agent_tasks (id, app_id, handle, task_number, title, owner_user_id) VALUES ('t-client', 'a-client', 'AT1', 1, 'T', 'cara'), ('t-base', 'a-base', 'AT1', 1, 'T', 'staff'), ('t-gone', 'a-gone', 'AT1', 1, 'T', 'eve');
INSERT INTO agent_tasks (id, app_id, handle, task_number, title, owner_user_id, parent_task_id) VALUES ('t-gone-2', 'a-gone', 'AT1.1', 1, 'T', 'eve', 't-gone');
-- Links into the third organization from columns without a foreign key, and one that was broken all along.
UPDATE agent_tasks SET created_by_agent_id = 'gone-agent', updated_by_agent_id = 'child', assigned_by_agent_id = 'long-gone' WHERE id = 't-client';
INSERT INTO pending_edges (id, source_id, target_id) VALUES ('pe-kept', 'n-k-client', 'n-s-child'), ('pe-gone', 'n-k-client', 'n-k-gone');
INSERT INTO memories (id, name, urn, class, organization_id, app_id, updated_at) VALUES ('am-base', 'a', 'base.test:app-mem', 'app', 'base', 'a-base', now());
INSERT INTO app_keys (id, app_id, key_hash, key_preview, label) VALUES ('key-client', 'a-client', 'h1', 'p1', 'backend'), ('key-base', 'a-base', 'h2', 'p2', 'ours'), ('key-gone', 'a-gone', 'h3', 'p3', 'theirs');
INSERT INTO user_api_keys (id, user_id, key_hash, key_preview, oauth_scopes) VALUES ('uk-cara', 'cara', 'u1', 'p', '{}'), ('uk-eve', 'eve', 'u2', 'p', '{}');
INSERT INTO secrets (id, owner_type, owner_id, name, kind, metadata, value_encrypted, updated_at) VALUES ('sec', 'org', 'client', 'TOKEN', 'generic', '{}', 'cipher', now());
INSERT INTO ai_service_configs (id, name, organization_id, provider, model, api_key_encrypted) VALUES ('ai', 'default', 'client', 'x', 'y', 'cipher');
INSERT INTO agent_schedules (id, organization_id, app_id, name, cron, timezone, entry_node_urn, enabled) VALUES ('sch', 'client', 'a-client', 'S', '* * * * *', 'UTC', 'x', true);
INSERT INTO app_runs (id, organization_id, app_id, agent_id, trigger_kind, entry_node_urn, status) SELECT 'run-' || o, o, 'a-' || o, g, (enum_range(NULL::"AppRunTriggerKind"))[1], 'x', 'PENDING' FROM (VALUES ('client', 'child'), ('gone', 'gone-agent')) v(o, g);
INSERT INTO usage_events (id, type, organization_id, app_id, user_id) VALUES ('us-client', 'node_read', 'client', 'a-client', 'cara'), ('us-gone', 'node_read', 'gone', 'a-gone', 'both'), ('us-none', 'node_read', NULL, NULL, 'eve');
INSERT INTO credit_ledger_entries (id, organization_id, kind, amount_micro_cents) VALUES ('cr-client', 'client', 'grant', 5), ('cr-gone', 'gone', 'grant', 5);
`;

beforeAll(async () => {
  await sql(at('postgres'), `CREATE DATABASE ${TEMPLATE}`);
  await sql(at(TEMPLATE), 'CREATE EXTENSION IF NOT EXISTS vector');
  execFileSync('node_modules/.bin/prisma', ['db', 'push', '--skip-generate'], { env: { ...process.env, DATABASE_URL: at(TEMPLATE) }, stdio: 'pipe' });
  execFileSync('psql', [at(TEMPLATE), '-v', 'ON_ERROR_STOP=1', '-q', '-f', 'prisma/post-push.sql'], { stdio: 'pipe' });
  await sql(at(TEMPLATE), SEED);
}, 180_000);
beforeEach(async () => {
  await sql(at('postgres'), `DROP DATABASE IF EXISTS ${NAME}`);
  await sql(at('postgres'), `CREATE DATABASE ${NAME} TEMPLATE ${TEMPLATE}`);
}, 60_000);
afterAll(async () => {
  for (const d of [NAME, TEMPLATE]) await sql(at('postgres'), `DROP DATABASE IF EXISTS ${d}`);
});

/** Every row of every table, as one number per table. */
async function fingerprint(): Promise<string> {
  const tables = await column(`SELECT relname AS v FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY 1`);
  const all = await sql<{ h: string }>(url, tables.map((t) => `SELECT '${t}' || COALESCE(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS h FROM "${t}" x`).join(' UNION ALL '));
  return all.map((r) => r.h).sort().join();
}
async function cutDown(input = INPUT) {
  const p = await plan(url, input, SAFE);
  await markCopy(url, SAFE);
  return apply(url, input, p.hash, SAFE);
}

describe('keep-organizations: the wipe', () => {
  it('plan writes nothing and names the lost links and the keys that also open the source', async () => {
    const before = await fingerprint();
    const p = await plan(url, INPUT, SAFE);
    expect(await fingerprint()).toBe(before);
    expect(p.tables.organizations).toEqual({ before: 3, keep: 2 });
    expect(p.tables.edges).toEqual({ before: 3, keep: 1 });
    expect(p.people).toEqual({ full: 3, stubs: 1 });
    expect(p.alsoOpensTheSource).toEqual(['App key "backend" of client.test:team']);
    expect((await plan(url, INPUT, SAFE)).hash).toBe(p.hash);
  });

  it('keeps the two organizations with the whole chain of bases, and nothing of the third', async () => {
    await cutDown();
    expect(await column('SELECT urn AS v FROM organizations ORDER BY 1')).toEqual(['base.test', 'client.test']);
    expect(await column('SELECT id AS v FROM agents ORDER BY 1')).toEqual(['child', 'mid', 'root']);
    expect(await column(`SELECT id || '>' || COALESCE(extends_agent_id, '') AS v FROM agents ORDER BY 1`)).toEqual(['child>mid', 'mid>root', 'root>']);
    expect(await column('SELECT id AS v FROM memories ORDER BY 1')).toEqual(['am-base', 'k-client', 'pm-cara', 's-child', 's-personal', 's-root']);
    expect(await column('SELECT content AS v FROM nodes ORDER BY 1')).toEqual(['k-client', 'pm-cara', 's-child', 's-personal', 's-root'].map((m) => `text of ${m}`));
    expect(await column('SELECT id AS v FROM edges')).toEqual(['e-kept']);
    expect(await column('SELECT entity_id AS v FROM urn_aliases')).toEqual(['k-client']);
    for (const [table, kept] of [['agent_tasks', ['t-base', 't-client']], ['sessions', ['ses-base', 'ses-client']], ['workers', ['w-base', 'w-client']], ['app_runs', ['run-client']], ['usage_events', ['us-client']], ['credit_ledger_entries', ['cr-client']]] as const) {
      expect(await column(`SELECT id AS v FROM ${table} ORDER BY 1`), table).toEqual(kept);
    }
  });

  it('keeps a person of two organizations, empties one who is only named, removes one nothing names', async () => {
    await cutDown();
    expect(await sql(url, 'SELECT id, handle, email, name, roles::text[] AS roles, deleted_at IS NOT NULL AS deleted FROM users ORDER BY id')).toEqual([
      { id: 'both', handle: 'both', email: 'both@x.test', name: 'Both', roles: ['READER'], deleted: false },
      { id: 'cara', handle: 'cara', email: 'cara@x.test', name: 'Cara', roles: ['READER'], deleted: false },
      { id: 'owner', handle: 'owner', email: 'owner@x.test', name: 'Owner', roles: ['READER', 'ADMIN'], deleted: false },
      { id: 'staff', handle: 'removed-staff', email: null, name: null, roles: [], deleted: true },
    ]);
    expect(await column('SELECT id AS v FROM org_members ORDER BY 1')).toEqual(['m1', 'm2', 'm6']);
    expect(await column('SELECT name AS v FROM principals WHERE kind <> \'platform\'')).toEqual(['client.test']);
  });

  it('leaves no key, secret, connection to GitHub, schedule or open run', async () => {
    await cutDown();
    expect(await column('SELECT id AS v FROM app_keys')).toEqual(['key-client']);
    for (const t of ['user_api_keys', 'secrets', 'git_mirror_obligations']) expect(await column(`SELECT count(*)::text AS v FROM ${t}`), t).toEqual(['0']);
    expect(await column('SELECT count(*)::text AS v FROM organizations WHERE github_installation_id IS NOT NULL')).toEqual(['0']);
    expect(await column('SELECT count(*)::text AS v FROM memories WHERE source IS NOT NULL OR write_branch IS NOT NULL')).toEqual(['0']);
    expect(await column('SELECT api_key_encrypted AS v FROM ai_service_configs')).toEqual([null]);
    expect(await column('SELECT enabled::text AS v FROM agent_schedules')).toEqual(['false']);
    expect(await column('SELECT status::text AS v FROM app_runs')).toEqual(['CANCELLED']);
    expect(await column('SELECT id AS v FROM apps WHERE uninstalled_at IS NOT NULL')).toEqual(['a-base']);
    expect(await column('SELECT id AS v FROM sessions WHERE ended_at IS NULL')).toEqual(['ses-client']);
    expect(await check(url, INPUT, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 })).toEqual([]);
  });

  it('clears a link to a removed row in a column without a foreign key, and leaves one that was already broken', async () => {
    const p = await cutDown();
    expect(p.lostLinks['agent_tasks.created_by_agent_id > agents']).toBe(1);
    expect(p.alreadyBroken).toEqual({ 'agent_tasks.assigned_by_agent_id > agents': 1 });
    expect(await sql(url, `SELECT created_by_agent_id AS gone, updated_by_agent_id AS kept, assigned_by_agent_id AS before FROM agent_tasks WHERE id = 't-client'`)).toEqual([{ gone: null, kept: 'child', before: 'long-gone' }]);
    expect(await column('SELECT id AS v FROM pending_edges')).toEqual(['pe-kept']);
  });
  it('removes a named App of a kept organization with its memories, tasks and workers', async () => {
    await cutDown({ ...INPUT, removeApps: ['base.test:team'], uninstallApps: [] });
    expect(await column('SELECT id AS v FROM apps')).toEqual(['a-client']);
    expect(await column('SELECT id AS v FROM memories ORDER BY 1')).toEqual(['k-client', 'pm-cara', 's-child', 's-personal', 's-root']);
    expect(await column('SELECT id AS v FROM agent_tasks')).toEqual(['t-client']);
    expect(await column('SELECT id AS v FROM workers')).toEqual(['w-client']);
    expect(await column('SELECT id AS v FROM agents ORDER BY 1')).toEqual(['child', 'mid', 'root']);
  });

  it('removes the people whom only a removed App ties to a kept organization', async () => {
    await sql(url, `INSERT INTO apps (id, name, urn, organization_id) VALUES ('a-old', 'O', 'client.test:old', 'client');
      INSERT INTO users (id, handle, email, external_app_id, updated_at) VALUES ('mate', 'mate', 'mate@x.test', NULL, now()), ('guest', 'guest', 'guest@x.test', 'a-old', now()), ('reader', 'reader', 'reader@x.test', NULL, now());
      INSERT INTO app_members (app_id, user_id, role) VALUES ('a-old', 'mate', 'READER');
      INSERT INTO memories (id, name, urn, class, organization_id, app_id, updated_at) VALUES ('am-old', 'o', 'client.test:old-mem', 'app', 'client', 'a-old', now());
      INSERT INTO memory_members (memory_id, user_id, role) VALUES ('am-old', 'reader', (enum_range(NULL::"MemoryMemberRole"))[1]);
      UPDATE agent_tasks SET created_by = 'mate' WHERE id = 't-client'`);
    expect((await plan(url, INPUT, SAFE)).people).toEqual({ full: 6, stubs: 1 });
    await cutDown({ ...INPUT, removeApps: ['client.test:old'] });
    expect(await sql(url, 'SELECT handle, email FROM users ORDER BY id')).toEqual([
      { handle: 'both', email: 'both@x.test' }, { handle: 'cara', email: 'cara@x.test' }, { handle: 'removed-mate', email: null },
      { handle: 'owner', email: 'owner@x.test' }, { handle: 'removed-staff', email: null },
    ]);
  });
  it('keeps the people whom an App or a group memory that stays ties to a kept organization, and not those of a memory that goes', async () => {
    await sql(url, `INSERT INTO users (id, handle, email, external_app_id, updated_at) VALUES ('mate', 'mate', 'm@x.test', NULL, now()), ('guest', 'guest', 'g@x.test', 'a-client', now()), ('reader', 'reader', 'r@x.test', NULL, now()), ('stranger', 'stranger', 's@x.test', NULL, now());
      INSERT INTO app_members (app_id, user_id, role) VALUES ('a-client', 'mate', 'READER');
      INSERT INTO memories (id, name, urn, class, organization_id, app_id, updated_at) VALUES ('g-kept', 'g', 'client.test:group', 'group', 'client', NULL, now()), ('g-lost', 'g', 'client.test:lost', 'group', 'client', 'a-gone', now());
      INSERT INTO memory_members (memory_id, user_id, role) VALUES ('g-kept', 'reader', 'reader'), ('g-lost', 'stranger', 'reader')`);
    await cutDown();
    expect(await column(`SELECT handle AS v FROM users ORDER BY 1`)).toEqual(['both', 'cara', 'guest', 'mate', 'owner', 'reader', 'removed-staff']);
  });
  it('empties the members of a memory of a kept organization that goes itself, and keeps those of one that stays through another member', async () => {
    await sql(url, `INSERT INTO users (id, handle, email, updated_at) VALUES ('held', 'held', 'h@x.test', now()), ('guest', 'guest', 'g@x.test', now()), ('first', 'first', 'f@x.test', now()), ('second', 'second', 's@x.test', now()),
        ('basemate', 'basemate', 'b@x.test', now()), ('quit', 'quit', 'q@x.test', now());
      UPDATE users SET deleted_at = now() WHERE id = 'quit';
      INSERT INTO agents (id, urn, name, owner_user_id, visibility, type) VALUES ('first-agent', 'first:agent', 'F', 'first', 'PERSONAL', 'ASSISTANT');
      INSERT INTO apps (id, name, urn, owner_user_id) VALUES ('a-eve', 'E', 'eve:app', 'eve');
      INSERT INTO memories (id, name, urn, class, organization_id, app_id, user_memory_of_agent_id, updated_at) VALUES ('g-held', 'g', 'client.test:held', 'group', 'client', 'a-client', 'gone-agent', now()),
        ('g-eve', 'g', 'client.test:at-eve', 'group', 'client', 'a-eve', NULL, now()), ('g-one', 'g', 'client.test:one', 'group', 'client', NULL, NULL, now()), ('g-two', 'g', 'client.test:two', 'group', 'client', 'a-client', 'first-agent', now());
      INSERT INTO memory_members (memory_id, user_id, role) VALUES ('g-held', 'held', 'reader'), ('g-eve', 'guest', 'reader'), ('g-one', 'first', 'reader'), ('g-two', 'second', 'reader'), ('am-base', 'basemate', 'reader'), ('g-one', 'quit', 'reader');
      UPDATE nodes SET updated_by = 'basemate' WHERE id = 'n-k-client'; UPDATE nodes SET updated_by = 'quit' WHERE id = 'n-s-child';
      UPDATE agent_tasks SET created_by = 'held', updated_by = 'guest' WHERE id = 't-client'`);
    expect((await cutDown()).droppedHoldings).toEqual(['client.test:held']);
    expect(await column(`SELECT handle AS v FROM users ORDER BY 1`)).toEqual(['both', 'cara', 'first', 'owner', 'removed-basemate', 'removed-guest', 'removed-held', 'removed-quit', 'removed-staff', 'second']);
    expect(await column(`SELECT id AS v FROM memories WHERE class = 'group' ORDER BY 1`)).toEqual(['g-one', 'g-two']);
  });
  it('drops an install memory whose Agent goes, and the usage events of a memory that goes', async () => {
    await sql(url, `INSERT INTO memories (id, name, urn, class, organization_id, app_id, is_install_memory, install_of_agent_id, updated_at) VALUES
        ('in-kept', 'i', 'client.test:in-kept', 'system', 'client', 'a-client', true, 'child', now()), ('in-lost', 'i', 'client.test:in-lost', 'system', 'client', 'a-client', true, 'gone-agent', now()), ('in-old', 'i', 'client.test:in-old', 'system', 'client', 'a-client', true, NULL, now());
      INSERT INTO usage_events (id, type, organization_id, app_id, app_key_id, user_id, memory_id, node_loc) VALUES ('ue-kept', 'node_read', 'client', 'a-client', 'key-client', 'cara', 'k-client', 'x'), ('ue-lost', 'node_read', 'client', 'a-client', 'key-client', 'cara', 'k-gone', 'x')`);
    expect((await cutDown()).droppedHoldings).toEqual(['client.test:in-lost']);
    expect(await column(`SELECT id AS v FROM memories WHERE is_install_memory ORDER BY 1`)).toEqual(['in-kept', 'in-old']);
    expect(await column('SELECT id AS v FROM usage_events ORDER BY 1')).toEqual(['ue-kept', 'us-client']);
  });
  it('takes only the lost id out of a list, in the order it had', async () => {
    await sql(url, `INSERT INTO channels (id, memory_id, loc, name, chat_root_node_id) VALUES ('c1', 'k-client', 'c1', 'C', 'n-k-client'), ('c2', 'k-gone', 'c2', 'C', 'n-k-gone'), ('c3', 's-child', 'c3', 'C', 'n-s-child');
      INSERT INTO tickers (id, app_id, name, slug, tick_code, cadence_seconds, channel_ids, owner_user_id) VALUES ('tick', 'a-client', 'T', 't', 'tick.t', 60, ARRAY['c3', 'c2', 'c1'], 'cara')`);
    expect((await cutDown()).lostLinks['tickers.channel_ids > channels']).toBe(1);
    expect(await sql(url, 'SELECT channel_ids FROM tickers')).toEqual([{ channel_ids: ['c3', 'c1'] }]);
  });
  it('sets the node totals to the live nodes, whatever they were, and the check sees one that is wrong', async () => {
    await sql(url, `UPDATE nodes SET deleted_at = now() WHERE id = 'n-s-root'; UPDATE memory_node_totals SET live_nodes = 77 WHERE memory_id = 'k-client'`);
    await cutDown();
    expect(await sql(url, `SELECT memory_id AS m, live_nodes::int AS n FROM memory_node_totals ORDER BY 1`)).toEqual(
      [['am-base', 0], ['k-client', 1], ['pm-cara', 1], ['s-child', 1], ['s-personal', 1], ['s-root', 0]].map(([m, n]) => ({ m, n })));
    expect(await column('SELECT count(*)::text AS v FROM memory_node_pending')).toEqual(['0']);
    await sql(url, `UPDATE memory_node_totals SET live_nodes = 2 WHERE memory_id = 'k-client'`);
    expect((await check(url, INPUT, SAFE)).join()).toContain('node total is wrong: 1');
  });
  it('empties a deleted account, also one that still has a membership and personal data', async () => {
    await sql(url, `UPDATE users SET deleted_at = now() WHERE id IN ('cara', 'both')`);
    await cutDown();
    expect(await sql(url, 'SELECT id, handle, email, name FROM users ORDER BY id')).toEqual([
      { id: 'cara', handle: 'removed-cara', email: null, name: null }, { id: 'owner', handle: 'owner', email: 'owner@x.test', name: 'Owner' }, { id: 'staff', handle: 'removed-staff', email: null, name: null },
    ]);
  });
  it('lets the organization decide when a row names two owners, which only a missing CHECK allows', async () => {
    const seen = await plan(url, INPUT, SAFE);
    for (const t of ['apps', 'agents', 'memories']) await sql(url, `ALTER TABLE ${t} DROP CONSTRAINT chk_${t === 'memories' ? 'memory' : t.slice(0, -1)}_owner_xor; UPDATE ${t} SET owner_user_id = 'both' WHERE organization_id = 'gone'`);
    const p = await plan(url, INPUT, SAFE);
    for (const t of ['apps', 'agents', 'memories', 'agent_tasks', 'nodes']) expect(p.tables[t], t).toEqual(seen.tables[t]);
  });
  it('keeps the access record and recorded owner of an App of a kept organization, also when its row is gone already', async () => {
    await sql(url, `INSERT INTO pii_access_app_owners (app_id, app_name, owner_user_id, deleted_at) VALUES ('x-owner', 'X', 'owner', now()), ('x-eve', 'X', 'eve', now())`);
    await sql(url, `INSERT INTO pii_access_app_owners (app_id, app_name, organization_id, deleted_at) VALUES ('a-client', 'C', 'client', now()), ('a-gone', 'G', 'gone', now()), ('x-client', 'X', 'client', now()), ('x-gone', 'X', 'gone', now()), ('a-base', 'B', 'base', now());
      INSERT INTO pii_access_records (id, app_id, kind, actor_user_id, tool_name, harness, list_revision) SELECT 'r-' || app_id, app_id, 'ACCESS', 'cara', 't', 'h', 1 FROM pii_access_app_owners`);
    await cutDown({ ...INPUT, removeApps: ['base.test:team'], uninstallApps: [] });
    expect(await column('SELECT app_id AS v FROM pii_access_app_owners ORDER BY 1')).toEqual(['a-client', 'x-client', 'x-owner']);
    expect(await column('SELECT app_id AS v FROM pii_access_records ORDER BY 1')).toEqual(['a-client', 'x-client', 'x-owner']);
  });

  it('drops the old text of a node that was moved out of a memory that goes, and keeps the rest of its history', async () => {
    await sql(url, `INSERT INTO node_revisions (id, node_id, memory_id, loc, name, content, rev_no) VALUES ('r-gone', 'n-k-client', 'k-gone', 'a', 'N', 'their text', 1),
      ('r-kept', 'n-k-client', 'k-client', 'a', 'N', 'x', 2), ('r-legacy', 'n-k-client', NULL, 'a', 'N', 'x', 3), ('r-dangling', 'n-k-client', 'long-gone', 'a', 'N', 'x', 4)`);
    await cutDown();
    expect(await sql(url, 'SELECT id, memory_id FROM node_revisions ORDER BY id')).toEqual([{ id: 'r-dangling', memory_id: 'long-gone' }, { id: 'r-kept', memory_id: 'k-client' }, { id: 'r-legacy', memory_id: null }]);
  });

  it('refuses when a kept Agent stands on a base whose owner is not kept, and names the base', async () => {
    await expect(plan(url, { ...INPUT, people: [], admins: ['cara'] }, SAFE)).rejects.toThrow('agent owner:mid');
  });
  it('refuses a name that matches nothing', async () => {
    await expect(plan(url, { ...INPUT, keepOrganizations: ['client.test', 'base.test', 'typo.test'] }, SAFE)).rejects.toThrow('typo.test');
  });
  it('refuses to uninstall or to keep the credentials of an App that goes', async () => {
    await expect(plan(url, { ...INPUT, uninstallApps: ['gone.test:team'] }, SAFE)).rejects.toThrow('uninstallApps names an App that is not kept');
    await expect(plan(url, { ...INPUT, removeApps: ['client.test:team'] }, SAFE)).rejects.toThrow('keepCredentialsOfApps names an App that is not kept');
    await expect(plan(url, { ...INPUT, removeApps: ['gone.test:team'] }, SAFE)).rejects.toThrow('removeApps names an App that goes anyway');
  });
});

describe('keep-organizations: the guards', () => {
  const untouched = async (act: () => Promise<unknown>, message: string) => {
    const before = await fingerprint();
    await expect(act()).rejects.toThrow(message);
    expect(await fingerprint()).toBe(before);
  };
  const cluster = async () => (await column('SELECT system_identifier::text AS v FROM pg_control_system()'))[0];

  it('refuses an unmarked database', async () => {
    const p = await plan(url, INPUT, SAFE);
    await untouched(() => apply(url, INPUT, p.hash, SAFE), 'copy marker');
  });
  it('refuses a marker that came with the dump from another database', async () => {
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    await sql(url, `UPDATE ${MARKER} SET oid = '1'`);
    await untouched(() => apply(url, INPUT, p.hash, SAFE), 'copy marker');
  });
  it('refuses a live cluster, an empty list, a wrong name and a second session, for mark and for apply', async () => {
    const p = await plan(url, INPUT, SAFE);
    const live = await cluster();
    const all = async (act: (s: Safety) => Promise<unknown>) => {
      await untouched(() => act({ ...SAFE, liveClusters: [live] }), 'list of live clusters');
      await untouched(() => act({ ...SAFE, liveClusters: [] }), 'every live cluster');
      await untouched(() => act({ ...SAFE, confirm: 'hadron' }), 'typed database name');
      const other = new Client({ connectionString: url });
      await other.connect();
      try {
        await expect(act(SAFE)).rejects.toThrow('other session');
      } finally {
        await other.end();
      }
    };
    await all((s) => markCopy(url, s));
    await markCopy(url, SAFE);
    await all((s) => apply(url, INPUT, p.hash, s));
  });
  it('refuses a live cluster and a wrong name for plan and check too', async () => {
    const live = { ...SAFE, liveClusters: [await cluster()] };
    for (const act of [(s: Safety) => plan(url, INPUT, s), (s: Safety) => check(url, INPUT, s)]) {
      await expect(act(live)).rejects.toThrow('list of live clusters');
      await expect(act({ ...SAFE, confirm: 'hadron' })).rejects.toThrow('typed database name');
    }
  });
  it('takes the same input in another order of its fields and names as the same plan', async () => {
    const turned = Object.fromEntries(Object.entries(INPUT).map(([k, v]) => [k, Array.isArray(v) ? [...v].reverse() : v]).reverse()) as unknown as KeepInput;
    expect((await plan(url, turned, SAFE)).hash).toBe((await plan(url, INPUT, SAFE)).hash);
  });
  it('refuses a plan that has changed, and a trigger that is off', async () => {
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    await untouched(() => apply(url, { ...INPUT, uninstallApps: [] }, p.hash, SAFE), 'plan has changed');
    await sql(url, 'ALTER TABLE grants DISABLE TRIGGER grants_guard');
    await untouched(() => apply(url, INPUT, p.hash, SAFE), 'grants.grants_guard');
  });
  it('keeps a personal memory whose Agent goes, as a free-standing one, and drops what would become visible to the team', async () => {
    await sql(url, `INSERT INTO memories (id, name, urn, class, organization_id, app_id, user_id, user_memory_of_agent_id, updated_at) VALUES
      ('pm-lost', 'm', 'client.test:cara-lost', 'personal', 'client', 'a-client', 'cara', 'gone-agent', now()), ('am-lost', 'm', 'client.test:session-lost', 'app', 'client', 'a-client', NULL, 'gone-agent', now()),
      ('kh-lost', 'm', 'client.test:cara-notes', 'knowledge', 'client', NULL, NULL, 'gone-agent', now())`);
    expect((await cutDown()).droppedHoldings).toEqual(['client.test:cara-notes', 'client.test:session-lost']);
    expect(await sql(url, `SELECT id, app_id, user_id, user_memory_of_agent_id FROM memories WHERE id IN ('pm-lost', 'am-lost', 'kh-lost')`)).toEqual([{ id: 'pm-lost', app_id: null, user_id: 'cara', user_memory_of_agent_id: null }]);
  });
  it('drops a report whose App key goes and a served prompt whose chat goes', async () => {
    await sql(url, `INSERT INTO node_content_validation_reports (id, node_id, memory_id, node_rev_seq, validation_task_id, validation_task_rev_seq, outcome, author_check, reporter_kind, reporter_app_key_id)
      SELECT 'rep-' || k, 'n-k-client', 'k-client', 1, 'n-s-child', 1, (enum_range(NULL::"NodeContentValidationOutcome"))[1], (SELECT (enum_range(NULL::"NodeContentValidationAuthorCheck"))[1]), 'APP_KEY', k FROM unnest(ARRAY['key-client', 'key-base']) k`);
    await sql(url, `INSERT INTO served_prompts (id, kind, agent_id, pointer_level, compiled_node_id, served_rev_seq, provenance_rev_seq, compiled_content_hash, chat_id, ordinal, provenance, variables)
      SELECT 'sp-' || n, 'CHAT', 'child', 'AGENT', 'n-s-child', 1, 1, 'h', n, 1, '[]', '{}' FROM unnest(ARRAY['n-k-client', 'n-k-gone']) n`);
    await cutDown();
    expect(await column('SELECT id AS v FROM node_content_validation_reports')).toEqual(['rep-key-client']);
    expect(await column('SELECT id AS v FROM served_prompts')).toEqual(['sp-n-k-client']);
  });
  it('drops a snapshot grant to a webhook, because every webhook goes', async () => {
    await sql(url, `INSERT INTO app_automation_team_snapshot_grants (id, app_id, trigger_kind, trigger_id, granted_by) VALUES ('g-sch', 'a-client', 'SCHEDULE', 'sch', 'cara'), ('g-hook', 'a-client', 'WEBHOOK', 'wh', 'cara')`);
    await cutDown();
    expect(await column('SELECT id AS v FROM app_automation_team_snapshot_grants')).toEqual(['g-sch']);
  });
  it('the command checks its files, hides the text of a database error, and runs plan, mark, apply and check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'keep-orgs-'));
    const command = (to: string, ...args: string[]) => spawnSync('node_modules/.bin/tsx', ['scripts/db/keep-organizations.ts', ...args], { env: { ...process.env, DATABASE_URL: to }, encoding: 'utf8' });
    const file = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
    try {
      const good = file('good.json', INPUT);
      const safe = file('safe.json', SAFE);
      expect(command(url, 'plan', good).status).toBe(2);
      expect(command(url, 'constructor', good, safe).status).toBe(2);
      expect(command(url, 'plan', join(dir, 'none.json'), safe).stderr).toContain('none.json: cannot be read');
      const bad = command(url, 'plan', file('bad.json', { ...INPUT, keepOrganisations: [] }), safe);
      expect([bad.status, bad.stderr]).toEqual([1, expect.stringContaining('unknown: keepOrganisations')]);
      expect(command(url, 'plan', file('list.json', []), safe).stderr).toContain('not a JSON object');
      expect(command(url, 'plan', file('http.json', { ...INPUT, serverUrl: 'http://new.test' }), safe).stderr).toContain('not an https address');
      writeFileSync(join(dir, 'broken.json'), '{');
      expect(command(url, 'plan', join(dir, 'broken.json'), safe).stderr).toContain('broken.json: not valid JSON');
      const failed = command(at('no_such_database'), 'plan', good, safe);
      expect([failed.status, failed.stdout, failed.stderr.trim()]).toEqual([1, '', 'failed: error code=3D000']);
      expect(command(url, 'plan', file('proto.json', { ...INPUT, constructor: [] }), safe).stderr).toContain('unknown: constructor');
      for (const read of [good, safe]) expect(command(url, 'plan', good, safe, read).stderr).toContain('is the input or the safety file');
      expect(JSON.parse(readFileSync(good, 'utf8'))).toEqual(INPUT);
      writeFileSync(join(dir, 'plan.json'), 'old', { mode: 0o644 });
      const planned = command(url, 'plan', good, safe, join(dir, 'plan.json'));
      expect(statSync(join(dir, 'plan.json')).mode & 0o777).toBe(0o600);
      expect([planned.status, planned.stderr]).toEqual([0, '']);
      expect(JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')).alreadyBroken).toEqual({ 'agent_tasks.assigned_by_agent_id > agents': 1 });
      const hash = /^plan (\w+)$/m.exec(planned.stdout)![1];
      expect([command(url, 'apply', good, safe, hash)].map((r) => [r.status, r.stderr])).toEqual([[1, expect.stringContaining('run mark')]]);
      expect(command(url, 'mark', safe).status).toBe(0);
      const applied = command(url, 'apply', good, safe, hash);
      expect([applied.status, applied.stderr, applied.stdout]).toEqual([0, '', expect.stringContaining('applied, check passed')]);
      expect(command(url, 'check', good, safe, join(dir, 'plan.json')).status).toBe(0);
      const p = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
      expect(command(url, 'check', file('other.json', { ...INPUT, people: [] }), safe, join(dir, 'plan.json')).stderr).toContain('not a plan for this input');
      expect(command(url, 'check', good, safe, file('many.json', { ...p, alreadyBroken: { x: 'many' } })).stderr).toContain('not a list of counts');
      const without = command(url, 'check', good, safe);
      expect([without.status, without.stdout]).toEqual([1, expect.stringContaining('check FAILED: 1 finding(s)')]);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
  it('plan names a CHECK that a cleared link would break', async () => {
    await sql(url, `ALTER TABLE agents DISABLE TRIGGER USER; UPDATE agents SET boot_prompt_node_id = 'n-k-gone', boot_prompt_urn = 'x' WHERE id = 'child'; ALTER TABLE agents ENABLE TRIGGER USER`);
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow('agents: 1 row(s) would break chk_agents_boot_prompt_pointer_pair');
  });
  it('sees a session of another role without being superuser, and runs once per mark', async () => {
    const [other, c] = [new Client({ connectionString: url }), new Client({ connectionString: url })];
    await Promise.all([other.connect(), c.connect()]);
    try {
      await c.query('SET ROLE pg_signal_backend');
      await expect(refuseOtherSessions(c)).rejects.toThrow('1 other session');
    } finally {
      await Promise.all([other.end(), c.end()]);
    }
    await cutDown();
    await expect(apply(url, INPUT, (await plan(url, INPUT, SAFE)).hash, SAFE)).rejects.toThrow('run mark');
  });
  it('sees a row that was committed while it waited for the locks', async () => {
    const other = new Client({ connectionString: url });
    const c = new Client({ connectionString: url });
    await Promise.all([other.connect(), c.connect()]);
    try {
      await other.query('BEGIN');
      await other.query(`INSERT INTO user_api_keys (id, user_id, key_hash, key_preview, oauth_scopes) VALUES ('late', 'cara', 'z', 'p', '{}')`);
      const locked = beginLocked(c);
      const waiting = () => column(`SELECT count(*)::text AS v FROM pg_locks WHERE NOT granted AND pid = ${(c as unknown as { processID: number }).processID}`);
      await vi.waitFor(async () => expect(await waiting()).toEqual(['1']), { timeout: 8_000, interval: 20 });
      await other.query('COMMIT');
      await locked;
      expect((await c.query(`SELECT id FROM user_api_keys WHERE id = 'late'`)).rowCount).toBe(1);
    } finally {
      await Promise.all([other.end(), c.end()]);
    }
  });
  it('clears a personal column nobody thought of, and refuses one that cannot be empty', async () => {
    await sql(url, `ALTER TABLE users ADD COLUMN phone text`);
    await sql(url, `UPDATE users SET phone = '555', linked_at = now(), max_referrals = 3`);
    await cutDown();
    expect(await sql(url, `SELECT phone, linked_at, max_referrals FROM users WHERE id = 'staff'`)).toEqual([{ phone: null, linked_at: null, max_referrals: null }]);
    await sql(url, `UPDATE users SET phone = '555' WHERE id = 'staff'`);
    expect((await check(url, INPUT, SAFE)).join()).toContain('personal data');
    await sql(url, `ALTER TABLE users ADD COLUMN badge text NOT NULL DEFAULT 'x'`);
    await expect(check(url, INPUT, SAFE)).rejects.toThrow('users.badge');
  });
  it('plan refuses a database with two server rows', async () => {
    await sql(url, `INSERT INTO hadron_server (id, url) VALUES ('srv2', 'https://second.test')`);
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow('one hadron_server row, found 2');
  });
  it('is not stopped by a time limit on the database', async () => {
    await sql(url, `CREATE FUNCTION slow() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.5); RETURN true; END $$;
      ALTER TABLE memory_node_totals ADD CONSTRAINT slow CHECK (memory_id <> 'k-client' OR slow()) NOT VALID; ALTER DATABASE ${NAME} SET statement_timeout = '1s'`);
    await cutDown();
  });
  it('refuses a second mark, a table without a rule, and a server organization that goes', async () => {
    await markCopy(url, SAFE);
    await expect(markCopy(url, SAFE)).rejects.toThrow('marker already');
    await expect(plan(url, { ...INPUT, serverOrganization: 'gone.test' }, SAFE)).rejects.toThrow('serverOrganization');
    await sql(url, 'CREATE TABLE brand_new (id text PRIMARY KEY)');
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow('no rule for [brand_new]');
    await sql(url, 'DROP TABLE brand_new; ALTER TABLE rate_limit_policies ADD COLUMN organization_id text');
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow('name a tenant: rate_limit_policies.organization_id');
    await sql(url, 'ALTER TABLE rate_limit_policies DROP COLUMN organization_id; ALTER TABLE node_edge_marks ADD COLUMN audience_app_id text; ALTER TABLE sessions ADD COLUMN only_memory_id text');
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow('nobody has decided that it does not: node_edge_marks.audience_app_id, sessions.only_memory_id');
  });
  it('rolls everything back, triggers included, when the work fails half way', async () => {
    // The totals are written after every delete.
    await sql(url, `ALTER TABLE memory_node_totals ADD CONSTRAINT stays_as_it_is CHECK (live_nodes < 0) NOT VALID`);
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    await untouched(() => apply(url, INPUT, p.hash, SAFE), 'stays_as_it_is');
    expect(await column(`SELECT count(*)::text AS v FROM pg_trigger WHERE tgenabled <> 'O' AND NOT tgisinternal`)).toEqual(['0']);
  });
  it('the check finds a person the wipe forgot, whatever their account looks like, and a named person who is missing', async () => {
    await cutDown();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    expect(await check(url, INPUT, SAFE, broken)).toEqual([]);
    await sql(url, `INSERT INTO users (id, handle, email, updated_at) VALUES ('eve', 'eve', 'eve@x.test', now())`);
    expect(await check(url, INPUT, SAFE, broken)).toEqual(['people who are not to be kept and still have personal data: 1']);
    await sql(url, `DELETE FROM users WHERE id = 'eve'; UPDATE users SET handle = 'renamed' WHERE id = 'owner'`);
    expect((await check(url, INPUT, SAFE, broken)).join()).toContain('named people who are missing: 1');
  });
  it('the check finds what a wipe must not leave', async () => {
    await cutDown();
    await sql(url, `INSERT INTO user_api_keys (id, user_id, key_hash, key_preview, oauth_scopes) VALUES ('late', 'cara', 'z', 'p', '{}')`);
    await sql(url, `UPDATE agents SET system_memory_id = 'nowhere' WHERE id = 'child'`);
    await sql(url, 'ALTER TABLE nodes DISABLE TRIGGER node_content_change');
    await sql(url, `UPDATE memories SET read_branch = 'main' WHERE id = 'k-client'; UPDATE ai_service_configs SET api_key_preview = 'p'; UPDATE hadron_server SET url = 'https://old.test'`);
    const found = (await check(url, INPUT, SAFE)).join('\n');
    for (const f of ['agent_tasks.assigned_by_agent_id > agents names a missing row: 1, before the wipe 0', 'rows in user_api_keys', 'system memory is missing', 'nodes.node_content_change', 'bound to a repository', 'AI keys', 'another address']) expect(found).toContain(f);
  });
});

describe('keep-organizations: every table', () => {
  /**
   * One row per side in every table, made from the catalog: each reference names the row of its own side. CHECK
   * constraints are dropped and triggers are off while filling, so this proves the rules, the order of the deletes and the foreign keys, not the CHECKs.
   */
  async function fillEveryTable(): Promise<string[]> {
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      const cat = await readCatalog(c);
      for (const r of (await c.query(`SELECT conrelid::regclass AS t, conname FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace`)).rows) await c.query(`ALTER TABLE ${r.t} DROP CONSTRAINT "${r.conname}"`);
      for (const t of cat.tables) await c.query(`ALTER TABLE "${t}" DISABLE TRIGGER USER`);
      await c.query(`TRUNCATE ${cat.tables.map((t) => `"${t}"`).join(', ')}`);
      await c.query('BEGIN');
      // Foreign keys are checked by the wipe itself; here they only dictate an order the circles do not have.
      await c.query('SET LOCAL session_replication_role = replica');
      const columns = (await c.query(
        `SELECT c.relname AS t, a.attname AS col, format_type(a.atttypid, NULL) AS ty, y.typtype AS kind, a.attnotnull AS nn, a.attgenerated <> '' OR a.attidentity <> '' AS made
           FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped JOIN pg_type y ON y.oid = a.atttypid
          WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND c.relname <> '${MARKER}' ORDER BY 1, a.attnum`)).rows;
      const sides = ['keep', 'gone'];
      for (const t of cat.tables) {
        for (const side of sides) {
          if (t === 'hadron_server' && side === 'gone') continue;
          const n = side === 'keep' ? 1 : 2;
          const idOf = (table: string) => (columns.find((x) => x.t === table && x.col === (cat.key.get(table) ?? 'id'))?.ty === 'text' ? `'${table}-${table === 'hadron_server' ? 'keep' : side}'` : `${n}`);
          const cols: string[] = [];
          const values: string[] = [];
          for (const x of columns.filter((y) => y.t === t && !y.made)) {
            const ref = cat.refs.find((r) => r.table === t && r.column === x.col);
            let v: string | null;
            if (cat.key.get(t) === x.col && !ref) v = idOf(t);
            else if (ref && ref.target !== t) v = ref.array ? `ARRAY[${idOf(ref.target)}]` : idOf(ref.target);
            else if (x.col === 'urn' || x.col === 'handle' || x.col === 'name') v = `'${t}-${side}'`;
            else if (t === 'urn_aliases' && x.col === 'entity_id') v = `'memories-${side}'`;
            else if (t === 'usage_activity_cells' && x.col === 'scope_id') v = `'apps-${side}'`;
            else if (!x.nn) v = null;
            else if (x.ty === 'text') v = `'${side}'`;
            else if (x.ty.endsWith('[]')) v = `'{}'`;
            else if (x.kind === 'e') v = t === 'urn_aliases' && x.col === 'entity_type' ? `'MEMORY'` : `(enum_range(NULL::${x.ty}))[1]`;
            else if (/^timestamp|^date/.test(x.ty)) v = 'now()';
            else if (x.ty === 'boolean') v = 'false';
            else if (x.ty === 'jsonb') v = `'{}'`;
            else if (x.ty === 'bytea') v = `'\\x0${n}'`;
            else if (x.ty === 'xid8') v = `'${n}'`;
            else v = `${n}`;
            if (v === null) continue;
            cols.push(`"${x.col}"`);
            values.push(v);
          }
          await c.query(`INSERT INTO "${t}" (${cols}) VALUES (${values})`).catch((e: Error) => { throw new Error(`${t}: ${e.message}`); });
        }
      }
      await c.query('COMMIT');
      for (const t of cat.tables) await c.query(`ALTER TABLE "${t}" ENABLE TRIGGER USER`);
      return cat.tables;
    } finally {
      await c.end();
    }
  }

  it('keeps exactly the row of the kept side, or none, and leaves no broken link', async () => {
    const tables = await fillEveryTable();
    const input: KeepInput = {
      keepOrganizations: ['organizations-keep'], fullPeopleOf: ['organizations-keep'], people: [], admins: ['users-keep'], removeApps: [], uninstallApps: [],
      keepCredentialsOfApps: ['apps-keep'], serverOrganization: 'organizations-keep', serverUrl: 'https://new.test',
    };
    const p = await plan(url, input, SAFE);
    // Taken from the rules, so this proves the engine. Whether a rule is right is for the rehearsal above.
    const expected = Object.fromEntries(tables.map((t) => [t, RULES[t] === 'none' ? 0 : t === 'hadron_server' ? 1 : RULES[t] === 'all' ? 2 : 1]));
    // The shared tables keep both rows, and one of them names the other side's person: an empty account.
    expected.users = 2;
    expect(Object.fromEntries(Object.entries(p.tables).map(([t, n]) => [t, n.keep]))).toEqual(expected);
    await markCopy(url, SAFE);
    await apply(url, input, p.hash, SAFE);
    expect(await check(url, input, SAFE)).toEqual([]);
    expect(await column('SELECT handle AS v FROM users ORDER BY 1')).toEqual(['removed-users-gone', 'users-keep']);
    for (const t of ['organizations', 'apps', 'agents', 'memories', 'nodes', 'workers', 'agent_tasks']) expect(await column(`SELECT id AS v FROM ${t}`), t).toEqual([`${t}-keep`]);
  });
});
