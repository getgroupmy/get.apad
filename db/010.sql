-- Data retention and erasure (src/retention.js). Idempotent.
--
-- Each organisation may shorten or lengthen how long the gateway keeps personal data; a NULL period
-- uses the gateway default (JOB_RESULT_TTL_HOURS, SUBMISSION_RETENTION_DAYS, BATCH_RETENTION_DAYS,
-- WEBHOOK_RETENTION_DAYS). The purge never touches the audit log, whose hash chain must stay whole, and
-- never touches work still in progress. Usage counts hold no personal data and are kept for billing.
CREATE TABLE IF NOT EXISTS retention(
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  -- Lookup inputs and results, after the job finishes.
  job_data_hours integer CHECK (job_data_hours BETWEEN 1 AND 2160),
  -- Submission payloads and receipts, after the submission reaches a final status.
  submission_content_days integer CHECK (submission_content_days BETWEEN 1 AND 3650),
  -- Ended bulk lookups (the batch and its items), after they end.
  batch_days integer CHECK (batch_days BETWEEN 1 AND 3650),
  -- Webhook delivery records (identifiers and statuses only), once delivered or given up.
  webhook_days integer CHECK (webhook_days BETWEEN 1 AND 365),
  updated_by text,
  updated_at timestamptz,
  -- The last purge that removed anything for this organisation, and what it removed.
  last_purge_at timestamptz,
  last_purge jsonb
);

-- When a submission's payload and receipt were removed (by retention or erasure). Its record, hash,
-- status and approvals stay.
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS content_purged_at timestamptz;
CREATE INDEX IF NOT EXISTS submissions_purge ON submissions(updated_at) WHERE payload_ciphertext IS NOT NULL OR receipt_ciphertext IS NOT NULL;
CREATE INDEX IF NOT EXISTS batches_ended ON batches(finished_at) WHERE status <> 'running';

-- Erasure of a revoked account's stored data. The row stays (the audit log and usage refer to its id),
-- with its label and consent reference replaced. erasure_reference is the request's reference, for
-- example a ticket number: never personal data.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS erased_at timestamptz;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS erased_by text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS erasure_reference text;
DO $$BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='accounts_erased_revoked') THEN
    ALTER TABLE accounts ADD CONSTRAINT accounts_erased_revoked CHECK (erased_at IS NULL OR revoked_at IS NOT NULL);
  END IF;
END$$;
