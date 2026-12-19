/**
 * Keep a list of organizations in a COPIED database and delete the rest (epic #7095). Everything here runs inside one
 * transaction the caller owns: `plan` is the same work up to the first write, rolled back.
 */
import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { LOOKS_LIKE_A_REFERENCE, looseTarget, SAFE_TO_CLEAR } from './references.js';
import { RULES, SEEDED } from './rules.js';

export interface KeepInput {
  /** URNs of the organizations that stay in full. */
  keepOrganizations: string[];
  /** The kept organizations whose members keep their own data. Members of the others become stubs. */
  fullPeopleOf: string[];
  /** Handles of further people who keep their own data. */
  people: string[];
  /** Handles that keep the platform ADMIN role. Everyone else is reset to READER. */
  admins: string[];
  /** URNs of Apps of a kept organization that are deleted with everything below them. */
  removeApps: string[];
  /** URNs of Apps that stay as rows and are switched off. */
  uninstallApps: string[];
  /** URNs of Apps whose App keys and host registration stay. */
  keepCredentialsOfApps: string[];
  /** URN of the kept organization that runs the new server. */
  serverOrganization: string;
  /** The address of the new server. */
  serverUrl: string;
}

export class KeepRefusal extends Error {}

interface Ref { table: string; column: string; notNull: boolean; array: boolean; target: string; fk: 'c' | 'r' | 'a' | 'n' | 'd' | null }
export interface Catalog { tables: string[]; refs: Ref[]; key: Map<string, string>; primary: Map<string, string[]>; blocks: { table: string; target: string }[] }
export interface Plan {
  hash: string;
  /** `inputDigest` of the input it was made from. */
  input: string;
  tables: Record<string, { before: number; keep: number }>;
  people: { full: number; stubs: number };
  /** Nullable references from a kept row to a row that goes: cleared, with their count. */
  lostLinks: Record<string, number>;
  /** Columns without a foreign key on kept rows that named a missing row BEFORE the wipe. It must not add to them. */
  alreadyBroken: Record<string, number>;
  /** Names only: what is kept and also opens the server the copy came from. */
  alsoOpensTheSource: string[];
  /** Memories of a kept owner that go because the Agent they are held for, or customise, goes: without it more people could read them. */
  droppedHoldings: string[];
}

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
const set = (name: string) => `SELECT id FROM pg_temp.${q(`keep_${name}`)}`;

export const inputDigest = (input: KeepInput) => createHash('sha256').update(JSON.stringify(Object.entries(input).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v]).sort(([a], [b]) => (a < b ? -1 : 1)))).digest('hex');

/**
 * A row of `apps`, `agents` or `memories` whose owner stays. A CHECK on each of the three allows exactly one owner
 * (chk_app_owner_xor and its two siblings); the organization decides here even without it.
 */
const OWNER_STAYS = `COALESCE(organization_id IN (${set('organizations')}) OR (organization_id IS NULL AND owner_user_id IN (${set('full_users')})), false)`;

/** References cleared on rows that go, so that a circle of RESTRICT or NO ACTION keys can be deleted at all. */
const CIRCLES = ['agents.extends_agent_id', 'grants.signature_id'];

