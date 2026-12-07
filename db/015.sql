-- API request log. Idempotent.
--
-- One row per /v1 request whose key belongs to an API client (requests with no or an unknown key cannot be
-- attributed to an organisation and are not logged). It holds what is needed to debug a client: the
-- route pattern (not the raw path), the id in the path if any, status, error code, client address, which
-- key was used and how long the request took. It never holds request or response bodies, query strings,
-- plates or keys. Rows are deleted after the organisation's request log period (src/retention.js).
CREATE TABLE IF NOT EXISTS api_requests(
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  app_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  method text NOT NULL,
  route text NOT NULL,
  resource_id uuid,
  status smallint NOT NULL,
  error text,
  address inet,
  old_key boolean NOT NULL DEFAULT false,
  duration_ms integer NOT NULL,
  request_id text NOT NULL,
  FOREIGN KEY (tenant_id, app_id) REFERENCES apps(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS api_requests_app ON api_requests(tenant_id, app_id, id DESC);
CREATE INDEX IF NOT EXISTS api_requests_tenant ON api_requests(tenant_id, id DESC);
CREATE INDEX IF NOT EXISTS api_requests_at ON api_requests(at);

ALTER TABLE retention ADD COLUMN IF NOT EXISTS request_log_days integer;
DO $$ BEGIN
  ALTER TABLE retention ADD CONSTRAINT retention_request_log_days CHECK (request_log_days BETWEEN 1 AND 365);
EXCEPTION WHEN duplicate_object THEN NULL; END$$;
