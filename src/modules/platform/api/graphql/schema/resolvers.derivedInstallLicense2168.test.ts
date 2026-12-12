/** #2168 security regressions. Three-org fixture adapted from Riana's private
 * review reproduction; committed assertions and controls are the author's. */
import { beforeEach, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant, createDbAgentSubscription, createDbAgentImport } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { loadOfferedMemberRoles } from '../../../lib/memberRoles.js';
import { appContextIfReadable, appScopeMemoryIds, readableScopesWhere } from '../../../../core/lib/scopes.js';
import { listAppInstallations, resolveAppInstallation, resolveUnfilteredAppInstallation } from '../../../lib/appInstallations.js';
import { canReadMemory, canWriteToMemory, filterReadableMemoryIds } from '../../../../core/mcp/access-control.js';
import { getAppMemoryAccess } from '../../../lib/auth/appIdFold.js';
import { locateTeamAgent } from './resolvers.worker.js';
import { chatCarrierApps } from './agentChatAccess.js';
import { hasAppRelationship } from '../../../lib/auth/appRelationship.js';
import { isAgentInstalled, isAgentInstalledAndLicensed } from '../../../lib/appAgent.js';
import { compileBootPrompt } from './compileBootPrompt.js';
import { mintAppRun } from '../../../jobs/appRuns.js';
import { assertManualRunAllowed } from './resolvers.appRun.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const M = resolvers.Mutation as any;
const org = (name: string) => db.organization.create({ data: { name, urn: `license-${generateId().toLowerCase()}.example` } });
const user = () => db.user.create({ data: { handle: `license-${generateId()}`, roles: ['READER'] } });
let holder: {id:string}, owner: {id:string}, target: {id:string}, app: {id:string}, admin: {id:string}, stranger: {id:string}, entry: string;
const ctx = (): Context => ({ db, userId: admin.id, roles: ['READER'] });
beforeEach(async () => {
  await cleanDb(db);
  const importerOrg = await org('Importer');
  owner = await org('Target'); holder = await org('Holder');
  admin = await user(); stranger = await user();
  for (const organizationId of [owner.id, importerOrg.id, holder.id])
    await db.orgMember.create({ data: { organizationId, userId: admin.id, role: 'ADMIN' } });
  target = await M.createAgent({}, {orgRef:owner.id,name:'Target',personaRole:'reviewer'},ctx());
  const parent = await M.createAgent({}, {orgRef:importerOrg.id,name:'Parent',personaRole:'suite'},ctx());
  await serveAgentBootPrompt(db,target.id,'PRIVATE TARGET PROMPT');
  await serveAgentBootPrompt(db,parent.id,'PARENT PROMPT');
  await createDbAgentOrgGrant(db,importerOrg.id,target.id);
  await createDbAgentOrgGrant(db,holder.id,parent.id);
  await createDbAgentImport(db,parent.id,target.id);
  ({app} = await createDbAppWithKey(db,'License app',holder.id));
  await db.app.update({where:{id:app.id},data:{createUserPermission:'IMPLICIT'}});
  await db.appAgent.create({data:{appId:app.id,agentId:parent.id}});
  const memory = await db.memory.create({data:{name:'Entry',urn:`${holder.id}:entry`,class:'app',appId:app.id,organizationId:holder.id}});
  await db.node.create({data:{memoryId:memory.id,loc:'flow:entry',name:'Entry',content:'Run',nodeType:'record'}});
  entry = `hrn:node:${holder.id}:entry:flow:entry`;
  expect(await resolveUnfilteredAppInstallation(db,app.id,target.id)).not.toBeNull();
  expect(await isAgentInstalledAndLicensed(db,app.id,target.id)).toBe(false);
});
const mint = () => mintAppRun(db,{owner:{organizationId:holder.id},appId:app.id,agentId:target.id,triggerKind:'MANUAL',entryNodeUrn:entry,publish:false});
const session = () => M.startAgentSession({}, {agentRef:target.id,externalUserId:'synthetic'}, {db,appId:app.id,organizationId:holder.id,roles:[]} as Context);
it('mint refuses an unlicensed derived Agent before a run or served prompt is written',async()=>{
  const prompts = await db.servedPrompt.count();
  await expect(mint()).rejects.toMatchObject({code:'AGENT_NOT_INSTALLED'});
  expect(await db.appRun.count()).toBe(0);
  expect(await db.servedPrompt.count()).toBe(prompts);
});
it('manual run selection refuses the same unlicensed derived Agent',async()=>{
  await expect(assertManualRunAllowed(ctx(),{appRef:app.id,entryNodeUrn:entry,agentRef:target.id})).rejects.toMatchObject({extensions:{code:'BAD_USER_INPUT'}});
  expect(await db.appRun.count()).toBe(0);
});
it('an App key cannot provision a session or foreign personal memory through an unlicensed import',async()=>{
  const memories = await db.memory.count(); const users = await db.user.count();
  await expect(session()).rejects.toMatchObject({extensions:{code:'FORBIDDEN'}});
  expect(await db.session.count()).toBe(0);
  expect(await db.memory.count()).toBe(memories);
  expect(await db.user.count()).toBe(users);
});
it('a subscription to an unlicensed derived Agent is not an App relationship',async()=>{
  expect(await hasAppRelationship(db,app.id,stranger.id)).toBe(false);
  await createDbAgentSubscription(db,stranger.id,target.id);
  await expect(hasAppRelationship(db,app.id,stranger.id)).resolves.toBe(false);
});
it('the App holder own live grant admits mint and session, and revocation closes both again',async()=>{
  await createDbAgentOrgGrant(db,holder.id,target.id);
  expect(await isAgentInstalledAndLicensed(db,app.id,target.id)).toBe(true);
  const run = await mint(); expect(run.agentId).toBe(target.id);
  expect(await db.servedPrompt.findFirst({where:{runId:run.id}})).not.toBeNull();
  expect(await session()).toMatchObject({agentId:target.id});
  await db.agentOrgGrant.update({where:{orgId_agentId:{orgId:holder.id,agentId:target.id}},data:{revokedAt:new Date()}});
  await expect(mint()).rejects.toMatchObject({code:'AGENT_NOT_INSTALLED'});
  await expect(session()).rejects.toMatchObject({extensions:{code:'FORBIDDEN'}});
});

