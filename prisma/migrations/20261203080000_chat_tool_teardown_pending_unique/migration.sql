-- #5629 (cor:int:030:03 clauses 1, 2, 4): a TERMINAL (CONFIRMED/CAPPED) teardown intent must not block a later obligation for the same
-- tool registration id. The unique key moves from every row to the PENDING rows only, so a terminal row stays as history (a capped
-- row keeps the record that the cap was reached, clause 4) and a fresh PENDING intent can be recorded beside it.
-- The new index is created first, then the old one dropped. Not rolling-deploy safe by nature: a build that still infers the old
-- unconditional key in ON CONFLICT cannot use a partial index and its insert fails loudly (42P10), and the old key cannot stay
-- (it is exactly what blocks a fresh intent). Migrations run at boot before the new build serves, on a single container.
-- The table holds one row per teardown obligation (terminal rows stay as history, so it grows slowly; no pruning is built); both index builds are brief.
CREATE UNIQUE INDEX IF NOT EXISTS chat_tool_teardown_intents_pending_uniq
  ON chat_tool_teardown_intents (kind, tool_connection_id) WHERE state = 'PENDING';
DROP INDEX IF EXISTS chat_tool_teardown_intents_kind_tool_connection_id_key;
