-- #5793: one canonical, case-folded name per Agent, including non-API writers.
ALTER TABLE agent_ticker_subscriptions DROP CONSTRAINT IF EXISTS chk_agent_ticker_subscription_name;
ALTER TABLE agent_ticker_subscriptions ADD CONSTRAINT chk_agent_ticker_subscription_name
  CHECK (name <> '' AND name = btrim(name) AND normalized_name = lower(name));
