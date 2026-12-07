-- Audit log search (src/audit-search.js). Idempotent.
-- Searches are always within one organisation (or, for owners, the gateway-wide records with no
-- organisation), newest first, so they page on (tenant_id, id). Filters on actor and action use their
-- own indexes; the target filter matches text within the target.
CREATE INDEX IF NOT EXISTS audit_tenant_id ON audit(tenant_id, id DESC);
CREATE INDEX IF NOT EXISTS audit_tenant_action ON audit(tenant_id, action, id DESC);
CREATE INDEX IF NOT EXISTS audit_tenant_actor ON audit(tenant_id, actor, id DESC);
