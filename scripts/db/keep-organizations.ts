/**
 * Keep a list of organizations in a COPY of the database and delete everything else (epic #7095).
 *
 *   export DATABASE_URL=<the copy, as the owner of its tables>
 *   pnpm tsx scripts/db/keep-organizations.ts plan  <input.json> <safety.json> [plan.json]     # writes nothing to the database
 *   pnpm tsx scripts/db/keep-organizations.ts mark  <safety.json>                              # once, right after the restore
 *   pnpm tsx scripts/db/keep-organizations.ts apply <input.json> <safety.json> <plan hash>
 *   pnpm tsx scripts/db/keep-organizations.ts check <input.json> <safety.json> [plan.json]
 *
 * Give `check` the file `plan` wrote. Without it, links that were broken before the wipe count as findings too.
 *
 * NEVER on a database that serves people, `plan` and `check` included: they write nothing, but they take memory and hold
 * a snapshot. Every verb refuses a cluster on the list of live ones and a wrong typed name; `mark` and `apply` refuse a
 * second connected session; `apply` also refuses a copy without its own marker and a plan that has changed.
 * `apply` is one transaction, triggers included: to repeat a round, restore the dump again.
 *
 * input.json is `KeepInput` (keep-organizations/engine.ts), safety.json is `Safety` (keep-organizations/apply.ts).
 * Both name real organizations and clusters: keep them out of this public repository.
 *
 * The queries may use several GB of memory (work_mem is 1 GB per step): run it on a host that serves nobody.
 * Output and refusals name organizations, Apps, Agents and handles: keep them out of public places too.
 *
 * Deleted rows stay in free space and WAL. Hand over a fresh dump of the result, not this database's files.
 *
 * Exit codes: 0 done, 1 refused, failed or the check found something, 2 usage.
 */
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { apply, check, markCopy, plan, type Safety } from './keep-organizations/apply.js';
import { inputDigest, type KeepInput, KeepRefusal } from './keep-organizations/engine.js';

function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new KeepRefusal(`${path}: cannot be read`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new KeepRefusal(`${path}: not valid JSON`);
  }
}

/** Every field present and of its type, and no field beside them: a misspelled one must not be ignored. */
function read<T extends object>(path: string, shape: Record<keyof T & string, 'text' | 'list'>): T {
  const value = readJson(path) as Record<string, unknown>;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new KeepRefusal(`${path}: not a JSON object`);
  const wrong = [
    ...Object.entries<string>(shape).filter(([k, kind]) =>
      kind === 'text' ? typeof value[k] !== 'string' || !value[k] : !Array.isArray(value[k]) || !(value[k] as unknown[]).every((x) => typeof x === 'string')).map(([k]) => k),
    ...Object.keys(value).filter((k) => !Object.hasOwn(shape, k)),
  ];
  if (wrong.length) throw new KeepRefusal(`${path}: missing, mistyped or unknown: ${wrong.join(', ')}`);
  return value as T;
}
const readInput = (path: string): KeepInput => {
  const input = read<KeepInput>(path, {
    keepOrganizations: 'list', fullPeopleOf: 'list', people: 'list', admins: 'list', removeApps: 'list', uninstallApps: 'list', keepCredentialsOfApps: 'list',
    serverOrganization: 'text', serverUrl: 'text',
  });
  if (!URL.canParse(input.serverUrl) || new URL(input.serverUrl).protocol !== 'https:') throw new KeepRefusal(`${path}: serverUrl is not an https address`);
  return input;
};
/** The links `plan` found broken, from a plan made for this same input: any other file could hide a new one. */
function readAlreadyBroken(path: string, input: KeepInput): Record<string, number> {
  const p = readJson(path) as { input?: unknown; alreadyBroken?: unknown } | null;
  if (p?.input !== inputDigest(input)) throw new KeepRefusal(`${path}: not a plan for this input`);
  const links = p.alreadyBroken;
  if (typeof links !== 'object' || links === null || Array.isArray(links) || !Object.values(links).every((n) => Number.isInteger(n) && (n as number) > 0)) {
    throw new KeepRefusal(`${path}: alreadyBroken is not a list of counts`);
  }
  return links as Record<string, number>;
}
const readSafety = (path: string) => read<Safety>(path, { liveClusters: 'list', confirm: 'text' });

async function main(argv: string[]): Promise<number> {
  const url = process.env.DATABASE_URL;
  const [verb, ...rest] = argv;
  const wants = new Map([['plan', [2, 3]], ['mark', [1]], ['apply', [3]], ['check', [2, 3]]]).get(verb ?? '');
  if (!url || !wants?.includes(rest.length)) {
    console.error('usage: DATABASE_URL=<copy> keep-organizations.ts plan <input> <safety> [plan.json] | mark <safety> | apply <input> <safety> <plan hash> | check <input> <safety> [plan.json]');
    return 2;
  }
  if (verb === 'mark') {
    await markCopy(url, readSafety(rest[0]));
    console.log('marked as a copy');
    return 0;
  }
  const input = readInput(rest[0]);
  const safety = readSafety(rest[1]);
  if (verb === 'check') {
    const found = await check(url, input, safety, rest[2] ? readAlreadyBroken(rest[2], input) : {});
    for (const f of found) console.log(f);
    console.log(found.length ? `check FAILED: ${found.length} finding(s)` : 'check passed');
    return found.length ? 1 : 0;
  }
  if (verb === 'plan' && rest[2]) {
    // An existing plan file is replaced, so it must not be one of the two files that were just read.
    let old: string | null = null;
    try { old = realpathSync(rest[2]); } catch { /* a new file */ }
    if (old && [rest[0], rest[1]].some((path) => realpathSync(path) === old)) throw new KeepRefusal(`${rest[2]}: is the input or the safety file, and the plan would replace it`);
  }
  const p = verb === 'plan' ? await plan(url, input, safety) : await apply(url, input, rest[2], safety);
  if (verb === 'plan' && rest[2]) {
    rmSync(rest[2], { force: true }); // `mode` counts only for a new file, and `wx` writes to no other
    writeFileSync(rest[2], JSON.stringify(p, null, 2), { mode: 0o600, flag: 'wx' });
  }
  console.log(`the new server belongs to ${input.serverOrganization}, at ${input.serverUrl}`);
  console.log('table, rows before, rows kept');
  for (const [t, n] of Object.entries(p.tables)) if (n.before) console.log(`${t}, ${n.before}, ${n.keep}`);
  console.log(`people: ${p.people.full} in full, ${p.people.stubs} as an empty account`);
  for (const [link, n] of Object.entries(p.lostLinks)) console.log(`lost link: ${link}: ${n}`);
  for (const [link, n] of Object.entries(p.alreadyBroken)) console.log(`already broken before the wipe: ${link}: ${n}`);
  for (const name of p.alsoOpensTheSource) console.log(`kept, and also opens the source server: ${name}`);
  for (const name of p.droppedHoldings) console.log(`goes with its Agent, though its owner stays: memory ${name}`);
  console.log(verb === 'plan' ? `plan ${p.hash}` : 'applied, check passed');
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e: unknown) => {
    // A refusal is ours to print. Any other message can carry the URL or row content: its name and code only.
    const code = (e as { code?: unknown } | null)?.code;
    const table = (e as { table?: unknown } | null)?.table;
    console.error(e instanceof KeepRefusal ? `refused: ${e.message}` : `failed: ${e instanceof Error ? e.name : typeof e}${code ? ` code=${code}` : ''}${table ? ` table=${table}` : ''}`);
    process.exitCode = 1;
  },
);
