-- Per-client permission limits. Idempotent.
--
-- max_scopes is the most an API client may ever be allowed to do. No assignment (grant) can give it more:
-- the API refuses such an assignment, this trigger refuses it in the database, and lowering a limit
-- reduces the client's existing assignments in the same transaction (src/server.js). Every request and
-- every job also checks the limit again when it runs (src/policy.js). The default keeps existing
-- clients as they were.
ALTER TABLE apps ADD COLUMN IF NOT EXISTS max_scopes text[] NOT NULL DEFAULT ARRAY['lookup','prepare','submit'];
DO $$ BEGIN
  ALTER TABLE apps ADD CONSTRAINT apps_max_scopes_valid CHECK (max_scopes <@ ARRAY['lookup','prepare','submit']::text[] AND cardinality(max_scopes) > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END$$;

CREATE OR REPLACE FUNCTION grants_within_client_limit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (NEW.scopes <@ COALESCE((SELECT max_scopes FROM apps WHERE tenant_id = NEW.tenant_id AND id = NEW.app_id), '{}'::text[])) THEN
    RAISE EXCEPTION 'assignment exceeds the API client''s permission limit' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END$$;
DROP TRIGGER IF EXISTS grants_within_client_limit ON grants;
CREATE TRIGGER grants_within_client_limit BEFORE INSERT OR UPDATE OF scopes, app_id ON grants FOR EACH ROW EXECUTE FUNCTION grants_within_client_limit();
