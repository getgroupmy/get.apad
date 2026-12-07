-- Webhook delivery replay. Idempotent.
--
-- A delivered or failed notice can be sent again: it goes back to pending with a fresh set of attempts,
-- keeps its id (X-GetApad-Delivery) and payload, and carries X-GetApad-Replay with how many times it has
-- been replayed. Only notices still stored can be replayed (src/retention.js removes old ones).
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS replays integer NOT NULL DEFAULT 0;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS replayed_at timestamptz;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS replayed_by text;
CREATE INDEX IF NOT EXISTS webhook_deliveries_failed ON webhook_deliveries(tenant_id, app_id, created_at) WHERE status = 'failed';
