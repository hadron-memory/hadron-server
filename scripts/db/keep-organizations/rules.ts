/**
 * Which rows of a COPIED database stay when a list of organizations is kept and the rest is deleted (epic #7095).
 *
 * One entry per table. `engine.ts` compares the keys with the live catalog and refuses when a table has no rule or a
 * rule has no table, so a new model cannot be forgotten.
 *
 * - `all`            keep every row
 * - `none`           delete every row
 * - `need a, b?`     keep a row when the target of every listed foreign key is kept. `b?` may also be NULL.
 *                    `column>set` names the keep set when the column has no foreign key.
 * - `sql <where>`    keep the rows matching the condition over alias `t`. `{set}` is the id list of a keep set.
 *
 * Keep sets are the tables themselves plus `full_users`: the people whose own data stays. Every other person a kept
 * row names becomes a stub (same id, nothing personal), so `users` is filled last.
 * `credential_apps` is the kept Apps whose own credentials stay too.
 */
export type Rule = 'all' | 'none' | `need ${string}` | `sql ${string}`;

const APP = 'need app_id>apps' as const;
const APP_WORKER = 'need app_id>apps, worker_id>workers' as const;
const WORKER = 'need worker_id>workers' as const;
const NODE = 'need node_id>nodes' as const;
const MEMORY = 'need memory_id>memories' as const;
const AGENT = 'need agent_id>agents' as const;
const ORG = 'need organization_id>organizations' as const;
const PERSON = 'need user_id>full_users' as const;

/** Filled by the engine before the rules run, from the operator's input and the inheritance closure. */
export const SEEDED = ['organizations', 'users', 'apps', 'agents', 'memories'] as const;

