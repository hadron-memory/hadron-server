import { GraphQLError } from 'graphql';
import { splitNodeUrn } from '@hadron-memory/urn-lib-js';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { memoryAccessFilter, type Context } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { resolveNodeRef } from '../../core/lib/entityRef/nodeRef.js';
import { AmbiguousLegacyUrnError, NodeNotFoundError } from '../../../shared/lib/entityRef/errors.js';
import { UrnNotQualifiedError } from '../../../shared/lib/urn.js';
import { maskCode } from '../../core/lib/includes/parseIncludeTags.js';
import { isAbstractUnverified } from '../../core/lib/contentHash.js';
import { safeNodeUrnV2 } from '../../../shared/lib/urnEmit.js';
import { lintCollisions, type SkillNode } from './skilldoc/lint.js';
import { SKILL_HOSTS } from './skilldoc/hosts.js';

/**
 * #5170 — the role-task SET linter (default, no-model run). It reports on an Agent's tasks as a set and never
 * fixes, merges or blocks anything (cor:agt:040:13's posture). The set is exactly the one `hadron_agent_tasks`
 * returns (cor:dmo:050:15: the base chain's runnable nodes plus every index-listed task), read through the shared
 * list gate, so a task the caller may not read is never named, scored or paired (never a widened gate).
 *
 * The rule ids below are the build's contract: stable once shipped, because the CLI's `--json` and the portal
 * depend on them. The default run is deterministic: no model, no embedding call, no network; token overlap only,
 * so two runs over one state print byte-identical findings.
 *
 * Not built here (stated in the PR): check 7 (integration marking), the "(no task yet)" process-stage gap of
 * check 4, and `--deep` (check 9; waits on Holger's model ruling).
 */
export type RoleTaskSeverity = 'error' | 'warning' | 'info';

export const ROLE_TASK_RULES = [
  'same-trigger', 'similar-trigger', 'near-duplicate', 'dead-link', 'link-not-runnable', 'orphan', 'index-edge-not-runnable',
  'export-name-collision', 'abstract-stale', 'structure-node-type', 'structure-loc', 'structure-abstract', 'structure-symptoms',
  'structure-heading', 'structure-trigger-label',
] as const;
export type RoleTaskRule = (typeof ROLE_TASK_RULES)[number];

export interface RoleTaskFinding {
  severity: RoleTaskSeverity;
  rule: RoleTaskRule;
  /** The task URN(s) involved, sorted. A dead link names only the task that holds it, never its target. */
  taskUrns: string[];
  /** The text or edge involved, as authored; null when there is none. */
  quote: string | null;
  /** One line saying what to do. */
  message: string;
}

export interface RoleTaskLintReport {
  taskCount: number;
  errorCount: number;
  findings: RoleTaskFinding[];
}

/** Token-overlap (Jaccard) at or above which two abstracts are near-duplicates. Tunable; recorded in the PR. */
export const NEAR_DUPLICATE_THRESHOLD = 0.7;
/** Token overlap at or above which two trigger labels read as one situation. */
export const SIMILAR_TRIGGER_THRESHOLD = 0.8;
/** A trigger label longer than this many words goes beyond a trigger (`lint-role-task` item 11). */
export const TRIGGER_LABEL_MAX_WORDS = 10;
/** The most tasks one lint pairs; past it the answer is a refusal, never a silently partial all-clear. */
export const ROLE_TASK_LINT_MAX_TASKS = 1500;

const REQUIRED_HEADINGS = ['Purpose', 'Inputs', 'Prerequisites', 'Procedure', 'Output', 'Gotchas'] as const;

/** A served task row, as `listedEntries` hydrates it (decrypted). */
export interface LintTaskRow {
  id: string;
  memoryId: string;
  loc: string;
  name: string;
  nodeType: string | null;
  abstract: string | null;
  abstractOriginHash: string | null;
  content: string | null;
  properties: unknown;
}
export interface LintInput {
  entries: Array<{ node: LintTaskRow; trigger: string | null }>;
  /** Node ids a chain index lists (value: the edge's name). Every other entry has no listing edge. */
  listed: Map<string, string | null>;
  /** Index-listed nodes that are not runnable. */
  notRunnable: Array<{ node: LintTaskRow; trigger: string | null }>;
}

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'when', 'from', 'your', 'you', 'are', 'task', 'symptoms', 'use', 'then', 'into', 'its']);
const tokens = (text: string): Set<string> =>
  new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3 && !STOP.has(t)));