export async function readCatalog(c: Client): Promise<Catalog> {
  const tables = (await c.query(
    `SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname NOT IN ('_prisma_migrations', '_keep_organizations_copy') ORDER BY 1`,
  )).rows.map((r) => r.relname as string);
  const ruled = new Set([...Object.keys(RULES), ...SEEDED]);
  const unruled = tables.filter((t) => !ruled.has(t));
  const gone = [...ruled].filter((t) => !tables.includes(t));
  if (unruled.length || gone.length) throw new KeepRefusal(`rules do not match the schema: no rule for [${unruled}], no table for [${gone}]`);

  const primary = new Map<string, string[]>();
  for (const r of (await c.query(
    `SELECT c.conrelid::regclass::text AS t, array_agg(a.attname::text ORDER BY a.attnum) AS cols
       FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'p' AND c.connamespace = 'public'::regnamespace GROUP BY 1`,
  )).rows) primary.set(r.t, r.cols);
  const keyless = tables.filter((t) => !primary.has(t));
  if (keyless.length) throw new KeepRefusal(`no primary key on: ${keyless.join(', ')}`);
  const key = new Map([...primary].filter(([, cols]) => cols.length === 1).map(([t, cols]) => [t, cols[0]]));

  // A column's own target is the table whose whole primary key it is compared with. In a key over several columns, such
  // as (run_id, app_id, agent_id) > app_runs, only run_id names the run; the others name their own tables.
  const columns = (await c.query(
    `SELECT c.relname AS t, a.attname AS col, a.attnotnull AS nn, a.atttypid = 'text[]'::regtype AS arr, a.atttypid IN ('text'::regtype, 'text[]'::regtype) AS txt, f.target, f.del,
            EXISTS (SELECT 1 FROM pg_constraint k WHERE k.contype = 'f' AND k.conrelid = c.oid AND a.attnum = ANY (k.conkey)) AS in_key
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       LEFT JOIN LATERAL (
         SELECT k.confrelid::regclass::text AS target, k.confdeltype AS del
           FROM pg_constraint k CROSS JOIN LATERAL unnest(k.conkey, k.confkey) AS u(here, there)
           JOIN pg_constraint p ON p.contype = 'p' AND p.conrelid = k.confrelid AND p.conkey = ARRAY[u.there]
          WHERE k.contype = 'f' AND k.conrelid = c.oid AND u.here = a.attnum ORDER BY cardinality(k.conkey), k.oid LIMIT 1) f ON true
      WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace ORDER BY 1, a.attnum`,
  )).rows;
  const refs: Ref[] = [];
  const undecided: string[] = [];
  for (const r of columns) {
    if (!tables.includes(r.t)) continue;
    if (r.target) {
      refs.push({ table: r.t, column: r.col, notNull: r.nn, array: false, target: r.target, fk: r.del });
      continue;
    }
    // A column of a foreign key to something else than a primary key is judged by its name, like one without a key.
    if (!(LOOKS_LIKE_A_REFERENCE.test(r.col) || r.in_key) || RULES[r.t] === 'none') continue;
    const target = looseTarget(r.t, r.col);
    if (target === undefined) undecided.push(`${r.t}.${r.col}`);
    if (target && !r.txt) undecided.push(`${r.t}.${r.col} (neither text nor text[])`);
    else if (target) refs.push({ table: r.t, column: r.col, notNull: r.nn, array: r.arr, target, fk: null });
  }
  const strange = refs.filter((r) => !tables.includes(r.target) || !key.has(r.target)).map((r) => `${r.table}.${r.column} > ${r.target}`);
  if (strange.length) throw new KeepRefusal(`these columns point at a table that does not exist or has no key of one column: ${strange.join(', ')}`);
  // Cleared, such a column would turn one tenant's row into everybody's. The server's own organization is set by `apply`.
  const widening = refs.filter((r) => RULES[r.table] === 'all' && ['organizations', 'apps', 'agents', 'memories'].includes(r.target) && r.table !== 'hadron_server').map((r) => `${r.table}.${r.column}`);
  if (widening.length) throw new KeepRefusal(`every row of these tables is kept, but they name a tenant: ${widening.join(', ')}`);
  const open = losable({ tables, refs, key, primary, blocks: [] }).filter((r) => SCOPES.includes(r.target) && RULES[r.table] !== 'all' && !judgedByRule(r) && !SAFE_TO_CLEAR(`${r.table}.${r.column}`));
  if (open.length) throw new KeepRefusal(`clearing these columns could show a row to more people, and nobody has decided that it does not: ${open.map((r) => `${r.table}.${r.column}`).join(', ')}`);
  if (undecided.length) throw new KeepRefusal(`nobody has decided what these columns point at: ${undecided.join(', ')}`);
  // Every foreign key that is not SET NULL, over one column or several: its rows have to go before its target's.
  const blocks = (await c.query(
    `SELECT k.conrelid::regclass::text AS table, k.confrelid::regclass::text AS target FROM pg_constraint k
      WHERE k.contype = 'f' AND k.confdeltype <> 'n' AND k.connamespace = 'public'::regnamespace
        AND NOT (cardinality(k.conkey) = 1 AND k.conrelid::regclass || '.' || (SELECT attname FROM pg_attribute WHERE attrelid = k.conrelid AND attnum = k.conkey[1]) = ANY ($1::text[]))`,
    [CIRCLES],
  )).rows as Catalog['blocks'];
  return { tables, refs, key, primary, blocks };
}

