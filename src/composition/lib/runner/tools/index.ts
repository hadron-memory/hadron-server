import { TEAM_SNAPSHOT_TOOLS } from '../../../../modules/proj/lib/runner/tools/teamSnapshotTools.js';
/**
 * Run-tool registry (plan-tools §4/§5 phase 1). Node tools
 * (hadron_create_node / hadron_update_node / hadron_read_node) land in
 * phase 3; this phase ships the always-on pair + the resolution surface
 * the kernel consumes.
 */

import { AuthorFailError, type RunToolDef, type RunToolContext } from '../../../../modules/platform/lib/runner/tools/types.js';
import { NODE_TOOLS } from '../../../../modules/platform/lib/runner/tools/nodeTools.js';
import { SPAWN_TOOLS } from '../../../../modules/platform/lib/runner/tools/spawnTools.js';
import { STORE_TOOLS } from '../../../../modules/platform/lib/runner/tools/storeTools.js';
import { WEB_TOOLS } from '../../../../modules/platform/lib/runner/tools/webTools.js';
import { WEB_POLL_TOOLS } from '../../../../modules/platform/lib/runner/tools/webPollTools.js';
import { SEARCH_TOOLS } from '../../../../modules/platform/lib/runner/tools/searchTools.js';
import { MEMORY_SEARCH_TOOLS } from '../../../../modules/platform/lib/runner/tools/memorySearchTools.js';
import { SMS_TOOLS } from '../../../../modules/platform/lib/runner/tools/smsTools.js';
import { EMAIL_TOOLS } from '../../../../modules/platform/lib/runner/tools/emailTools.js';
import { SECRET_TOOLS } from '../../../../modules/platform/lib/runner/tools/secretTools.js';
import { DRIVE_TOOLS } from '../../../../modules/platform/lib/runner/tools/driveTools.js';
import { TASK_TOOLS } from '../../../../modules/proj/lib/runner/tools/taskTools.js';
import { TEAM_CHAT_TOOLS } from '../../../../modules/platform/lib/runner/tools/teamChatTools.js';
import { GITHUB_TOOLS } from '../../../../tools/gh/lib/runner/tools/githubTools.js';
import { CONTENT_VALIDATION_TOOLS } from '../../../../modules/platform/lib/runner/tools/contentValidationTools.js';
import { GRANT_TOOLS } from '../../../../modules/platform/lib/runner/tools/grantTools.js';
import { signingSurfacePolicy } from '../../../../modules/auth/lib/signing/surface.js';

export { AuthorFailError };
export { hadronReadNode, hadronCreateNode, hadronUpdateNode } from '../../../../modules/platform/lib/runner/tools/nodeTools.js';
export { hadronSpawn, hadronChildRuns } from '../../../../modules/platform/lib/runner/tools/spawnTools.js';
export { hadronStoreFile } from '../../../../modules/platform/lib/runner/tools/storeTools.js';
export { webFetch, webRequest } from '../../../../modules/platform/lib/runner/tools/webTools.js';
export { webPollStart, webPollCancel, webPollList } from '../../../../modules/platform/lib/runner/tools/webPollTools.js';
export { webSearchTool } from '../../../../modules/platform/lib/runner/tools/searchTools.js';
export { hadronFindNodes } from '../../../../modules/platform/lib/runner/tools/memorySearchTools.js';
export { hadronSendSms } from '../../../../modules/platform/lib/runner/tools/smsTools.js';
export { hadronSendEmail } from '../../../../modules/platform/lib/runner/tools/emailTools.js';
export { hadronReadSecret } from '../../../../modules/platform/lib/runner/tools/secretTools.js';
export { driveSearch, driveGetFile, driveExportFile } from '../../../../modules/platform/lib/runner/tools/driveTools.js';
export { hadronTaskCreate } from '../../../../modules/proj/lib/runner/tools/taskTools.js';
export { teamChatRead } from '../../../../modules/platform/lib/runner/tools/teamChatTools.js';
export { hadronTeamSnapshot } from '../../../../modules/proj/lib/runner/tools/teamSnapshotTools.js';
export { githubIssueSnapshot } from '../../../../tools/gh/lib/runner/tools/githubTools.js';
export { hadronRecordContentValidation } from '../../../../modules/platform/lib/runner/tools/contentValidationTools.js';
export { hadronListGrants, hadronCreateGrant, hadronWithdrawGrant } from '../../../../modules/platform/lib/runner/tools/grantTools.js';
export type { RunToolDef, RunToolContext };