export function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const t of a) if (b.has(t)) both += 1;
  return both / (a.size + b.size - both);
}
const normLabel = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const SEVERITY_RANK: Record<RoleTaskSeverity, number> = { error: 0, warning: 1, info: 2 };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** `hrn:node:` URNs written in a body, outside code, as authored and without trailing prose punctuation. */
export function bodyNodeUrns(content: string | null): string[] {
  if (!content || !content.includes('hrn:node:')) return [];
  const found = new Set<string>();
  for (const m of maskCode(content).matchAll(/hrn:node:[^\s)\]>"'`,<]+/g)) found.add(m[0].replace(/[.;:!?]+$/, ''));
  return [...found].sort(cmp);
}

const wellFormed = (urn: string): boolean => {
  try { splitNodeUrn(urn); return true; } catch { return false; }
};

/**
 * Which of `urns` name a LIVE node the caller may read, as `Map<urn, isRunnable>`. A missing node, a soft-deleted
 * one, a node in a memory the caller cannot read and a malformed URN are all simply absent: the caller reports
 * one `dead-link`, with no deleted / unreadable split and no target title (cor:api:140:03).
 */
async function liveReadableTargets(ctx: Context, urns: string[]): Promise<Map<string, boolean>> {
  const ids = new Map<string, string>();
  for (const urn of urns) {
    if (!wellFormed(urn)) continue;
    try {
      ids.set(urn, (await resolveNodeRef(ctx.db, urn, undefined, { includeDeleted: false })).id);
    } catch (error) {
      if (error instanceof NodeNotFoundError || error instanceof AmbiguousLegacyUrnError || error instanceof UrnNotQualifiedError) continue;
      throw error;
    }
  }
  if (ids.size === 0) return new Map();
  const access = await memoryAccessFilter(ctx);
  const rows = await ctx.db.node.findMany({
    where: { AND: [access, { memory: { deletedAt: null } }, { deletedAt: null }, { id: { in: [...new Set(ids.values())] } }] },
    select: { id: true, isRunnable: true, nodeType: true },
  });
  // A link to a live node that is not a task (a spec citation, a note) is fine; only a task-shaped target that
  // stopped being runnable is worth a warning (issue check 3).
  const runnableById = new Map(rows.map((r) => [r.id, r.isRunnable === true || r.nodeType !== 'task']));
  const out = new Map<string, boolean>();
  for (const [urn, id] of ids) if (runnableById.has(id)) out.set(urn, runnableById.get(id)!);
  return out;
}

async function memoryUrns(db: PrismaClient, memoryIds: string[]): Promise<Map<string, string>> {
  const rows = await db.memory.findMany({ where: { id: { in: [...new Set(memoryIds)] } }, select: { id: true, urn: true } });
  return new Map(rows.map((m) => [m.id, m.urn]));
}

export async function lintRoleTasks(ctx: Context, input: LintInput): Promise<RoleTaskLintReport> {
  const { entries } = input;
  const all = [...entries, ...input.notRunnable];
  const memUrn = await memoryUrns(ctx.db, all.map((e) => e.node.memoryId));
  const urnOf = (n: LintTaskRow) => safeNodeUrnV2(memUrn.get(n.memoryId) ?? '', n.loc);
  const findings: RoleTaskFinding[] = [];
  const add = (f: Omit<RoleTaskFinding, 'taskUrns'> & { taskUrns: string[] }) => findings.push({ ...f, taskUrns: [...f.taskUrns].sort(cmp) });

  const tasks = entries.map((e) => ({ ...e, urn: urnOf(e.node), abstractTokens: tokens(e.node.abstract ?? ''), nameNorm: normLabel(e.node.name) }));

  // 1 / 2 — same or similar trigger on two index edges.
  const withTrigger = tasks.filter((t) => t.trigger && t.trigger.trim() && input.listed.has(t.node.id));
  for (let i = 0; i < withTrigger.length; i++) {
    for (let j = i + 1; j < withTrigger.length; j++) {
      const a = withTrigger[i], b = withTrigger[j];
      if (normLabel(a.trigger!) === normLabel(b.trigger!)) {
        add({ severity: 'warning', rule: 'same-trigger', taskUrns: [a.urn, b.urn], quote: a.trigger!.trim(), message: 'Two tasks are listed under the same trigger; merge one into the other or make the triggers distinct.' });
      } else if (overlap(tokens(a.trigger!), tokens(b.trigger!)) >= SIMILAR_TRIGGER_THRESHOLD) {
        add({ severity: 'info', rule: 'similar-trigger', taskUrns: [a.urn, b.urn], quote: `${a.trigger!.trim()} | ${b.trigger!.trim()}`, message: 'Two trigger labels read as one situation; check whether one task covers both.' });
      }
    }
  }

  // 1 — near-duplicates on name or abstract (abstracts only, never bodies).
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i], b = tasks[j];
      const sameName = a.nameNorm !== '' && a.nameNorm === b.nameNorm;
      const score = overlap(a.abstractTokens, b.abstractTokens);
      if (sameName || score >= NEAR_DUPLICATE_THRESHOLD) {
        add({
          severity: 'warning', rule: 'near-duplicate', taskUrns: [a.urn, b.urn],
          quote: sameName ? a.node.name : (a.node.abstract ?? null),
          message: `Possible duplicate (${sameName ? 'same name; ' : ''}abstract overlap ${score.toFixed(2)}); read both and retire or merge one. Nothing is merged for you.`,
        });
      }
    }
  }

  // 3 — dead links in a body (and a link to a node that is no longer runnable).
  const perTaskUrns = new Map(tasks.map((t) => [t.node.id, bodyNodeUrns(t.node.content)]));
  const live = await liveReadableTargets(ctx, [...new Set([...perTaskUrns.values()].flat())]);
  for (const t of tasks) {
    for (const link of perTaskUrns.get(t.node.id)!) {
      if (!live.has(link)) {
        add({ severity: 'error', rule: 'dead-link', taskUrns: [t.urn], quote: link, message: 'This link does not resolve to a live node you can read; remove it or point it at the task that replaced it.' });
      } else if (!live.get(link)) {
        add({ severity: 'warning', rule: 'link-not-runnable', taskUrns: [t.urn], quote: link, message: 'This link names a node that is not a runnable task; check that it still says what this task relies on.' });
      }
    }
  }

  // 4 — orphans and index edges pointing at a non-runnable node.
  for (const t of tasks) {
    if (!input.listed.has(t.node.id)) {
      add({ severity: 'warning', rule: 'orphan', taskUrns: [t.urn], quote: null, message: 'This runnable task has no edge into the tasks index; add the edge named for its trigger, or retire the task.' });
    }
  }
  for (const n of input.notRunnable) {
    add({ severity: 'warning', rule: 'index-edge-not-runnable', taskUrns: [urnOf(n.node)], quote: n.trigger, message: 'The tasks index lists a node that is not runnable; make it a task or remove the edge.' });
  }

  // 5 — structure, per task.
  for (const t of tasks) {
    const n = t.node;
    if (n.nodeType !== 'task') add({ severity: 'warning', rule: 'structure-node-type', taskUrns: [t.urn], quote: n.nodeType, message: 'A role task has nodeType task.' });
    if (!/(^|:)tasks:[^:]+$/.test(n.loc)) add({ severity: 'error', rule: 'structure-loc', taskUrns: [t.urn], quote: n.loc, message: 'A task lives directly under a tasks node (<role>-system:tasks:<slug>).' });
    const abstract = (n.abstract ?? '').trim();
    if (!abstract) add({ severity: 'warning', rule: 'structure-abstract', taskUrns: [t.urn], quote: null, message: 'The abstract is missing; it is the only indexed text.' });
    else {
      if (!abstract.startsWith('Task:')) add({ severity: 'warning', rule: 'structure-abstract', taskUrns: [t.urn], quote: abstract, message: 'The abstract should start with "Task:" and say when to run it and what it produces.' });
      if (!/^\s*Symptoms:/m.test(abstract)) add({ severity: 'warning', rule: 'structure-symptoms', taskUrns: [t.urn], quote: null, message: 'The abstract has no "Symptoms:" line saying what the agent observes that means this task applies.' });
    }
    const body = n.content ?? '';
    for (const h of REQUIRED_HEADINGS) {
      if (!new RegExp(`^#{1,6}\\s+.*${h}`, 'im').test(maskCode(body))) {
        add({ severity: 'warning', rule: 'structure-heading', taskUrns: [t.urn], quote: h, message: `The template heading "${h}" is missing (a short task may fold Inputs or Prerequisites into Purpose).` });
      }
    }
    if (t.trigger && t.trigger.trim().split(/\s+/).length > TRIGGER_LABEL_MAX_WORDS) {
      add({ severity: 'warning', rule: 'structure-trigger-label', taskUrns: [t.urn], quote: t.trigger.trim(), message: `The trigger label runs past ${TRIGGER_LABEL_MAX_WORDS} words; keep it to the trigger.` });
    }
    // 8 — a stale abstract (the server's own flag).
    if (isAbstractUnverified({ abstract: n.abstract, content: n.content, abstractOriginHash: n.abstractOriginHash })) {
      add({ severity: 'info', rule: 'abstract-stale', taskUrns: [t.urn], quote: null, message: 'The abstract may no longer match the body; re-read it and rewrite it if it drifted.' });
    }
  }

  // 6 — skill exports across the set: the corpus rule, per host, over enabled declarations only.
  const skillNodes: SkillNode[] = tasks.map((t) => ({ urn: t.urn, loc: t.node.loc, memoryUrn: memUrn.get(t.node.memoryId) ?? '', isRunnable: true, content: t.node.content ?? '', properties: t.node.properties }));
  for (const host of SKILL_HOSTS) {
    for (const f of lintCollisions(skillNodes, host.key)) {
      add({ severity: 'error', rule: 'export-name-collision', taskUrns: [f.urn], quote: f.message, message: `Two enabled ${host.key} exports store one name; rename one or switch one off.` });
    }
  }

  findings.sort((a, b) =>
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || cmp(a.rule, b.rule) || cmp(a.taskUrns.join(), b.taskUrns.join()) || cmp(a.quote ?? '', b.quote ?? ''));
  return { taskCount: tasks.length, errorCount: findings.filter((f) => f.severity === 'error').length, findings };
}

