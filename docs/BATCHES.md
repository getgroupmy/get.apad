# Bulk lookups

An API client can send up to 500 inputs of one lookup type for one APAD account in a single request,
for example a fleet's plate numbers. The gateway runs them as ordinary lookup jobs, a few at a time,
and keeps every rule that applies to a single lookup.

## Life of a batch
1. `POST /v1/accounts/:id/batches {type, items, idempotencyKey?}`. The client needs the `lookup`
   permission on the account, the account must be active with consent and have a stored portal session
   that does not need a new sign-in. Every item is validated against the lookup's input schema; the first
   invalid one is reported as `invalid_input` with its `index`, and nothing is stored. A client may have
   5 batches running at once (`429 too_many_batches`).
2. The batch is stored with its items' inputs sealed with `VAULT_KEY`, each bound to its tenant, batch
   and position. The response is `202` with the batch (`status: running`).
3. The portal worker's feeder looks at running batches on every loop (with the live `apad` adapter, the
   live runner does this for its own account, and only while its page is signed in: docs/LIVE.md). For
   each one it checks again that the client still has the `lookup` permission, the client and account
   are active, the session does not need a new sign-in, the lookup type still exists and, for the live
   `apad` adapter, that a recorded APAD authorisation covers it. It then queues the next items in order,
   up to **3 queued batch items per account**, so 2 of the account's 5 queue places stay free for single
   lookups. Each queued item is counted as one lookup, in the same transaction, under every quota that
   applies.
4. A queued item becomes a normal lookup job: one job runs at a time per account, in a fresh isolated
   browser context, with access rechecked when it starts. Its input moves to the job and is removed from
   the batch.
5. The batch ends when no item is waiting and none of its jobs is queued or running. It sends one
   `batch.finished` webhook with its final counts. Its items do not send `lookup.finished`.

## How a batch ends
| Status | Meaning |
| --- | --- |
| `finished` | Every item ran. Items can still have failed individually (`failed`, `needs_reauth`). |
| `cancelled` | The client (`POST /v1/batches/:id/cancel`) or an operator cancelled it. Items not yet started are `cancelled`; an item already running finishes. |
| `stopped` | The gateway stopped queueing items. Items already queued still ran; the rest are `skipped`. `stopReason` says why. |

`stopReason` values: `quota_exceeded` (a monthly quota ran out part-way), `forbidden` (the client lost
the lookup permission, or the client was revoked), `account_not_active` (the account was revoked or its
consent withdrawn), `needs_reauth` and `no_session` (a person must sign in to the portal again; see
docs/PORTAL.md), `unknown_lookup` (the lookup type is no longer offered). The gateway never resumes a
stopped batch by itself: once the cause is fixed, send the skipped items again as a new batch.

## Quotas and usage
Each item counts as one lookup when the feeder queues it. Items cancelled or skipped before that are
not counted, and neither is a refused request. A batch with more items than the headroom left under the
tightest lookup quota is refused at once with `429 quota_exceeded`, and nothing is stored. Quotas are
still checked item by item, because other requests use the same quotas while the batch runs.

## Results
- `GET /v1/batches/:id`: status, `stopReason` and counts by item status (`pending`, `queued`,
  `running`, `succeeded`, `failed`, `needs_reauth`, `cancelled`, `skipped`).
- `GET /v1/batches/:id/items?offset&limit`: items in the order sent, each with its status, error, job id,
  and its input and result while the gateway keeps them.
- `GET /v1/batches/:id/results.csv`: one line per item with `index`, `status`, `error`, the input fields
  as `input.<name>` and the result fields. A cell that starts with `= + - @` gets a leading apostrophe,
  so a spreadsheet shows it as text.
- `GET /v1/batches?status=` lists the client's 50 most recent batches.

Inputs and results are kept for the organisation's lookup-data period (default `JOB_RESULT_TTL_HOURS`,
24) after each item's job finishes, like single lookups; after that the result is gone (`resultExpired`, or `result_expired` in the CSV).
Ended batches and their items are deleted after the organisation's bulk lookup period (default
`BATCH_RETENTION_DAYS`, 90; see docs/RETENTION.md), after which the batch reads as `not_found`. A client can read a batch only while it still holds the `lookup`
permission on the account.

## Idempotency
With `idempotencyKey`, sending the same request again returns the existing batch (`200`) instead of
starting another one, so a client can safely retry after a network failure. The same key with a
different account, type or items is refused with `409 idempotency_conflict`.

## Console and audit
The Activity tab lists each organisation's bulk lookups with their progress and status, never inputs
or results. Operators can cancel a running one. The audit log records `batch.create` (client, account,
lookup type, number of items), `batch.cancel` (who) and `batch.stop` (reason), never the inputs.
The admin routes are `GET /admin/batches?tenantId` and `POST /admin/batches/:id/cancel {tenantId}`.

## Limits
| Limit | Value |
| --- | --- |
| Items per batch | 500 |
| Running batches per client | 5 |
| Batch items queued per account at once | 3 (of the account's 5 queue places) |
| Request body | 256 KB |

Throughput is one portal job at a time per account, so a large batch takes as long as its lookups run
one after another. Prefer the `batch.finished` webhook to polling; polling counts against the client's
rate limit.
