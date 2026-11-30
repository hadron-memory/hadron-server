-- #4175 (cor:acl:140:01): a grant an install wrote from an agent's grant request records that AGENT as requester. One nullable,
-- FK-free sealed id, like the other requested_by_* columns. Additive: a previous image ignores it. The append-only guard
-- (grant-invariants.sql) lists the movable columns and this one is not among them, so it cannot change after the insert.
ALTER TABLE "grants" ADD COLUMN IF NOT EXISTS "requested_by_agent_id" TEXT;