export const RULES: Readonly<Record<string, Rule>> = {
  // Graph
  nodes: MEMORY,
  edges: 'need memory_id>memories, source_id>nodes, target_id>nodes',
  pending_edges: 'need source_id>nodes',
  comment_meta: 'need node_id>nodes, target_node_id>nodes',
  node_embeddings: 'need node_id>nodes, memory_id>memories',
  node_revisions: NODE,
  node_content_validation_reports: NODE,
  node_edge_marks: NODE,
  node_edge_mark_pending: NODE,
  node_edge_removals: 'need source_id>nodes, target_memory_id>memories',
  compiled_prompt_revisions: 'need compiled_node_id>nodes, target_agent_id>agents, target_app_id?>apps',
  include_references: 'need includer_id>nodes',
  include_source_coverage: 'need includer_id>nodes',
  include_retention_generation: 'all',
  assets: MEMORY,
  asset_public_link_audits: 'need asset_id>assets',
  chat_root_counters: 'need chat_root_node_id>nodes',
  chat_root_engine_states: 'need chat_root_node_id>nodes',
  chat_turns: 'need chat_root_node_id>nodes',

  // Memories
  memory_licenses: MEMORY,
  memory_subscriptions: 'need memory_id>memories, organization_id>organizations',
  memory_log: MEMORY,
  memory_shares: 'need memory_id>memories, grantee_id>full_users',
  memory_members: 'need memory_id>memories, user_id>full_users',
  memory_node_totals: MEMORY,
  memory_node_pending: MEMORY,
  memory_configs: MEMORY,
  node_role_rules: 'need config_id>memory_configs',
  memory_config_templates: 'need organization_id?>organizations, owner_user_id?>full_users, app_id?>apps',
  memory_config_template_rules: 'need template_id>memory_config_templates',
  memory_config_default_skips: MEMORY,
  app_memory_links: 'need app_id>apps, memory_id>memories',
  agent_memory_items: 'need agent_id>agents, memory_id>memories',
  scopes: 'need organization_id?>organizations, agent_id?>agents, app_id?>apps',
  scope_memories: 'need scope_id>scopes, memory_id>memories',
  channels: 'need memory_id>memories, chat_root_node_id>nodes',
  register_entries:
    'need channel_id>channels, organization_id?>organizations, app_id?>apps, attendee_worker_id?>workers, attendee_agent_id?>agents',
  channel_read_states: 'need channel_id>channels, worker_id?>workers, agent_id?>agents, app_id?>apps',

  // Organizations and people
  org_members: 'need organization_id>organizations, user_id>full_users',
  app_members: 'need app_id>apps, user_id>full_users',
  principals:
    "sql t.kind = 'platform' OR t.id IN (SELECT principal_id FROM organizations WHERE id IN ({organizations})) OR t.id IN (SELECT principal_id FROM users WHERE id IN ({full_users}))",
  dashboard_widgets: PERSON,
  dashboard_widget_presets: PERSON,
  principal_grants: 'need principal_id>full_users, organization_id>organizations',
  owner_limits: 'need organization_id?>organizations, owner_user_id?>full_users',
  credit_ledger_entries: 'need organization_id?>organizations, owner_user_id?>full_users',
  // The proof an existing signature names. Every passkey that stays is revoked by the engine, a full person's too:
  // it is bound to the source server's address.
  passkey_credentials:
    'sql t.id IN (SELECT passkey_credential_id FROM node_signatures WHERE id IN ({node_signatures}) UNION SELECT passkey_credential_id FROM grant_signatures WHERE id IN ({grant_signatures}) UNION SELECT passkey_credential_id FROM grant_selection_signatures WHERE id IN ({grant_selection_signatures}))',

  // Agents, installs, workers
  agent_org_grants: 'need org_id>organizations, agent_id>agents',
  agent_imports: 'need parent_agent_id>agents, imported_agent_id>agents, agent_org_grant_org_id>organizations',
  agent_subscriptions: 'need user_id>full_users, agent_id>agents',
  agent_ticker_templates: AGENT,
  agent_ticker_subscriptions: AGENT,
  app_agents: 'need app_id>apps, agent_id>agents',
  app_agent_customizations: 'need app_id>apps, agent_id>agents',
  model_groups: 'need agent_id?>agents, app_id?>apps',
  workers: 'need app_id>apps, agent_id>agents',
  worker_names: APP_WORKER,
  worker_availability: WORKER,
  worker_wake_settings: WORKER,
  app_grants: 'need app_id>apps, grantee_worker_id>workers',

  // Sessions, runs, usage. A row with no owner left is deleted, not kept as an orphan.
  sessions: 'sql t.app_id IN ({apps}) OR (t.app_id IS NULL AND t.user_id IN ({full_users}))',
  session_activity_marks: 'need session_id>sessions',
  app_runs: 'need app_id>apps, agent_id>agents, organization_id?>organizations',
  manual_automation_pins: 'need run_id>app_runs',
  usage_events:
    'sql t.organization_id IN ({organizations}) OR t.app_id IN ({apps}) OR (t.organization_id IS NULL AND t.app_id IS NULL AND COALESCE(t.billable_user_id, t.user_id) IN ({full_users}))',
  usage_cost_corrections: 'need usage_event_id>usage_events',
  usage_node_read_days: MEMORY,
  usage_activity_rollup_state: 'all',
  usage_read_fold_state: 'all',
  served_prompts: 'need agent_id>agents, app_id?>apps, compiled_node_id>nodes',
  app_log: APP,

  // Tasks and team records
  agent_tasks: APP,
  agent_task_blockers: 'need task_id>agent_tasks, blocker_task_id>agent_tasks',
  agent_task_counters: APP,
  agent_task_stall_schedule: APP,
  agent_task_stop_holds: 'need task_id>agent_tasks',
  agent_team_events: APP,
  agent_team_alarm_schedule: 'need event_id>agent_team_events',
  alarm_escalation_ends: 'need event_id>agent_team_events',
  model_family_availability: APP,
  tickers: APP,
  ticker_subscriptions: 'need ticker_id>tickers, worker_id>workers',
  worker_ticker_exclusions: 'need ticker_id>tickers, worker_id>workers',
  context_resets: APP_WORKER,

  // Automations: the definition stays, switched off by the engine.
  agent_schedules: 'need organization_id>organizations, app_id>apps, agent_id?>agents',
  automation_versions: APP,
  automation_adoption_events: APP,
  // Every webhook goes, so a grant to one has nothing left to name.
  app_automation_team_snapshot_grants: "sql t.app_id IN ({apps}) AND t.trigger_kind <> 'WEBHOOK'",
  app_automation_team_snapshot_grant_events: APP,

  // Signatures and grants
  signing_requests: NODE,
  node_signatures: NODE,
  grants: 'need app_id>apps, agent_id?>agents, worker_id?>workers, grantee_app_id?>apps',
  grant_signing_selections: APP,
  grant_signing_requests: 'need grant_id>grants, selection_id?>grant_signing_selections',
  grant_selection_signatures: 'need selection_id>grant_signing_selections',
  grant_signatures: 'need grant_id>grants, signing_request_id>grant_signing_requests',
  grant_events: APP,
  app_pii_access_lists: APP,
  app_security_reviewers: 'need app_id>apps, user_id>full_users',
  // Both outlive their App, whose row may be gone already: then the recorded owner decides. An App the wipe removes takes
  // them along (`app_id` is required).
  pii_access_records: 'sql t.app_id IN ({apps}) OR t.app_id IN ({pii_access_app_owners})',
  pii_access_app_owners: 'sql t.organization_id IN ({organizations}) OR t.owner_user_id IN ({full_users})',

  // This server
  actions: 'all',
  ai_model_prices: 'all',
  hadron_server: 'all',
  ai_service_configs: 'need organization_id?>organizations, app_id?>apps, agent_id?>agents',
  rate_limit_policies: 'all',
  urn_aliases:
    "sql CASE t.entity_type::text WHEN 'ORGANIZATION' THEN t.entity_id IN ({organizations}) WHEN 'MEMORY' THEN t.entity_id IN ({memories}) WHEN 'AGENT' THEN t.entity_id IN ({agents}) WHEN 'APP' THEN t.entity_id IN ({apps}) WHEN 'NODE' THEN t.entity_id IN ({nodes}) WHEN 'EDGE' THEN t.entity_id IN ({edges}) ELSE false END",
  usage_activity_cells:
    'sql t.scope_id IN (SELECT id FROM organizations WHERE id IN ({organizations}) UNION ALL SELECT id FROM apps WHERE id IN ({apps}) UNION ALL SELECT id FROM agents WHERE id IN ({agents}) UNION ALL SELECT id FROM memories WHERE id IN ({memories}) UNION ALL SELECT id FROM users WHERE id IN ({full_users}))',

  // Credentials, sign-ins, secrets and connections: gone before the copy is ever started. The one exception is the
  // App keys and host registration of the Apps the operator names (`credential_apps`, empty by
  // default). They also open the server the copy came from, so the plan lists them for revoking there.
  user_api_keys: 'none',
  user_api_key_deletions: 'none',
  app_keys: 'need app_id>credential_apps',
  app_key_scopes: 'need app_key_id>app_keys',
  app_key_wake_reads: 'none',
  // A credential ends when the user key or sign-in it was issued from is gone, and those all go: workers bind again.
  worker_session_credentials: 'none',
  launch_grants: 'none',
  resume_claims: 'none',
  sign_ins: 'none',
  fresh_sign_ins: 'none',
  pending_email_sign_ins: 'none',
  pending_login_states: 'none',
  auth_codes: 'none',
  auth_handoff_codes: 'none',
  oauth_clients: 'none',
  mcp_session_state: 'none',
  email_verification_tokens: 'none',
  impersonation_sessions: 'none',
  passkey_ceremonies: 'none',
  passkey_registration_notices: 'none',
  passkey_cancel_tokens: 'none',
  pending_setups: 'none',
  secrets: 'none',
  secret_versions: 'none',
  secret_app_keys: 'none',
  secret_root_check: 'none',
  secret_events: 'none',
  secret_owner_tombstones: 'none',
  secret_read_clients: 'none',
  secret_change_requests: 'none',
  stamp_signing_keys: 'none',
  exchange_connections: 'none',
  connection_flows: 'none',
  connection_grants: 'none',
  slack_connections: 'none',
  slack_event_receipts: 'none',
  telegram_connections: 'none',
  telegram_event_receipts: 'none',
  chat_tool_teardown_intents: 'none',
  mcp_servers: 'none',
  home_assistant_instances: 'none',
  resend_senders: 'none',
  agent_webhooks: 'none',
  webfetch_poll_bindings: 'none',
  webfetch_event_receipts: 'none',
  git_mirror_obligations: 'none',

  // Hosts and delivery state: a host registers again on the new server.
  account_logins: 'none',
  agent_team_hosts: 'need app_id>credential_apps',
  host_registrations: 'need app_id>credential_apps',
  host_registration_workers: 'need registration_id>host_registrations, worker_id>workers',
  host_worker_assignments: 'need app_id>credential_apps, worker_id>workers',
  host_operations: 'none',
  host_key_uses: 'none',
  host_delivery_acks: 'none',
  host_delivery_episodes: 'none',
  host_sweep_runs: 'none',
  host_sweep_episodes: 'none',
  task_session_end_requests: 'none',
  worker_delivery_channels: 'none',
  worker_delivery_ticks: 'none',
  worker_delivery_task_events: 'none',
  worker_wake_acks: 'none',
  app_wake_days: 'none',
  app_wake_reservations: 'none',
  team_stop_signals: 'none',
  team_stop_coverage: 'none',
  stop_consumer_declarations: 'none',
  agent_match_outcomes: 'none',
  stall_evaluator_state: 'none',
  dark_worker_episodes: 'none',
  lead_cadence_episodes: 'none',
  lead_cadence_clocks: 'none',
  start_failing_episodes: 'none',
  relaunch_stuck_episodes: 'none',
  post_limit_episodes: 'none',
  saturation_episodes: 'none',
  team_dark_episodes: 'none',
  wake_ceiling_episodes: 'none',

  // Server-wide records that name other tenants, counters and short-lived state.
  user_merges: 'none',
  user_merge_consents: 'none',
  user_deletion_audits: 'none',
  user_deletion_notices: 'none',
  agent_purge_audits: 'none',
  agent_clone_audits: 'none',
  rate_limit_policy_audits: 'none',
  rate_limit_buckets: 'none',
  rate_limit_manifests: 'none',
  quota_counters: 'none',
  action_tickets: 'none',
  server_log: 'none',
  waiting_list: 'none',
  user_invitations: 'none',
  user_invitation_activations: 'none',
  org_member_invitations: 'none',
  worker_reference_fences: 'none',
};
