-- #5532 item 2 (hrn:node:hadronmemory.com:specs:cor:agt:050:27 part 3; Holger, 2026-11-29): a context reset's checkpoint is handed to
-- the worker once. Two nullable columns on the worker session row; no backfill, no default, no refusal on data.
-- expand-safe: the previous image runs against this schema
-- prod-preflight: none needed
ALTER TABLE "sessions" ADD COLUMN "pending_checkpoint_node_id" TEXT;
ALTER TABLE "sessions" ADD COLUMN "checkpoint_taken_at" TIMESTAMP(3);
