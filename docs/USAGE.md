# Usage, quotas and reports

The gateway counts what each API client asks of each APAD account, month by month. Operators can set
monthly quotas, and can see and export the counts.

## What counts
- **Lookups** count when the gateway accepts the request and queues the job, whatever the job's outcome
  (a lookup that ends `needs_reauth` still used the account's turn at the portal). Each item of a bulk
  lookup counts as one lookup when the worker queues it; items cancelled or skipped before that are not
  counted. A bulk lookup larger than the headroom left is refused before anything is stored
  (docs/BATCHES.md).
- **Submissions** count when the client asks for a draft to be sent (`POST /v1/submissions/:id/request`).
  Drafts are free. A request still counts if a person later declines it, or the client cancels it.
  Reconciliation of an uncertain result is not counted again.
- Work started in the console (session checks, approvals, reconciliation) is not counted.
- A request refused for any reason, quota included, is not counted.

Months follow `USAGE_TIMEZONE` (default `UTC`; for Malaysia, `Asia/Kuala_Lumpur`). The server refuses to
start with a zone PostgreSQL does not know. Changing it later moves where month boundaries fall from then on.
Counts already recorded stay in the month they were made in.

## Quotas
A monthly limit may be set for lookups or submission requests at four levels:

| Level | Set with | Limits |
| --- | --- | --- |
| `grant` | client and account | one client's use of one account |
| `app` | client only | one client across all its accounts |
| `account` | account only | one account across all clients (they share it) |
| `tenant` | neither | the whole organisation |

A request must fit under **every** quota that applies to it. Counting and checking happen in the
same transaction as the work: counters are row-locked, so requests that arrive together cannot go over
a limit, and a refused request rolls back without being queued or counted. A limit of 0 blocks requests
entirely. Lowering a limit below what is already used blocks further requests until the month ends.

Over a quota the API answers `429 quota_exceeded` with `{kind, scope, limit, resetsAt}` and a
Retry-After counting to the end of the month. A refused submission stays a draft, and can be requested
again later. The refusal is audited (`lookup.quota_exceeded` or `submission.quota_exceeded`, naming the
account, the level and the limit, never the input). The SDK does not retry it; `GetApadError.quota` holds
the details. Rate limits (`429 rate_limited`) are separate, and are still applied first.

Accepted requests carry `X-GetApad-Quota-Remaining` (headroom under the tightest quota that applies)
and `X-GetApad-Quota-Reset`, when any quota applies.

## For API clients
`GET /v1/usage` (SDK: `getUsage()`) returns the client's own counts this month, overall and per
assigned account, and the headroom left under each quota that applies. Headroom under an account or
organisation quota reflects other clients' use too, but their counts are not shown.

## For operators
- Console → **Usage**: counts for any month, per client and account, the quotas with what is used, and
  a form to set or remove quotas (operators; viewers can look). **Download CSV** exports up to 36 months.
- `GET /admin/quotas?tenantId=`: the quotas.
- `PUT /admin/quotas {tenantId, kind, appId?, accountId?, monthlyLimit}`: sets a quota, or removes it
  with `monthlyLimit: null`. Leave out `appId` for all clients and `accountId` for all accounts.
  Audited as `quota.set` or `quota.remove`.
- `GET /admin/usage?tenantId=&month=YYYY-MM`: one month (default the current one): totals, a row per
  client and account, and, for the current month, the quotas with their use.
- `GET /admin/usage.csv?tenantId=&from=YYYY-MM&to=YYYY-MM`: CSV with columns `month, organisation,
  client_id, client, account_id, account, kind, count`. Names are as they are now. Cells starting with
  `=`, `+`, `-` or `@` are prefixed with `'` so spreadsheets do not run them as formulas. Audited as
  `usage.export`.

Counts are kept indefinitely, one small row per month, client, account and kind, and are included
in backups.