/** Dependencies first. Throws on a circle, naming it. */
function inOrder(names: string[], needs: (n: string) => string[]): string[] {
  const out: string[] = [];
  const state = new Map<string, 'open' | 'done'>();
  const visit = (n: string, path: string[]) => {
    if (state.get(n) === 'done') return;
    if (state.get(n) === 'open') throw new KeepRefusal(`circle: ${[...path, n].join(' > ')}`);
    state.set(n, 'open');
    for (const d of needs(n)) if (d !== n && names.includes(d)) visit(d, [...path, n]);
    state.set(n, 'done');
    out.push(n);
  };
  for (const n of names) visit(n, []);
  return out;
}

const parts = (rule: string) =>
  rule.slice(5).split(',').map((p) => {
    const m = /^\s*(\w+)(\?)?>(\w+)\s*$/.exec(p);
    if (!m) throw new KeepRefusal(`cannot read the rule part "${p}"`);
    return { column: m[1], optional: !!m[2], of: m[3] };
  });

/** The keep sets a table's rule and its required loose columns read. */
function reads(cat: Catalog, table: string): string[] {
  const rule = RULES[table];
  if (!rule || rule === 'all' || rule === 'none') return [];
  const named = rule.startsWith('need ') ? parts(rule).map((p) => p.of) : [...rule.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  return [...named, ...required(cat, table).map((r) => r.target)];
}

/** Kept because a kept row names them, so never themselves the reason to lose that row. */
const FOLLOWS = ['users', 'passkey_credentials'];

/**
 * Nullable columns that must not be cleared, so the row goes with its target. A CHECK forbids it for the reporters. A
 * revision names the memory its text was written in: without it the text is read as the node's current memory's
 * (nodeRevisionRead.ts), so a node moved out of a memory that goes would show that memory's old text. An App key reads
 * its own usage events that name no memory (resolvers.query.session.ts), and an event carries the node's address.
 */
const GOES_WITH = [...['reporter_run_id', 'reporter_worker_id', 'reporter_app_key_id'].map((col) => `node_content_validation_reports.${col}`), 'node_revisions.memory_id', 'usage_events.memory_id'];

/** What a row can belong to: with such a column cleared, more people might see it. */
const SCOPES = ['organizations', 'apps', 'agents', 'memories', 'scopes', 'channels'];

/** The table's rule, or GOES_WITH, already decides what happens to the row when this column's target goes. */
function judgedByRule(r: Ref): boolean {
  const rule = RULES[r.table] ?? '';
  if (r.fk === 'c' && RULES[r.table]) return true;
  return GOES_WITH.includes(`${r.table}.${r.column}`) || (rule.startsWith('need ') ? parts(rule).some((p) => p.column === r.column) : new RegExp(`\\bt\\.${r.column}\\b`).test(rule));
}

/** Columns that take their row along and that the rule does not judge itself: required, ON DELETE CASCADE, or listed above. */
function required(cat: Catalog, table: string): Ref[] {
  const rule = RULES[table] ?? '';
  const judged = rule.startsWith('need ') ? parts(rule).map((p) => p.column) : [];
  return cat.refs.filter((r) => r.table === table && (r.notNull || r.fk === 'c' || GOES_WITH.includes(`${r.table}.${r.column}`)) && !r.array && !FOLLOWS.includes(r.target) && r.target !== table && !judged.includes(r.column));
}

/** The WHERE over alias `t` that says a row stays. */
export function keepWhere(cat: Catalog, table: string): string {
  if ((SEEDED as readonly string[]).includes(table)) return `t.id IN (${set(table)})`;
  const rule = RULES[table];
  if (rule === 'all') return 'true';
  if (rule === 'none') return 'false';
  const own = rule.startsWith('sql ')
    ? [`(${rule.slice(4).replace(/\{(\w+)\}/g, (_, s: string) => set(s))})`]
    : parts(rule).map((p) => `(${p.optional ? `t.${q(p.column)} IS NULL OR ` : ''}t.${q(p.column)} IN (${set(p.of)}))`);
  // A required pointer to a row that goes takes this row with it. One that already pointed nowhere is left alone.
  const also = required(cat, table).map((r) => `NOT ${goes(cat, r)}`);
  return [...own, ...also].map((s) => `COALESCE(${s}, false)`).join(' AND ');
}

/** The row `t` points at exists and is on its way out. */
function goes(cat: Catalog, r: Ref): string {
  if (RULES[r.target] === 'all') return 'false';
  const k = q(cat.key.get(r.target) ?? 'id');
  return `(EXISTS (SELECT 1 FROM ${q(r.target)} x WHERE x.${k} = t.${q(r.column)}) AND t.${q(r.column)}::text NOT IN (${set(r.target)}))`;
}

async function fill(c: Client, name: string, select: string): Promise<void> {
  const t = `pg_temp.${q(`keep_${name}`)}`;
  await c.query(`CREATE TEMP TABLE IF NOT EXISTS ${q(`keep_${name}`)} (id text PRIMARY KEY)`);
  await c.query(`INSERT INTO ${t} SELECT DISTINCT s.id::text FROM (${select}) AS s(id) WHERE s.id IS NOT NULL ON CONFLICT DO NOTHING`);
  await c.query(`ANALYZE ${t}`);
}

/** Sets `makePlan` reads, whether or not a rule does. */
const PLAN_READS = ['app_keys', 'host_registrations'];

/** Every name the operator gave must be exactly one row. A typing error must never read as "keep nothing". */
async function named(c: Client, what: 'organizations' | 'apps' | 'users', names: string[]): Promise<string[]> {
  const column = what === 'users' ? 'handle' : 'urn';
  const { rows } = await c.query(`SELECT id, ${column} AS name FROM ${what} WHERE ${column} = ANY ($1::text[]) AND deleted_at IS NULL`, [names]);
  const missing = names.filter((n) => rows.filter((r) => r.name === n).length !== 1);
  if (missing.length) throw new KeepRefusal(`not exactly one live row in ${what} for: ${missing.join(', ')}`);
  return rows.map((r) => r.id as string);
}
const ids = (list: string[]) => `SELECT unnest(ARRAY[${list.map(lit).join(',')}]::text[])`;

/** Fill every keep set. Writes temporary tables only. */
export async function buildKeepSets(c: Client, cat: Catalog, input: KeepInput): Promise<void> {
  if (!input.keepOrganizations.length) throw new KeepRefusal('no organization to keep was named');
  const orgs = await named(c, 'organizations', input.keepOrganizations);
  const fullOrgs = await named(c, 'organizations', input.fullPeopleOf);
  if (fullOrgs.some((o) => !orgs.includes(o))) throw new KeepRefusal('fullPeopleOf names an organization that is not kept');
  if (!input.admins.length) throw new KeepRefusal('no administrator was named: nobody could manage the new server');
  if (!input.keepOrganizations.includes(input.serverOrganization)) throw new KeepRefusal('serverOrganization is not one of the organizations to keep');
  const servers = (await c.query('SELECT id FROM hadron_server')).rowCount;
  if (servers !== 1) throw new KeepRefusal(`expected one hadron_server row, found ${servers}`);
  const people = await named(c, 'users', [...new Set([...input.people, ...input.admins])]);
  const removed = await named(c, 'apps', input.removeApps);
  const uninstalled = await named(c, 'apps', input.uninstallApps);
  const credentialApps = await named(c, 'apps', input.keepCredentialsOfApps);

  await fill(c, 'organizations', ids(orgs));
  // Who only a removed App ties to a kept organization goes with that App.
  const isRemoved = (column: string) => `COALESCE(${column} = ANY (ARRAY[${removed.map(lit).join(',')}]::text[]), false)`;
  const theirApps = `SELECT id FROM apps WHERE organization_id IN (${ids(fullOrgs)}) AND NOT ${isRemoved('id')}`;
  // A deleted account is never kept in full. Deleting one empties it (deleteUser.ts); this holds for any other deleted row too.
  await fill(c, 'full_users', `SELECT id FROM users WHERE deleted_at IS NULL AND id IN (${ids(people)}
    UNION SELECT user_id FROM org_members WHERE deleted_at IS NULL AND organization_id IN (${ids(fullOrgs)})
    UNION SELECT user_id FROM app_members WHERE app_id IN (${theirApps})
    UNION SELECT id FROM users WHERE external_app_id IN (${theirApps}))`);
  // A member of a memory that stays keeps their data, and with it their own Apps and Agents, on which more memories may
  // stand. So round and round until nobody is added; the sets only grow.
  const fullPeople = async () => Number((await c.query(`SELECT count(*) AS n FROM pg_temp.keep_full_users`)).rows[0].n);
  for (let before = -1, now = await fullPeople(); now !== before; before = now, now = await fullPeople()) {
    await fill(c, 'apps', `SELECT id FROM apps WHERE ${OWNER_STAYS} AND NOT ${isRemoved('id')}`);
    // The Agents owned here, and everything a kept Agent, install or worker stands on.
    await fill(c, 'agents', `WITH RECURSIVE need(id) AS (
        SELECT id FROM agents WHERE ${OWNER_STAYS}
        UNION SELECT agent_id FROM app_agents WHERE app_id IN (${set('apps')})
        UNION SELECT agent_id FROM workers WHERE app_id IN (${set('apps')})
        UNION SELECT b.id FROM need n CROSS JOIN LATERAL (
          SELECT extends_agent_id FROM agents WHERE id = n.id AND extends_agent_id IS NOT NULL
          UNION ALL SELECT imported_agent_id FROM agent_imports WHERE parent_agent_id = n.id) b(id)
      ) SELECT id FROM need`);
    await fill(c, 'memories', `SELECT id FROM memories WHERE ${OWNER_STAYS}
        AND (app_id IS NULL OR app_id IN (${set('apps')})) AND (user_id IS NULL OR user_id IN (${set('full_users')}))
        -- user_memory_of_agent_id hides a person's or session's holding from the App's team. Without its Agent it would be shared.
        AND (user_memory_of_agent_id IS NULL OR class IN ('personal', 'private') OR user_memory_of_agent_id IN (${set('agents')}))
        -- An install memory without its Agent is readable by every participant of the App (installMemory.ts, textAllowed).
        AND (install_of_agent_id IS NULL OR install_of_agent_id IN (${set('agents')}))
      UNION SELECT system_memory_id FROM agents WHERE id IN (${set('agents')})`);
    await fill(c, 'full_users', `SELECT m.user_id FROM memory_members m JOIN memories g ON g.id = m.memory_id JOIN users u ON u.id = m.user_id
      WHERE u.deleted_at IS NULL AND g.organization_id IN (${ids(fullOrgs)}) AND g.id IN (${set('memories')})`);
  }
  if ((await c.query(`${ids(removed)} EXCEPT SELECT id FROM apps WHERE ${OWNER_STAYS}`)).rowCount) throw new KeepRefusal('removeApps names an App that goes anyway: its owner is not kept');
  for (const [field, apps] of Object.entries({ keepCredentialsOfApps: credentialApps, uninstallApps: uninstalled })) {
    if ((await c.query(`${ids(apps)} EXCEPT ${set('apps')}`)).rowCount) throw new KeepRefusal(`${field} names an App that is not kept`);
  }
  await fill(c, 'credential_apps', ids(credentialApps));

  const foreign = (await c.query(
    `SELECT 'agent ' || urn AS name FROM agents WHERE id IN (${set('agents')}) AND NOT ${OWNER_STAYS}
     UNION ALL SELECT 'memory ' || urn FROM memories WHERE id IN (${set('memories')}) AND NOT ${OWNER_STAYS} ORDER BY 1`,
  )).rows.map((r) => r.name);
  if (foreign.length) throw new KeepRefusal(`kept Agents stand on rows of an owner who is not kept. Keep the organization, or name the person under people: ${foreign.join(', ')}`);

  const targets = new Set(cat.refs.map((r) => r.target));
  const derived = cat.tables.filter((t) => !(SEEDED as readonly string[]).includes(t));
  for (const t of inOrder(derived, (n) => reads(cat, n))) {
    const read = derived.some((d) => reads(cat, d).includes(t));
    if ((!targets.has(t) && !read && !PLAN_READS.includes(t)) || !cat.key.has(t)) continue;
    await fill(c, t, `SELECT t.${q(cat.key.get(t)!)} FROM ${q(t)} t WHERE ${keepWhere(cat, t)}`);
  }

  await fill(c, 'users', set('full_users'));
  for (const r of cat.refs.filter((x) => x.target === 'users' && x.table !== 'users' && RULES[x.table] !== 'none')) {
    await fill(c, 'users', `SELECT u.id FROM ${q(r.table)} t JOIN users u ON u.id = ${r.array ? `ANY (t.${q(r.column)})` : `t.${q(r.column)}`} WHERE ${keepWhere(cat, r.table)}`);
  }
}

const linkName = (r: Ref) => `${r.table}.${r.column} > ${r.target}`;

/** Nullable references from kept rows to rows that go. */
export function losable(cat: Catalog): Ref[] {
  return cat.refs.filter((r) => RULES[r.table] !== 'none' && RULES[r.target] !== 'all' && (!r.notNull || r.array) && cat.key.has(r.target));
}
export function lostWhere(cat: Catalog, r: Ref): string {
  return `${keepWhere(cat, r.table)} AND ${isLost(cat, r)}`;
}
function isLost(cat: Catalog, r: Ref): string {
  if (!r.array) return goes(cat, r);
  return `EXISTS (SELECT 1 FROM unnest(t.${q(r.column)}) e(id) JOIN ${q(r.target)} x ON x.${q(cat.key.get(r.target)!)} = e.id WHERE e.id NOT IN (${set(r.target)}))`;
}

/** What a lost link becomes. */
const cleared = (r: Ref) => r.array
  ? `ARRAY(SELECT e.id FROM unnest(t.${q(r.column)}) WITH ORDINALITY e(id, n) WHERE e.id IN (${set(r.target)}) ORDER BY e.n)`
  : 'NULL';

/** A personal memory that loses its Agent leaves the App as well and is then its owner's free-standing memory (chk_memory_personal_agent_id). */
const DETACHES = { link: 'memories.user_memory_of_agent_id', column: 'app_id', when: "t.class IN ('personal', 'private')" };

/** Column -> value after the clean-up, for the links one table loses. */
function afterClearing(cat: Catalog, lost: Ref[]): Map<string, string> {
  const value = new Map(lost.map((r) => [r.column, `CASE WHEN ${isLost(cat, r)} THEN ${cleared(r)} ELSE t.${q(r.column)} END`]));
  const agent = lost.find((r) => `${r.table}.${r.column}` === DETACHES.link);
  if (agent) value.set(DETACHES.column, `CASE WHEN ${DETACHES.when} AND ${isLost(cat, agent)} THEN NULL ELSE t.${q(DETACHES.column)} END`);
  return value;
}

/** CHECK constraints a kept row would break once its lost links are cleared, so that `plan` says it and not `apply`. */
async function brokenShapes(c: Client, cat: Catalog, lost: Ref[]): Promise<string[]> {
  const out: string[] = [];
  for (const table of new Set(lost.map((r) => r.table))) {
    const value = afterClearing(cat, lost.filter((r) => r.table === table));
    const columns = (await c.query(`SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`, [q(table)])).rows.map((r) => r.attname as string);
    const after = `SELECT ${columns.map((n) => `${value.get(n) ?? `t.${q(n)}`} AS ${q(n)}`).join(', ')} FROM ${q(table)} t WHERE ${keepWhere(cat, table)}`;
    const checks = (await c.query(
      `SELECT conname, pg_get_expr(conbin, conrelid) AS expr FROM pg_constraint k WHERE contype = 'c' AND conrelid = $1::regclass
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey) AND a.attname = ANY ($2::text[])) ORDER BY 1`, [q(table), [...value.keys()]])).rows;
    for (const k of checks) {
      const n = Number((await c.query(`SELECT count(*) AS n FROM (${after}) AS ${q(table)} WHERE (${k.expr}) IS FALSE`)).rows[0].n);
      if (n) out.push(`${table}: ${n} row(s) would break ${k.conname}`);
    }
  }
  return out;
}

/** Per column without a foreign key: how many rows name a row that does not exist. */
export async function broken(c: Client, cat: Catalog, only: (table: string) => string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const r of cat.refs.filter((x) => !x.fk && RULES[x.table] !== 'none' && RULES[x.target] !== 'none' && cat.key.has(x.target))) {
    const from = r.array ? `${q(r.table)} t CROSS JOIN LATERAL unnest(t.${q(r.column)}) e(id)` : q(r.table) + ' t';
    const value = r.array ? 'e.id' : `t.${q(r.column)}`;
    const n = Number((await c.query(`SELECT count(*) AS n FROM ${from} WHERE ${value} IS NOT NULL AND ${only(r.table)} AND NOT EXISTS (SELECT 1 FROM ${q(r.target)} x WHERE x.${q(cat.key.get(r.target)!)}::text = ${value})`)).rows[0].n);
    if (n) out[`${r.table}.${r.column} > ${r.target}`] = n;
  }
  return out;
}

