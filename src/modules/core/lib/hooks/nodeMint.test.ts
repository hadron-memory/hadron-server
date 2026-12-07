/**
 * #6153 — the mint is `core`'s, and the modules above it check through one hook (`beforeNodesMinted`).
 *
 * These pins use `core` alone (no composed resolver map), so what registers is what a test registers: the hook's
 * order, its two steps, a handler that refuses, the place of a handler's findings in the report, and what the mint
 * does with no handler at all, which is a server without `specs`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { Context } from '../../api/graphql/schema/resolvers.helpers.js';
import { nodeApprovalMutations, nodeMintMutations } from '../../api/graphql/schema/resolvers.nodeApproval.js';
import {
  beforeNodesMintedHandlerNames, clearBeforeNodesMintedHandlersForTests, registerBeforeNodesMintedHandler,
  type MintFinding,
} from './nodeMint.js';

let admin: { id: string };
let memory: { id: string };
let restoreHandlers: () => void;

const as = (): Context => ({ db, userId: admin.id, roles: [] });
const node = (loc: string, extra: Record<string, unknown> = {}) => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc, name: `Title ${loc}`, abstract: `Abstract ${loc}`, content: `Body ${loc}`, ...extra },
});
const approveAll = () => nodeApprovalMutations.approveMemoryNodes(null, { memoryRef: memory.id }, as());
const mint = (dryRun = false) => nodeMintMutations.mintMemoryNodes(null, { memoryRef: memory.id, dryRun }, as());
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as GraphQLError);
const finding = (loc: string, message: string): MintFinding => ({ kind: 'LINT', loc, rule: 'test', message, targetLoc: null });
const mintedLocs = async () =>
  (await db.node.findMany({ where: { memoryId: memory.id, mintedAt: { not: null } }, orderBy: { loc: 'asc' } })).map((n) => n.loc);

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'mint6153.example', graphName: 'notes' });
  admin = await db.user.create({ data: { githubId: 615301, githubUsername: 'mint-core-admin', handle: 'mint-core-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = graph;
  restoreHandlers = clearBeforeNodesMintedHandlersForTests();
});

afterEach(() => restoreHandlers());

describe('with no handler registered (a server without specs)', () => {
  it('mints with core\'s checks alone', async () => {
    await node('a:1');
    await approveAll();
    expect(beforeNodesMintedHandlerNames()).toEqual([]);
    expect(await mint()).toMatchObject({ minted: true, mintedCount: 1, blockers: [], openQuestions: [], mintLocs: ['a:1'] });
    expect(await mintedLocs()).toEqual(['a:1']);
  });

  it('still blocks on core\'s own findings', async () => {
    await node('a:1');
    const dry = await mint(true);
    expect(dry.blockers.map((b: MintFinding) => [b.kind, b.loc])).toEqual([['NOT_APPROVED', 'a:1']]);
    expect((await caught(mint())).extensions.code).toBe('SPEC_CORPUS_MINT_BLOCKED');
  });

  it('refuses an encrypted memory itself: the approval hash it certifies is computed over plaintext', async () => {
    await node('a:1');
    await approveAll();
    await db.memory.update({ where: { id: memory.id }, data: { isEncrypted: true } });
    const error = await caught(mint());
    expect(error.extensions).toMatchObject({ code: 'SPEC_CORPUS_ENCRYPTED_UNSUPPORTED', memoryId: memory.id });
    expect(error.message).toBe('Minting does not support encrypted memories.');
    expect(await mintedLocs()).toEqual([]);
  });
});

describe('the beforeNodesMinted hook', () => {
  it('runs step 1 of every handler in order, then step 2 in the same order, and joins their answers', async () => {
    const n = await node('a:1');
    await approveAll();
    const calls: string[] = [];
    for (const name of ['first', 'second']) {
      registerBeforeNodesMintedHandler(name, async (ctx, memoryId) => {
        calls.push(`begin ${name} ${memoryId === memory.id} ${ctx.userId === admin.id}`);
        return async ({ nodes, inScopeIds, inScopeLocs }) => {
          calls.push(`check ${name} ${nodes.map((x) => x.loc).join(',')} ${inScopeIds.has(n.id)} ${inScopeLocs.has('a:1')}`);
          return { blockers: [finding('a:1', name)], openQuestions: [{ decider: name, questions: [{ loc: 'a:1', question: `${name}?` }] }] };
        };
      });
    }
    const dry = await mint(true);
    expect(calls).toEqual([
      'begin first true true', 'begin second true true',
      'check first a:1 true true', 'check second a:1 true true',
    ]);
    expect(dry.blockers.map((b: MintFinding) => b.message)).toEqual(['first', 'second']);
    expect(dry.openQuestions.map((q: { decider: string | null }) => q.decider)).toEqual(['first', 'second']);
  });

  it('puts a handler\'s findings after the placeholders and before the approval findings, and they block the mint', async () => {
    await node('p:1', { isPlaceholder: true });
    await node('u:1');
    registerBeforeNodesMintedHandler('above', async () => async () => ({ blockers: [finding('u:1', 'from above')], openQuestions: [] }));
    const dry = await mint(true);
    expect(dry.blockers.map((b: MintFinding) => [b.kind, b.loc])).toEqual([
      ['PLACEHOLDER', 'p:1'], ['LINT', 'u:1'], ['NOT_APPROVED', 'u:1'],
    ]);
    const error = await caught(mint());
    expect(error.extensions).toMatchObject({ code: 'SPEC_CORPUS_MINT_BLOCKED', blockerCount: 3 });
    expect(await mintedLocs()).toEqual([]);
  });

  it('joins an answer larger than one call can take as arguments, in the dry-run report and in the refusal', async () => {
    await node('a:1');
    await approveAll();
    const many = 500_000;
    const big = Array.from({ length: many }, (_, i) => finding('a:1', `finding ${i}`));
    const questions = Array.from({ length: many }, () => ({ decider: null, questions: [] }));
    registerBeforeNodesMintedHandler('above', async () => async () => ({ blockers: big, openQuestions: questions }));
    const dry = await mint(true);
    expect(dry.blockers).toHaveLength(many);
    expect((await caught(mint())).extensions).toMatchObject({ code: 'SPEC_CORPUS_MINT_BLOCKED', blockerCount: many });
    expect(await mintedLocs()).toEqual([]);
  });

  it('a handler\'s finding alone refuses a mint that core would allow', async () => {
    await node('a:1');
    await approveAll();
    registerBeforeNodesMintedHandler('above', async () => async () => ({ blockers: [finding('a:1', 'no')], openQuestions: [] }));
    expect((await caught(mint())).extensions).toMatchObject({ code: 'SPEC_CORPUS_MINT_BLOCKED', blockerCount: 1 });
    expect(await mintedLocs()).toEqual([]);
  });

  it('a handler that throws in step 1 fails the mint with its own error; no later handler runs and nothing is minted', async () => {
    await node('a:1');
    await approveAll();
    const calls: string[] = [];
    const refusal = new GraphQLError('not this memory', { extensions: { code: 'FROM_ABOVE' } });
    registerBeforeNodesMintedHandler('refuses', async () => { calls.push('refuses'); throw refusal; });
    registerBeforeNodesMintedHandler('later', async () => { calls.push('later'); return async () => ({ blockers: [], openQuestions: [] }); });
    expect(await caught(mint())).toBe(refusal);
    expect(calls).toEqual(['refuses']);
    expect(await mintedLocs()).toEqual([]);
  });

  it('registering a name again replaces its handler and keeps its place', async () => {
    const none = async () => async () => ({ blockers: [], openQuestions: [] });
    registerBeforeNodesMintedHandler('one', none);
    registerBeforeNodesMintedHandler('two', none);
    registerBeforeNodesMintedHandler('one', async () => async () => ({ blockers: [finding('a:1', 'replaced')], openQuestions: [] }));
    expect(beforeNodesMintedHandlerNames()).toEqual(['one', 'two']);
    await node('a:1');
    await approveAll();
    expect((await mint(true)).blockers.map((b: MintFinding) => b.message)).toEqual(['replaced']);
  });
});