it.each(['roles','scope'] as const)('unlicensed derived Agents confer no %s authority',async(surface)=>{
  await db.agent.update({where:{id:target.id},data:{installationPolicy:{memberRoles:['foreign-role']}}});
  const offered=async()=>surface==='roles'?(await loadOfferedMemberRoles(db,app.id)).roles:(await appContextIfReadable(ctx(),app.id))!.agentIds;
  const value=surface==='roles'?'foreign-role':target.id;
  expect(await offered()).not.toContain(value);
  await createDbAgentOrgGrant(db,holder.id,target.id);
  expect(await offered()).toContain(value);
});

it('scoped FIT6637143908: a licensed derived subscription counts as an App relationship',async()=>{
  await createDbAgentSubscription(db,stranger.id,target.id);
  await createDbAgentOrgGrant(db,holder.id,target.id);
  expect(await hasAppRelationship(db,app.id,stranger.id)).toBe(true);
});

it.each(['inactive','revoked','expired'] as const)('same-org derived entries cannot use a retained %s grant',async(state)=>{
 await db.agent.update({where:{id:target.id},data:{organizationId:holder.id,installationPolicy:{memberRoles:['foreign-role']}}});
 await createDbAgentSubscription(db,stranger.id,target.id);
 await createDbAgentOrgGrant(db,holder.id,target.id);
 expect(await isAgentInstalledAndLicensed(db,app.id,target.id)).toBe(true);
 await db.agentOrgGrant.update({where:{orgId_agentId:{orgId:holder.id,agentId:target.id}},data:
  state==='inactive'?{activatedAt:null}:state==='revoked'?{revokedAt:new Date()}:{expiresAt:new Date(0)}});
 expect(await resolveUnfilteredAppInstallation(db,app.id,target.id)).not.toBeNull();
 expect(await isAgentInstalledAndLicensed(db,app.id,target.id)).toBe(false);
 expect(await hasAppRelationship(db,app.id,stranger.id)).toBe(false);
 expect((await loadOfferedMemberRoles(db,app.id)).roles).not.toContain('foreign-role');
 expect((await appContextIfReadable(ctx(),app.id))!.agentIds).not.toContain(target.id);
 await expect(mint()).rejects.toMatchObject({code:'AGENT_NOT_INSTALLED'});
 await expect(session()).rejects.toMatchObject({extensions:{code:'FORBIDDEN'}});
});