/**
 * The size refusal, judged on the COUNT of the gated set before any task is hydrated or decrypted: past the cap the
 * answer is a typed refusal (code ROLE_TASK_LINT_TOO_LARGE, with limit and count), never a silently partial
 * all-clear and never a server fault. Same shape as MOVE_TOO_LARGE.
 */
export function assertRoleTaskLintSize(count: number): void {
  if (count > ROLE_TASK_LINT_MAX_TASKS) {
    throw new GraphQLError(`This Agent has ${count} tasks; the linter reads at most ${ROLE_TASK_LINT_MAX_TASKS} at once.`, {
      extensions: { code: 'ROLE_TASK_LINT_TOO_LARGE', limit: ROLE_TASK_LINT_MAX_TASKS, count },
    });
  }
}

/** The node fields the linter reads, picked explicitly so a renamed or dropped column fails tsc, not silently. */
type ServedNodeRow = LintTaskRow;
export function toLintEntries(served: Array<{ node: ServedNodeRow; trigger: string | null }>): LintInput['entries'] {
  return served.map(({ node: n, trigger }) => ({
    trigger,
    node: { id: n.id, memoryId: n.memoryId, loc: n.loc, name: n.name, nodeType: n.nodeType, abstract: n.abstract, abstractOriginHash: n.abstractOriginHash, content: n.content, properties: n.properties },
  }));
}