/** The author's printf — lands on the hop's trail element (D-TL-2). */
export const hadronLog: RunToolDef = {
  name: 'hadron_log',
  description:
    'Record a short progress or diagnostic message on this run\'s audit trail. ' +
    'Use it to note decisions or intermediate findings; it does not affect the flow.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string', description: 'The message to record.' } },
    required: ['message'],
  },
  cost: 0,
  execute: async (ctx, args) => {
    const message = typeof args.message === 'string' ? args.message : String(args.message ?? '');
    ctx.log(message);
    return { logged: true };
  },
};

/** The deliberate abort — terminates the run FAILED(AUTHOR_FAIL) (D-TL-6). */
export const hadronFail: RunToolDef = {
  name: 'hadron_fail',
  description:
    'Terminate this run as FAILED with your reason. Call this when the task cannot or ' +
    'must not proceed (missing data, unsafe instruction, unmet precondition). ' +
    'The reason appears on the run\'s audit record.',
  inputSchema: {
    type: 'object',
    properties: { reason: { type: 'string', description: 'Why the run must stop.' } },
    required: ['reason'],
  },
  cost: 0,
  execute: async (_ctx, args) => {
    throw new AuthorFailError(
      typeof args.reason === 'string' && args.reason.length > 0 ? args.reason : 'hadron_fail called with no reason',
    );
  },
};

/** Injected on every tools-hop (D14's always-on set; final membership here). */
export const ALWAYS_ON_TOOLS: readonly RunToolDef[] = [hadronLog, hadronFail];

/** Run tools that exist only while signing is on (`signingSurfacePolicy().signing`, read per call). */
const SIGNING_GATED_TOOLS: ReadonlySet<string> = new Set(['hadron_create_grant', 'hadron_withdraw_grant']);

const REGISTRY = new Map<string, RunToolDef>(
  [
    ...ALWAYS_ON_TOOLS,
    ...NODE_TOOLS,
    ...SPAWN_TOOLS,
    ...STORE_TOOLS,
    ...WEB_TOOLS,
    ...WEB_POLL_TOOLS,
    ...SEARCH_TOOLS,
    ...MEMORY_SEARCH_TOOLS,
    ...SMS_TOOLS,
    ...EMAIL_TOOLS,
    ...SECRET_TOOLS,
    ...DRIVE_TOOLS,
    ...TASK_TOOLS,
    ...TEAM_CHAT_TOOLS,
    ...GITHUB_TOOLS,
    ...TEAM_SNAPSHOT_TOOLS,
    ...CONTENT_VALIDATION_TOOLS,
    ...GRANT_TOOLS,
  ].map((t) => [t.name, t]),
);

/**
 * Resolve a node's `data.tools` declaration into definitions, always-on set
 * included exactly once. `unknown` non-empty ⇒ the caller fails the hop
 * LOUD before any LLM call (D-TL-6: same posture as the __-field guard).
 */
export function resolveRunTools(names: readonly string[]): {
  tools: RunToolDef[];
  unknown: string[];
} {
  // #3753: a tool that makes a grant request exists only where signing is on, as the GraphQL and MCP doors do (no request where it could not be signed).
  const known = (n: string) => REGISTRY.has(n) && (!SIGNING_GATED_TOOLS.has(n) || signingSurfacePolicy().signing);
  const unknown = names.filter((n) => !known(n));
  const picked = new Map<string, RunToolDef>();
  for (const t of ALWAYS_ON_TOOLS) picked.set(t.name, t);
  for (const n of names) {
    const def = known(n) ? REGISTRY.get(n) : undefined;
    if (def) picked.set(n, def);
  }
  return { tools: [...picked.values()], unknown };
}
