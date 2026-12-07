-- #6054: the latest rejection's closed code, optional text, and time are stored together.
ALTER TABLE agent_tasks DROP CONSTRAINT IF EXISTS chk_agent_tasks_rejection;
ALTER TABLE agent_tasks ADD CONSTRAINT chk_agent_tasks_rejection CHECK (
  (rejection_reason_code IS NULL AND rejection_reason_text IS NULL AND rejected_at IS NULL) OR
  (rejection_reason_code IS NOT NULL AND rejection_reason_code IN ('missing_input', 'cannot_do', 'refused', 'out_of_scope', 'duplicate') AND
   rejected_at IS NOT NULL AND
   (rejection_reason_text IS NULL OR char_length(rejection_reason_text) BETWEEN 1 AND 2000))
);