// Operation doors historically accept a physical ROW without an App-holder
// license. The same target reached only by an import must not inherit that.
it.each(['mint', 'manual', 'session'] as const)('preserves physical ROW membership at the %s operation door', async (surface) => {
  const call = () => surface === 'mint' ? mint() : surface === 'manual'
    ? assertManualRunAllowed(ctx(), {appRef:app.id,entryNodeUrn:entry,agentRef:target.id}) : session();
  await expect(call()).rejects.toBeDefined();
  await db.appAgent.create({data:{appId:app.id,agentId:target.id}});
  expect(await isAgentInstalledAndLicensed(db,app.id,target.id)).toBe(false);
  await expect(call()).resolves.toMatchObject({agentId:target.id});
});

// #2168 changes the installation source, not mint's pre-existing subscriber
// lifecycle predicate. Shared manual/trigger relationship gates stay stricter.
it.each(['unactivated', 'expired'] as const)('preserves mint subscriber semantics for a physical ROW with an %s subscription', async (state) => {
  await db.appAgent.create({data:{appId:app.id,agentId:target.id}});
  await createDbAgentSubscription(db,stranger.id,target.id);
  await db.agentSubscription.updateMany({where:{userId:stranger.id,agentId:target.id},data:
    state === 'unactivated' ? {activatedAt:null} : {expiresAt:new Date(0)}});
  expect(await hasAppRelationship(db,app.id,stranger.id)).toBe(false);
  const run = await mintAppRun(db,{owner:{organizationId:holder.id},appId:app.id,agentId:target.id,userId:stranger.id,
    triggerKind:'MANUAL',entryNodeUrn:entry,publish:false});
  expect(run.userId).toBe(stranger.id);
  await db.agentSubscription.updateMany({where:{userId:stranger.id,agentId:target.id},data:{revokedAt:new Date()}});
  await expect(mintAppRun(db,{owner:{organizationId:holder.id},appId:app.id,agentId:target.id,userId:stranger.id,
    triggerKind:'MANUAL',entryNodeUrn:entry,publish:false})).rejects.toMatchObject({code:'RELATIONSHIP_MISSING'});
});

it('mint on-behalf membership uses the App holder license for DERIVED entries without tightening subscriber activation', async () => {
  await createDbAgentSubscription(db,stranger.id,target.id);
  await db.agentSubscription.updateMany({where:{userId:stranger.id,agentId:target.id},data:{activatedAt:null}});
  const installedParent = await db.appAgent.findFirstOrThrow({where:{appId:app.id},select:{agentId:true}});
  const input = {owner:{organizationId:holder.id},appId:app.id,agentId:installedParent.agentId,userId:stranger.id,triggerKind:'MANUAL' as const,
    entryNodeUrn:entry,publish:false};
  await expect(mintAppRun(db,input)).rejects.toMatchObject({code:'RELATIONSHIP_MISSING'});
  await createDbAgentOrgGrant(db,holder.id,target.id);
  await expect(mintAppRun(db,input)).resolves.toMatchObject({userId:stranger.id});
  await db.agentSubscription.updateMany({where:{userId:stranger.id,agentId:target.id},data:{revokedAt:new Date()}});
  await expect(mintAppRun(db,input)).rejects.toMatchObject({code:'RELATIONSHIP_MISSING'});
});

it('default installation readers exclude unlicensed DERIVED entries and admit their own live license', async () => {
  expect(await isAgentInstalled(db,app.id,target.id)).toBe(false);
  expect(await resolveAppInstallation(db,app.id,target.id)).toBeNull();
  expect((await listAppInstallations(db,app.id)).map(row=>row.agentId)).not.toContain(target.id);
  await createDbAgentOrgGrant(db,holder.id,target.id);
  expect(await isAgentInstalled(db,app.id,target.id)).toBe(true);
  expect((await listAppInstallations(db,app.id)).map(row=>row.agentId)).toContain(target.id);
});

it('the App member config picker uses licensed derived membership', async () => {
  await db.appMember.create({data:{appId:app.id,userId:stranger.id,role:'member'}});
  const memberCtx = {db,userId:stranger.id,roles:['READER']} as Context;
  const query = () => (resolvers.Query as any).resolveAiServiceConfigs({}, {appRef:app.id,agentRef:target.id}, memberCtx);
  await expect(query()).rejects.toMatchObject({code:'AGENT_NOT_FOUND'});
  await createDbAgentOrgGrant(db,holder.id,target.id);
  await expect(query()).resolves.toEqual(expect.any(Array));
});