export async function makePlan(c: Client, cat: Catalog, input: KeepInput): Promise<Plan> {
  const n = async (sql: string) => Number((await c.query(sql)).rows[0].n);
  const tables: Plan['tables'] = {};
  for (const t of cat.tables) {
    const r = (await c.query(`SELECT count(*) AS before, count(*) FILTER (WHERE ${keepWhere(cat, t)}) AS keep FROM ${q(t)} t`)).rows[0];
    tables[t] = { before: Number(r.before), keep: Number(r.keep) };
  }
  const lostLinks: Plan['lostLinks'] = {};
  const lost: Ref[] = [];
  for (const r of losable(cat)) {
    const count = await n(`SELECT count(*) AS n FROM ${q(r.table)} t WHERE ${lostWhere(cat, r)}`);
    if (!count) continue;
    lostLinks[linkName(r)] = count;
    lost.push(r);
  }
  const shapes = await brokenShapes(c, cat, lost);
  if (shapes.length) throw new KeepRefusal(`clearing the links to rows that go is not possible everywhere:\n${shapes.join('\n')}`);
  const full = await n(`SELECT count(*) AS n FROM pg_temp.keep_full_users`);
  const alsoOpensTheSource = (await c.query(
    `SELECT 'App key "' || COALESCE(k.label, k.key_preview) || '" of ' || a.urn AS name FROM app_keys k JOIN apps a ON a.id = k.app_id WHERE k.id IN (${set('app_keys')}) AND k.revoked_at IS NULL
     UNION ALL SELECT 'host "' || h.label || '" of ' || a.urn FROM host_registrations h JOIN apps a ON a.id = h.app_id WHERE h.id IN (${set('host_registrations')}) ORDER BY 1`,
  )).rows.map((r) => r.name as string);
  const droppedHoldings = (await c.query(
    `SELECT urn AS name FROM memories WHERE ${OWNER_STAYS} AND (app_id IS NULL OR app_id IN (${set('apps')}))
        AND class NOT IN ('personal', 'private') AND COALESCE(user_memory_of_agent_id, install_of_agent_id) IS NOT NULL AND id NOT IN (${set('memories')}) ORDER BY 1`,
  )).rows.map((r) => r.name as string);
  const alreadyBroken = await broken(c, cat, (t) => keepWhere(cat, t));
  const body = { tables, people: { full, stubs: tables.users.keep - full }, lostLinks, alreadyBroken, alsoOpensTheSource, droppedHoldings };
  const digest = createHash('sha256').update(JSON.stringify({ input: inputDigest(input), rules: RULES, body }));
  for (const s of [...SEEDED, 'full_users']) digest.update((await c.query(`SELECT COALESCE(md5(string_agg(id, ',' ORDER BY id)), '') AS h FROM pg_temp.${q(`keep_${s}`)}`)).rows[0].h);
  return { hash: digest.digest('hex'), input: inputDigest(input), ...body };
}

