-- Usage counts and monthly quotas. Idempotent.
--
-- A lookup counts when it is accepted (queued); a submission counts when its client asks for it to be
-- sent (drafts are free). Each counted event adds 1 to four rows of usage_counts, in the same
-- transaction as the work itself: (client, account), (client, all accounts), (all clients, account)
-- and (all clients, all accounts). The all-zero uuid stands for "all". A quota may be set on any of
-- those four levels; src/usage.js refuses an event that would take any applicable count over its
-- limit, and the whole transaction rolls back, so a refused request is never counted.
-- period is the first day of the month in USAGE_TIMEZONE (default UTC).
CREATE TABLE IF NOT EXISTS usage_counts(
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  period date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('lookup','submission')),
  app_id uuid NOT NULL,
  account_id uuid NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (tenant_id, period, kind, app_id, account_id)
);

CREATE TABLE IF NOT EXISTS quotas(
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind IN ('lookup','submission')),
  app_id uuid NOT NULL,
  account_id uuid NOT NULL,
  monthly_limit integer NOT NULL CHECK (monthly_limit >= 0 AND monthly_limit <= 10000000),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, app_id, account_id)
);
