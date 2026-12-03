-- #5899 (cor:agt:080:20): a worker's own opt-out from a ticker. One source, shared verbatim with migration
-- 20261203030000_worker_ticker_exclusions; post-push.sql includes it.
-- One live exclusion per worker and ticker; an ended one carries a reason from the closed list, a live one none.
CREATE UNIQUE INDEX IF NOT EXISTS worker_ticker_exclusions_live_uniq
  ON worker_ticker_exclusions (worker_id, ticker_id) WHERE ended_at IS NULL;

ALTER TABLE worker_ticker_exclusions DROP CONSTRAINT IF EXISTS chk_worker_ticker_exclusions_shape;
ALTER TABLE worker_ticker_exclusions ADD CONSTRAINT chk_worker_ticker_exclusions_shape CHECK (
  (ended_at IS NULL AND ended_reason IS NULL)
  OR (ended_at IS NOT NULL AND ended_reason IN ('RESUBSCRIBED', 'TICKER_DELETED', 'WORKER_RETIRED'))
);
