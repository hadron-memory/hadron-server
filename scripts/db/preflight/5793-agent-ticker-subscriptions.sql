-- #5793: catalog-only, read-only preflight for the additive migration.
-- PASS requires all five columns to be true. No application data is read.
SELECT
  to_regclass('public.agents') IS NOT NULL AS agents_table_present,
  to_regclass('public.agent_ticker_subscriptions') IS NULL AS new_table_name_free,
  to_regtype('public.agent_ticker_subscriptions') IS NULL AS new_row_type_name_free,
  to_regclass('public.agent_ticker_subscriptions_pkey') IS NULL AS new_primary_index_name_free,
  to_regclass('public.agent_ticker_subscriptions_agent_name_key') IS NULL AS new_unique_index_name_free;
