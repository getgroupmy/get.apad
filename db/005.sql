-- Milestone 5: submissions with explicit human approval. Idempotent.
--
-- Life cycle (every change is a conditional UPDATE from the expected state):
--   draft -> pending_approval        API client with the submit scope asks for submission
--   pending_approval -> approved     a named console user approves the exact payload hash
--   pending_approval -> declined     a console user declines
--   draft|pending_approval -> cancelled   the API client withdraws it
--   approved -> submitting           the worker, immediately before touching the portal
--   submitting -> submitted          portal accepted it (receipt stored)
--   submitting -> rejected           portal refused it; nothing recorded
--   submitting -> not_submitted      certain nothing was sent (e.g. signed out before the form)
--   submitting -> uncertain          anything else: error, timeout, lost worker. NEVER retried.
--   uncertain -> submitted|not_submitted   reconciliation (a read-only search on the portal)
--   not_submitted -> approved        only by a new explicit human approval
CREATE TABLE IF NOT EXISTS submissions(
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  account_id uuid NOT NULL,
  app_id uuid NOT NULL,
  type text NOT NULL,
  idempotency_key text NOT NULL,
  payload_ciphertext text,
  payload_hash text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','submitting','submitted','rejected','not_submitted','uncertain','declined','cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  requested_at timestamptz,
  approved_by text,
  approved_at timestamptz,
  approved_hash text,
  receipt_ciphertext text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, app_id, idempotency_key),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, app_id) REFERENCES apps(tenant_id, id),
  -- An approved or later submission always records who approved which hash.
  CHECK (status IN ('draft','pending_approval','declined','cancelled') OR (approved_by IS NOT NULL AND approved_hash IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS submissions_tenant ON submissions(tenant_id, created_at DESC);

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS submission_id uuid;
DO $$BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='jobs_kind_check' AND pg_get_constraintdef(oid) LIKE '%reconcile%') THEN
    ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_kind_check;
    ALTER TABLE jobs ADD CONSTRAINT jobs_kind_check CHECK (kind IN ('session_check','lookup','submit','reconcile'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='jobs_submission_fk') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_submission_fk FOREIGN KEY (tenant_id, submission_id) REFERENCES submissions(tenant_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='jobs_submission_shape') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_submission_shape CHECK ((kind IN ('submit','reconcile')) = (submission_id IS NOT NULL));
  END IF;
END$$;
-- At most one queued or running job per submission, whatever else happens.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_active_per_submission ON jobs(submission_id) WHERE status IN ('queued','running');
