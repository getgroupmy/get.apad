# Foundation API
Development only. Before any deployment run `NODE_ENV=production npm run preflight` (docs/DEPLOYMENT.md). Bind to localhost; put the TLS proxy in front (docs/OPERATIONS.md) and use individual admin identities before deployment.
Admin routes use Authorization: Bearer with ADMIN_TOKEN or a console session token.
- POST /admin/session/login {username,password} returns {token} for users without two-step sign-in, or {mfaRequired:true,challenge}.
- POST /admin/session/mfa {challenge,code} returns {token}. 401 invalid_code for a wrong or reused code; the challenge expires after five minutes or five wrong codes.
- POST /admin/session/mfa/setup returns {secret,uri,svg} (pending until enabled); POST /admin/session/mfa/enable {code} turns it on.
- POST /admin/users/:id/mfa/reset (owners) clears another user's two-step sign-in and ends their sessions.
- With MFA_REQUIRED (default true), a session opened without a code gets 403 mfa_enrollment_required everywhere except /admin/session/me, logout and the two setup routes.
- POST /admin/tenants {name}
- POST /admin/accounts {tenantId,label,username,password,consent:true,consentReference} (stores encrypted credentials and a consent record; does not verify login). Without consent the request is refused with consent_required.
- POST /admin/accounts/:id/pause {tenantId,reason,until?} pauses an account and POST /admin/accounts/:id/resume {tenantId} resumes it. See "Pausing an account" below.
- POST /admin/accounts/:id/revoke {tenantId} withdraws the account: credentials are wiped, its assignments end and it cannot be re-enabled.
- POST /admin/apps {tenantId,name,maxScopes?} returns {id,key,maxScopes}: the one-time API key, and the client's permission limit (default all four; 400 invalid_limit). See "Permission limits" below.
- PUT /admin/apps/:id/limits {tenantId,maxScopes:["lookup"]} changes the limit (at least one permission) and returns {maxScopes,reducedAssignments,endedAssignments}.
- POST /admin/apps/:id/rotate {tenantId,overlapHours?} returns {key,previousKeyValidUntil}: a new one-time key. Without overlapHours (or 0) the old key stops working immediately; with 1 to 168 it keeps working that long as the old key (400 invalid_overlap otherwise). Every rotation ends any earlier old key. POST /admin/apps/:id/end-previous-key {tenantId} ends the old key now (404 when there is none). See "Key rotation" below.
- POST /admin/apps/:id/revoke {tenantId} disables the client and its key permanently.
- PUT /admin/grants {tenantId,accountId,appId,permissions:["lookup","prepare","submit"],active:true,expiresAt?} returns {ok,expiresAt} (409 not_active for a revoked account or client, or an account without consent; 409 exceeds_client_limit with {appId,allowed} when permissions go beyond the client's limit)
- PUT /admin/grants/batch {tenantId,changes:[{accountId,appId,permissions,expiresAt?}]} applies up to 500 changes in one transaction; empty permissions end an assignment. Any invalid change rejects the whole batch (400 invalid_grant, 404 not_found outside the tenant, 409 not_active for new access to a revoked or unconsented account or a revoked client).
- Request log: GET /admin/requests?tenantId&appId?&outcome=all|errors|ok&error?&limit?(1-200, default 50)&before? returns {requests,next}. See "Request log" below.
- IP allowlists: PUT /admin/apps/:id/ip-allowlist {tenantId,ranges:["203.0.113.7","198.51.100.0/24","2001:db8::/48"]} (at most 50; [] removes the restriction; 400 invalid_range with the entry, too_many_ranges) returns the stored ranges, normalised to their network address. GET …/ip-allowlist?tenantId= returns {ranges,refusals,maxRanges}, with the 25 most recently refused addresses and their counts. See "IP allowlists" below.
- Webhooks: PUT /admin/apps/:id/webhook {tenantId,url}, POST …/webhook/rotate, …/webhook/test, …/webhook/remove {tenantId}, GET …/webhook?tenantId=; replays: POST …/webhook/deliveries/:deliveryId/replay {tenantId}, POST …/webhook/replay {tenantId,since} returns {queued,more}. Clients: GET /v1/webhook/deliveries, POST /v1/webhook/deliveries/:id/replay, POST /v1/webhook/replay {since}. See docs/WEBHOOKS.md.
- Data retention: GET /admin/retention?tenantId, PUT /admin/retention {tenantId,jobDataHours?,submissionContentDays?,batchDays?,webhookDays?,requestLogDays?} (null = gateway default), POST /admin/retention/run {tenantId}. Erasure of a revoked account: POST /admin/accounts/:id/erase {tenantId,reference} (409 not_revoked, already_erased, work_in_progress). See docs/RETENTION.md.
- Sandbox: POST /admin/tenants {name,sandbox:true} creates a sandbox organisation (fixed at creation); its accounts are created with {tenantId,label} only, its keys start sbx_, and POST /admin/accounts/:id/sandbox/sign-in {tenantId} signs a test account in again. Clients with sandbox keys also have POST /v1/sandbox/submissions/:id/approve and POST /v1/sandbox/accounts/:id/sign-in. See docs/SANDBOX.md.
- Alerts: GET /admin/alerts?tenantId&status, POST /admin/alerts/:id/acknowledge {tenantId}, POST /admin/alerts/evaluate {tenantId}; alert notices: GET/PUT /admin/alert-channel, POST /admin/alert-channel/test, POST /admin/alert-channel/remove {tenantId}. See docs/ALERTS.md.
- Two-person approval: PUT /admin/approval-rule {tenantId,twoPerson,types} (types [] = every submission type). Operators can turn it on or widen it; narrowing or turning it off needs an owner (403 owner_required). With it on, a first approval returns 200 {approvals:{required:2,given:1}} and queues nothing; a different person's approval sends it (409 same_approver for the same person). See docs/SUBMISSIONS.md.
- APAD authorisation (live adapter only): GET /admin/portal-authorisations?tenantId; POST /admin/portal-authorisations {tenantId,adapter,reference,lookups,validFrom,validUntil,note?} (a named owner; 201 awaiting_confirmation); POST /admin/portal-authorisations/:id/confirm {tenantId} (a different named user who can manage the organisation; 409 same_person); POST /admin/portal-authorisations/:id/revoke {tenantId,reason}. Records are never edited. See docs/LIVE.md.
- Bulk lookups: GET /admin/batches?tenantId (progress only, no inputs or results) and POST /admin/batches/:id/cancel {tenantId} (operators). See docs/BATCHES.md.
- Usage and quotas: GET /admin/quotas, PUT /admin/quotas, GET /admin/usage, GET /admin/usage.csv. See docs/USAGE.md.
- GET /admin/status: worker, queue, submissions waiting, webhook failures; owners also see the vault key id and values left on old keys.
- GET /admin/audit/verify (owners) recomputes the audit hash chain: {ok,checked,unchained,brokenAt,head}.
- Audit log search: GET /admin/audit?tenantId&actor?&action?&subject?&text?&from?&to?&limit?(1-200, default 50)&before? returns {entries:[{id,at,actor,action,target}],next}, newest first. GET /admin/audit/facets?tenantId returns {actors,actions} for the search form. GET /admin/audit.csv with the same filters downloads every match. See "Audit log search" below.
App routes use Authorization: Bearer APP_KEY. The full description is docs/openapi.json, also served at GET /v1/openapi.json; a JavaScript client is in sdk/ (sdk/README.md). Vehicle data by plate number uses the plate lookup convention in docs/PORTAL.md.
- GET /v1/accounts lists assigned active accounts with a consent record, and their scopes.
- Rate limits, shared across instances: each API client may burst 30 requests, refilling at 2 per second; an address sending keys that match no active client shares one such bucket; and every address is limited to bursts of 120 at 20 per second. Over a limit the API returns 429 rate_limited with Retry-After.
- Every response carries X-Request-Id (a well-formed id sent by the proxy is kept). Unexpected errors return 500 {error:'request_failed',requestId} and are logged under that id; 413 payload_too_large and 415 unsupported_media_type keep their codes.
- GET /v1/lookups, POST /v1/accounts/:id/lookup {type,input} and GET /v1/jobs/:id run typed lookups through the portal worker (docs/PORTAL.md). With the default PORTAL_ADAPTER=disabled the lookup route returns 503.
- Bulk lookups: POST /v1/accounts/:id/batches {type,items,idempotencyKey?} (up to 500 inputs), GET /v1/batches, GET /v1/batches/:id, GET /v1/batches/:id/items, GET /v1/batches/:id/results.csv and POST /v1/batches/:id/cancel. The worker queues a few items at a time and checks access and quotas for each (docs/BATCHES.md).
- GET /v1/usage: this client's lookups and submission requests this month, and the headroom left under the quotas that apply. Over a monthly quota, lookups and submission requests return 429 quota_exceeded (docs/USAGE.md).
- Submissions (prepare a draft, request it, human approval in the console, reconciliation of uncertain results): see docs/SUBMISSIONS.md.
- GET /metrics (Prometheus, off unless METRICS_TOKEN is set; Bearer METRICS_TOKEN). See docs/OPERATIONS.md.
- GET /health reports process health only. GET /ready also checks the database (503 when unreachable); neither checks the APAD portal.
No submissions against the live APAD portal: submissions exist only on the test fixture adapter and also need SUBMISSIONS_ENABLED=true. The one live adapter, `apad`, does lookups only, and each needs a recorded APAD authorisation in force for the organisation, otherwise 403 not_authorised (docs/LIVE.md). Use dummy credentials for testing.
For Compose set POSTGRES_PASSWORD and DATABASE_URL with hostname db and matching URL-encoded password; generate ADMIN_TOKEN and VAULT_KEY independently. Do not expose the service publicly.

The server applies db/*.sql in order at startup; every file is idempotent.

Portal sessions, the worker and manual re-authentication: see docs/PORTAL.md.

## IP allowlists
An API client can be limited to the addresses its servers use, so a key that leaks cannot be used from anywhere else. With an empty list (the default) the key works from any address; sandbox clients usually keep it that way.
- The check runs on every /v1 request, after the rate limits and before the route: a key used from an address outside a non-empty list gets 403 `ip_not_allowed` and nothing else happens. The response does not say which addresses are allowed.
- The address is the one the gateway sees: the connection's address, or behind a proxy the client address the proxy reports when TRUST_PROXY is set (docs/OPERATIONS.md). Set TRUST_PROXY before using allowlists behind a proxy, or every client appears to come from the proxy. IPv4 clients reaching an IPv6 socket (::ffff:a.b.c.d) are matched against IPv4 ranges.
- Each refused address is recorded per client (first and last time, count; up to 1000 addresses per client, kept 30 days after last use) and shown in the console. The first refusal in an hour is audited as `app.ip_refused`; changes to the list are audited as `app.ip_allowlist`.
- While a client has refusals from the last 24 hours, a warning alert `key_ip_refused` is open (docs/ALERTS.md). It means the key is known somewhere it should not be, or the client's servers moved; if they did not, rotate the key.

## Key rotation
Rotating a client's key with an overlap lets the client switch to the new key without stopping.
- During the overlap both keys work. Responses to the old key carry `X-GetApad-Key-Expires` (ISO time), which the SDK exposes as `keyExpiresAt`.
- The gateway records when each key was last used (to the minute), and the console shows it, so you can see when the client has switched and end the old key early.
- A warning alert `old_key_in_use` opens when the old key was used in the last hour and stops working within 24 hours (docs/ALERTS.md).
- Revoking the client ends both keys. Housekeeping clears an old key once it has expired. Rotations are audited as `app.rotate_key` (with the overlap), early ends as `app.end_previous_key`.

## Request log
Every /v1 request whose key belongs to an API client is logged once answered, so client developers and administrators can see why requests failed without access to server logs.
- An entry holds the time, method, route pattern (`/v1/accounts/:id/lookup`, never the raw path), the id in the path, status, error code, client address (as the gateway sees it, see IP allowlists), whether the old key of a rotation was used, duration and the request id (`X-Request-Id`). Request and response bodies, query strings, plates and keys are never logged.
- Requests with no key or an unknown key are not logged: they cannot be tied to an organisation. Rate-limited requests are logged at most once a minute per client.
- A client reads its own entries with GET /v1/requests (OpenAPI `listRequests`, SDK `listRequests`); administrators read every client's in the console (Activity → API requests) or with GET /admin/requests.
- Entries are deleted after the organisation's request log period: 30 days by default (`REQUEST_LOG_RETENTION_DAYS`), 1 to 365 days per organisation (`requestLogDays`, docs/RETENTION.md).

## Permission limits
Each API client has a permission limit: the most it may ever be allowed to do (`lookup`, `prepare`, `submit`, `personal_data`; all four by default). A reporting or read-only client can be limited to `lookup`, so it can never be given submission access by mistake.
- An assignment (PUT /admin/grants, PUT /admin/grants/batch) that would go beyond the limit is refused with 409 `exceeds_client_limit`. The database refuses it too (db/016.sql).
- Lowering a limit removes the dropped permissions from all of the client's assignments in the same transaction; an assignment left with none ends. The response says how many were reduced and ended, and the change is audited as `app.limit`.
- Every request and every job checks the limit again when it runs, with the assignment: work a client queued before its limit was lowered is refused (`forbidden`, or `client_not_permitted` when a submission is approved).
- GET /v1/accounts lists only the permissions within the limit.

## Personal data
Lookup results can hold personal data, such as the registered owner's name in a vehicle check. Output fields that are personal data are marked `personal: true` in GET /v1/lookups (and in each adapter's schema).
- They are returned only to a client whose assignment for the account has `personal_data` as well as `lookup`. For other clients the field is `null`, and the job or batch item lists it in `withheld` (e.g. `"withheld":["ownerName"]`); results.csv blanks it in the same way.
- The permission is checked each time a result is read, not when the job ran: giving or taking it away applies at once to results already stored. Stored results are not changed.
- `personal_data` goes only with `lookup`: an assignment or a permission limit with it but without lookup is refused (400 `personal_data_needs_lookup` for assignments, `invalid_limit` for limits; the database refuses such an assignment too, db/024.sql).
- No assignment had it when it was introduced: an owner or operator gives it on purpose, in the console's assignment grid ("Personal data", which asks for confirmation). Changes are audited like other assignment changes.
- A result of a type the gateway no longer knows is not released at all to a client without the permission (`result:null`, `withheld:["*"]`).

### Personal data access log
Each time a client is sent personal data in a result, the gateway records it (db/025.sql, src/personal-data-log.js): when, which client and APAD account, the lookup type, which fields (`ownerName`, or `*` for a type it no longer knows), how (`job` for GET /v1/jobs/:id, `batch_items`, `batch_csv`; one entry per item), the job, batch and item, and the request id. It never holds the values. Reading the same result again is a new entry; nothing is recorded when a field is withheld or empty.
- The entry is written before the response is sent. If it cannot be written, the request fails (500) and nothing is sent.
- The lookup input is kept only as a keyed hash (HMAC with a key derived from `VAULT_KEY`), so an operator can find who was sent the owner of a plate without the log holding plates. After a vault key rotation, older entries stay findable while the previous key is in `VAULT_PREVIOUS_KEYS`.
- GET /admin/personal-data-log?tenantId&appId?&accountId?&jobId?&limit?&before? returns `{releases:[{id,at,appId,accountId,type,fields,via,jobId,batchId,itemIndex,requestId}],next}`, newest first (every console user of the organisation; 50 a page, up to 200). A plate is refused here, so it never appears in a URL.
- POST /admin/personal-data-log/search {tenantId,plate,appId?,accountId?,jobId?,limit?,before?} (operators and owners) searches by plate as people type it (`wxy 1234`); 400 `invalid_plate` otherwise. Audited as `personal_data_log.search` with the filters, never the plate.
- POST /admin/personal-data-log/export {tenantId, same filters} (operators and owners) returns CSV with client and account names, up to 50,000 entries (`X-Truncated: true` when there are more). Audited as `personal_data_log.export` with the row count.
- Entries are deleted after the organisation's period: 365 days by default (`PERSONAL_DATA_LOG_RETENTION_DAYS`), 30 days to 10 years per organisation (`personalDataLogDays`, docs/RETENTION.md). Erasing an account keeps its entries but clears their hashes, so they can no longer be found by plate.
- In the console: **Activity → Personal data access**.

## Audit log search

- Every search is within one organisation the administrator may read (viewers included). Owners may pass `tenantId=gateway` for records that belong to no organisation, such as console user changes; anyone else gets 403 forbidden.
- Filters, all optional and combined: `actor` (exact, e.g. `alice` or `app:<client id>`), `action` (exact, e.g. `webhook.replay`, or a group ending in a dot, e.g. `webhook.`), `subject` (a client, account or other id that appears in the record), `text` (any text in the actor, action or details, case-insensitive), `from` and `to` (a date, meaning the whole day in UTC, or an ISO time with a zone; `to` is exclusive for times and includes the whole day for dates). Anything invalid is 400 invalid_request.
- Pages: pass `next` as `before` for older records.
- Export: GET /admin/audit.csv takes the same filters (no paging) and returns at most 100,000 records, oldest first (400 too_many_records with `max` if more match: narrow the dates). Columns: id, time, actor, action, target, prev_hash, hash, hash_ok (`yes`, `no` if the record no longer matches its hash, or `unchained` for records from before chaining). The whole chain is checked on every export: `X-GetApad-Audit-Chain` is `intact` or `broken:<record id>`, `X-GetApad-Audit-Records` is the number of records and `X-GetApad-Audit-Mismatched` the number with `hash_ok` = no. Cells that start with =, +, -, @ or a tab are prefixed with ' so spreadsheets do not run them.
- Each export is itself audited (`audit.export`, with the count and filters). Searching is not.
- In the console: Activity → Audit log.

## Expiring assignments

- An assignment of an account to a client can end at a set time: pass `expiresAt` (an ISO time with a zone, at least a minute ahead and at most 3 years; 400 invalid_expiry otherwise) to PUT /admin/grants or to a change in PUT /admin/grants/batch. `null` removes the end time. Leaving it out keeps an end time that is still ahead, so ticking boxes in the console does not change it; an end time already past is dropped when the assignment is given permissions again.
- From that moment every check treats the assignment as ended: requests (403 forbidden), queued jobs and bulk lookups when they run, and approval of submissions (client_not_permitted). It also disappears from GET /v1/accounts, which shows each account's `expiresAt` until then so the client can plan.
- Housekeeping then marks the assignment ended and records `grant.expire` (actor `system`) in the audit log, once. Setting or changing an end time is in `grant.update` as `until=<time>`.
- The `grant_expiring` alert warns 7 days ahead (`ALERT_GRANT_EXPIRY_DAYS`). In the console: Assignments → All assignments → End date.

## Pausing an account

- Pause an account when its work must stop for a while without revoking anything, for example during portal maintenance: POST /admin/accounts/:id/pause {tenantId,reason,until?} (operators and owners). `reason` is 1 to 200 characters (400 invalid_reason); `until` is an optional ISO time 5 minutes to 30 days ahead when the pause ends by itself (400 invalid_until). Pausing again changes the reason or end. Only an account that works can be paused (409 not_active); 404 not_found otherwise. Returns {pausedAt,until}.
- While paused:
  - API clients' new lookups, bulk lookups and submission requests for the account are refused with 409 `{"error":"account_paused","until":…}` (Retry-After when `until` is set). Clients never see the reason. Drafts can still be prepared.
  - Nothing queued for the account starts: jobs, including approved submissions, reconciliations and session checks, wait in the queue, and running bulk lookups queue nothing more. A job already running finishes.
  - GET /v1/accounts still lists the account, with `paused: true` and `pausedUntil`.
  - The `account_paused` alert (info) stays open, and the account's waiting jobs do not raise `queue_stalled`.
- POST /admin/accounts/:id/resume {tenantId} ends the pause now (409 not_paused if it is not paused). A pause with `until` ends by itself at that time; housekeeping then records it. Waiting work starts in its usual order.
- Audited: `account.pause` and `account.pause_update` (with the end and reason), `account.resume` (by the person, or `system` with `scheduled`).
- In the console: APAD accounts → Pause / Resume.
