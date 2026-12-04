/**
 * #6153 P0: the transaction inventory. A fixture tree pins what counts as a write made with the transaction client and
 * how a transaction is followed (handed on, wrapped, through an option object, a closure, a late import); the real tree
 * pins that every counted write has a witness that can be found in the source.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FOLDERS, withoutCommentLines } from './report-boundaries.mjs';
import { buildTransactionInventory, renderMarkdown } from './report-transactions.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const SCRIPT = join(HERE, 'report-transactions.mjs');

const SCHEMA = ['User users', 'Node nodes', 'App apps', 'AgentTask agent_tasks', 'UsageEvent usage_events', 'Orphan orphans']
  .map((m) => `model ${m.split(' ')[0]} {\n  id String @id\n  @@map("${m.split(' ')[1]}")\n}\n`)
  .join('\n');
// `Orphan` has no owner row on purpose
const OWNERS = 'model\ttable\towner\tbasis\tnote\nUser\tusers\tauth\tlisted\t\nNode\tnodes\tcore\tlisted\t\nApp\tapps\tplatform\tlisted\t\nAgentTask\tagent_tasks\tproj\topen\ta choice\nUsageEvent\tusage_events\tanalytics\tlisted\t\n';
const BASE = { 'prisma/schema.prisma': SCHEMA, 'scripts/modules/table-owners.tsv': OWNERS, 'src/shared/db.ts': 'export const db: any = {};\n' };

type Root = { file: string; line: number; folder: string; in: string; kind: string; via: string; writes: string[]; reads: string[]; unresolved: string[]; why: Record<string, string>; writeOwners: string[]; readOwners: string[] };
type Inventory = { summary: Record<string, any>; unresolvedRoots: { file: string; line: number; why: string }[]; roots: Root[] };

function inventory(files: Record<string, string>, run: (inv: Inventory, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'tx-inventory-'));
  try {
    for (const [path, text] of Object.entries({ ...BASE, ...files })) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    run(buildTransactionInventory(root) as Inventory, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const src = (...lines: string[]) => lines.join('\n') + '\n';
const rootsIn = (inv: Inventory, file: string) => inv.roots.filter((r) => r.file === file);
const only = (inv: Inventory, file: string): Root => {
  const found = rootsIn(inv, file);
  expect(found.map((r) => `${r.file}:${r.line}`), `roots in ${file}`).toHaveLength(1);
  return found[0]!;
};

describe('#6153 transaction inventory', () => {
  it('counts a write made with the transaction client, and not one made with the pooled client inside the callback', () => {
    inventory({
      'src/modules/core/lib/direct.ts': src(
        "import { db } from '../../../shared/db.js';",
        'export async function direct() {',
        '  await db.$transaction(async (tx) => {',
        '    await tx.node.create({ data: {} });',
        '    await tx.app.update({ where: {}, data: {} });',
        '    await tx.user.findFirst();',
        '    await db.usageEvent.create({ data: {} });',
        '    await db.agentTask.findMany();',
        '  });',
        '}',
      ),
    }, (inv) => {
      const r = only(inv, 'src/modules/core/lib/direct.ts');
      expect(r).toMatchObject({ line: 3, folder: 'core', in: 'direct', kind: 'callback', via: '', writes: ['App', 'Node'], reads: ['User'], writeOwners: ['core', 'platform'], readOwners: ['auth'], unresolved: [] });
      expect(r.why).toEqual({ App: 'core/lib/direct.ts:5', Node: 'core/lib/direct.ts:4' });
      expect(inv.summary).toMatchObject({ transactionSites: 1, roots: 1, rootsThatWrite: 1, rootsWritingSeveralOwners: 1, crossByOwnerSet: { 'core+platform': 1 }, crossByFolder: { core: 1 } });
    });
  });

  it('reads a batch transaction from the operations in its array', () => {
    inventory({
      'src/modules/proj/lib/batch.ts': src(
        "import { db } from '../../../shared/db.js';",
        'export const batch = () => db.$transaction([',
        '  db.node.update({ where: {}, data: {} }),',
        '  db.agentTask.deleteMany({}),',
        '  db.user.count(),',
        '  db.$executeRaw`UPDATE apps SET n = 1`,',
        ']);',
      ),
    }, (inv) => {
      expect(only(inv, 'src/modules/proj/lib/batch.ts')).toMatchObject({ kind: 'batch', in: 'batch', writes: ['AgentTask', 'App', 'Node'], reads: ['User'], writeOwners: ['core', 'platform', 'proj'] });
      expect(inv.summary.crossByOwnerPair).toEqual({ 'core+platform': 1, 'core+proj': 1, 'platform+proj': 1 });
    });
  });

  it('follows the client into the functions it is handed to, across files, and keeps the first chain as the witness', () => {
    inventory({
      'src/modules/platform/lib/handed.ts': src(
        "import { db } from '../../../shared/db.js';",
        "import { writeNode } from '../../core/lib/nodeWrite.js';",
        "import * as tasks from '../../proj/lib/tasks.js';",
        "import { audit } from '../../analytics/lib/audit.js';",
        'export async function handed() {',
        '  await db.$transaction(async (tx) => {',
        '    await writeNode(tx, 1);',
        '    await tasks.addTask({ db: tx });',
        '    await audit(db);',
        '  });',
        '}',
      ),
      'src/modules/core/lib/nodeWrite.ts': src(
        'export async function writeNode(tx: any, n: number) {',
        '  await tx.node.create({ data: { n } });',
        '  await bump(tx);',
        '}',
        'async function bump(client: any) {',
        '  await client.$executeRaw`UPDATE apps SET n = n + 1`;',
        '}',
      ),
      // re-exported: the name resolves through the barrel
      'src/modules/proj/lib/tasks.ts': "export { addTask } from './tasksImpl.js';\n",
      'src/modules/proj/lib/tasksImpl.ts': src('export async function addTask(ctx: any) {', '  await ctx.db.agentTask.create({ data: {} });', '}'),
      // handed the POOLED client: its write is not part of the transaction
      'src/modules/analytics/lib/audit.ts': src('export async function audit(db: any) {', '  await db.usageEvent.create({ data: {} });', '}'),
    }, (inv) => {
      const r = only(inv, 'src/modules/platform/lib/handed.ts');
      expect(r.writes).toEqual(['AgentTask', 'App', 'Node']);
      expect(r.why).toEqual({
        Node: 'writeNode > core/lib/nodeWrite.ts:2',
        App: 'writeNode > bump > core/lib/nodeWrite.ts:6',
        AgentTask: 'addTask > proj/lib/tasksImpl.ts:2',
      });
      expect(r.unresolved).toEqual([]);
      expect(inv.summary.crossByNumberOfOwners).toEqual({ '3': 1 });
    });
  });

  it('knows where the client sits in a context and in an option object, and that the pooled client beside it is not the client', () => {
    inventory({
      'src/modules/core/lib/paths.ts': src(
        'export async function paths(ctx: any) {',
        '  await ctx.db.$transaction(async (tx: any) => {',
        '    const txCtx = { ...ctx, db: tx };',
        '    await txCtx.db.node.update({ where: {}, data: {} });',
        '    await inner(ctx, { transaction: { tx, pooledDb: ctx.db } });',
        '    const live = liveCtx(ctx, tx);',
        '    await live.db.user.update({ where: {}, data: {} });',
        '  });',
        '}',
        'async function inner(ctx: any, opts: any) {',
        '  const pooledDb = opts?.transaction?.pooledDb ?? ctx.db;',
        '  await pooledDb.usageEvent.create({ data: {} });',
        '  await opts.transaction.tx.app.create({ data: {} });',
        '  const { tx } = opts.transaction;',
        '  await tx.agentTask.delete({ where: {} });',
        '  // the pooled client is there, so the fallback is never taken; a missing property falls through to the client',
        '  const stillPooled = opts.transaction.pooledDb ?? opts.transaction.tx;',
        '  await stillPooled.usageEvent.update({ where: {}, data: {} });',
        '  const fallback = opts.missing ?? opts.transaction.tx;',
        '  await fallback.agentTask.findFirst();',
        '}',
        'const liveCtx = (ctx: any, tx: any) => ({ ...ctx, db: tx });',
      ),
    }, (inv) => {
      const r = only(inv, 'src/modules/core/lib/paths.ts');
      expect(r.writes).toEqual(['AgentTask', 'App', 'Node', 'User']);
      expect(r.reads).toEqual(['AgentTask']);
      expect(r.why).toMatchObject({ App: 'inner > core/lib/paths.ts:13', User: 'core/lib/paths.ts:7' });
    });
  });

  it('makes each call of a helper that runs the caller\'s callback a transaction of its own, the helper\'s own writes included', () => {
    inventory({
      'src/modules/auth/lib/wrap.ts': src(
        'export async function withTx(db: any, authorize: any, write: any, options?: any) {',
        '  return db.$transaction(async (tx: any) => {',
        '    await tx.user.update({ where: {}, data: {} });',
        '    await authorize(tx);',
        '    await options?.afterLock?.(tx);',
        '    return write(tx);',
        '  });',
        '}',
        'export const inTaskTx = (db: any, write: any) => withTx(db, async () => {}, write);',
      ),
      'src/modules/team/lib/callers.ts': src(
        "import { withTx, inTaskTx } from '../../auth/lib/wrap.js';",
        'export async function one(db: any) {',
        '  await withTx(db, async (tx: any) => { await tx.app.findFirst(); }, async (tx: any) => { await tx.node.create({ data: {} }); }, {',
        '    afterLock: async (tx: any) => { await tx.agentTask.update({ where: {}, data: {} }); },',
        '  });',
        '}',
        'export async function two(db: any) {',
        '  await inTaskTx(db, async (tx: any) => { await tx.app.create({ data: {} }); });',
        '}',
      ),
    }, (inv) => {
      expect(rootsIn(inv, 'src/modules/auth/lib/wrap.ts')).toEqual([]);
      const [one, two] = rootsIn(inv, 'src/modules/team/lib/callers.ts');
      expect(one).toMatchObject({ line: 3, in: 'one', kind: 'wrapped', via: 'withTx', folder: 'team', writes: ['AgentTask', 'Node', 'User'], reads: ['App'], writeOwners: ['auth', 'core', 'proj'] });
      expect(two).toMatchObject({ line: 8, in: 'two', kind: 'wrapped', via: 'inTaskTx < withTx', writes: ['App', 'User'], writeOwners: ['auth', 'platform'] });
      expect(inv.summary).toMatchObject({ transactionSites: 1, sitesThatAreWrappers: 1, roots: 2, rootsByKind: { wrapped: 2 }, unresolvedRoots: 0 });
      // AgentTask's owner is `open`: without it `one` still writes two owners, so nothing crosses on an open row alone
      expect(inv.summary.crossOnlyBecauseOfOpenModels).toBe(0);
    });
  });

  it('follows a transaction runner kept in a variable with a default, as the chat root lock has it', () => {
    inventory({
      'src/modules/platform/lib/lock.ts': src(
        'export async function withLock(db: any, body: any, opts?: any) {',
        '  const inTx = opts?.inTx ?? ((fn: any) => db.$transaction(fn));',
        '  return inTx(async (tx: any) => {',
        '    await tx.app.update({ where: {}, data: {} });',
        '    return body({ tx });',
        '  });',
        '}',
        'export const caller = (db: any) => withLock(db, async ({ tx }: any) => { await tx.node.create({ data: {} }); });',
      ),
    }, (inv) => {
      expect(only(inv, 'src/modules/platform/lib/lock.ts')).toMatchObject({ line: 8, in: 'caller', kind: 'wrapped', writes: ['App', 'Node'], unresolved: [] });
      expect(inv.summary).toMatchObject({ transactionSites: 1, sitesThatAreWrappers: 1, unresolvedRoots: 0 });
    });
  });

  it('keeps a helper nobody is seen to call, with its own writes, and says its callbacks are not counted', () => {
    inventory({
      'src/modules/platform/lib/orphan.ts': src(
        'export async function runIn(db: any, work: any) {',
        '  return db.$transaction(async (tx: any) => {',
        '    await tx.app.update({ where: {}, data: {} });',
        '    return work(tx);',
        '  });',
        '}',
        'export const never = (db: any, make: any) => db.$transaction(make());',
      ),
    }, (inv) => {
      const r = only(inv, 'src/modules/platform/lib/orphan.ts');
      expect(r).toMatchObject({ line: 1, kind: 'wrapper, callers unknown', writes: ['App'], unresolved: ['callback #1 of runIn'] });
      expect(inv.unresolvedRoots).toEqual([
        { file: 'src/modules/platform/lib/orphan.ts', line: 1, why: 'no call of runIn could be followed, so its callbacks are not counted' },
        { file: 'src/modules/platform/lib/orphan.ts', line: 7, why: 'the argument is not a function, a name of one, or an array' },
      ]);
      expect(inv.summary).toMatchObject({ transactionSites: 2, unresolvedRoots: 2 });
    });
  });

  it('names a call that takes the client and cannot be followed', () => {
    inventory({
      'src/modules/core/lib/unfollowed.ts': src(
        "import { db } from '../../../shared/db.js';",
        'declare const registry: any, handlers: any, kind: string;',
        'export async function unfollowed() {',
        '  await db.$transaction(async (tx) => {',
        '    await tx.node.delete({ where: {} });',
        '    await registry.judge(tx);',
        '    await handlers[kind](tx);',
        '    await Promise.all([tx]);',
        '  });',
        '}',
      ),
    }, (inv) => {
      expect(only(inv, 'src/modules/core/lib/unfollowed.ts')).toMatchObject({ writes: ['Node'], unresolved: ['handlers[kind]', 'registry.judge'] });
      expect(inv.summary).toMatchObject({ rootsWithUnfollowedCalls: 1, writingRootsWithUnfollowedCalls: 1, topUnfollowed: { 'handlers[kind]': 1, 'registry.judge': 1 } });
    });
  });

  it('follows rest parameters, a closure that captured the client, and a late import', () => {
    inventory({
      'src/modules/core/lib/closure.ts': src(
        'export async function writeCore(...args: any[]) {',
        '  return writeCoreRaw(...(args as [any, any]));',
        '}',
        'async function writeCoreRaw(ctx: any, opts: any) {',
        '  const inTx = (work: any) => work(opts.transaction.tx);',
        '  await inTx(async (tx: any) => { await tx.node.update({ where: {}, data: {} }); });',
        "  const { late } = await import('./late.js');",
        '  await late(opts.transaction.tx);',
        '}',
        'export async function entry(ctx: any) {',
        '  await ctx.db.$transaction(async (tx: any) => { await writeCore(ctx, { transaction: { tx } }); });',
        '}',
      ),
      'src/modules/core/lib/late.ts': src('export async function late(tx: any) {', '  await tx.app.delete({ where: {} });', '}'),
    }, (inv) => {
      const r = only(inv, 'src/modules/core/lib/closure.ts');
      expect(r).toMatchObject({ line: 11, in: 'entry', writes: ['App', 'Node'], unresolved: [] });
      expect(r.why).toEqual({ Node: 'writeCore > writeCoreRaw > inTx(callback) > core/lib/closure.ts:6', App: 'writeCore > writeCoreRaw > late > core/lib/late.ts:2' });
    });
  });

  it('reads tables from SQL run on the client: a DELETE is a write and not also a read, an unknown table is nothing', () => {
    inventory({
      'src/modules/proj/lib/sql.ts': src(
        "import { db } from '../../../shared/db.js';",
        'export async function sql() {',
        '  await db.$transaction(async (tx) => {',
        '    await tx.$executeRaw`DELETE FROM agent_tasks WHERE id = 1`;',
        '    await tx.$queryRaw`SELECT 1 FROM users JOIN nodes ON true`;',
        "    await tx.$executeRawUnsafe('INSERT INTO apps (id) VALUES (1)');",
        '    await tx.$queryRaw`SELECT * FROM not_a_table`;',
        '    await db.$executeRaw`UPDATE usage_events SET n = 1`;',
        '  });',
        '}',
      ),
    }, (inv) => {
      const r = only(inv, 'src/modules/proj/lib/sql.ts');
      expect(r).toMatchObject({ writes: ['AgentTask', 'App'], reads: ['Node', 'User'] });
      expect(r.why).toEqual({ AgentTask: 'proj/lib/sql.ts:4', App: 'proj/lib/sql.ts:6' });
    });
  });

  it('counts a transaction that writes one owner and reads another, and one that crosses only on an open row', () => {
    inventory({
      'src/modules/core/lib/readsAcross.ts': src(
        "import { db } from '../../../shared/db.js';",
        'export const a = () => db.$transaction(async (tx) => { await tx.node.update({ where: {}, data: {} }); await tx.app.findFirst(); });',
        'export const b = () => db.$transaction(async (tx) => { await tx.node.update({ where: {}, data: {} }); await tx.node.findFirst(); });',
        // two owners written already: counted as crossing, and not once more for the third owner it reads
        'export const c = () => db.$transaction(async (tx) => { await tx.node.update({ where: {}, data: {} }); await tx.agentTask.create({ data: {} }); await tx.user.findFirst(); });',
        'export const d = () => db.$transaction(async (tx) => { await tx.node.findFirst(); });',
      ),
    }, (inv) => {
      expect(inv.summary).toMatchObject({ roots: 4, rootsThatWrite: 3, oneOwnerWritesButReadsAnother: 1, rootsWritingSeveralOwners: 1, crossOnlyBecauseOfOpenModels: 1 });
    });
  });

  it('leaves out test files and test helpers, and names a model that has no owner row', () => {
    const tx = src("import { db } from '../../../shared/db.js';", 'export const t = () => db.$transaction(async (tx) => { await tx.node.create({ data: {} }); await tx.orphan.create({ data: {} }); });');
    inventory({
      'src/modules/core/lib/real.ts': tx,
      'src/modules/core/lib/real.test.ts': tx,
      'src/modules/core/test/helper.ts': tx.replace('../../../shared', '../../../shared'),
      'src/generated/prisma/index.ts': tx,
    }, (inv) => {
      expect(inv.roots.map((r) => r.file)).toEqual(['src/modules/core/lib/real.ts']);
      expect(inv.roots[0]).toMatchObject({ writes: ['Node', 'Orphan'], writeOwners: ['?', 'core'] });
      expect(inv.summary).toMatchObject({ files: 2, modelsWithNoOwner: ['Orphan'] });
      expect(renderMarkdown(inv)).toContain('**1 model(s) have no row in `scripts/modules/table-owners.tsv`** and count as owner `?`: `Orphan`.');
    });
  });

  it('prints the numbers and every cross-owner transaction, and the command line exits 0, or 2 when the tree cannot be read', () => {
    inventory({
      'src/modules/core/lib/direct.ts': src("import { db } from '../../../shared/db.js';", 'export const direct = () => db.$transaction(async (tx) => { await tx.node.create({ data: {} }); await tx.app.update({ where: {}, data: {} }); });'),
      'src/modules/core/api/graphql/schema/own.ts': src("import { db } from '../../../../../shared/db.js';", 'export const own = () => db.$transaction(async (tx) => { await tx.node.create({ data: {} }); });'),
    }, (inv, root) => {
      const md = renderMarkdown(inv);
      expect(md).toContain('- **2 transactions followed**; 2 write at least one table.');
      expect(md).toContain('- **1 write tables of two or more owners** (1 of 2 owners).');
      expect(md).toContain('| core + platform | 1 |');
      expect(md).toContain('#### core + platform (1)');
      expect(md).toContain('| `core/lib/direct.ts:2` | `direct` | **core**: Node; **platform**: App |');
      expect(md).not.toContain('own.ts');
      const run = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
      expect([run.status, run.stdout]).toEqual([0, md]);
      const json = spawnSync(process.execPath, [SCRIPT, '--json', '--root', root], { encoding: 'utf8' });
      expect(JSON.parse(json.stdout).summary).toEqual(inv.summary);
      rmSync(join(root, 'scripts', 'modules', 'table-owners.tsv'));
      const bad = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
      expect([bad.status, bad.stdout, bad.stderr.trim()]).toEqual([2, '', 'report-transactions: cannot read scripts/modules/table-owners.tsv: ENOENT']);
    });
  });

  describe('on this repository', () => {
    const inv = buildTransactionInventory(REPO_ROOT) as Inventory;

    it('finds every place that opens a transaction', () => {
      // an independent count from text: `.$transaction(` or `.$transaction<…>(` outside comment lines, in the same files
      let fromText = 0;
      const seen = new Set<string>();
      const files = (readdirSync(join(REPO_ROOT, 'src'), { recursive: true }) as string[]).map((f) => `src/${f.split('\\').join('/')}`);
      for (const f of files) {
        if (!f.endsWith('.ts') || f.endsWith('.d.ts') || /\.test\.ts$/.test(f) || /\/(?:generated|node_modules|test|testdata|fixtures|__fixtures__)\//.test(f)) continue;
        seen.add(f);
        fromText += [...withoutCommentLines(readFileSync(join(REPO_ROOT, f), 'utf8')).matchAll(/\.\s*\$transaction\s*(?:<[^()]*>)?\s*\(/g)].length;
      }
      expect(inv.summary.files).toBe(seen.size);
      expect(inv.summary.transactionSites).toBe(fromText);
      expect(inv.summary.transactionSites).toBeGreaterThan(100);
    });

    it('has a witness for every written table, at a place in the source that names the table', () => {
      const lines = new Map<string, string[]>();
      const clientName = (m: string) => m[0]!.toLowerCase() + m.slice(1);
      const tables = new Map(readFileSync(join(REPO_ROOT, 'scripts', 'modules', 'table-owners.tsv'), 'utf8').split('\n').slice(1).filter(Boolean).map((l) => [l.split('\t')[0]!, l.split('\t')[1]!]));
      const bad: string[] = [];
      for (const r of inv.roots) {
        expect(Object.keys(r.why).sort(), `${r.file}:${r.line}`).toEqual(r.writes);
        for (const [model, chain] of Object.entries(r.why)) {
          const at = /([^ >]+):(\d+)$/.exec(chain)!;
          const file = ['src/modules/', 'src/'].map((p) => p + at[1]).find((p) => lines.has(p) || existsSync(join(REPO_ROOT, p)));
          if (!file) {
            bad.push(`${chain}: no such file`);
            continue;
          }
          if (!lines.has(file)) lines.set(file, readFileSync(join(REPO_ROOT, file), 'utf8').split('\n'));
          // the statement starts on the witness line; a client call or a SQL text may run on for some lines
          const text = lines.get(file)!.slice(Number(at[2]) - 1, Number(at[2]) + 60).join('\n');
          if (!new RegExp(`\\.\\s*${clientName(model)}\\s*\\.|\\b${tables.get(model)}\\b`).test(text)) bad.push(`${model} <- ${chain}`);
        }
      }
      expect(bad).toEqual([]);
    });

    it('places every transaction in a known folder and a source file, and its numbers add up', () => {
      for (const r of inv.roots) {
        expect(FOLDERS, r.file).toContain(r.folder);
        expect(r.file).not.toMatch(/\.test\.ts$/);
      }
      const cross = inv.roots.filter((r) => r.writeOwners.length > 1);
      expect(inv.summary.roots).toBe(inv.roots.length);
      expect(inv.summary.rootsWritingSeveralOwners).toBe(cross.length);
      expect(Object.values(inv.summary.crossByOwnerSet as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(cross.length);
      expect(inv.summary.modelsWithNoOwner).toEqual([]);
      expect(new Set(inv.roots.map((r) => `${r.file}:${r.line}`)).size).toBe(inv.roots.length);
    });
  });
});
