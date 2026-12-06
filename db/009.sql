-- Bulk lookups (src/batches.js). Idempotent.
--
-- A batch is one API client's list of lookups of one type on one APAD account. Its items are not queued
-- all at once: the worker's feeder turns them into ordinary lookup jobs a few at a time, so a batch
-- never fills the account's queue, and it rechecks the grant, the account, the session and the quotas
-- for every item it queues. Each queued item is counted as one lookup.
--
-- batch_items.input_ciphertext holds an item's input, sealed to the item, until the item is queued
-- (the job then holds it, and it is purged with the job's after JOB_RESULT_TTL_HOURS) or until the
-- item will never run (cancelled or skipped), when it is cleared.
CREATE TABLE IF NOT EXISTS batches(
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  app_id uuid NOT NULL,
  account_id uuid NOT NULL,
  lookup text NOT NULL,
  -- running: items are being queued or are still running. finished: every item ended.
  -- cancelled: the client or a console user cancelled it. stopped: the gateway stopped queueing
  -- items (stop_reason says why: quota_exceeded, forbidden, account_not_active, needs_reauth,
  -- no_session, unknown_lookup); items already queued still ran.
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','finished','cancelled','stopped')),
  stop_reason text,
  total integer NOT NULL CHECK (total BETWEEN 1 AND 1000),
  -- Item counts by status, written when the batch ends (for the webhook and the console).
  counts jsonb,
  cancelled_by text,
  -- Optional client key: the same key and request return the same batch instead of a second one.
  idempotency_key text,
  request_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  FOREIGN KEY (tenant_id, app_id) REFERENCES apps(tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts(tenant_id, id),
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE INDEX IF NOT EXISTS batches_running ON batches(created_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS batches_app ON batches(tenant_id, app_id, created_at DESC);
CREATE INDEX IF NOT EXISTS batches_tenant ON batches(tenant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS batches_idempotency ON batches(tenant_id, app_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- status: pending (not queued yet), queued (job_id names its lookup job, whose status is the item's),
-- cancelled (never queued: the batch was cancelled), skipped (never queued: the batch was stopped).
CREATE TABLE IF NOT EXISTS batch_items(
  tenant_id uuid NOT NULL,
  batch_id uuid NOT NULL REFERENCES batches(id),
  idx integer NOT NULL CHECK (idx >= 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','queued','cancelled','skipped')),
  input_ciphertext text,
  job_id uuid REFERENCES jobs(id),
  error text,
  PRIMARY KEY (batch_id, idx),
  CHECK ((status = 'queued') = (job_id IS NOT NULL)),
  CHECK (status = 'pending' OR status = 'queued' OR input_ciphertext IS NULL)
);
CREATE INDEX IF NOT EXISTS batch_items_pending ON batch_items(batch_id, idx) WHERE status = 'pending';

-- A lookup job that belongs to a batch. Its own lookup.finished notice is not sent: the client gets
-- one batch.finished notice instead.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS batch_id uuid REFERENCES batches(id);
CREATE INDEX IF NOT EXISTS jobs_batch ON jobs(batch_id) WHERE batch_id IS NOT NULL;

CREATE OR REPLACE FUNCTION webhook_lookup_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'lookup' AND NEW.batch_id IS NULL AND NEW.status IN ('succeeded','failed','needs_reauth','cancelled') AND OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM webhook_enqueue(NEW.tenant_id, NEW.app_id, 'lookup.finished', jsonb_build_object(
      'jobId', NEW.id, 'accountId', NEW.account_id, 'type', NEW.lookup, 'status', NEW.status));
  END IF;
  RETURN NULL;
END$$;

CREATE OR REPLACE FUNCTION webhook_batch_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'running' AND OLD.status = 'running' THEN
    PERFORM webhook_enqueue(NEW.tenant_id, NEW.app_id, 'batch.finished', jsonb_build_object(
      'batchId', NEW.id, 'accountId', NEW.account_id, 'type', NEW.lookup, 'status', NEW.status,
      'stopReason', NEW.stop_reason, 'total', NEW.total, 'counts', NEW.counts));
  END IF;
  RETURN NULL;
END$$;
DROP TRIGGER IF EXISTS batches_webhook ON batches;
CREATE TRIGGER batches_webhook AFTER UPDATE OF status ON batches FOR EACH ROW EXECUTE FUNCTION webhook_batch_event();
