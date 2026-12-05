-- Milestone 3: per-account browser sessions and a job queue with account-level locks.
-- Idempotent: the server applies every db/*.sql file in order at startup.

-- One portal browser session per APAD account. state_ciphertext is the Playwright storage state
-- (cookies and local storage) sealed with VAULT_KEY and bound to tenant/account. It is never returned
-- by any API. status: valid (last check passed), needs_reauth (a person must sign in again), unchecked.
CREATE TABLE IF NOT EXISTS browser_sessions(
  tenant_id uuid NOT NULL,
  account_id uuid NOT NULL,
  state_ciphertext text NOT NULL,
  status text NOT NULL DEFAULT 'unchecked' CHECK (status IN ('unchecked','valid','needs_reauth')),
  imported_by text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now(),
  checked_at timestamptz,
  PRIMARY KEY (tenant_id, account_id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts(tenant_id, id)
);

-- Jobs run by the worker. A job runs only while it holds a lease; an expired lease is treated as an
-- uncertain outcome and the job is failed, never silently re-run.
CREATE TABLE IF NOT EXISTS jobs(
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  account_id uuid NOT NULL,
  app_id uuid,
  kind text NOT NULL CHECK (kind IN ('session_check')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','needs_reauth','cancelled')),
  requested_by text NOT NULL,
  result jsonb,
  error text,
  worker text,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, app_id) REFERENCES apps(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(created_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS jobs_account ON jobs(tenant_id, account_id, created_at DESC);
-- The account-level lock: the database refuses a second running job for the same APAD account,
-- so two workers can never drive one portal login at the same time.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_running_per_account ON jobs(tenant_id, account_id) WHERE status = 'running';
