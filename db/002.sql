-- Milestone 1: account consent and revocation, API key rotation, tamper-evident audit records.
-- Idempotent: the server applies every db/*.sql file in order at startup.

-- Consent: who confirmed the account holder authorised this gateway, when, and the evidence reference.
-- Accounts without a consent record are never served to API clients (default deny).
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS consent_by text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS consent_reference text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS consent_at timestamptz;
-- Revocation is permanent: the stored credentials are wiped and the account stays inactive.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS revoked_by text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

-- When the current API key was issued (creation or rotation).
ALTER TABLE apps ADD COLUMN IF NOT EXISTS key_issued_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE apps ADD COLUMN IF NOT EXISTS revoked_by text;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

-- Audit records form a hash chain: each row stores the previous row's hash and its own hash over
-- its contents. Editing, deleting or reordering a row breaks the chain, which /admin/audit/verify reports.
ALTER TABLE audit ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE audit ADD COLUMN IF NOT EXISTS hash text;

CREATE OR REPLACE FUNCTION audit_row_hash(prev text, id bigint, tenant uuid, actor text, action text, target text, at timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws('|', coalesce(prev, ''), id::text, coalesce(tenant::text, ''), actor, action, target,
    to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')), 'UTF8')), 'hex')
$$;

CREATE OR REPLACE FUNCTION audit_chain() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Serialise appends so two transactions cannot link to the same previous row.
  PERFORM pg_advisory_xact_lock(hashtext('getapad_audit_chain'));
  SELECT a.hash INTO NEW.prev_hash FROM audit a WHERE a.hash IS NOT NULL ORDER BY a.id DESC LIMIT 1;
  NEW.prev_hash := coalesce(NEW.prev_hash, '');
  NEW.created_at := clock_timestamp();
  NEW.hash := audit_row_hash(NEW.prev_hash, NEW.id, NEW.tenant_id, NEW.actor, NEW.action, NEW.target, NEW.created_at);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit records are append-only';
END $$;

DROP TRIGGER IF EXISTS audit_chain ON audit;
CREATE TRIGGER audit_chain BEFORE INSERT ON audit FOR EACH ROW EXECUTE FUNCTION audit_chain();
DROP TRIGGER IF EXISTS audit_no_change ON audit;
CREATE TRIGGER audit_no_change BEFORE UPDATE OR DELETE ON audit FOR EACH ROW EXECUTE FUNCTION audit_append_only();
DROP TRIGGER IF EXISTS audit_no_truncate ON audit;
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit FOR EACH STATEMENT EXECUTE FUNCTION audit_append_only();
