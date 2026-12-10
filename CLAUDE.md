# GET.APAD implementation guide
The foundation is not production ready. Never enable live portal operations until APAD authorisation and authenticated workflows are verified. Never bypass CAPTCHA, MFA or portal restrictions. Never commit real credentials.
## Next milestones
1. Add individual administrator identities, tenant RBAC, MFA, account consent and revocation, API key rotation, rate limits, integration tests against PostgreSQL and secure audit records.
2. Build dashboard for account registration, app registration, many-to-many grant editing and status.
3. Implement isolated Playwright browser contexts, encrypted session state, account-level job locks, queue and manual reauthentication. Discover actual portal selectors with authorised test account; no invented selectors.
4. Add typed lookup adapters and fixture tests. Restrict outbound navigation to approved portal origins.
5. Add draft/approval/submission workflow with payload hash, explicit human approval, idempotency and reconciliation of uncertain results. Never blindly retry submissions.
6. Add webhooks with signing, deployment TLS, backup/restore, key rotation and monitoring.
## Live APAD lookups
`PORTAL_ADAPTER=apad` (src/portal/apad.js, src/live.js, docs/LIVE.md) is lookups only, and each lookup needs a recorded APAD authorisation in force for the organisation (src/portal-authorisation.js: recorded by an owner, confirmed by a second person, checked at request and again at execution). The portal's sign-in has a CAPTCHA, so a person signs in; the runner then works inside that one kept page. A lookup never clicks Save in the portal.
## Invariants
Every request and job must check tenant, app, account and scope; recheck grants at execution. No application receives portal credentials. No secrets in logs or API responses except newly issued app key. Default deny.
