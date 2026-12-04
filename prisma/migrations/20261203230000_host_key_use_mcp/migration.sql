-- #5814 (cor:agt:070:07): an MCP tool call by an App key is a use of the key, recorded as 'mcp' (never counted; a refused call carries its code). Carries 'signing' (#5815) and 'app_write' (#5817), applied before it.
ALTER TABLE host_key_uses DROP CONSTRAINT IF EXISTS chk_host_key_uses_shape;
ALTER TABLE host_key_uses ADD CONSTRAINT chk_host_key_uses_shape CHECK (
  action IN ('register', 'collect', 'report', 'availability', 'read', 'session', 'issue', 'deliver', 'stop', 'reset', 'terminal', 'checkpoint', 'sweep', 'wake_ack', 'task_write', 'signing', 'app_write', 'mcp') AND
  -- #5810: a task write is recorded only when it is REFUSED (no host key is admitted at those doors), so it carries a code and no count.
  (action <> 'task_write' OR (refused_code IS NOT NULL AND count IS NULL)) AND
  -- #5815: a signing use (a request or withdrawal of a node, grant or selection signature), admitted or refused, is never counted.
  (action <> 'signing' OR count IS NULL) AND
  -- #5817: an App write is recorded only when it is REFUSED too (updateApp admits no key), so it carries a code and no count.
  (action <> 'app_write' OR (refused_code IS NOT NULL AND count IS NULL)) AND
  -- #5814: an MCP tool call by an App key, answered or refused, is never counted (a tool's answer has no uniform row count).
  (action <> 'mcp' OR count IS NULL) AND
  host_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' AND
  (count IS NULL OR count >= 0) AND
  -- A refused report may name no operation it could see; an accepted one always names its own. #2162: so does a
  -- context-reset protocol step (`reset`).
  (CASE WHEN refused_code IS NULL THEN (action IN ('report', 'reset', 'checkpoint')) = (operation_id IS NOT NULL)
        ELSE (operation_id IS NULL OR action IN ('report', 'reset', 'checkpoint')) AND refused_code ~ '^[A-Z][A-Z0-9_]{0,63}$' END)
);
