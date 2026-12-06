-- Sandbox organisations (src/sandbox.js). Idempotent.
--
-- A sandbox organisation is for building and testing API clients. Its work never reaches a portal: the
-- API runs its jobs against a simulated portal, and the portal worker never takes them. Its APAD
-- accounts are test accounts with no credentials and no real account holder. Everything else (keys,
-- assignments, webhooks, usage and quotas, retention, audit) works as for a live organisation, and
-- stays apart from live data because it belongs to a different organisation. An organisation is
-- sandbox or live from creation and never changes.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS sandbox boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION tenants_sandbox_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sandbox IS DISTINCT FROM OLD.sandbox THEN
    RAISE EXCEPTION 'an organisation cannot change between sandbox and live' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END$$;
DROP TRIGGER IF EXISTS tenants_sandbox_fixed ON tenants;
CREATE TRIGGER tenants_sandbox_fixed BEFORE UPDATE OF sandbox ON tenants FOR EACH ROW EXECUTE FUNCTION tenants_sandbox_fixed();

-- Sandbox accounts hold no credentials, whatever the API is asked to store.
CREATE OR REPLACE FUNCTION accounts_sandbox_no_credentials() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.credential_ciphertext <> '' AND EXISTS (SELECT 1 FROM tenants WHERE id = NEW.tenant_id AND sandbox) THEN
    RAISE EXCEPTION 'sandbox accounts hold no credentials' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END$$;
DROP TRIGGER IF EXISTS accounts_sandbox_no_credentials ON accounts;
CREATE TRIGGER accounts_sandbox_no_credentials BEFORE INSERT OR UPDATE OF credential_ciphertext ON accounts FOR EACH ROW EXECUTE FUNCTION accounts_sandbox_no_credentials();

CREATE INDEX IF NOT EXISTS tenants_sandbox ON tenants(id) WHERE sandbox;
