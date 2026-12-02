-- #5663: the session a first-activity mark records is a typed reference, under the same #1162 writer fence as every other
-- one. The fence function exists from migration 20261016050000; this file is applied after it.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "session_activity_marks";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "session_activity_marks"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('s:$.session_id');