it('legacy personal memory read, write and batch gates reject unlicensed derived membership', async () => {
  await createDbAgentSubscription(db,stranger.id,target.id);
  const memory = await db.memory.create({data:{name:'Legacy',urn:`${generateId().toLowerCase()}:legacy`,class:'personal',
    userId:stranger.id,userMemoryOfAgentId:target.id,organizationId:owner.id}});
  const auth = {userId:stranger.id,appId:app.id,roles:['READER' as const]};
  const check = async (allowed:boolean) => {
    expect(await canReadMemory(db,auth,memory.id)).toBe(allowed);
    expect(await canWriteToMemory(db,auth,memory.id)).toBe(allowed);
    expect((await filterReadableMemoryIds(db,auth,[memory.id])).has(memory.id)).toBe(allowed);
  };
  await check(false);
  await createDbAgentOrgGrant(db,holder.id,target.id);
  await check(true);
});

it('unlicensed imports cannot become the inferred Team Agent or create role ambiguity', async () => {
  const imported = await db.agent.findUniqueOrThrow({where:{id:target.id}});
  await db.node.create({data:{memoryId:imported.systemMemoryId!,loc:'roles',name:'Roles',content:'roles'}});
  await expect(locateTeamAgent(ctx(),app.id,null)).rejects.toMatchObject({extensions:{code:'TEAM_AGENT_NOT_FOUND'}});
  const physical = await db.appAgent.findFirstOrThrow({where:{appId:app.id},include:{agent:true}});
  await db.node.create({data:{memoryId:physical.agent.systemMemoryId!,loc:'roles',name:'Roles',content:'roles'}});
  await expect(locateTeamAgent(ctx(),app.id,null)).resolves.toMatchObject({id:physical.agentId});
  await createDbAgentOrgGrant(db,holder.id,target.id);
  await expect(locateTeamAgent(ctx(),app.id,null)).rejects.toMatchObject({extensions:{code:'TEAM_AGENT_AMBIGUOUS'}});
});

it('the default manual-run Agent ignores unlicensed derived candidates', async () => {
  const physical = await db.appAgent.findFirstOrThrow({where:{appId:app.id}});
  await expect(assertManualRunAllowed(ctx(),{appRef:app.id,entryNodeUrn:entry})).resolves.toMatchObject({agentId:physical.agentId});
  await createDbAgentOrgGrant(db,holder.id,target.id);
  await expect(assertManualRunAllowed(ctx(),{appRef:app.id,entryNodeUrn:entry})).rejects.toMatchObject({extensions:{code:'RUN_AGENT_REQUIRED'}});
});

it('retained own-org derived grants control memory folds, carrier reach and both scope readers', async () => {
  const own = await M.createAgent({}, {orgRef:holder.id,name:'Own',personaRole:'own'},ctx());
  const physical = await db.appAgent.findFirstOrThrow({where:{appId:app.id},include:{agent:true}});
  await createDbAgentOrgGrant(db,physical.agent.organizationId!,own.id);
  await createDbAgentImport(db,physical.agentId,own.id,{position:101});
  await createDbAgentOrgGrant(db,holder.id,own.id);
  const memory = await db.memory.create({data:{name:'Scoped',urn:`${generateId().toLowerCase()}:scoped`,class:'knowledge',
    organizationId:holder.id,visibility:'ORGANIZATION'}});
  await db.agentMemoryItem.create({data:{agentId:own.id,memoryId:memory.id,role:'read'}});
  const scope = await db.scope.create({data:{name:'own-scope',agentId:own.id}});
  const keyCtx = {db,appId:app.id,organizationId:holder.id,roles:[]} as Context;
  const ownRow = await db.agent.findUniqueOrThrow({where:{id:own.id}});
  const check = async (allowed:boolean) => {
    expect((await getAppMemoryAccess(db,app.id,{allAgents:true,includeTeamSpace:false,credentialOnly:true})).has(ownRow.systemMemoryId!)).toBe(allowed);
    expect((await getAppMemoryAccess(db,app.id,{allAgents:true,includeTeamSpace:false,credentialOnly:false})).has(memory.id)).toBe(allowed);
    expect((await chatCarrierApps(keyCtx,own.id)).length>0).toBe(allowed);
    expect((await appScopeMemoryIds(db,app.id)).includes(memory.id)).toBe(allowed);
    const visible = await db.scope.findMany({where:await readableScopesWhere(keyCtx,[]),select:{id:true}});
    expect(visible.some(row=>row.id===scope.id)).toBe(allowed);
  };
  await check(true);
  await db.agentOrgGrant.update({where:{orgId_agentId:{orgId:holder.id,agentId:own.id}},data:{revokedAt:new Date()}});
  await check(false);
});

