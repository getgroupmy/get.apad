# GET.APAD

Unofficial APAD integration gateway for authorised transport operators. Supports multiple APAD accounts, multiple applications and explicit many-to-many account assignments with scoped permissions. Applications never receive portal credentials. Live automation requires verified portal workflows and APAD authorisation; submissions require human approval. No CAPTCHA or MFA bypass.

Status: development foundation, not production ready. The portal adapter is disabled by default and only a local test fixture adapter exists; nothing here talks to the live APAD portal. Docs: docs/API.md, docs/ADMIN.md, docs/PORTAL.md (sessions, worker, lookups, origin restriction), docs/SUBMISSIONS.md (approval workflow), docs/WEBHOOKS.md (signed notices to API clients), docs/OPERATIONS.md (TLS, monitoring, backup and restore, key rotation), docs/DEPLOYMENT.md (pre-deployment checklist, production start-up checks, logging), docs/UI-UX.md.
