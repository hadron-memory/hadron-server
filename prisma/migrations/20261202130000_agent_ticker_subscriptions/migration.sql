CREATE TABLE "agent_ticker_subscriptions" (
  "id" TEXT NOT NULL,
  "agent_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "normalized_name" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "chk_agent_ticker_subscription_name" CHECK ("name" <> '' AND "name" = btrim("name") AND "normalized_name" = lower("name")),
  CONSTRAINT "agent_ticker_subscriptions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "agent_ticker_subscriptions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "agent_ticker_subscriptions_agent_name_key" ON "agent_ticker_subscriptions"("agent_id", "normalized_name");
