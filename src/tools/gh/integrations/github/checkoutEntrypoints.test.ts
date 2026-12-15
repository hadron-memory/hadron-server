import { gitMirrorSweepTick } from '../../jobs/sweepGitMirrorObligations.js';
import { takeAttemptSeq } from './mirrorObligations.js';
import { mirrorNodeMoveToGit } from './mirrorNodeMove.js';
import { syncGraphFromGithub } from './syncGraphFromGithub.js';
import { checkoutFailureText } from './checkoutFailureText.js';
/** Restricted confinement: real Git adapters, private DB, synthetic sentinels. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as checkoutIO from 'node:fs';
import * as cloneIO from 'fs';
vi.mock('fs', async original => ({ ...(await original<typeof import('fs')>()) }));
vi.mock('node:fs', async original => ({ ...(await original<typeof import('node:fs')>()) }));
import { join } from 'node:path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

vi.mock('./githubApp.js', () => ({ getInstallationToken: vi.fn(async () => 'fixture-token'), toHttpsUrl: (source: string) => source }));

const SOURCE = 'https://github.com/synthetic/checkout-fixture.git';
const env = vi.hoisted(() => ({ root: '', bare: '', failCloneRestore: false }));
vi.mock('../../../../shared/config.js', async (original) => ({
  ...(await original<typeof import('../../../../shared/config.js')>()),
  get GRAPHS_PATH() { return env.root; },
}));
vi.mock('./execGit.js', () => ({
  GitCommandError: class GitCommandError extends Error {},
  execGit: vi.fn(async (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
    if (env.failCloneRestore && opts.cwd?.includes('/.mirror-clone-') && args[0] === 'remote') {
      throw new Error('synthetic clone remote restoration failure');
    }
    return {
      stdout: execFileSync('git', [
        '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
        '-c', `url.${env.bare}.insteadOf=https://github.com/synthetic/checkout-fixture.git`, ...args.map(a => a.replace('https://x-access-token:fixture-token@github.com/', 'https://github.com/')),
      ], { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
      stderr: '',
    };
  }),
}));
import { writeNodeToGit } from './writeNodeToGit.js';
import { pushMemoryToGit } from './pushMemoryToGit.js';

const IDENT = { GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENT }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let memoryId: string;
beforeEach(async () => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  env.failCloneRestore = false;
  env.root = mkdtempSync(join(tmpdir(), 'hadron-checkout-fixture-'));
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-checkout-fixture-bare-'));
  const seed = mkdtempSync(join(tmpdir(), 'hadron-checkout-fixture-seed-'));
  try {
    git(env.bare, 'init', '--bare', '-b', 'main');
    git(seed, 'init', '-b', 'main');
    writeFileSync(join(seed, '.gitkeep'), '');
    git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'seed');
    git(seed, 'push', env.bare, 'main');
  } finally { rmSync(seed, { recursive: true, force: true }); }
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Export fixture', urn: 'checkout-fixture-org', githubInstallationId: 123 } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, name: 'Export', urn: 'checkout-fixture-org:fixture', class: 'knowledge', source: SOURCE, readBranch: 'main', writeBranch: 'main' } });
  memoryId = memory.id;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(env.root, { recursive: true, force: true });
  rmSync(env.bare, { recursive: true, force: true });
});


const parent = async () => db.node.create({ data: { id: generateId(), memoryId, loc: 'a', name: 'a', content: 'parent' } });
const checkout = () => join(env.root, 'checkout-fixture-org', 'fixture');
const incremental = (node: Awaited<ReturnType<typeof parent>>) => writeNodeToGit({ ...node, tags: [], outgoingEdges: [] }, 'synthetic/checkout-fixture', null, memoryId);


import { mirrorMutationMarker } from './mirrorFileMutation.js';
const publishFixture = (build: (seed:string)=>void) => {
 const seed=mkdtempSync(join(tmpdir(),'checkout-fixture-source-'));
 try {git(seed,'clone',env.bare,'.');build(seed);git(seed,'add','-A');git(seed,'commit','-m','fixture');git(seed,'push','origin','main');}
 finally{rmSync(seed,{recursive:true,force:true});}
};
const memory = () => db.memory.findUniqueOrThrow({where:{id:memoryId},include:{organization:true}});
const sentinel = () => {const path=join(env.root,'sentinel');writeFileSync(path,'PRECIOUS');return path;};
for(const source of ['legacy','frontmatter','sidecar','directory'] as const) {
 it(`sync protects refused ${source} source and DB rows`,async()=>{
  const victim=sentinel();
  const row=await db.node.create({data:{memoryId,loc:source==='directory'?'x:child':'x',name:'retained',content:'DB-PRECIOUS',ownerRepo:'synthetic/checkout-fixture'}});
  publishFixture(seed=>{
   if(source==='legacy'){mkdirSync(join(seed,'x','.node'),{recursive:true});writeFileSync(join(seed,'x','.node','node.yaml'),'name: x\n');symlinkSync(victim,join(seed,'x','.node','topic.md'));}
   if(source==='frontmatter')symlinkSync(victim,join(seed,'x.md'));
   if(source==='sidecar'){writeFileSync(join(seed,'x.md'),'---\nname: x\n---\nordinary');mkdirSync(join(seed,'.x'));symlinkSync(victim,join(seed,'.x','edges.yaml'));}
   if(source==='directory')symlinkSync(env.root,join(seed,'x'));
   writeFileSync(join(seed,'healthy.md'),'---\nname: Healthy\n---\nordinary');
  });
  const result=await syncGraphFromGithub(await memory());
  expect(await db.node.findUnique({where:{id:row.id}})).toMatchObject({content:'DB-PRECIOUS'});
  expect(readFileSync(victim,'utf8')).toBe('PRECIOUS');
  expect(await db.node.count({where:{memoryId,content:'PRECIOUS'}})).toBe(0);
  if(source==='directory') {
   expect(result.error).toBeUndefined();expect(await db.node.count({where:{memoryId,loc:'healthy'}})).toBe(1);
   const report=JSON.parse((await memory()).lastSyncReport!);
   expect(report).toMatchObject({version:1,outcome:'unknown',entries:[]});
   expect(JSON.stringify(report)).not.toContain(victim);
   expect(JSON.stringify(report)).not.toContain('SYMLINK_REFUSED');
  }
  else expect(result.error).toBeDefined();
 });
}
for(const route of ['incremental','move','sweep','bulk'] as const) for (const kind of ['leaf','parent','sidecar'] as const) {
 it(`${route} refuses a committed ${kind} link without changing an outside sentinel`,async()=>{
  const victim=sentinel();
  writeFileSync(join(env.root,'a.md'),'PARENT-PRECIOUS');
  publishFixture(seed=>{
   if(kind==='leaf')symlinkSync(victim,join(seed,'a.md'));
   if(kind==='parent')symlinkSync(join(env.root),join(seed,'d'));
   if(kind==='sidecar')symlinkSync(join(env.root),join(seed,'.a'));
  });
  // Harness pre-clone; the actual adapter fetches/checks out under its lock.
  mkdirSync(join(env.root,'checkout-fixture-org'),{recursive:true});git(env.root,'clone',env.bare,checkout());
  const a=await db.node.create({data:{memoryId,loc:kind==='parent'?'d:a':'a',name:'a',content:'new'}});const tip=git(env.bare,'rev-parse','main');
  if(route==='incremental')await incremental(a);
  if(route==='move')await mirrorNodeMoveToGit(db,{srcMemoryId:memoryId,destMemoryId:memoryId,moved:[{id:a.id,previousLoc:'old-a'}]});
  if(route==='sweep'){
   const key = { memoryId, nodeId: a.id, kind: 'WRITE' as const, removeLoc: '', branch: 'main' };
   const retry = { state: 'FAILED' as const, errorClass: 'TREE_WRITE' as const, attempts: 1, attemptSeq: await takeAttemptSeq(db), lastAttemptAt: new Date(Date.now()-86400000) };
   // The node-write trigger may already have scheduled this exact obligation.
   await db.gitMirrorObligation.upsert({ where: { memoryId_nodeId_kind_removeLoc_branch: key }, create: { ...key, ...retry }, update: retry });
   await gitMirrorSweepTick(db);
  }
  if(route==='bulk'){
   await db.node.create({data:{memoryId,loc:'0-healthy',name:'healthy',content:'should-not-be-written'}});
   expect(await pushMemoryToGit(memoryId)).toEqual({nodeCount:0,error:'Git checkout path refused'});
   expect(existsSync(join(checkout(),'0-healthy.md'))).toBe(false);
  }else expect(await db.gitMirrorObligation.count({where:{memoryId,nodeId:a.id,state:'FAILED'}})).toBeGreaterThan(0);
  expect(readFileSync(victim,'utf8')).toBe('PRECIOUS');
  expect(git(env.bare,'rev-parse','main')).toBe(tip);
  expect(readFileSync(join(env.root,'a.md'),'utf8')).toBe('PARENT-PRECIOUS');
  expect(existsSync(mirrorMutationMarker(checkout()))).toBe(false);
  expect(readdirSync(join(checkout(),'.git')).filter(x=>x.startsWith('hadron-mirror-row-'))).toEqual([]);
 });
}
it('bulk refuses a dangling root README before writing ordinary targets',async()=>{
 const outside=join(env.root,'never-create');
 publishFixture(seed=>symlinkSync(outside,join(seed,'README.md')));
 await db.node.create({data:{memoryId,loc:'nested:child',name:'child'}});
 expect(await pushMemoryToGit(memoryId)).toEqual({nodeCount:0,error:'Git checkout path refused'});
 expect(existsSync(outside)).toBe(false);expect(existsSync(join(checkout(),'nested','child.md'))).toBe(false);
});

import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { clearNodeWrittenLocalHandlers, registerNodeWrittenLocalHandler } from '../../../../modules/core/lib/events/nodeWritten.js';
import { handleNodeWrittenForGit } from './nodeWrittenSubscriber.js';
afterEach(()=>clearNodeWrittenLocalHandlers());
it.each([false,true])('API update reaches actual incremental adapter (link=%s)',async linked=>{
 const victim=sentinel();
 publishFixture(seed=>{if(linked)symlinkSync(victim,join(seed,'a.md'));else writeFileSync(join(seed,'a.md'),'---\nname: a\n---\nold');});
 mkdirSync(join(env.root,'checkout-fixture-org'),{recursive:true});git(env.root,'clone',env.bare,checkout());
 const a=await parent();
 const own=await memory();const user=await db.user.create({data:{handle:'checkout-fixture-owner',roles:['READER']}});
 await db.orgMember.create({data:{organizationId:own.organizationId!,userId:user.id,role:'ADMIN'}});
 let complete!:()=>void;let fail!:(err:unknown)=>void;
 const done=new Promise<void>((resolve,reject)=>{complete=resolve;fail=reject;});
 clearNodeWrittenLocalHandlers();
 registerNodeWrittenLocalHandler('checkout-fixture',async event=>{
  if(event.nodeId!==a.id)return;
  try{await handleNodeWrittenForGit(db,event);complete();}catch(err){fail(err);throw err;}
 });
 const M=resolvers.Mutation as unknown as Record<string,(...args:unknown[])=>Promise<unknown>>;
 await M.updateNode(null,{input:{id:a.id,content:'API authored'}},{db,userId:user.id,roles:['READER']} satisfies Context);
 await done;
 expect((await db.node.findUniqueOrThrow({where:{id:a.id}})).content).toBe('API authored');
 expect(readFileSync(victim,'utf8')).toBe('PRECIOUS');
 if(linked){expect(await db.gitMirrorObligation.count({where:{memoryId,nodeId:a.id,state:'FAILED'}})).toBe(1);}
 else expect(git(env.bare,'show','main:a.md')).toContain('API authored');
});

it.each(['legacy','frontmatter','sidecar'] as const)('ordinary %s source still imports through sync and DB',async layout=>{
 const row=await db.node.create({data:{memoryId,loc:'x',name:'old',content:'old',ownerRepo:'synthetic/checkout-fixture'}});
 publishFixture(seed=>{
  if(layout==='legacy'){
   mkdirSync(join(seed,'x','.node'),{recursive:true});
   writeFileSync(join(seed,'x','.node','node.yaml'),`id: ${row.id}\nname: x\n`);
   writeFileSync(join(seed,'x','.node','topic.md'),'ordinary');
  }else{
   writeFileSync(join(seed,'x.md'),`---\nid: ${row.id}\nname: x\n---\nordinary`);
   if(layout==='sidecar'){mkdirSync(join(seed,'.x'));writeFileSync(join(seed,'.x','edges.yaml'),'[]');}
  }
 });
 expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
 expect((await db.node.findUniqueOrThrow({where:{id:row.id}})).content).toBe('ordinary');
});

import * as pathLocks from '../../../../shared/lib/lockSet.js';
vi.mock('../../../../shared/lib/lockSet.js',async original=>({...await original<typeof import('../../../../shared/lib/lockSet.js')>()}));
it('holds the refused prefix advisory fence through cleanup',async()=>{
 await db.node.create({data:{memoryId,loc:'x:child',name:'retained',content:'DB-PRECIOUS',ownerRepo:'synthetic/checkout-fixture'}});
 publishFixture(seed=>{symlinkSync(env.root,join(seed,'x'));writeFileSync(join(seed,'healthy.md'),'---\nname: Healthy\n---\nordinary');});
 const real=pathLocks.acquireAdvisoryKeySet;let probed=false;let acquired:boolean|undefined;
 vi.spyOn(pathLocks,'acquireAdvisoryKeySet').mockImplementation(async(tx,keys)=>{
  await real(tx,keys);
  if(!probed){
   probed=true;
   acquired=await db.$transaction(async probe=>{
    const [row]=await probe.$queryRaw<Array<{locked:boolean}>>`SELECT pg_try_advisory_xact_lock(hashtext(${memoryId}),hashtext(${'x'})) AS locked`;
    return row.locked;
   });
  }
 });
 try{
  expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
  expect(probed).toBe(true);expect(acquired).toBe(false);
 }finally{vi.restoreAllMocks();}
});

// Independent engineering regressions: preserve path-to-loc semantics and the first-sync review gate.
it.each(['docs', '.hadron/docs'])('refused directory %s protects its normalized loc subtree', async relativeLink => {
  const row = await db.node.create({ data: { memoryId, loc: 'docs:a', name: 'retained', content: 'DB-PRECIOUS', ownerRepo: 'synthetic/checkout-fixture' } });
  const victim = sentinel();
  publishFixture(seed => {
    if (relativeLink.startsWith('.hadron/')) mkdirSync(join(seed, '.hadron'));
    symlinkSync(env.root, join(seed, relativeLink));
    writeFileSync(join(seed, 'healthy.md'), '---\nname: Healthy\n---\nordinary');
  });
  const fences = vi.spyOn(pathLocks, 'acquireAdvisoryKeySet');
  const result = await syncGraphFromGithub(await memory());
  expect(fences.mock.calls.flatMap(([, keys]) => keys)).toContainEqual({ domain: memoryId, key: 'docs' });
  expect(result.error).toBeUndefined();
  expect(await db.node.findUnique({ where: { id: row.id } })).toMatchObject({ content: 'DB-PRECIOUS' });
  expect(await db.node.count({ where: { memoryId, loc: 'healthy' } })).toBe(1);
  expect(readFileSync(victim, 'utf8')).toBe('PRECIOUS');
  expect(JSON.parse((await memory()).lastSyncReport!)).toMatchObject({ version: 1, outcome: 'unknown', entries: [] });
});

it.each(['.hadron', 'docs'])('refused subtree %s does not complete a blank-read first-sync check', async linkName => {
  await db.memory.update({ where: { id: memoryId }, data: { readBranch: null, readBranchCorrected: false } });
  const loc = linkName === '.hadron' ? 'stale' : 'docs:stale';
  const row = await db.node.create({ data: { memoryId, loc, name: 'stale', ownerRepo: 'synthetic/checkout-fixture' } });
  publishFixture(seed => {
    symlinkSync(env.root, join(seed, linkName));
    writeFileSync(join(seed, 'healthy.md'), '---\nname: Healthy\n---\nordinary');
  });
  const first = await syncGraphFromGithub(await memory());
  const correctionAfterFirst = (await memory()).readBranchCorrected;
  const preservedAfterFirst = await db.node.findUnique({ where: { id: row.id } });
  publishFixture(seed => rmSync(join(seed, linkName)));
  const second = await syncGraphFromGithub(await memory());
  expect(first.error).toBeUndefined();
  expect(preservedAfterFirst).not.toBeNull();
  expect(correctionAfterFirst).toBe(false);
  expect(second.error).toContain('GIT_SYNC_REVIEW_REQUIRED');
  expect((await memory()).readBranchCorrected).toBe(false);
  expect(await db.node.findUnique({ where: { id: row.id } })).not.toBeNull();
});

it('blank-read first-sync still requires review without a refused subtree', async () => {
  await db.memory.update({ where: { id: memoryId }, data: { readBranch: null, readBranchCorrected: false } });
  const row = await db.node.create({ data: { memoryId, loc: 'stale', name: 'stale', ownerRepo: 'synthetic/checkout-fixture' } });
  publishFixture(seed => writeFileSync(join(seed, 'healthy.md'), '---\nname: Healthy\n---\nordinary'));
  expect((await syncGraphFromGithub(await memory())).error).toContain('GIT_SYNC_REVIEW_REQUIRED');
  expect((await memory()).readBranchCorrected).toBe(false);
  expect(await db.node.findUnique({ where: { id: row.id } })).not.toBeNull();
});

it.each([{ stem: 'env', live: true }, { stem: 'gitignore', live: false }])('ordinary .$stem file is an absent sidecar, not an unsafe source', async ({ stem, live }) => {
  if (live) await db.node.create({ data: { memoryId, loc: stem, name: stem, content: 'OLD', ownerRepo: 'synthetic/checkout-fixture' } });
  publishFixture(seed => {
    writeFileSync(join(seed, `.${stem}`), 'ordinary hidden file');
    writeFileSync(join(seed, `${stem}.md`), `---\nname: ${stem}\n---\nIMPORTED`);
  });
  const result = await syncGraphFromGithub(await memory());
  expect(result.error).toBeUndefined();
  expect(await db.node.findFirst({ where: { memoryId, loc: stem } })).toMatchObject({ content: 'IMPORTED' });
  expect(readFileSync(join(checkout(), `.${stem}`), 'utf8')).toBe('ordinary hidden file');
});

it('ordinary checkout below an operator-owned configured-root alias still syncs', async () => {
  publishFixture(seed => writeFileSync(join(seed, 'ordinary.md'), '---\nname: Ordinary\n---\nordinary'));
  const container = env.root;
  mkdirSync(join(container, 'real', 'graphs'), { recursive: true });
  symlinkSync(join(container, 'real'), join(container, 'operator-alias'));
  env.root = join(container, 'operator-alias', 'graphs');
  try {
    expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
    expect(await db.node.findFirst({ where: { memoryId, loc: 'ordinary' } })).toMatchObject({ content: 'ordinary' });
  } finally { env.root = container; }
});

it('a refused directory named like a markdown file preserves its literal subtree prefix', async () => {
  const row = await db.node.create({ data: { memoryId, loc: 'x.md:y', name: 'retained', content: 'DB-PRECIOUS', ownerRepo: 'synthetic/checkout-fixture' } });
  publishFixture(seed => {
    symlinkSync(env.root, join(seed, 'x.md'));
    writeFileSync(join(seed, 'healthy.md'), '---\nname: Healthy\n---\nordinary');
  });
  expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
  expect(await db.node.findUnique({ where: { id: row.id } })).toMatchObject({ content: 'DB-PRECIOUS' });
});

it.each(['incremental','bulk'] as const)('%s commit producer invokes the staged-link backstop',async route=>{
 publishFixture(seed=>symlinkSync('old-target',join(seed,'a.md')));
 mkdirSync(join(env.root,'checkout-fixture-org'),{recursive:true});
 git(env.root,'-c','core.symlinks=false','clone',env.bare,checkout());
 git(checkout(),'config','core.symlinks','false');
 const row=await parent(),tip=git(env.bare,'rev-parse','main');
 if(route==='bulk')expect(await pushMemoryToGit(memoryId)).toEqual({nodeCount:0,error:'Commit/push failed: Checkout path refused'});
 else {await incremental(row);expect(await db.gitMirrorObligation.count({where:{memoryId,nodeId:row.id,state:'FAILED'}})).toBe(1);}
 expect(git(env.bare,'rev-parse','main')).toBe(tip);
 // Failure closes publication; dirty materialized link content remains for operator repair.
 expect(git(checkout(),'diff','--cached','--raw')).toContain('120000');
});
it('a linked legacy metadata directory refuses its owning row and reports only the loc',async()=>{
 const row=await db.node.create({data:{memoryId,loc:'nested:x',name:'kept',content:'DB-PRECIOUS',ownerRepo:'synthetic/checkout-fixture'}});
 const victim=sentinel();publishFixture(seed=>{mkdirSync(join(seed,'nested','x'),{recursive:true});symlinkSync(env.root,join(seed,'nested','x','.node'));});
 const result=await syncGraphFromGithub(await memory());
 expect(result.error).toContain('"nested:x"');expect(result.error).not.toContain('nested/x/.node');expect(result.error).not.toContain(env.root);
 expect(await db.node.findUnique({where:{id:row.id}})).not.toBeNull();expect(readFileSync(victim,'utf8')).toBe('PRECIOUS');
});
it('a root metadata link suppresses destructive cleanup on an explicit read branch',async()=>{
 const row=await db.node.create({data:{memoryId,loc:'kept',name:'kept',ownerRepo:'synthetic/checkout-fixture'}});
 publishFixture(seed=>symlinkSync(env.root,join(seed,'.hadron')));
 expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
 expect(await db.node.findUnique({where:{id:row.id}})).not.toBeNull();
});
it('a refused subtree does not ghost-protect a sibling with the same leading characters',async()=>{
 const keep=await db.node.create({data:{memoryId,loc:'a:child',name:'kept',ownerRepo:'synthetic/checkout-fixture'}});
 const prune=await db.node.create({data:{memoryId,loc:'another',name:'removed',ownerRepo:'synthetic/checkout-fixture'}});
 publishFixture(seed=>symlinkSync(env.root,join(seed,'a')));
 expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
 expect(await db.node.findUnique({where:{id:keep.id}})).not.toBeNull();expect(await db.node.findUnique({where:{id:prune.id}})).toBeNull();
});
it.each(['EACCES','ENOSPC','EROFS'])('bulk filesystem %s never includes an absolute server path in the response',async code=>{
 await parent(); const real=checkoutIO.openSync;let injected=false;
 vi.spyOn(checkoutIO,'openSync').mockImplementation((...args:Parameters<typeof checkoutIO.openSync>)=>{
  if(String(args[0])===join(checkout(),'a.md')){injected=true;throw Object.assign(new Error(code+' open '+String(args[0])),{code});}
  return real(...args);
 });
 const result=await pushMemoryToGit(memoryId);expect(injected).toBe(true);expect(result.error).toBeDefined();
 expect(result.error).not.toContain(env.root);expect(result.error).not.toContain(code);
});

it.each([false,true])('interrupted-clone recovery preserves the selected boundary (link=%s)',async linked=>{
 const victim=sentinel();mkdirSync(checkout(),{recursive:true});writeFileSync(join(checkout(),'kept.md'),'LOCAL-PRECIOUS');
 if(linked)symlinkSync(victim,join(checkout(),'link'));
 await parent();const tip=git(env.bare,'rev-parse','main');const result=await pushMemoryToGit(memoryId);
 if(linked){
  expect(result).toEqual({nodeCount:0,error:'Checkout needs operator repair after refused cleanup'});
  expect(readFileSync(join(checkout(),'kept.md'),'utf8')).toBe('LOCAL-PRECIOUS');
  expect(checkoutIO.lstatSync(join(checkout(),'link')).isSymbolicLink()).toBe(true);
  expect(git(env.bare,'rev-parse','main')).toBe(tip);expect(existsSync(join(checkout(),'a.md'))).toBe(false);
 }else{
  expect(result).toEqual({nodeCount:1});expect(git(env.bare,'show','main:a.md')).toContain('parent');
  expect(existsSync(join(checkout(),'kept.md'))).toBe(false);
 }
 expect(readFileSync(victim,'utf8')).toBe('PRECIOUS');
});
import * as gitCommands from './execGit.js';
it('bulk preserves non-filesystem provider failure mapping',async()=>{
 vi.mocked(gitCommands.execGit).mockRejectedValueOnce(Object.assign(new Error('synthetic provider unavailable'),{code:'ECONNRESET'}));
 expect(await pushMemoryToGit(memoryId)).toEqual({nodeCount:0,error:'Git setup failed: synthetic provider unavailable'});
});

// Combined currency: accepted README source identity must never include a refused link.
import * as graphLoader from '../localFs/loadGraphFromFs.js';
import { deriveEdgeLoc } from '../../../../modules/core/lib/edgeLoc.js';
it.each(['directory', 'parent-file'] as const)('accepted README provenance stays separate from a refused %s source', async shape => {
  const p = await db.node.create({ data: { memoryId, loc: 'p', name: 'parent', content: 'DB-PARENT', ownerRepo: 'synthetic/checkout-fixture' } });
  const child = await db.node.create({ data: { memoryId, loc: 'p:README', name: 'child', content: 'DB-CHILD', ownerRepo: 'synthetic/checkout-fixture' } });
  const q = await db.node.create({ data: { memoryId, loc: 'q', name: 'target', content: 'DB-TARGET', ownerRepo: 'synthetic/checkout-fixture' } });
  const edge = await db.edge.create({ data: { memoryId, sourceId: child.id, targetId: q.id, name: 'stored', loc: deriveEdgeLoc(child.loc, 'stored', q.loc) } });
  const outside = join(env.root, 'outside-repository'); mkdirSync(outside);
  const poison = `---\nid: ${p.id}\nname: outside\n---\nOUTSIDE-NEVER-IMPORT`;
  const victim = join(outside, 'README.md'); writeFileSync(victim, poison);
  const body = (id: string, content: string, rel?: string) => `---\nid: ${id}\nname: safe\nnodes: ${JSON.stringify(rel ? [{ id: q.id, rel }] : [])}\n---\n${content}`;
  publishFixture(seed => {
    writeFileSync(join(seed, 'q.md'), body(q.id, 'NEW-TARGET'));
    if (shape === 'directory') {
      writeFileSync(join(seed, 'p.md'), body(p.id, 'NEW-PARENT', 'accepted'));
      symlinkSync(outside, join(seed, 'p'));
    } else {
      symlinkSync(victim, join(seed, 'p.md'));
      mkdirSync(join(seed, 'p'));
      writeFileSync(join(seed, 'p', 'README.md'), body(child.id, 'UNAPPLIED-CHILD', 'refused'));
    }
  });
  const original = graphLoader.loadGraphFromFs;
  let observed: { sources: string[]; edgeSources: Array<string | undefined> } | undefined;
  vi.spyOn(graphLoader, 'loadGraphFromFs').mockImplementation(async (...args) => {
    const result = await original(...args);
    observed = { sources: result.sources.map(source => source.source).sort(), edgeSources: result.edges.map(edge => edge.sourceFile) };
    return result;
  });
  const result = await syncGraphFromGithub(await memory());
  expect(observed).toBeDefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: child.id } })).toEqual(child);
  expect(await db.edge.findUniqueOrThrow({ where: { id: edge.id } })).toEqual(edge);
  expect(await db.node.count({ where: { memoryId, content: { contains: 'OUTSIDE-NEVER-IMPORT' } } })).toBe(0);
  expect(readFileSync(victim, 'utf8')).toBe(poison);
  if (shape === 'directory') {
    expect(result.error).toBeUndefined();
    expect(observed).toEqual({ sources: ['p.md', 'q.md'], edgeSources: ['p.md'] });
    expect(await db.node.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ loc: 'p', content: 'NEW-PARENT' });
    expect(await db.node.findUniqueOrThrow({ where: { id: q.id } })).toMatchObject({ content: 'NEW-TARGET' });
    expect(JSON.parse((await memory()).lastSyncReport!)).toMatchObject({ version: 1, outcome: 'unknown', entries: [] });
  } else {
    expect(result.error).toContain('"p"'); expect(result.error).not.toContain(env.root);
    expect(observed).toEqual({ sources: ['p/README.md', 'q.md'], edgeSources: ['p/README.md'] });
    expect(await db.node.findUniqueOrThrow({ where: { id: p.id } })).toEqual(p);
    expect(await db.node.findUniqueOrThrow({ where: { id: q.id } })).toEqual(q);
    expect(await db.edge.count({ where: { memoryId, name: 'refused' } })).toBe(0);
  }
});

it.each([
 {linked:false,sourceDir:'p',sidecar:null}, {linked:true,sourceDir:'p',sidecar:null},
 {linked:false,sourceDir:'.hadron/p',sidecar:null}, {linked:true,sourceDir:'.hadron/p',sidecar:null},
 {linked:true,sourceDir:'p',sidecar:'directory'}, {linked:true,sourceDir:'p',sidecar:'file'},
 {linked:true,sourceDir:'.hadron/p',sidecar:'directory'}, {linked:true,sourceDir:'.hadron/p',sidecar:'file'},
])('a parentless README source preserves its owned row when refused ($sourceDir, link=$linked, sidecar=$sidecar)',async ({linked,sourceDir,sidecar})=>{
 const child=await db.node.create({data:{memoryId,loc:'p:README',name:'child',content:'DB-CHILD',ownerRepo:'synthetic/checkout-fixture'}});
 const target=await db.node.create({data:{memoryId,loc:'q',name:'target',content:'TARGET',ownerRepo:'synthetic/checkout-fixture'}});
 const edge=await db.edge.create({data:{memoryId,sourceId:child.id,targetId:target.id,name:'stored',loc:deriveEdgeLoc(child.loc,'stored',target.loc)}});
 const sibling=await db.node.create({data:{memoryId,loc:'another',name:'pruned',ownerRepo:'synthetic/checkout-fixture'}});
 const nearSibling=await db.node.create({data:{memoryId,loc:'p:READMElse',name:'also pruned',ownerRepo:'synthetic/checkout-fixture'}});
 const outside=sentinel();
 publishFixture(seed=>{
  mkdirSync(join(seed,sourceDir),{recursive:true});
  writeFileSync(join(seed,'q.md'),`---\nid: ${target.id}\nname: target\n---\nTARGET`);
  if(linked&&!sidecar)symlinkSync(outside,join(seed,sourceDir,'README.md'));
  else writeFileSync(join(seed,sourceDir,'README.md'),`---\nid: ${child.id}\nname: child\nnodes: [{id: ${target.id}, rel: stored}]\n---\nIMPORTED`);
  if(sidecar){
   const sidecarPath=join(seed,sourceDir==='p'?'':'.hadron','.p');
   if(sidecar==='directory')symlinkSync(outside,sidecarPath);
   else {mkdirSync(sidecarPath);symlinkSync(outside,join(sidecarPath,'edges.yaml'));}
  }
 });
 const tryChildFence=()=>db.$transaction(async probe=>{
  const [row]=await probe.$queryRaw<Array<{locked:boolean}>>`SELECT pg_try_advisory_xact_lock(hashtext(${memoryId}),hashtext(${'p:README'})) AS locked`;
  return row.locked;
 });
 const realFences=pathLocks.acquireAdvisoryKeySet;let fenceHeld:boolean|undefined;
 const fences=vi.spyOn(pathLocks,'acquireAdvisoryKeySet');
 if(linked){
  expect(await tryChildFence()).toBe(true);
  fences.mockImplementation(async(tx,keys)=>{await realFences(tx,keys);fenceHeld=!(await tryChildFence());});
 }
 const result=await syncGraphFromGithub(await memory());
 expect(result.error).toBeUndefined();
 if(linked){
  expect(await db.node.findUnique({where:{id:child.id}})).toEqual(child);
  expect(await db.edge.findUnique({where:{id:edge.id}})).toEqual(edge);
  expect(await db.node.findFirst({where:{memoryId,loc:'p'}})).toBeNull();
  expect(fences.mock.calls.flatMap(([,keys])=>keys)).toContainEqual({domain:memoryId,key:'p:README'});
  expect(fenceHeld).toBe(true);
  expect(await tryChildFence()).toBe(true);
 }else{
  expect(await db.node.findUnique({where:{id:child.id}})).toMatchObject({loc:'p',content:'IMPORTED'});
  expect(await db.edge.findFirst({where:{memoryId,sourceId:child.id,targetId:target.id,name:'stored'}})).not.toBeNull();
 }
 expect(await db.node.findUnique({where:{id:sibling.id}})).toBeNull();
 expect(await db.node.findUnique({where:{id:nearSibling.id}})).toBeNull();
 expect(readFileSync(outside,'utf8')).toBe('PRECIOUS');
});

it.each(['walk','clone'] as const)('sync filesystem errors at %s never reach either outward field as paths',async phase=>{
 const row=await parent();let injected=false;
 const diagnostics=vi.spyOn(console,'error').mockImplementation(()=>{});
 if(phase==='walk'){
  publishFixture(seed=>{mkdirSync(join(seed,'d'));writeFileSync(join(seed,'d','x.md'),'---\nname: x\n---\nordinary');});
  const real=checkoutIO.readdirSync;
  vi.spyOn(checkoutIO,'readdirSync').mockImplementation((...args:Parameters<typeof checkoutIO.readdirSync>)=>{
   if(String(args[0])===join(checkout(),'d')){injected=true;throw Object.assign(new Error('EACCES scandir '+String(args[0])),{code:'EACCES'});}
   return real(...args);
  });
 }else{
  const real=checkoutIO.mkdirSync;
  vi.spyOn(checkoutIO,'mkdirSync').mockImplementation((...args:Parameters<typeof checkoutIO.mkdirSync>)=>{
   if(String(args[0])===join(env.root,'checkout-fixture-org')){injected=true;throw Object.assign(new Error('EACCES mkdir '+String(args[0])),{code:'EACCES'});}
   return real(...args);
  });
 }
 const result=await syncGraphFromGithub(await memory());
 expect(injected).toBe(true);
 expect(result.error).toBe('Git checkout operation failed');
 expect(await memory()).toMatchObject({syncStatus:'ERROR',syncError:'Git checkout operation failed'});
 expect(await db.node.findUnique({where:{id:row.id}})).toEqual(row);
 const diagnosticText=diagnostics.mock.calls.flatMap(call=>call.map(value=>
  value instanceof Error?`${value.name}: ${value.message}`:JSON.stringify(value),
 )).join('\n');
 expect(diagnosticText).not.toContain(env.root);
 expect(diagnosticText).not.toContain('checkout-fixture-org/fixture/d');
});

it.each(['git','provider'] as const)('sync preserves the ordinary %s failure control',async kind=>{
 const error=kind==='git'?new gitCommands.GitCommandError('synthetic Git refusal'):Object.assign(new Error('synthetic provider unavailable'),{code:'ECONNRESET'});
 vi.mocked(gitCommands.execGit).mockRejectedValueOnce(error);
 const result=await syncGraphFromGithub(await memory());
 expect(result.error).toBe(error.message);
 expect(await memory()).toMatchObject({syncStatus:'ERROR',syncError:error.message});
 expect(result).not.toHaveProperty('nodeCount');
});

it('the finite filesystem classifier requires an own errno property',()=>{
 const inherited=Object.create({code:'EACCES'}) as Error;
 inherited.message='ordinary inherited-code failure';
 expect(checkoutFailureText(inherited,inherited.message)).toBe(inherited.message);
 expect(checkoutFailureText(Object.assign(new Error('private native path'),{code:'EACCES'}),'private native path')).toBe('Git checkout operation failed');
});

it('a refused unrelated Markdown sibling does not protect a README child',async()=>{
 const child=await db.node.create({data:{memoryId,loc:'p:README',name:'child',ownerRepo:'synthetic/checkout-fixture'}});
 const outside=sentinel();
 publishFixture(seed=>{mkdirSync(join(seed,'p'));symlinkSync(outside,join(seed,'p','other.md'));});
 const result=await syncGraphFromGithub(await memory());
 expect(result.error).toBeUndefined();
 expect(await db.node.findUnique({where:{id:child.id}})).toBeNull();
 expect(readFileSync(outside,'utf8')).toBe('PRECIOUS');
});

// Main now permits an incremental mirror to create its first checkout. The
// clone's parent and publication target must use the same confinement boundary.
it('incremental first clone publishes an ordinary node through an operator root alias', async () => {
  const actualRoot = env.root;
  const alias = join(actualRoot, 'configured-root');
  symlinkSync(actualRoot, alias);
  env.root = alias;
  try {
    const row = await parent();
    await incremental(row);
    expect(git(env.bare, 'show', 'main:a.md')).toContain('parent');
    expect(await db.gitMirrorObligation.count({ where: { memoryId, nodeId: row.id } })).toBe(0);
  } finally { env.root = actualRoot; }
});
it('incremental first clone refuses a linked organization parent', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'hadron-clone-parent-'));
  try {
    symlinkSync(outside, join(env.root, 'checkout-fixture-org'));
    const row = await parent();
    const tip = git(env.bare, 'rev-parse', 'main');
    await incremental(row);
    expect(readdirSync(outside)).toEqual([]);
    expect(git(env.bare, 'rev-parse', 'main')).toBe(tip);
    expect(await db.gitMirrorObligation.count({ where: { memoryId, nodeId: row.id, state: 'FAILED' } })).toBe(1);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});


it.each([false, true])('failed fresh clone preserves BRANCH_SETUP when cleanup fails=%s', async cleanupFails => {
  const victim = sentinel();
  publishFixture(seed => symlinkSync(victim, join(seed, 'linked.md')));
  const row = await parent();
  const realRemove = cloneIO.rmSync;
  let cleanupAttempted = false;
  if (cleanupFails) vi.spyOn(cloneIO, 'rmSync').mockImplementation((path, options) => {
    if (String(path).includes('/.mirror-clone-')) {
      cleanupAttempted = true;
      throw Object.assign(new Error('synthetic cleanup failure'), { code: 'ENOSPC' });
    }
    return realRemove(path, options);
  });
  env.failCloneRestore = true;
  await incremental(row);
  const debt = await db.gitMirrorObligation.findFirstOrThrow({ where: { memoryId, nodeId: row.id } });
  expect(debt).toMatchObject({ state: 'FAILED', errorClass: 'BRANCH_SETUP' });
  expect(readFileSync(victim, 'utf8')).toBe('PRECIOUS');
  const leftovers = readdirSync(join(env.root, 'checkout-fixture-org')).filter(name => name.startsWith('.mirror-clone-'));
  if (cleanupFails) { expect(cleanupAttempted).toBe(true); expect(leftovers).toHaveLength(1); }
  else expect(leftovers).toEqual([]);
});

it.each(['.ignored', 'node_modules'])('ignored link %s does not mark a clean import unsupported', async name => {
  const victim = sentinel();
  publishFixture(seed => {
    symlinkSync(victim, join(seed, name));
    writeFileSync(join(seed, 'healthy.md'), '---\nname: Healthy\n---\nordinary');
  });
  expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
  expect(await db.node.count({ where: { memoryId, loc: 'healthy' } })).toBe(1);
  expect((await memory()).lastSyncReport).toBeNull();
  expect(readFileSync(victim, 'utf8')).toBe('PRECIOUS');
});

it('an ambiguous visible link preserves its possible imported subtree', async () => {
  const row = await db.node.create({ data: { memoryId, loc: 'LICENSE:child', name: 'kept', ownerRepo: 'synthetic/checkout-fixture' } });
  const victim = sentinel();
  publishFixture(seed => {
    symlinkSync(victim, join(seed, 'LICENSE'));
    writeFileSync(join(seed, 'healthy.md'), '---\nname: Healthy\n---\nordinary');
  });
  expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
  expect(await db.node.findUnique({ where: { id: row.id } })).not.toBeNull();
  expect(await db.node.count({ where: { memoryId, loc: 'healthy' } })).toBe(1);
  expect(JSON.parse((await memory()).lastSyncReport!)).toMatchObject({ version: 1, outcome: 'unknown', entries: [] });
  expect(readFileSync(victim, 'utf8')).toBe('PRECIOUS');
});


it('first clone provisions nested configured roots through an existing operator alias', async () => {
  const container = env.root;
  const alias = join(container, 'parent-alias');
  symlinkSync(container, alias);
  env.root = join(alias, 'fresh', 'graphs');
  try {
    const row = await parent();
    await incremental(row);
    expect(git(env.bare, 'show', 'main:a.md')).toContain('parent');
    expect(existsSync(join(container, 'fresh', 'graphs', 'checkout-fixture-org', 'fixture', '.git'))).toBe(true);
  } finally { env.root = container; }
});

it('a dangling configured-root alias is refused without creating its target', async () => {
  const container = env.root;
  const target = join(container, 'must-not-create');
  const alias = join(container, 'dangling-root');
  symlinkSync(target, alias);
  env.root = alias;
  try {
    const row = await parent();
    await incremental(row);
    expect(existsSync(target)).toBe(false);
    expect(await db.gitMirrorObligation.count({ where: { memoryId, nodeId: row.id, state: 'FAILED' } })).toBe(1);
  } finally { env.root = container; }
});


it.each(['sync', 'bulk'] as const)('%s provisions the configured root for an ordinary first operation', async route => {
  publishFixture(seed => writeFileSync(join(seed, 'healthy.md'), '---\nname: Healthy\n---\nordinary'));
  if (route === 'bulk') await parent();
  rmSync(env.root, { recursive: true, force: true });
  if (route === 'sync') {
    expect((await syncGraphFromGithub(await memory())).error).toBeUndefined();
    expect(await db.node.count({ where: { memoryId, loc: 'healthy' } })).toBe(1);
  } else {
    const result = await pushMemoryToGit(memoryId);
    expect(result.error).toBeUndefined();
    expect(result.nodeCount).toBe(1);
    expect(git(env.bare, 'show', 'main:a.md')).toContain('parent');
  }
  expect(existsSync(join(checkout(), '.git'))).toBe(true);
});


it('preflights all move destinations before removing either old path', async () => {
  const victim = sentinel();
  publishFixture(seed => {
    writeFileSync(join(seed, 'old-first.md'), 'FIRST-ORIGINAL');
    writeFileSync(join(seed, 'old-second.md'), 'SECOND-ORIGINAL');
    symlinkSync(victim, join(seed, 'new-second.md'));
  });
  mkdirSync(join(env.root, 'checkout-fixture-org'), { recursive: true });
  git(env.root, 'clone', env.bare, checkout());
  const first = await db.node.create({ data: { memoryId, loc: 'new-first', name: 'first', content: 'new-first-content' } });
  const second = await db.node.create({ data: { memoryId, loc: 'new-second', name: 'second', content: 'new-second-content' } });
  const tip = git(env.bare, 'rev-parse', 'main');
  await mirrorNodeMoveToGit(db, {
    srcMemoryId: memoryId, destMemoryId: memoryId,
    moved: [{ id: first.id, previousLoc: 'old-first' }, { id: second.id, previousLoc: 'old-second' }],
  });
  expect(readFileSync(join(checkout(), 'old-first.md'), 'utf8')).toBe('FIRST-ORIGINAL');
  expect(readFileSync(join(checkout(), 'old-second.md'), 'utf8')).toBe('SECOND-ORIGINAL');
  expect(existsSync(join(checkout(), 'new-first.md'))).toBe(false);
  expect(readFileSync(victim, 'utf8')).toBe('PRECIOUS');
  expect(git(env.bare, 'rev-parse', 'main')).toBe(tip);
  expect(await db.gitMirrorObligation.count({ where: { memoryId, state: 'FAILED' } })).toBeGreaterThan(0);
});


it.each(['incremental', 'bulk'] as const)('%s preserves a user directory named README.md', async route => {
  publishFixture(seed => {
    mkdirSync(join(seed, 'a', 'README.md'), { recursive: true });
    writeFileSync(join(seed, 'a', 'README.md', 'keep.txt'), 'USER-CONTENT');
  });
  const row = await parent();
  if (route === 'incremental') await incremental(row);
  else expect(await pushMemoryToGit(memoryId)).toMatchObject({ nodeCount: 1 });
  expect(git(env.bare, 'show', 'main:a/README.md/keep.txt')).toBe('USER-CONTENT');
  expect(git(env.bare, 'show', 'main:a.md')).toContain('parent');
});


it.each(['incremental', 'bulk'] as const)('%s still removes an ordinary obsolete README file', async route => {
  publishFixture(seed => {
    mkdirSync(join(seed, 'a'));
    writeFileSync(join(seed, 'a', 'README.md'), 'obsolete');
  });
  const row = await parent();
  if (route === 'incremental') await incremental(row);
  else expect(await pushMemoryToGit(memoryId)).toMatchObject({ nodeCount: 1 });
  expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main').split('\n')).not.toContain('a/README.md');
  expect(git(env.bare, 'show', 'main:a.md')).toContain('parent');
});
