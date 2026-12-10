# Status and alerts

The gateway checks its own health every minute and keeps one alert per problem: it opens when the
problem appears, is kept up to date while it lasts and closes by itself when it clears. Operators see
alerts in the console (**Overview → Alerts**) and can have them sent to one address per organisation.

## What is checked
| Alert | Severity | Opens when | Closes when |
| --- | --- | --- | --- |
| `session_needs_reauth` | warning | an account's portal session needs a person to sign in again (revoked accounts are ignored) | the session is valid again, or the account is revoked |
| `lookup_failures` | warning | at least 5 lookups for one account finished in the last hour and at least half failed | the last hour is below either threshold |
| `batch_stopped` | warning | a bulk lookup stopped (quota reached, access removed, session expired …) in the last 24 hours | someone acknowledges it |
| `submission_uncertain` | critical | a submission's outcome has been uncertain for over 15 minutes (docs/SUBMISSIONS.md) | it is reconciled |
| `approvals_waiting` | warning | a submission has waited for approval for over 4 hours (one alert per organisation, with the count and how many have one of two approvals) | none waits that long |
| `queue_stalled` | critical | a portal job has been queued for over 10 minutes (not counting paused accounts) and none of the organisation's jobs finished in that time | jobs move again |
| `worker_down` | critical | the portal adapter is enabled and no worker has been seen for 120 seconds. Gateway-wide: every organisation sees it | a worker is seen |
| `webhook_failing` | warning | at least 3 deliveries to one API client's webhook failed in 24 hours, with none delivered since | a delivery succeeds, or the failures age out |
| `key_ip_refused` | warning | an API client's key was used from an address outside its IP allowlist in the last 24 hours (docs/API.md) | 24 hours pass with no further refusal, or the client is revoked |
| `old_key_in_use` | warning | an API client's old key, kept working after a rotation, was used in the last hour and stops working within 24 hours (docs/API.md) | the client stops using it for an hour, the old key ends, or the client is revoked |
| `grant_expiring` | warning | an assignment of an account to a client ends within 7 days (docs/API.md, "Expiring assignments") | the assignment is extended, its end time is removed, it ends, or the account or client stops working |
| `account_paused` | info | an administrator paused an account (docs/API.md, "Pausing an account"); its new client requests are refused and its jobs wait | the account is resumed, its pause ends, or it is revoked |
| `quota_near` | warning | a monthly quota is at least 90% used | the month resets, the limit is raised, or it is reached |
| `quota_reached` | critical | a monthly quota is used up: new requests are refused | the month resets or the limit is raised |
| `authorisation_unconfirmed` | info | an APAD authorisation was recorded and waits for a second person to confirm it (docs/LIVE.md) | it is confirmed or revoked, or its last day passes |
| `authorisation_expiring` | warning | an APAD authorisation in force ends within 30 days and no confirmed authorisation follows it | a confirmed one that follows it is recorded, it is revoked, or it ends |

Thresholds can be changed with `ALERT_LOOKUP_FAILURE_MIN` (5), `ALERT_LOOKUP_FAILURE_RATE` (0.5),
`ALERT_UNCERTAIN_MINUTES` (15), `ALERT_APPROVAL_HOURS` (4), `ALERT_QUEUE_MINUTES` (10),
`ALERT_WORKER_SECONDS` (120), `ALERT_WEBHOOK_FAILURES` (3) `ALERT_QUOTA_PERCENT` (90), `ALERT_GRANT_EXPIRY_DAYS` (7) and
`ALERT_AUTHORISATION_DAYS` (30).

Every API instance runs the checks every `ALERTS_INTERVAL_MS` (60 seconds), one instance at a time.
`ALERTS_ENABLED=false` turns checking and sending off on an instance. **Check now** in the console
(operators) runs them at once.

## Alerts hold no personal data
An alert stores identifiers and numbers only (account, client, batch or submission id, counts, times).
Its text is written when it is shown or sent, from the current names, so an erased account appears as
"Erased account" and its old name is never kept in an alert. Resolved alerts are deleted after
`ALERT_RETENTION_DAYS` (90); sent notices after 30 days.

## Acknowledging
- An event alert (`batch_stopped`) is closed by **Acknowledge**.
- Any other alert can be **Marked as seen**: it stays open until its problem clears, showing who saw
  it, so the problem is never hidden while it lasts.
- Operators acknowledge their organisation's alerts; only owners acknowledge gateway-wide ones
  (`worker_down`). Every acknowledgement is audited (`alert.acknowledge`). Viewers can see alerts but not
  acknowledge them.

## Notices
In **Overview → Alert notices** an operator sets one HTTPS address on a public address (checked the
same way as client webhooks, docs/WEBHOOKS.md), the format and the lowest severity to send. A notice is
sent when an alert opens and when it closes, never again while it lasts. Gateway-wide alerts are sent
to every organisation with a channel. Failed notices are retried with backoff, 8 attempts.

**Signed JSON.** A signing secret (`whsec_…`) is shown once when the channel is set up, and again only
when a new one is issued (**New secret**; the old one stops at once). Requests carry
`X-GetApad-Event` (`alert.opened`, `alert.resolved` or `alert.test`), `X-GetApad-Delivery` (the same on
every retry) and `X-GetApad-Signature`, checked exactly as for client webhooks. Body:

```json
{"id":"…notice id…","event":"alert.opened","createdAt":"2026-12-06T09:00:00Z",
 "data":{"alert":{"id":"…","kind":"submission_uncertain","severity":"critical","scope":"organisation","status":"open",
  "message":"A submission for account \"Fleet A\" has had an uncertain outcome for 16 min. Check the portal and record the outcome.",
  "subject":{"submissionId":"…","accountId":"…","appId":"…","since":"…"},"openedAt":"…","resolvedAt":null,"resolution":null}}}
```

**Chat message.** `{"text":"GET.APAD Critical: …"}`, the body Slack and Google Chat incoming webhooks
accept (and other services that read a JSON `text` field). No signature is sent: the address is the secret, so the
console never shows it back (only its host) and changes are audited without it.

Changing the address fails notices still waiting for the old one; removing the channel fails them all.
Alerts still show in the console without a channel.

## API (console sessions)
- `GET /admin/alerts?tenantId&status=open|resolved|all`: the organisation's alerts and gateway-wide ones,
  open first by severity. Each has `id, kind, severity, scope (organisation|gateway), status, message,
  subject, tab, openedAt, lastSeenAt, resolvedAt, resolution (auto|acknowledged), acknowledgedBy, acknowledgedAt`.
- `POST /admin/alerts/:id/acknowledge {tenantId}` (operators; owners for gateway-wide). 409 `invalid_state`
  with `status` `resolved` or `acknowledged`.
- `POST /admin/alerts/evaluate {tenantId}` runs the checks now and returns the open alerts.
- `GET /admin/alert-channel?tenantId` returns `{channel}` (null if none): `url` (only the host for chat),
  `format`, `minSeverity`, `signed`, `pending`, `last` (the last notice's outcome), `updatedBy`, `updatedAt`.
- `PUT /admin/alert-channel {tenantId, url?, format: json|chat, minSeverity: info|warning|critical, rotateSecret?}`:
  without `url` the saved address is kept. Returns `{channel, secret?}`; `secret` only when one was issued.
- `POST /admin/alert-channel/test {tenantId}` queues an `alert.test` notice (202).
- `POST /admin/alert-channel/remove {tenantId}`.

Prometheus: `getapad_alerts_open{severity}` (docs/OPERATIONS.md).
