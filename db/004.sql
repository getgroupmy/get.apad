-- Milestone 4: typed lookup jobs. Idempotent.
-- lookup: the lookup type (adapter-defined, e.g. fixture.record). input_ciphertext / output_ciphertext:
-- the client's input and the typed result, sealed with VAULT_KEY bound to the job, because they may hold
-- personal data. Both are cleared after JOB_RESULT_TTL_HOURS (default 24) by the worker.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS lookup text;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS input_ciphertext text;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS output_ciphertext text;
DO $$BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='jobs_kind_check' AND pg_get_constraintdef(oid) LIKE '%lookup%') THEN
    ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_kind_check;
    ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK (kind IN ('session_check','lookup'));
  END IF;
  -- A lookup always names its type and the API client that asked for it.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='jobs_lookup_shape') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_lookup_shape CHECK ((kind = 'lookup') = (lookup IS NOT NULL AND app_id IS NOT NULL));
  END IF;
END$$;
CREATE INDEX IF NOT EXISTS jobs_app ON jobs(tenant_id, app_id, created_at DESC) WHERE app_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_purge ON jobs(finished_at) WHERE input_ciphertext IS NOT NULL OR output_ciphertext IS NOT NULL;
