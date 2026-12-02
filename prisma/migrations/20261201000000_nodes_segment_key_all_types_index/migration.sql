-- #5639 (cor:api:090:05, D-2026-11-30-R4): memoryLocSegments shows every node type by default; only comment
-- (and soft-deleted rows) stay out. The #2836 partial index excludes system and chat-message rows too, so a
-- default read can no longer prove its predicate implies that index's and would fall back to the full
-- index with a row filter (a chat root: tens of thousands of messages stepped over). This index holds
-- exactly the rows the new default reads, so each probe lands on an eligible row: one probe per sibling.
-- Additive and expand-safe: nodes_memory_segment_key_eligible_idx and nodes_memory_segment_key_idx stay, so
-- the previous image runs against this schema unchanged (dropping the old index is a later contraction).
-- Plain CREATE INDEX (a Prisma migration runs in a transaction). prisma/post-push.sql carries the same
-- statement; the WHERE clause is segmentEligibleSql() in src/lib/memoryLocSegments.ts, byte for byte (pinned).
CREATE INDEX IF NOT EXISTS nodes_memory_segment_key_all_types_idx
  ON nodes (memory_id, ((replace(loc, ':', chr(1))) COLLATE "C"))
  WHERE deleted_at IS NULL AND node_type <> ALL(ARRAY['comment']) AND loc <> '';
