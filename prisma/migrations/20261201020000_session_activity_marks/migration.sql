-- #5663 (cor:agt:050:20): the instant of a team-chat delivery that may be a task holder's first activity after a stall
-- alarm. Additive: a new, empty table.
CREATE TABLE "session_activity_marks" (
    "session_id" TEXT NOT NULL,
    "delivered_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "session_activity_marks_pkey" PRIMARY KEY ("session_id","delivered_at")
);

ALTER TABLE "session_activity_marks" ADD CONSTRAINT "session_activity_marks_session_id_fkey"
  FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- #5663: the session a first-activity mark records is a typed reference, under the same #1162 writer fence as every other
-- one. The fence function exists from migration 20261016050000; this file is applied after it.
DROP TRIGGER IF EXISTS worker_reference_fence_1162 ON "session_activity_marks";
CREATE TRIGGER worker_reference_fence_1162 AFTER INSERT OR UPDATE ON "session_activity_marks"
  FOR EACH ROW EXECUTE FUNCTION worker_reference_fence_1162('s:$.session_id');
