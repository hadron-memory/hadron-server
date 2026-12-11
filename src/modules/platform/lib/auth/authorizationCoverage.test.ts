/** #1551 source ratchet: every named authority writer enters the anchor helper. */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirsOf } from '../../../../shared/test/layout.js';
import { execFileSync } from 'node:child_process';
import * as ts from 'typescript';

const DIRECT = [
  ['resolvers.mutation.appMemory.ts', 'createAppMemory'], // #2661: new app-class authority writer.
  ['resolvers.mutation.org.ts', 'updateUserRoles'],
  ['resolvers.mutation.org.ts', 'createUserInvitation'],
  ['resolvers.mutation.org.ts', 'acceptInvitation'],
  ['resolvers.mutation.org.ts', 'addOrgMember'],
  ['resolvers.mutation.org.ts', 'updateOrgMember'],
  ['resolvers.mutation.memory.ts', 'createMemoryShare'],
  ['resolvers.mutation.memory.ts', 'updateMemoryShareRole'],
  ['resolvers.mutation.memory.ts', 'addMemoryMember'],
  ['resolvers.mutation.memory.ts', 'updateMemoryMemberRole'],
  ['resolvers.principalGrant.ts', 'createPrincipalGrant'],
  ['resolvers.connectionGrant.ts', 'createConnectionGrant'],
  ['resolvers.mutation.agent.ts', 'createAgentOrgGrant'],
  ['resolvers.mutation.app.ts', 'createAppKey'],
  ['resolvers.mutation.app.ts', 'regenerateAppKey'],
  ['resolvers.mutation.app.ts', 'createUserApiKey'],
  ['resolvers.appRun.ts', 'createAgentWebhook'],
  ['resolvers.appRun.ts', 'rotateAgentWebhook'],
  ['resolvers.appRun.ts', 'updateAgentSchedule'], // #1643: persisted run-as identity edits are authority writes.
  ['resolvers.mutation.agentMemory.ts', 'addMemoryToAgent'],
  ['resolvers.mutation.agentMemory.ts', 'updateAgentMemoryRole'],
  ['resolvers.mutation.memory.ts', 'createMemorySubscription'],
  ['resolvers.mutation.memoryTransfer.ts', 'transferMemoryOwnership'],
  ['resolvers.impersonation.ts', 'startImpersonation'],
  ['resolvers.mutation.app.ts', 'ensureAppMember'],
  // #1573: the indirect authority writers, now anchored.
  ['resolvers.mutation.app.ts', 'createApp'],
  ['resolvers.mutation.app.ts', 'joinApp'],
  ['resolvers.mutation.chat.ts', 'startChat'],
  // #2458: changing a worker's agent provisions a missing same-org grant (via provisionCastGrants, #2917), inside withAuthorizedTx.
  ['resolvers.worker.ts', 'changeWorkerAgent'],
] as const;

// These public mutations deliberately delegate to one shared implementation.
// Keeping the exact delegate here prevents a second bare write being added.
const DELEGATED = [
  ['resolvers.mutation.app.ts', 'installAgentIntoApp', 'installAgentIntoAppCore'],
  ['resolvers.mutation.app.ts', 'addAgentToApp', 'installAgentIntoAppCore'],
] as const;

// Writes that look like grants but mint none. #1573 moved createApp and
// startChat out of this list into DIRECT (anchored). Keep the count, so a new
// indirect writer changes this ratchet instead of silently joining it.
const EXEMPT = [
  { file: 'resolvers.mutation.org.ts', name: 'inviteUser', callee: 'ctx.db.userInvitation.create', count: 1,
    why: 'A referral invitation has no organization and cannot mint an OrgMember.' },
] as const;

// #1573: App-scoped memory writers delegate to ONE anchored helper.
const APP_MEMORY_DELEGATED = ['createMemoryInApp'] as const;
// #5185: the link doors take their own anchors (App, its owner, the memory and its owners) straight through withAuthorizedTx.
const APP_MEMORY_LINK_DOORS = ['attachMemoryToApp', 'detachMemoryFromApp'] as const;

