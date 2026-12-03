-- #5629 (cor:int:030:03 clauses 1, 2, 4): a TERMINAL (CONFIRMED/CAPPED) teardown intent must not block a later obligation for the same
-- tool registration id. The unique key moves from every row to the PENDING rows only, so a terminal row stays as history (a capped
-- row keeps the record that the cap was reached, clause 4) and a fresh PENDING intent can be recorded beside it.
-- Expand-safe: the new index is created first, then the old one dropped; a build that still names the old key in ON CONFLICT
-- fails loudly on the missing arbiter rather than silently, and every insert in this build names the new one.
-- The table holds one row per deleted chat tool registration (small); both index builds are brief.
CREATE UNIQUE INDEX IF NOT EXISTS chat_tool_teardown_intents_pending_uniq
  ON chat_tool_teardown_intents (kind, tool_connection_id) WHERE state = 'PENDING';
DROP INDEX IF EXISTS chat_tool_teardown_intents_kind_tool_connection_id_key;
