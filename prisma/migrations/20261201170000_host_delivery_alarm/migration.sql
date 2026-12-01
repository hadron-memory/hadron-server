-- #5735: one alarm when a host stops delivering wakes and chat. Additive only: two new tables, one new App column with a
-- default and one new nullable column on dark_worker_episodes. The previous image runs against this schema.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS delivery_host_alarm_window_seconds INTEGER NOT NULL DEFAULT 600;
ALTER TABLE dark_worker_episodes ADD COLUMN IF NOT EXISTS held_at TIMESTAMP(3);
-- #5735 (Proposed section beside cor:agt:070:11) — the host-delivery episodes, the hosts' delivery acknowledgement clock
-- and the App's window. One source, shared verbatim with migration 20261201170000_host_delivery_alarm. Idempotent: every
-- statement is IF NOT EXISTS or drop-then-add.
ALTER TABLE apps DROP CONSTRAINT IF EXISTS chk_apps_delivery_host_alarm_window;
ALTER TABLE apps ADD CONSTRAINT chk_apps_delivery_host_alarm_window CHECK (
  delivery_host_alarm_window_seconds BETWEEN 300 AND 86400
);

CREATE TABLE IF NOT EXISTS host_delivery_episodes (
  id                 TEXT PRIMARY KEY,
  app_id             TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE ON UPDATE CASCADE,
  host_id            TEXT NOT NULL,
  event_id           TEXT NOT NULL REFERENCES agent_team_events(id) ON DELETE CASCADE ON UPDATE CASCADE,
  recovered_event_id TEXT REFERENCES agent_team_events(id) ON DELETE CASCADE ON UPDATE CASCADE,
  opened_at          TIMESTAMP(3) NOT NULL,
  ended_at           TIMESTAMP(3)
);
-- Unique INDEXES, as Prisma models @unique and `db push` builds them, so push and the migration leave the same catalog.
CREATE UNIQUE INDEX IF NOT EXISTS host_delivery_episodes_event_id_key ON host_delivery_episodes (event_id);
CREATE UNIQUE INDEX IF NOT EXISTS host_delivery_episodes_recovered_event_id_key ON host_delivery_episodes (recovered_event_id);
CREATE INDEX IF NOT EXISTS host_delivery_episodes_app_id_ended_at_idx ON host_delivery_episodes (app_id, ended_at);
-- A recovered episode is ended (one that ended with its App or registration has no recovery event); an end is never before its open.
ALTER TABLE host_delivery_episodes DROP CONSTRAINT IF EXISTS chk_host_delivery_episodes_shape;
ALTER TABLE host_delivery_episodes ADD CONSTRAINT chk_host_delivery_episodes_shape CHECK (
  (ended_at IS NULL OR ended_at >= opened_at) AND
  (recovered_event_id IS NULL OR ended_at IS NOT NULL)
);
-- One OPEN episode per (App, host): the race between two passes or instances is decided here.
CREATE UNIQUE INDEX IF NOT EXISTS host_delivery_episodes_one_open_uniq ON host_delivery_episodes (app_id, host_id) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS host_delivery_acks (
  app_id        TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE ON UPDATE CASCADE,
  host_id       TEXT NOT NULL,
  watched_since TIMESTAMP(3) NOT NULL,
  last_acked_at TIMESTAMP(3),
  CONSTRAINT host_delivery_acks_pkey PRIMARY KEY (app_id, host_id)
);

-- Every host that exists at deploy is watched from now: nothing recorded its earlier acknowledgements, so it is not
-- judged silent before it has had a whole window to make one.
INSERT INTO host_delivery_acks (app_id, host_id, watched_since)
SELECT app_id, host_id, (now() AT TIME ZONE 'UTC') FROM host_registrations
ON CONFLICT (app_id, host_id) DO NOTHING;
