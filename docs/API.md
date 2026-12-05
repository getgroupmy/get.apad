# Foundation API
Development only. Bind to localhost; use TLS and individual admin identities before deployment.
Admin routes use Authorization: Bearer with ADMIN_TOKEN or a console session token.
- POST /admin/session/login {username,password} returns {token} for users without two-step sign-in, or {mfaRequired:true,challenge}.
- POST /admin/session/mfa {challenge,code} returns {token}. 401 invalid_code for a wrong or reused code; the challenge expires after five minutes or five wrong codes.
- POST /admin/session/mfa/setup returns {secret,uri,svg} (pending until enabled); POST /admin/session/mfa/enable {code} turns it on.
- POST /admin/users/:id/mfa/reset (owners) clears another user's two-step sign-in and ends their sessions.
- With MFA_REQUIRED (default true), a session opened without a code gets 403 mfa_enrollment_required everywhere except /admin/session/me, logout and the two setup routes.
- POST /admin/tenants {name}
- POST /admin/accounts {tenantId,label,username,password,consent:true,consentReference} (stores encrypted credentials and a consent record; does not verify login). Without consent the request is refused with consent_required.
- POST /admin/accounts/:id/revoke {tenantId} withdraws the account: credentials are wiped, its assignments end and it cannot be re-enabled.
- POST /admin/apps {tenantId,name} (returns one-time API key)
- POST /admin/apps/:id/rotate {tenantId} returns a new one-time key; the old key stops working immediately.
- POST /admin/apps/:id/revoke {tenantId} disables the client and its key permanently.
- PUT /admin/grants {tenantId,accountId,appId,permissions:["lookup","prepare","submit"],active:true} (409 not_active for a revoked account or client, or an account without consent)
- GET /admin/audit/verify (owners) recomputes the audit hash chain: {ok,checked,unchained,brokenAt,head}.
App routes use Authorization: Bearer APP_KEY.
- GET /v1/accounts lists assigned active accounts with a consent record, and their scopes.
- Each key (or each unknown key) may burst 30 requests, refilling at 2 per second; over that the API returns 429 rate_limited with Retry-After. Limits are per process.
- POST /v1/accounts/:id/:scope checks permission, then returns 503 because live portal adapter is disabled.
- GET /health reports process health, not database or portal readiness.
No live submissions or lookups implemented. Use dummy credentials for testing.
For Compose set POSTGRES_PASSWORD and DATABASE_URL with hostname db and matching URL-encoded password; generate ADMIN_TOKEN and VAULT_KEY independently. Do not expose the service publicly.

The server applies db/*.sql in order at startup; every file is idempotent.
