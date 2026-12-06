-- Production hardening. Idempotent.
-- Shared token buckets, so rate limits and sign-in throttles hold across several gateway instances.
-- Rows are small and short-lived; the server deletes buckets idle for an hour.
CREATE TABLE IF NOT EXISTS rate_limits(
  key text PRIMARY KEY,
  tokens double precision NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS rate_limits_at ON rate_limits(at);
CREATE INDEX IF NOT EXISTS webhook_deliveries_finished ON webhook_deliveries(created_at) WHERE status <> 'pending';
