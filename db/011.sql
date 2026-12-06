-- Status and alerts (src/alerts.js). Idempotent.
--
-- The API checks the gateway's health every minute (one instance at a time) and keeps one open alert per
-- problem: it opens when the problem appears, is updated while it lasts and resolves by itself when it
-- clears. Problems that are events rather than states (a bulk lookup stopped) stay open until a person
-- acknowledges them. Alerts hold identifiers only; their text is written when they are read or sent, from
-- the current names, so an erased account's old name is never kept here.
CREATE TABLE IF NOT EXISTS alerts(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL for gateway-wide problems (no portal worker running), shown to every organisation.
  tenant_id uuid REFERENCES tenants(id),
  -- Identifies the problem, e.g. session_needs_reauth:<account id>; one open alert per tenant and key.
  key text NOT NULL,
  kind text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('info','warning','critical')),
  -- Ids and numbers the text is built from (account, client, batch, submission, counts).
  subject jsonb NOT NULL DEFAULT '{}',
  opened_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  -- auto: the problem cleared. acknowledged: a person closed an event alert. acknowledged_by is also set
  -- when a person acknowledges an alert that is still open (it then stays open, without new notices).
  resolution text CHECK (resolution IN ('auto','acknowledged')),
  acknowledged_by text,
  acknowledged_at timestamptz,
  CHECK ((resolved_at IS NULL) = (resolution IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_open ON alerts(COALESCE(tenant_id,'00000000-0000-0000-0000-000000000000'::uuid), key) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS alerts_tenant ON alerts(tenant_id, opened_at DESC);
CREATE INDEX IF NOT EXISTS alerts_key ON alerts(tenant_id, key);

-- Where an organisation's operators are told about alerts: one https URL on a public address.
-- format json: a signed JSON notice (X-GetApad-Signature, as for client webhooks).
-- format chat: {"text": "..."}, accepted by Slack and Google Chat incoming webhooks
-- (their URL is the secret; no signature is sent).
CREATE TABLE IF NOT EXISTS alert_channels(
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  url text NOT NULL,
  format text NOT NULL CHECK (format IN ('json','chat')),
  min_severity text NOT NULL DEFAULT 'warning' CHECK (min_severity IN ('info','warning','critical')),
  secret_ciphertext text,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Notices waiting to be sent or sent, retried like client webhooks.
CREATE TABLE IF NOT EXISTS alert_notifications(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  alert_id uuid REFERENCES alerts(id) ON DELETE CASCADE,
  event text NOT NULL CHECK (event IN ('alert.opened','alert.resolved','alert.test')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_status integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS alert_notifications_due ON alert_notifications(next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS alert_notifications_tenant ON alert_notifications(tenant_id, created_at DESC);
