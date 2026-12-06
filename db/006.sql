-- Milestone 6: webhooks, worker heartbeats. Idempotent.
--
-- Webhooks: each API client may register one https URL. Events are written to webhook_deliveries by
-- triggers in the same transaction as the change, so an event is never lost or invented. Payloads
-- hold identifiers and statuses only: never lookup input, results, submission payloads or receipts.
-- The client fetches details through the API, where its grants are checked again.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS webhook_url text;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS webhook_secret_ciphertext text;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS webhook_previous_secret_ciphertext text;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS webhook_previous_until timestamptz;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS webhook_secret_issued_at timestamptz;

CREATE TABLE IF NOT EXISTS webhook_deliveries(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  app_id uuid NOT NULL,
  event text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_status integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  FOREIGN KEY (tenant_id, app_id) REFERENCES apps(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS webhook_deliveries_app ON webhook_deliveries(tenant_id, app_id, created_at DESC);

-- Queues an event for the app if it has a webhook and is active.
CREATE OR REPLACE FUNCTION webhook_enqueue(t uuid, a uuid, ev text, body jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF a IS NULL THEN RETURN; END IF;
  INSERT INTO webhook_deliveries(tenant_id, app_id, event, payload)
  SELECT t, a, ev, body FROM apps WHERE tenant_id = t AND id = a AND active AND webhook_url IS NOT NULL;
END$$;

CREATE OR REPLACE FUNCTION webhook_submission_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    PERFORM webhook_enqueue(NEW.tenant_id, NEW.app_id, 'submission.updated', jsonb_build_object(
      'submissionId', NEW.id, 'accountId', NEW.account_id, 'type', NEW.type, 'status', NEW.status,
      'previousStatus', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.status END, 'attempts', NEW.attempts));
  END IF;
  RETURN NULL;
END$$;
DROP TRIGGER IF EXISTS submissions_webhook ON submissions;
CREATE TRIGGER submissions_webhook AFTER INSERT OR UPDATE OF status ON submissions FOR EACH ROW EXECUTE FUNCTION webhook_submission_event();

CREATE OR REPLACE FUNCTION webhook_lookup_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'lookup' AND NEW.status IN ('succeeded','failed','needs_reauth','cancelled') AND OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM webhook_enqueue(NEW.tenant_id, NEW.app_id, 'lookup.finished', jsonb_build_object(
      'jobId', NEW.id, 'accountId', NEW.account_id, 'type', NEW.lookup, 'status', NEW.status));
  END IF;
  RETURN NULL;
END$$;
DROP TRIGGER IF EXISTS jobs_webhook ON jobs;
CREATE TRIGGER jobs_webhook AFTER UPDATE OF status ON jobs FOR EACH ROW EXECUTE FUNCTION webhook_lookup_event();

-- Monitoring: each worker records when it was last alive.
CREATE TABLE IF NOT EXISTS worker_heartbeats(
  worker text PRIMARY KEY,
  adapter text NOT NULL,
  running integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz NOT NULL DEFAULT now()
);