it('teamRoles indexes only licensed derived role Agents', async () => {
  const physical = await db.appAgent.findFirstOrThrow({where:{appId:app.id},include:{agent:true}});
  await db.node.create({data:{memoryId:physical.agent.systemMemoryId!,loc:'roles:reviewer',name:'Reviewer',content:'review'}});
  const query = () => (resolvers.Query as any).teamRoles({}, {appRef:app.id,teamAgentRef:physical.agentId},ctx());
  const before = await query();
  expect(before.items.find((row:any)=>row.role==='reviewer').roleAgent).toBeNull();
  await createDbAgentOrgGrant(db,holder.id,target.id);
  const after = await query();
  expect(after.items.find((row:any)=>row.role==='reviewer').roleAgent.id).toBe(target.id);
});

it('unlicensed matching imports neither appear in role ambiguity nor prevent a licensed cast', async () => {
  const physical = await db.appAgent.findFirstOrThrow({where:{appId:app.id},include:{agent:true}});
  const second = await M.createAgent({}, {orgRef:owner.id,name:'Second',personaRole:'reviewer'},ctx());
  await createDbAgentOrgGrant(db,physical.agent.organizationId!,second.id);
  await createDbAgentImport(db,physical.agentId,second.id,{position:101});
  await expect(M.castWorker({}, {appRef:app.id,role:'reviewer',name:'Selected'},ctx()))
    .rejects.toMatchObject({extensions:{code:'WORKER_AGENT_NOT_FOUND'}});
  await createDbAgentOrgGrant(db,holder.id,target.id);
  await expect(M.castWorker({}, {appRef:app.id,role:'reviewer',name:'Selected'},ctx()))
    .resolves.toMatchObject({agentId:target.id});
});

it('an explicit derived cast validates its license before role-mismatch metadata',async()=>{
  const input={appRef:app.id,agentRef:target.id,role:'other-role',name:'CheckedRole'};
  await expect(M.castWorker({},input,ctx())).rejects.toMatchObject({extensions:{code:'WORKER_AGENT_NOT_INSTALLED'}});
  await createDbAgentOrgGrant(db,holder.id,target.id);
  await expect(M.castWorker({},input,ctx())).rejects.toMatchObject({extensions:{code:'WORKER_ROLE_OVERRIDE_REFUSED'}});
});

/** Ruling 0234 / cor:agt:040:15 S8: membership without a grant is not customisation authority. */
it.each(['missing', 'revoked', 'expired', 'unactivated'] as const)(
  '#3476 customisation of an unlicensed DERIVED Agent (%s) is typed and writes nothing',
  async (state) => {
    if (state !== 'missing') {
      await createDbAgentOrgGrant(db, holder.id, target.id);
      await db.agentOrgGrant.update({
        where: { orgId_agentId: { orgId: holder.id, agentId: target.id } },
        data: state === 'revoked' ? { revokedAt: new Date() }
          : state === 'expired' ? { expiresAt: new Date('2000-01-01') }
          : { activatedAt: null },
      });
    }
    const snapshot = async () => ({
      memories: await db.memory.count(), nodes: await db.node.count(),
      revisions: await db.nodeRevision.count(), customisations: await db.appAgentCustomization.count(),
    });
    const before = await snapshot();
    await expect(M.createNode({}, {
      input: { install: { appRef: app.id, agentRef: target.id }, loc: 'custom:3476', name: 'No write', content: 'refused' },
    }, ctx())).rejects.toMatchObject({ extensions: { code: 'AGENT_ORG_GRANT_REQUIRED' } });
    expect(await snapshot()).toEqual(before);
    expect(await db.memory.count({ where: { appId: app.id, installOfAgentId: target.id } })).toBe(0);
  },
);

it('#3476 an active grant permits the same DERIVED customisation without a physical install row', async () => {
  await createDbAgentOrgGrant(db, holder.id, target.id);
  const written = await M.createNode({}, {
    input: { install: { appRef: app.id, agentRef: target.id }, loc: 'custom:3476', name: 'Allowed', content: 'customised' },
  }, ctx());
  expect(written).toMatchObject({ loc: 'custom:3476', content: 'customised' });
  expect(await db.memory.findUniqueOrThrow({ where: { id: written.memoryId } }))
    .toMatchObject({ appId: app.id, installOfAgentId: target.id, isInstallMemory: true });
  expect(await db.appAgent.count({ where: { appId: app.id, agentId: target.id } })).toBe(0);
});

