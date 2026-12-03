-- #5899 (cor:agt:080:20): a worker's own opt-out from a ticker. One source, shared verbatim with migration
-- 20261203030000_worker_ticker_exclusions; post-push.sql includes it.
-- One live exclusion per worker and ticker; an ended one carries a reason from the closed list, a live one none.
CREATE UNIQUE INDEX IF NOT EXISTS worker_ticker_exclusions_live_uniq
  ON worker_ticker_exclusions (worker_id, ticker_id) WHERE ended_at IS NULL;

ALTER TABLE worker_ticker_exclusions DROP CONSTRAINT IF EXISTS chk_worker_ticker_exclusions_shape;
ALTER TABLE worker_ticker_exclusions ADD CONSTRAINT chk_worker_ticker_exclusions_shape CHECK (
  (ended_at IS NULL AND ended_reason IS NULL)
  OR (ended_at IS NOT NULL AND ended_reason IS NOT NULL AND ended_reason IN ('RESUBSCRIBED', 'TICKER_DELETED', 'WORKER_RETIRED'))
);

-- #1162: the exclusion's worker columns are typed Worker references, under the same writer fence as every other one.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "worker_ticker_exclusions";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "worker_ticker_exclusions"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('w:$.worker_id', 'w:$.created_by_worker_id', 'w:$.ended_by_worker_id');

-- A ticker and the worker that opts out of it belong to ONE App: the writer checks it under both row locks, and this keeps a
-- stray writer from pairing them across Apps.
CREATE OR REPLACE FUNCTION worker_ticker_exclusion_same_app() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM tickers t JOIN workers w ON w.app_id = t.app_id
    WHERE t.id = NEW.ticker_id AND w.id = NEW.worker_id
  ) THEN
    RAISE EXCEPTION 'worker ticker exclusion requires one App'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_worker_ticker_exclusions_same_app';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

DROP TRIGGER IF EXISTS trg_worker_ticker_exclusions_same_app ON worker_ticker_exclusions;
CREATE TRIGGER trg_worker_ticker_exclusions_same_app
  BEFORE INSERT OR UPDATE OF worker_id, ticker_id ON worker_ticker_exclusions
  FOR EACH ROW EXECUTE FUNCTION worker_ticker_exclusion_same_app();
