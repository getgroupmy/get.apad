-- Personal data access log (src/personal-data-log.js). Idempotent.
--
-- One row each time an API client is sent a lookup result with personal data in it (fields marked
-- personal, such as the vehicle owner's name: db/024.sql). It records which client, which account, which
-- job (and batch item), which fields and by which route, never the values. subject_hash is a keyed hash
-- of the lookup input (the plate), so the log can be searched by plate without storing it; it is cleared
-- when the account is erased. Rows are deleted after the organisation's period (src/retention.js).
CREATE TABLE IF NOT EXISTS personal_data_releases(
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  app_id uuid NOT NULL,
  account_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  lookup text NOT NULL,
  fields text[] NOT NULL CHECK (cardinality(fields) > 0),
  via text NOT NULL CHECK (via IN ('job','batch_items','batch_csv')),
  job_id uuid,
  batch_id uuid,
  item_index integer,
  subject_hash text,
  request_id text NOT NULL,
  FOREIGN KEY (tenant_id, app_id) REFERENCES apps(tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS personal_data_releases_tenant ON personal_data_releases(tenant_id, id DESC);
CREATE INDEX IF NOT EXISTS personal_data_releases_subject ON personal_data_releases(tenant_id, subject_hash) WHERE subject_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS personal_data_releases_job ON personal_data_releases(tenant_id, job_id);
CREATE INDEX IF NOT EXISTS personal_data_releases_at ON personal_data_releases(at);

ALTER TABLE retention ADD COLUMN IF NOT EXISTS personal_data_log_days integer;
DO $$ BEGIN
  ALTER TABLE retention ADD CONSTRAINT retention_personal_data_log_days CHECK (personal_data_log_days BETWEEN 30 AND 3650);
EXCEPTION WHEN duplicate_object THEN NULL; END$$;
