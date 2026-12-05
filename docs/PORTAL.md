# Portal sessions and the worker

There is **no adapter for the live APAD portal**. The default `PORTAL_ADAPTER=disabled` means the
worker exits at once, no portal jobs run, and the session routes return 503. The only other adapter,
`fixture`, drives a local test portal on a loopback address (used by the tests). An APAD adapter
will be added only after APAD has authorised this gateway and its selectors have been discovered
with an authorised test account. No selectors are invented.

## How it fits together
- **Manual re-authentication.** A person runs `GATEWAY_URL=https://gateway npm run reauth -- --tenant <id> --account <id>`
  on a computer with a screen. The script signs in to the console as that person (password, then
  two-step code), opens a fresh visible browser at the portal sign-in page, and waits. **The person
  signs in, solving any CAPTCHA or MFA themselves**; the script never types portal credentials.
  When the adapter sees the signed-in page, the script uploads the browser storage state (cookies
  and local storage for approved origins only) and signs out of the console.
- **Encrypted session state.** The gateway seals the state with `VAULT_KEY`, bound to its organisation
  and account, in `browser_sessions`. It is never returned by any API.
- **Jobs and the account lock.** Jobs live in `jobs`. A unique index allows at most one running job
  per APAD account, so two workers can never drive one portal login at once. Workers claim with
  `FOR UPDATE SKIP LOCKED` and hold a renewed lease. An expired lease marks the job
  `failed` with "outcome unknown"; jobs are never re-run automatically. At most 5 jobs may be queued
  per account.
- **Isolated browser contexts.** Each job gets a new Playwright context with only that account's
  session; service workers and downloads are blocked. Every request to an origin outside the
  adapter's approved list is aborted and recorded in the job result.
- **Execution-time checks.** Before running, the worker rechecks that the account is still active and
  consented and, for app-requested jobs, that the grant still permits the job.
- **Session expiry.** If the portal no longer shows a signed-in page, the job ends `needs_reauth`,
  the session is marked "Sign-in needed" and the console asks a person to sign in again.

The only job type today is `session_check`. Lookups and submissions come in later milestones.

## Approved origins
An adapter lists every origin the browser may reach. For the real portal this must include every
origin the sign-in page needs (for example a CAPTCHA provider), found with an authorised test account.
Anything else is blocked, in the worker and in the re-authentication browser.

## Running the worker
`npm run worker` with `DATABASE_URL`, `VAULT_KEY` and `PORTAL_ADAPTER`. Options: `WORKER_CONCURRENCY` (1),
`WORKER_POLL_MS` (1000), `WORKER_JOB_TIMEOUT_MS` (60000), `WORKER_ID`. With Compose:
`docker compose --profile worker up` (image from `Dockerfile.worker`, whose Playwright version must
match `package.json`). SIGTERM lets running jobs finish.

## Routes
- GET /admin/portal: `{adapter, baseUrl, loginUrl, origins}`, or `{adapter:"disabled", origins:[]}`.
- PUT /admin/accounts/:id/session {tenantId,storageState} (write): stores the session, filtered to approved
  origins. 503 portal_adapter_not_enabled, 400 invalid_session or no_portal_cookies, 409 not_active.
  Returns `{cookies, status:"unchecked"}`.
- POST /admin/accounts/:id/session/check {tenantId} (write): queues a session check, 202 `{jobId}`.
  409 not_active or no_session, 429 queue_full.
- POST /admin/accounts/:id/session/clear {tenantId} (write): deletes the stored session (404 if none).
- GET /admin/snapshot also returns `sessions` (status only) and the latest 100 `jobs`.
- Revoking an account deletes its session and cancels its queued jobs.
All of these are audited (`session.import`, `session.check`, `session.clear`).
