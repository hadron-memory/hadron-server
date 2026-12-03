-- #6026 (slice 2 of #5888): a memoryLocSegments read narrowed to node type 'system' (the one type neither the
-- #2836 eligible index nor a per-type plan serves) filtered the whole all-types index: about 50,000 entries per
-- pass at 50,000 other-type rows, 78 ms for a 10-row page. This partial index holds only live, non-empty-loc
-- 'system' rows; a read whose type list is exactly {system} proves its predicate implies the WHERE clause and
-- takes it (0.19 ms on the same fixture). Rows of every other type write no entry, so their inserts and updates
-- are untouched (write cost measured within noise of baseline, issue #6026).
-- Additive and expand-safe: nothing is dropped or altered, so the previous image runs against this schema.
-- Plain CREATE INDEX (a Prisma migration runs in a transaction): it takes a SHARE lock on nodes while it scans.
-- prisma/post-push.sql carries the same statement (keep in lockstep; pinned).
CREATE INDEX IF NOT EXISTS nodes_memory_segment_key_system_idx
  ON nodes (memory_id, ((replace(loc, ':', chr(1))) COLLATE "C"))
  WHERE deleted_at IS NULL AND node_type = 'system' AND loc <> '';
