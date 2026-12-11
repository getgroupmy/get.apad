-- Personal data permission (src/policy.js, src/portal/schema.js). Idempotent.
-- A fourth permission, personal_data: lookup result fields marked personal (the vehicle owner's name)
-- are released only to API clients whose assignment has it, and blanked (null) for the others.
-- The change runs once: the constraints are widened only while they still lack personal_data, and in
-- that same step clients with no limit (all three old permissions) keep "no limit" by gaining it too.
-- No assignment gains personal_data: it must be given on purpose, and only together with lookup.
DO $$
DECLARE c record;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='grants'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%personal_data%') THEN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='grants'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%submit%' LOOP
   EXECUTE format('ALTER TABLE grants DROP CONSTRAINT %I',c.conname);
  END LOOP;
  ALTER TABLE grants ADD CONSTRAINT grants_scopes_check CHECK (scopes <@ ARRAY['lookup','prepare','submit','personal_data']::text[]);
  ALTER TABLE grants ADD CONSTRAINT grants_personal_needs_lookup CHECK (NOT scopes @> ARRAY['personal_data']::text[] OR scopes @> ARRAY['lookup']::text[]);
  ALTER TABLE apps DROP CONSTRAINT IF EXISTS apps_max_scopes_valid;
  ALTER TABLE apps ADD CONSTRAINT apps_max_scopes_valid CHECK (max_scopes <@ ARRAY['lookup','prepare','submit','personal_data']::text[] AND cardinality(max_scopes) > 0);
  ALTER TABLE apps ALTER COLUMN max_scopes SET DEFAULT ARRAY['lookup','prepare','submit','personal_data'];
  UPDATE apps SET max_scopes=ARRAY['lookup','prepare','submit','personal_data'] WHERE max_scopes @> ARRAY['lookup','prepare','submit'];
 END IF;
END$$;
