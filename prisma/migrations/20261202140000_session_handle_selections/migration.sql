-- #5857 (H1 of plans:mcp-scale): a named session carries what sessionless /mcp needs to resolve a call from the record:
-- a server-minted friendly handle (unique per user among OPEN sessions), and the organization and scope the session selected.
-- Three nullable columns on sessions, null for every existing row: no backfill, no default, no refusal on data.
-- expand-safe: the previous image runs against this schema
-- prod-preflight: required
ALTER TABLE "sessions" ADD COLUMN "handle" TEXT;
ALTER TABLE "sessions" ADD COLUMN "selected_organization_id" TEXT;
ALTER TABLE "sessions" ADD COLUMN "selected_scope_id" TEXT;
-- Partial (Prisma cannot model the WHERE): one handle per user among open, undeleted sessions. Built on an empty column, so the
-- build holds no row to refuse. Synced with prisma/post-push.sql.
CREATE UNIQUE INDEX "sessions_user_handle_open_uniq" ON "sessions"("user_id", "handle") WHERE ("handle" IS NOT NULL AND "ended_at" IS NULL AND "deleted_at" IS NULL);
