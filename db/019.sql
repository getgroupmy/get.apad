-- Expiring assignments (src/grant-expiry.js). Idempotent.
-- An assignment of an account to a client may have an end time. Access checks treat it as ended from
-- that moment (src/policy.js requires the computed `unexpired` column); housekeeping then marks it
-- inactive and records grant.expire in the audit log, once. Giving it permissions again starts afresh.
ALTER TABLE grants ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE grants ADD COLUMN IF NOT EXISTS expired_at timestamptz;
CREATE INDEX IF NOT EXISTS grants_expiring ON grants(expires_at) WHERE active AND expires_at IS NOT NULL;
