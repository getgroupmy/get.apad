# Portal sessions and the worker

The default `PORTAL_ADAPTER=disabled` means the worker exits at once, no portal jobs run, and the
session routes return 503. `fixture` drives a local test portal on a loopback address (used by the
tests). `apad` is the live iSPKP portal, lookups only: each needs a recorded APAD authorisation and runs
under the live runner, not the worker described here, because that portal's session cannot be stored
(docs/LIVE.md). No selectors are invented.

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
  session; service workers and downloads are blocked and pop-ups are closed. See "Approved origins".
- **Execution-time checks.** Before running, the worker rechecks that the account is still active and
  consented and, for app-requested jobs, that the grant still permits the job.
- **Session expiry.** If the portal no longer shows a signed-in page, the job ends `needs_reauth`,
  the session is marked "Sign-in needed" and the console asks a person to sign in again.

Job types: `session_check` (console only), `lookup` (API clients with the lookup scope), `submit` and
`reconcile` (see docs/SUBMISSIONS.md).

## Typed lookups
An adapter declares each lookup it supports with a typed input and output schema
(src/portal/schema.js: string with pattern and length, date `YYYY-MM-DD`, boolean, integer with range,
enum; every field required, `nullable` for "may be empty", unknown fields rejected). An output field
that is personal data is marked `personal: true`; it is released only to clients holding the
`personal_data` permission (docs/API.md, Personal data).

- The API validates the input before anything is queued (400 `invalid_input` with the failing field names).
- The worker validates it again when the job runs.
- What the adapter read from the portal is checked against the output schema. A record that does not
  match is **never returned**: the job fails with `invalid_result`, usually a sign that the portal page
  changed and the adapter needs updating.
- Input and result are sealed with `VAULT_KEY`, bound to the job, because they may hold personal data.
  Both are deleted `JOB_RESULT_TTL_HOURS` (default 24) after the job finishes, or after the organisation's
  own period (docs/RETENTION.md); the job record stays.
- Job errors are codes only. Browser error messages can contain page URLs, which may carry the input,
  so they are never stored (unexpected failures are `portal_error`, plus the error class name).
- The audit records the client, account and lookup type, never the input.

The fixture's lookups are `fixture.record` and `fixture.evp_vehicle_check` (docs/EVP.md), which exist for
tests. The apad adapter has one, `apad.vehicle` (docs/LIVE.md). Any further APAD lookup's inputs, outputs
and selectors must come from the real portal, studied with an authorised account (docs/DISCOVERY.md).

### Vehicle data by plate number
A lookup that finds a vehicle by its plate takes exactly one input field, `plate`: uppercase letters
and digits, no spaces or hyphens (`^[A-Z0-9]{2,12}$`). Clients find it by that shape, so the SDK's
`lookupVehicleByPlate` works with whichever adapter is configured, without knowing the type's name.
The SDK normalises what people type (`"wxy 1234"` → `WXY1234`); the gateway itself refuses anything
else rather than guessing. `fixture.evp_vehicle_check` follows this convention. Its output fields
are those of the live portal's Verify reply (`src/portal/apad.js`), plus `classGroup`, but its data is
made up and it only runs against the test portal. `apad.vehicle` (docs/LIVE.md) returns the same fields
from the live portal, without `classGroup`. Like any lookup,
it needs the lookup permission on the account, and the plate is never written to the audit or the
logs.

## Approved origins
An adapter lists every origin the browser may reach. For the real portal this must include every
origin the sign-in page needs (for example a CAPTCHA provider), found with an authorised test account.
Anything else is blocked, in the worker and in the re-authentication browser, in two layers
(src/portal/guard.js):

1. **Network.** Each browser context gets its own local forward proxy that connects only to approved
   origins (https by `CONNECT host:port`, loopback http for the fixture). Every hop of a redirect chain,
   every frame and every worker request goes through it. This layer exists because Playwright's
   `page.route()` sees only the first URL of a redirect chain: an approved page redirecting elsewhere
   would otherwise be followed unchecked.
2. **Routing.** `page.route()` refuses unapproved requests before they leave the browser and records them.

The job result lists refused origins. A refused top-level navigation or redirect, or a page that ends up
on an unapproved address, fails the job with `navigation_blocked`.

## Running the worker
`npm run worker` with `DATABASE_URL`, `VAULT_KEY` and `PORTAL_ADAPTER`. Options: `WORKER_CONCURRENCY` (1),
`WORKER_POLL_MS` (1000), `WORKER_JOB_TIMEOUT_MS` (60000), `WORKER_ID`. With Compose:
`docker compose --profile worker up` (image from `Dockerfile.worker`, whose Playwright version must
match `package.json`). SIGTERM lets running jobs finish.

The worker takes only live organisations' jobs and bulk lookups. Sandbox organisations' work is run by
the API against a simulated portal and never reaches the worker (docs/SANDBOX.md).

## Routes
- GET /admin/portal: `{adapter, baseUrl, loginUrl, origins}`, or `{adapter:"disabled", origins:[]}`.
- PUT /admin/accounts/:id/session {tenantId,storageState} (write): stores the session, filtered to approved
  origins. 503 portal_adapter_not_enabled, 400 invalid_session or no_portal_cookies, 409 not_active.
  Returns `{cookies, status:"unchecked"}`.
- POST /admin/accounts/:id/session/check {tenantId} (write): queues a session check, 202 `{jobId}`.
  409 not_active or no_session, 429 queue_full.
- POST /admin/accounts/:id/session/clear {tenantId} (write): deletes the stored session (404 if none).
- GET /admin/snapshot also returns `sessions` (status only) and the latest 100 `jobs` (never their input or result).

API client routes (Authorization: Bearer APP_KEY; each call rechecks client, account and scope):
- GET /v1/lookups: the lookup types and their input and output schemas (empty when the adapter is disabled).
- POST /v1/accounts/:id/lookup {type,input}: 202 `{jobId,status:"queued"}`. 403 forbidden without the lookup
  scope; 503 portal_adapter_not_enabled; 400 unknown_lookup or invalid_input `{fields}`; 409 not_active,
  no_session or needs_reauth (a person must sign in first); 429 queue_full.
- GET /v1/jobs/:id: `{id,accountId,type,status,error,createdAt,finishedAt,result,resultExpired}`. Only the client
  that asked can read it (404 otherwise), and only while it still holds the lookup scope on that account (403).
  Poll until `status` is not `queued` or `running`. Statuses: succeeded, failed, needs_reauth, cancelled.
- Revoking an account deletes its session and cancels its queued jobs.
All of these are audited (`session.import`, `session.check`, `session.clear`, `lookup.request`).
