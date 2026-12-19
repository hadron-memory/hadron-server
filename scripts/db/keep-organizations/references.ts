/**
 * What an id column WITHOUT a foreign key points at (epic #7095). The catalog gives the foreign keys; these columns it
 * cannot give. `engine.ts` refuses when an id-like column is neither a foreign key nor answered here. A column that holds
 * an id under a name that does not look like one (`target`, `holder`) goes unseen: give such a column a line here.
 */

/** Columns that look like an id or a person and are neither: an outside id, a free text, a date, an own key. */
const NOT_A_REFERENCE = new Set([
  'agent_tasks.external_id', 'agent_tasks.finish_by', 'agent_tasks.start_by', 'agent_tasks.unresolved_finding_ids',
  'agents.cloned_from_agent_ref', 'automation_adoption_events.trigger_ref', 'context_resets.recovery_ref',
  'credit_ledger_entries.source_id', 'memory_config_template_rules.validate_by', 'node_role_rules.validate_by',
  'organizations.github_app_id', 'organizations.github_installation_id', 'owner_limits.source_id',
  'passkey_credentials.credential_id', 'passkey_credentials.enrollment_rp_id', 'sessions.customer_id', 'sessions.launch_issued_by',
  'sessions.outcome_ref', 'users.apple_id', 'users.external_id', 'users.github_id', 'users.google_id', 'worker_availability.set_by',
  'include_retention_generation.source_high_water_id', 'node_edge_removals.edge_id', 'chat_turns.message_id',
  // Judged by the table's own rule.
  'urn_aliases.entity_id', 'usage_activity_cells.scope_id', 'grant_signatures.holder_id', 'node_signatures.stamp_owner_id',
]);

const EXACT: Readonly<Record<string, string>> = {
  'agent_schedules.trigger_id': 'agent_schedules',
  'app_automation_team_snapshot_grant_events.grant_id': 'app_automation_team_snapshot_grants',
  'comment_meta.thread_root_id': 'nodes',
  'grant_events.grant_id': 'grants',
  'node_content_validation_reports.validation_task_id': 'nodes',
  'node_edge_removals.target_id': 'nodes',
  'nodes.message_channel_id': 'channels',
  'pending_edges.target_id': 'nodes',
  'node_role_rules.source_template_id': 'memory_config_templates',
  'tickers.source_template_id': 'agent_ticker_templates',
  'tickers.channel_ids': 'channels',
  'ticker_subscriptions.via_grant_id': 'grants',
  'ticker_subscriptions.ended_via_grant_id': 'grants',
  'worker_ticker_exclusions.ended_subscription_id': 'ticker_subscriptions',
  'worker_availability.context_reset_id': 'context_resets',
  'asset_public_link_audits.asset_id': 'assets',
};

/** First match wins, on the column name alone. */
const BY_NAME: ReadonlyArray<readonly [RegExp, string | null]> = [
  [/(^|_)(host_id|rp_id|tx_id|trigger_id|operation_id)$/, null],
  [/(^|_)app_key_id$/, 'app_keys'],
  [/(^|_)worker_id$/, 'workers'],
  [/(^|_)(user_id|signer_id|person_id)$/, 'users'],
  [/(^|_)agent_id$/, 'agents'],
  [/(^|_)app_id$/, 'apps'],
  [/(^|_)(organization_id|org_id)$/, 'organizations'],
  [/(^|_)memory_id$/, 'memories'],
  [/(^|_)session_id$/, 'sessions'],
  [/(^|_)run_id$/, 'app_runs'],
  [/(^|_)node_id$/, 'nodes'],
  [/(^|_)task_id$/, 'agent_tasks'],
  [/(^|_)scope_id$/, 'scopes'],
  [/_by$/, 'users'],
];

/**
 * Nullable columns naming an organization, App, Agent, memory, scope or channel that may be cleared on a kept row: no
 * gate reads the empty column as "everybody". The engine refuses any other one that its table's rule does not judge.
 */
const CLEARED_IS_SAFE: Readonly<Record<string, string>> = {
  'agents.organization_id': 'the owner, judged when the keep sets are filled',
  'apps.organization_id': 'the owner, judged when the keep sets are filled',
  'memories.organization_id': 'the owner, judged when the keep sets are filled',
  'memories.app_id': 'judged when the keep sets are filled',
  'memories.user_memory_of_agent_id': 'judged when the keep sets are filled; a personal memory leaves the App with it',
  'memories.shared_memory_of_agent_id': 'says which Agent finds the memory, not who may read it',
  'memories.install_of_agent_id': 'judged when the keep sets are filled: the memory goes with its Agent',
  'agents.system_memory_id': 'always kept with its Agent',
  'agents.extends_agent_id': 'always kept with its Agent',
  'apps.default_channel_id': 'a default',
  'users.external_app_id': 'gives the App its own end user; empty gives nobody',
  'workers.memory_id': "the worker's own notes; empty gives nobody",
  'app_log.memory_id': 'context of a log line of the App',
  'automation_adoption_events.organization_id': 'context of an event of the App',
  'chat_root_counters.agent_id': 'which Agent answers; empty falls back to the memory',
  'include_references.target_memory_id': 'matched by equality: empty matches nothing',
  'signing_requests.requester_app_id': 'who may withdraw: empty is nobody',
  'grant_signing_requests.requester_app_id': 'who may withdraw: empty is nobody',
  'grant_signing_selections.requester_app_id': 'who may withdraw: empty is nobody',
  'node_signatures.stamp_memory_id': 'the stamp is cleared as a whole',
  'nodes.message_channel_id': 'a message without its channel is not served as one; the memory decides who reads the node',
  'sessions.agent_id': 'a record of who ran',
  'sessions.memory_id': 'a selection, authorized again on every use',
  'sessions.selected_organization_id': 'a selection, authorized again on every use',
  'sessions.selected_scope_id': 'a selection, authorized again on every use',
  'agent_schedules.scope_id': "empty is the App's own scope, and every schedule is switched off",
  'tickers.channel_ids': 'empty is the channels the worker watches already; not a grant',
};
/** Who did something. */
const ACTOR = /(_by|^actor|^reporter)_agent_id$/;
export const SAFE_TO_CLEAR = (column: string): boolean => column in CLEARED_IS_SAFE || ACTOR.test(column.split('.')[1]);

export const LOOKS_LIKE_A_REFERENCE = /(_id|_ids|_by|_ref)$/;

/** The table a loose column points at, `null` for none, `undefined` when nobody has decided. */
export function looseTarget(table: string, column: string): string | null | undefined {
  const key = `${table}.${column}`;
  if (NOT_A_REFERENCE.has(key)) return null;
  if (EXACT[key]) return EXACT[key];
  return BY_NAME.find(([re]) => re.test(column))?.[1];
}