/** Delete what goes and clear the links to it. Triggers are off; foreign keys stay on. */
export async function removeTheRest(c: Client, cat: Catalog, p: Plan): Promise<void> {
  // One UPDATE per table: a kept row of a large table is rewritten once, however many links it loses.
  const lost = losable(cat).filter((r) => p.lostLinks[linkName(r)]);
  for (const table of new Set(lost.map((r) => r.table))) {
    const here = lost.filter((r) => r.table === table);
    const values = [...afterClearing(cat, here)].map(([column, value]) => `${q(column)} = ${value}`).join(', ');
    await c.query(`UPDATE ${q(table)} t SET ${values} WHERE ${keepWhere(cat, table)} AND (${here.map((r) => isLost(cat, r)).join(' OR ')})`);
  }
  for (const key of CIRCLES) {
    const [table, column] = key.split('.');
    await c.query(`UPDATE ${q(table)} t SET ${q(column)} = NULL WHERE ${q(column)} IS NOT NULL AND NOT (${keepWhere(cat, table)})`);
  }
  const childrenFirst = inOrder(cat.tables, (t) => cat.blocks.filter((b) => b.table === t).map((b) => b.target)).reverse();
  // Judge every table before the first delete: a rule may read rows that are gone by its turn. Rows are remembered by
  // primary key, never by ctid: a SET NULL from an earlier delete rewrites a row and moves it.
  const doomed: string[] = [];
  for (const t of childrenFirst) {
    if (RULES[t] === 'all') continue;
    await c.query(`CREATE TEMP TABLE ${q(`gone_${t}`)} AS SELECT ${cat.primary.get(t)!.map((k) => `t.${q(k)}`).join(', ')} FROM ${q(t)} t WHERE NOT (${keepWhere(cat, t)})`);
    doomed.push(t);
  }
  for (const t of doomed) await c.query(`DELETE FROM ${q(t)} t USING pg_temp.${q(`gone_${t}`)} g WHERE ${cat.primary.get(t)!.map((k) => `t.${q(k)} = g.${q(k)}`).join(' AND ')}`);
}