it('#3476 an absent Agent still answers AGENT_NOT_INSTALLED before writes (S9)', async () => {
  await db.agentImport.deleteMany({ where: { importedAgentId: target.id } });
  const before = { memories: await db.memory.count(), nodes: await db.node.count() };
  await expect(M.createNode({}, {
    input: { install: { appRef: app.id, agentRef: target.id }, loc: 'custom:3476', name: 'Absent', content: 'no write' },
  }, ctx())).rejects.toMatchObject({ extensions: { code: 'AGENT_NOT_INSTALLED' } });
  expect({ memories: await db.memory.count(), nodes: await db.node.count() }).toEqual(before);
});


it.each(['ROW', 'DERIVED'] as const)('#3476 compile keeps its existing missing-grant refusal for %s, without writes', async kind => {
  if (kind === 'ROW') await db.appAgent.create({ data: { appId: app.id, agentId: target.id } });
  const agent = await db.agent.findUniqueOrThrow({ where: { id: target.id } });
  await db.node.create({ data: { memoryId: agent.systemMemoryId!, loc: 'boot:source', name: 'Source', content: 'Compile source', role: 'boot-prompt' } });
  const before = { memories: await db.memory.count(), nodes: await db.node.count(), revisions: await db.nodeRevision.count(), grants: await db.agentOrgGrant.count() };
  await expect(compileBootPrompt(ctx(), { kind: 'APP_AGENT', appId: app.id, agentId: target.id }))
    .rejects.toMatchObject({ extensions: { code: 'BOOT_PROMPT_INCLUDE_UNAVAILABLE' } });
  expect({ memories: await db.memory.count(), nodes: await db.node.count(), revisions: await db.nodeRevision.count(), grants: await db.agentOrgGrant.count() }).toEqual(before);
});


it('#3476 preserves the physical ROW customisation door without adding the DERIVED refusal', async () => {
  await db.appAgent.create({ data: { appId: app.id, agentId: target.id } });
  const written = await M.createNode({}, {
    input: { install: { appRef: app.id, agentRef: target.id }, loc: 'custom:row3476', name: 'Physical', content: 'physical baseline' },
  }, ctx());
  expect(written).toMatchObject({ loc: 'custom:row3476', content: 'physical baseline' });
});


it('#3476 licensed DERIVED compile still succeeds through the unchanged compile door', async () => {
  await createDbAgentOrgGrant(db, holder.id, target.id);
  const agent = await db.agent.findUniqueOrThrow({ where: { id: target.id } });
  await db.node.create({ data: { memoryId: agent.systemMemoryId!, loc: 'boot:source', name: 'Source', content: 'Compile control', role: 'boot-prompt' } });
  const compiled = await compileBootPrompt(ctx(), { kind: 'APP_AGENT', appId: app.id, agentId: target.id });
  expect(await db.node.findUniqueOrThrow({ where: { id: compiled.nodeId } })).toMatchObject({ content: 'Compile control', nodeType: 'system', role: 'prompt.boot.compiled' });
});

it('#3476 physical ROW compile still reports a retired target after permission', async () => {
  await db.appAgent.create({ data: { appId: app.id, agentId: target.id } });
  await db.agent.update({ where: { id: target.id }, data: { deletedAt: new Date() } });
  const before = { memories: await db.memory.count(), nodes: await db.node.count() };
  await expect(compileBootPrompt(ctx(), { kind: 'APP_AGENT', appId: app.id, agentId: target.id }))
    .rejects.toMatchObject({ extensions: { code: 'BOOT_PROMPT_TARGET_RETIRED' } });
  expect({ memories: await db.memory.count(), nodes: await db.node.count() }).toEqual(before);
});

it('#3476 a non-manager participant gets no typed grant disclosure and writes nothing', async () => {
  await db.appMember.create({ data: { appId: app.id, userId: stranger.id, role: 'member' } });
  const before = { memories: await db.memory.count(), nodes: await db.node.count() };
  await expect(M.createNode({}, {
    input: { install: { appRef: app.id, agentRef: target.id }, loc: 'custom:3476', name: 'Unmanaged', content: 'no write' },
  }, { db, userId: stranger.id, roles: ['READER'] } as Context))
    .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  expect({ memories: await db.memory.count(), nodes: await db.node.count() }).toEqual(before);
});
