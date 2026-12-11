# Data retention and erasure

The gateway keeps personal data only as long as it is needed for the work it belongs to. Each
organisation can set its own periods. A revoked APAD account's stored data can be erased on request.

## What is kept, and for how long
| Data | Removed | Default | Range | Setting |
| --- | --- | --- | --- | --- |
| Lookup inputs and results (single and bulk) | after the job finishes | 24 hours | 1 hour – 90 days | `jobDataHours` (`JOB_RESULT_TTL_HOURS`) |
| Submission payloads and receipts | after the submission reaches a final status: `submitted`, `rejected`, `not_submitted`, `declined` or `cancelled` | 90 days | 1 day – 10 years | `submissionContentDays` (`SUBMISSION_RETENTION_DAYS`) |
| Ended bulk lookups (the batch and its items) | after the batch ends | 90 days | 1 day – 10 years | `batchDays` (`BATCH_RETENTION_DAYS`) |
| Webhook delivery records (ids and statuses only) | after delivery, or after the gateway gave up | 30 days | 1 – 365 days | `webhookDays` (`WEBHOOK_RETENTION_DAYS`) |
| API request log (route, status, error code, address; no bodies) | after the request | 30 days | 1 – 365 days | `requestLogDays` (`REQUEST_LOG_RETENTION_DAYS`) |
| Personal data access log (who was sent personal data; no values, plates only as a keyed hash) | after the entry | 365 days | 30 days – 10 years | `personalDataLogDays` (`PERSONAL_DATA_LOG_RETENTION_DAYS`) |

The environment variables set the gateway defaults. In the console, **Activity → Data retention**
shows an organisation's periods; operators can change them (a blank field uses the default) and remove
what is due at once. The API is `GET /admin/retention?tenantId`, `PUT /admin/retention {tenantId, jobDataHours?,
submissionContentDays?, batchDays?, webhookDays?, requestLogDays?, personalDataLogDays?}` (null returns a period to the default) and
`POST /admin/retention/run {tenantId}`. Changes and runs are audited.

The purge never touches:
- **Work in progress.** Running or queued jobs, a submission whose job is queued or running, a submission
  still waiting for a decision (`draft`, `pending_approval`, `approved`, `submitting`) or being checked
  (`uncertain`), and a running bulk lookup are all kept whatever their age.
- **Records of what was done.** Job and submission records (status, payload hash, who approved what,
  errors) stay after their content is removed. A client sees `contentPurged: true` on such a submission,
  and `resultExpired: true` on such a lookup.
- **The audit log.** Its records are chained by hash (docs/OPERATIONS.md), so they are never changed or
  deleted. They hold identifiers, actions and counts, never inputs, results or payloads.
- **Usage counts.** They hold numbers per client and account, no personal data, and are kept for billing.

A `not_submitted` submission can normally be approved again; once its payload has been removed it
cannot (`409 content_purged`), and the client prepares it again.

## When it runs
Every API instance runs housekeeping every 10 minutes (`HOUSEKEEPING_MS`), and the purge runs as part of
it, one instance at a time (an advisory lock: another instance skips that round). Data can therefore
stay up to about 10 minutes past its period. For each organisation where anything was removed, the
audit log gets a `retention.purge` record with counts, and the console shows the last removal.

## Erasing a revoked account
When an account holder asks for their data to be erased:
1. Revoke the account (APAD accounts → Revoke). This already wipes the stored credentials and portal
   session, ends every assignment and cancels queued work.
2. Use **Erase data** on the revoked account and enter the request's reference, for example a ticket
   number. Do not put personal data in the reference: it is kept on the account record.
   API: `POST /admin/accounts/:id/erase {tenantId, reference}`.

Erasure removes, for that account: lookup inputs and results, submission payloads and receipts, its
bulk lookups and their items, and any portal session; its label becomes "Erased account" and its consent
reference is cleared. It keeps the account id (the audit log and usage refer to it), job and submission
records without their content, usage counts and the audit log. Its personal data access log entries
(who was sent the owner's name) stay until their own period ends, but their plate hashes are cleared, so
they can no longer be found by plate. The audit log records `account.erase` with counts only. Erasure
cannot be undone.

It is refused with `409` when the account is not revoked (`not_revoked`), was already erased
(`already_erased`), or still has a job queued or running or a submission `approved`, `submitting` or
`uncertain` (`work_in_progress`). An uncertain submission must be resolved first, so that whether it
reached the portal is never lost. A running bulk lookup is cancelled as part of the erasure.

## Backups
Retention and erasure apply to the live database. Backups (docs/OPERATIONS.md) contain the data as it
was when they were taken, encrypted with the vault key of the time. Keep backups only as long as your
retention policy allows, and after restoring one, run the purge (`POST /admin/retention/run`) and repeat
any erasures done since the backup was taken. The audit log lists them (`account.erase`).
