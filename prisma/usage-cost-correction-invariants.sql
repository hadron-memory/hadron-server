-- #5024 (billing A15, hrn:node:hadronmemory.com:specs:cor:dmo:170:06): a cost correction is only ever added. The correction
-- of a unit's cost is evidence that the cost was once wrong and what it was corrected to, so no row is changed or deleted, not
-- even by an operator; a further correction is a new row (the newest stands). One source, shared verbatim with migration
-- 20261129120000_usage_cost_corrections (pinned by src/test/migrations/usageCostCorrection5024.test.ts), applied by
-- post-push.sql and the test globalSetup.
--
-- DELETE: always refused. (The unit and the corrected price row each restrict their own deletion while a correction names
-- them, so no cascade reaches this table.)
-- UPDATE: refused unless only created_by changes, and only from a user to the user it was merged into, along a user_merges row
-- (mergeUsers writes it before it re-points; the same answer as the credit ledger's and the price rows').
-- Every other column is frozen, and so is any column a later slice adds until that slice exempts it on purpose.
-- TRUNCATE fires no row trigger; it is the TEST-ONLY cleanup path (src/test/helpers.ts cleanDb).
-- Schema-qualified and search_path-pinned on purpose: an unqualified name would resolve to a session TEMP table of the same name
-- first (TEMP is granted to PUBLIC), letting a DML-only role forge the merge proof (as #5083's SEC10 found for the ledger).
CREATE OR REPLACE FUNCTION hadron_usage_cost_correction_user_merged(old_id text, new_id text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT old_id IS NOT NULL AND new_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM public.user_merges m WHERE m.source_user_id = old_id AND m.target_user_id = new_id)
$$;
CREATE OR REPLACE FUNCTION hadron_usage_cost_corrections_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Cost corrections are kept: a correction is never deleted' USING ERRCODE = '23514';
  END IF;
  IF (to_jsonb(NEW) - 'created_by') IS DISTINCT FROM (to_jsonb(OLD) - 'created_by')
     OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NOT hadron_usage_cost_correction_user_merged(OLD.created_by, NEW.created_by)) THEN
    RAISE EXCEPTION 'Cost corrections are kept: a correction is never changed; a further correction is a new row' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS usage_cost_corrections_append_only ON usage_cost_corrections;
CREATE TRIGGER usage_cost_corrections_append_only BEFORE UPDATE OR DELETE ON usage_cost_corrections
FOR EACH ROW EXECUTE FUNCTION hadron_usage_cost_corrections_append_only();
