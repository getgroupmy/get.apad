-- API key rotation with overlap. Idempotent.
--
-- When a key is rotated with an overlap, the old key's hash moves to previous_key_hash and keeps working
-- until previous_key_until, so the client can switch over without downtime. Every rotation ends any
-- earlier old key. Housekeeping clears an old key once it has expired; an administrator can end it early.
-- Last-used times (to the minute) show which key the client is using.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS previous_key_hash text;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS previous_key_until timestamptz;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS previous_key_last_used_at timestamptz;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS key_last_used_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS apps_previous_key_hash ON apps(previous_key_hash) WHERE previous_key_hash IS NOT NULL;
DO $$ BEGIN
  ALTER TABLE apps ADD CONSTRAINT apps_previous_key_pair CHECK ((previous_key_hash IS NULL) = (previous_key_until IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END$$;
