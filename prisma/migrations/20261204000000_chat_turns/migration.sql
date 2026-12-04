-- #1418: server-owned chat turns and judges, persisted before the model call (Holger's rulings of 2026-11-11).
CREATE TYPE "ChatTurnKind" AS ENUM ('TURN', 'JUDGE');
CREATE TYPE "ChatTurnState" AS ENUM ('PENDING', 'RUNNING', 'APPLIED', 'FAILED', 'UNKNOWN');

CREATE TABLE "chat_turns" (
  "id" TEXT NOT NULL,
  "chat_root_node_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "kind" "ChatTurnKind" NOT NULL,
  "client_key" TEXT NOT NULL,
  "state" "ChatTurnState" NOT NULL DEFAULT 'PENDING',
  "result" JSONB,
  "message_id" TEXT,
  "error_code" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "chat_turns_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "chat_turns_client_key" ON "chat_turns"("chat_root_node_id", "user_id", "kind", "client_key");
CREATE INDEX "chat_turns_in_flight" ON "chat_turns"("chat_root_node_id", "kind", "state");
CREATE INDEX "chat_turns_user_id_idx" ON "chat_turns"("user_id");
ALTER TABLE "chat_turns" ADD CONSTRAINT "chat_turns_chat_root_node_id_fkey" FOREIGN KEY ("chat_root_node_id") REFERENCES "nodes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_turns" ADD CONSTRAINT "chat_turns_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