function mutationBody(file: string, name: string): ts.Node {
  const path = dirsOf('api/graphql/schema').map((dir) => `${dir}/${file}`).find((candidate) => existsSync(candidate)) ?? `src/api/graphql/schema/${file}`;
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  let found: ts.Node | undefined;
  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === name) found = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!found) throw new Error(`Missing mutation ${file}#${name}`);
  return found;
}

function calls(node: ts.Node, callee: string): boolean {
  let found = false;
  function visit(child: ts.Node): void {
    if (ts.isCallExpression(child) && child.expression.getText() === callee) found = true;
    ts.forEachChild(child, visit);
  }
  visit(node);
  return found;
}

function callCount(node: ts.Node, callee: string): number {
  let count = 0;
  function visit(child: ts.Node): void {
    if (ts.isCallExpression(child) && child.expression.getText() === callee) count++;
    ts.forEachChild(child, visit);
  }
  visit(node);
  return count;
}

describe('#1551 authority writer ratchet', () => {
  it('every directly handled grant mutation uses the shared anchor transaction', () => {
    const missing = DIRECT.filter(([file, name]) => {
      const body = mutationBody(file, name);
      return !calls(body, 'withAuthorizedTx') && !calls(body, 'withAuthorizedMemoryTx');
    });
    expect(missing).toEqual([]);
  });

  it('delegated install mutations retain the one anchored implementation', () => {
    const missing = DELEGATED.filter(([file, name, core]) => !calls(mutationBody(file, name), core));
    expect(missing).toEqual([]);
    const helper = readFileSync('src/modules/platform/api/graphql/schema/resolvers.helpers.agentInstall.ts', 'utf8');
    expect(helper.slice(helper.indexOf('export async function installAgentIntoAppCore'),
      helper.indexOf('export async function uninstallAgentFromAppCore'))).toContain('withAuthorizedTx(');
  });

  it('App-scoped memory writers go through the one anchored helper (#1573)', () => {
    const missing = APP_MEMORY_DELEGATED.filter((name) =>
      !calls(mutationBody('resolvers.mutation.appMemory.ts', name), 'withAppMemoryAuthorityTx'));
    expect(missing).toEqual([]);
    expect(APP_MEMORY_LINK_DOORS.filter((name) =>
      !calls(mutationBody('resolvers.mutation.appMemory.ts', name), 'withAuthorizedTx'))).toEqual([]);
    const src = readFileSync('src/modules/platform/api/graphql/schema/resolvers.mutation.appMemory.ts', 'utf8');
    const helper = src.slice(src.indexOf('async function withAppMemoryAuthorityTx'), src.indexOf('export const appMemoryMutations'));
    expect(helper).toContain('withAuthorizedTx(');
  });

  it('out-of-scope indirect grant writers have an explicit, current inventory', () => {
    for (const exception of EXEMPT) {
      expect(exception.why.length).toBeGreaterThan(20);
      expect(callCount(mutationBody(exception.file, exception.name), exception.callee),
        `${exception.file}#${exception.name}: ${exception.why}`).toBe(exception.count);
    }
    const expectedByFile = new Map([
      ['resolvers.mutation.agent.ts', 1],
      ['resolvers.mutation.app.ts', 3],
      ['resolvers.mutation.chat.ts', 1],
      ['resolvers.helpers.agentInstall.ts', 2],
      ['resolvers.worker.ts', 2], // #2906 castWorker + #2917 changeWorkerAgent, via provisionCastGrants (changeWorkerAgent is in DIRECT)
    ]);
    const files = execFileSync('git', ['ls-files', ...dirsOf('api/graphql/schema').map((dir) => `${dir}/resolvers*.ts`)], { encoding: 'utf8' })
      .split('\n').filter((file) => file && !file.endsWith('.test.ts'));
    const actual = new Map<string, number>();
    for (const file of files) {
      const count = [...readFileSync(file, 'utf8').matchAll(/\b(?:ensureAgent(?:OrgGrant|Subscription)|provisionCastGrants)\(/g)].length;
      if (count) actual.set(file.slice(file.lastIndexOf('/') + 1), count);
    }
    expect([...actual].sort()).toEqual([...expectedByFile].sort());
  });
});
