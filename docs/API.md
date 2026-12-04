# Foundation API
Development only. Bind to localhost; use TLS and individual admin identities before deployment.
Admin routes use Authorization: Bearer ADMIN_TOKEN.
- POST /admin/tenants {name}
- POST /admin/accounts {tenantId,label,username,password} (stores encrypted credentials; does not verify login)
- POST /admin/apps {tenantId,name} (returns one-time API key)
- PUT /admin/grants {tenantId,accountId,appId,permissions:["lookup","prepare","submit"],active:true}
App routes use Authorization: Bearer APP_KEY.
- GET /v1/accounts lists assigned active accounts and scopes.
- POST /v1/accounts/:id/:scope checks permission, then returns 503 because live portal adapter is disabled.
- GET /health reports process health, not database or portal readiness.
No live submissions or lookups implemented. Use dummy credentials for testing.
For Compose set POSTGRES_PASSWORD and DATABASE_URL with hostname db and matching URL-encoded password; generate ADMIN_TOKEN and VAULT_KEY independently. Do not expose the service publicly.
