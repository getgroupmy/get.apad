-- Pausing an account (src/account-pause.js). Idempotent.
-- A paused account takes no new work from API clients (409 account_paused), and nothing queued for it
-- is started: jobs wait in the queue and bulk lookups stop feeding until it resumes. A job already
-- running finishes. Pausing revokes nothing. With paused_until the pause ends by itself at that time.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS paused_at timestamptz;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS paused_by text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS pause_reason text CHECK (pause_reason IS NULL OR length(pause_reason) BETWEEN 1 AND 200);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS paused_until timestamptz;
