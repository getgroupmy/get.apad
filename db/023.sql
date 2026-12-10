-- Recorded portal authorisation (src/portal-authorisation.js). Idempotent.
-- A live portal adapter that needs APAD's authorisation (adapter.needsAuthorisation, the apad adapter)
-- runs a lookup for an organisation only while a record here covers it: confirmed by a second named
-- person, not revoked, today within valid_from..valid_until (Malaysia time) and the lookup type listed.
-- Records are never edited: an extension or correction is a new record, and a mistake is revoked.
CREATE TABLE IF NOT EXISTS portal_authorisations(
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 adapter text NOT NULL,
 reference text NOT NULL,
 lookups text[] NOT NULL CHECK(cardinality(lookups)>0),
 valid_from date NOT NULL,
 valid_until date NOT NULL,
 note text,
 recorded_by text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT now(),
 confirmed_by text,
 confirmed_at timestamptz,
 revoked_by text,
 revoked_at timestamptz,
 revoke_reason text,
 PRIMARY KEY(tenant_id,id),
 CHECK(valid_until>=valid_from),
 CHECK(confirmed_by IS NULL OR confirmed_by<>recorded_by)
);
CREATE INDEX IF NOT EXISTS portal_authorisations_current ON portal_authorisations(tenant_id,adapter) WHERE confirmed_at IS NOT NULL AND revoked_at IS NULL;
