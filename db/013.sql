-- Client IP allowlists. Idempotent.
--
-- An API client can be limited to the addresses its servers use. An empty list means any address
-- (the default, and the usual choice for sandbox clients). A key used from an address outside a
-- non-empty list is refused before the request is handled.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS allowed_ips cidr[] NOT NULL DEFAULT '{}';
DO $$ BEGIN
  ALTER TABLE apps ADD CONSTRAINT apps_allowed_ips_limit CHECK (cardinality(allowed_ips) <= 50 AND array_position(allowed_ips, NULL) IS NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END$$;

-- Refused uses, one row per client and address, so a flood of attempts from one address is one row.
-- audited_at marks the refusal that was audited: at most one audit record per client an hour. At most
-- 1000 addresses are kept per client (src/allowlist.js). Rows not seen for 30 days are deleted by
-- housekeeping.
CREATE TABLE IF NOT EXISTS app_ip_refusals(
  tenant_id uuid NOT NULL,
  app_id uuid NOT NULL,
  address inet NOT NULL,
  first_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz NOT NULL DEFAULT now(),
  count bigint NOT NULL DEFAULT 1,
  audited_at timestamptz,
  PRIMARY KEY (tenant_id, app_id, address),
  FOREIGN KEY (tenant_id, app_id) REFERENCES apps(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS app_ip_refusals_recent ON app_ip_refusals(last_at);
