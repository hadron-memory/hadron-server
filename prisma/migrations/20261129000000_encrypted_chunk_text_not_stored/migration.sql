-- #5094 (option (a) of #4904): an encrypted memory's node_embeddings rows store no chunk_text.
-- Creates the two triggers (verbatim from prisma/encrypted-chunk-text-invariants.sql, which post-push.sql applies to dev and
-- test databases) and scrubs the rows written before them. Reads and writes ids, memories.is_encrypted and chunk_text only,
-- never content. Idempotent; refuses on nothing, so it never raises. expand-safe for WRITES only: the previous image's writes still work
-- (it writes text, which the trigger turns into NULL). Its READS of an encrypted memory's passages do not: the previous
-- image declares Passage.text non-null (a GraphQL error for such a passage) and its MCP chunk view calls p.text.split
-- (an error), until the new image serves. Node-mode search is unaffected. Ops: expect those errors for passage searches of
-- encrypted memories during the rollout window only.
-- Holds SHARE ROW EXCLUSIVE on node_embeddings and memories while the triggers are created, and the trigger it creates in the
-- same transaction closes the window in which an old instance could write text again.
-- What the scrub does not reach: the old text stays in dead tuples until VACUUM reclaims it, and in WAL archives and backups
-- until they age out. A VACUUM node_embeddings after deploy is a separate ops step that needs its own register grant.
BEGIN;
-- #5094 (option (a) of #4904, Holger 2026-11-24; hrn:node:hadronmemory.com:specs:cor:sec:040:03): an encrypted memory's
-- node_embeddings rows hold the vector and the locators and NO passage text. chunk_text is NULL for every row whose memory is
-- encrypted, whoever writes it. The server's embed writer already passes NULL for such a memory; these two triggers are the
-- backstop for every other writer (an older server image during a deploy, a script, a future writer).
--
-- 1. Insert/update: coerce to NULL, never raise. During the deploy window an old instance still passes text for an encrypted
--    memory; that write must neither leak nor fail. The memory row is read FOR KEY SHARE, the lock the node_embeddings.memory_id
--    foreign-key check already takes, so this adds no new lock order, and a flip that holds the row FOR UPDATE makes the write
--    wait and then see is_encrypted = true.
-- 2. Flip: when a memory becomes encrypted, its earlier rows lose their text in the same transaction, at every flip site
--    (encryptMemory and the anonymous-memory promotion), as memory_encrypted_signing does for open signing requests.
--
-- Reads and writes ids, memories.is_encrypted and chunk_text only; never content. Idempotent (CREATE OR REPLACE, DROP TRIGGER
-- IF EXISTS). The functions run as the invoker and need nothing beyond the serve role's grants.
CREATE OR REPLACE FUNCTION hadron_node_embedding_no_text_when_encrypted() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  enc boolean;
BEGIN
  IF NEW.chunk_text IS NOT NULL THEN
    SELECT is_encrypted INTO enc FROM memories WHERE id = NEW.memory_id FOR KEY SHARE;
    IF enc THEN
      NEW.chunk_text := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS node_embedding_no_text_when_encrypted ON node_embeddings;
CREATE TRIGGER node_embedding_no_text_when_encrypted BEFORE INSERT OR UPDATE OF chunk_text, memory_id ON node_embeddings
FOR EACH ROW EXECUTE FUNCTION hadron_node_embedding_no_text_when_encrypted();

CREATE OR REPLACE FUNCTION hadron_memory_encrypted_chunk_text() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.is_encrypted AND NOT OLD.is_encrypted THEN
    -- No lock is taken here, deliberately. Both production flip sites already hold the memory FOR UPDATE in the flip transaction
    -- (encryptMemory, the anonymous promotion), so an embed that holds KEY SHARE makes them wait. A trigger-side FOR UPDATE
    -- would also stop a plain-UPDATE flip from running beside a git mirror's FOR KEY SHARE fence, which the R206 and #1273
    -- fence tests drive, so it is not added (#5094 review, the P1 #1 discussion). Drift canary (read-only, any cause): SELECT count(*) FROM node_embeddings ne JOIN memories m ON m.id = ne.memory_id WHERE m.is_encrypted AND ne.chunk_text IS NOT NULL; must be 0.
    UPDATE node_embeddings SET chunk_text = NULL WHERE memory_id = NEW.id AND chunk_text IS NOT NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS memory_encrypted_chunk_text ON memories;
CREATE TRIGGER memory_encrypted_chunk_text AFTER UPDATE OF is_encrypted ON memories
FOR EACH ROW EXECUTE FUNCTION hadron_memory_encrypted_chunk_text();

UPDATE node_embeddings ne SET chunk_text = NULL
  FROM memories m
 WHERE m.id = ne.memory_id AND m.is_encrypted AND ne.chunk_text IS NOT NULL;
COMMIT;
