# Sandbox

A sandbox organisation is for building and testing API clients without touching APAD. Its keys work
exactly like live keys, on the same routes and with the same lookup and submission types. Its work runs
against a simulated portal inside the gateway, and nothing in it ever reaches a portal.

## Setting one up
1. An owner creates an organisation with **Sandbox** ticked (console: Overview → New organisation; API:
   `POST /admin/tenants {name, sandbox: true}`). It cannot be changed between sandbox and live afterwards.
   The console marks it "(sandbox)" and shows a banner while it is selected.
2. Add **test accounts**. They have a label only: no APAD credentials and no account holder. Credentials
   sent for one are ignored, and the database refuses to store any. Each starts with a simulated
   signed-in session; a real portal session cannot be imported into a sandbox account.
3. Create API clients and assign test accounts to them as usual. Sandbox keys start with `sbx_` so they
   cannot be mistaken for live keys.

Usage counts, quotas, webhooks, alerts, retention and the audit log all work as in a live organisation.
They stay apart from live data because they belong to a different organisation.

## What the client sees
- Every response to a sandbox key carries `X-GetApad-Sandbox: true`. The SDK's `client.sandbox` is true
  for an `sbx_` key.
- `GET /v1/lookups` and `GET /v1/submission-types` list the same types as the live gateway: those of the
  enabled portal adapter, or the test fixture's types when none is enabled. A client can therefore
  switch from a sandbox key to a live key without code changes.
- Jobs go through `queued` and `running` as live ones do. Each simulated portal action takes
  `SANDBOX_DELAY_MS` (300 ms).
- Results are made up but match the declared output types. The same input always gives the same
  result, input fields of the same name are echoed (for example `plate`), and dates fall in 2027.

## Special values
Any text field of a lookup input that equals one of these values (case and spaces ignored) acts out a
portal outcome:

| Input | Outcome |
| --- | --- |
| `SBX404` | Succeeds with `found: false` and the other fields null |
| `SBX401` | Job `needs_reauth` with error `not_signed_in`; the test account's session needs sign-in, so later requests get `409 needs_reauth` until it is signed in again |
| `SBX500` | Job `failed` with error `portal_error` |
| `SBX408` | Job `failed` with error `job_timeout` |

For submissions, any text field of the payload that contains one of these values (case ignored):

| Payload text | Outcome |
| --- | --- |
| `sbxreject` | `rejected` with error `sandbox_rejected` |
| `sbxuncertain` | `uncertain`; the gateway's reconciliation then finds it: `submitted` with error `confirmed_by_reconciliation` |
| `sbxlost` | `uncertain`; reconciliation does not find it: `not_submitted` with error `not_found_on_portal` |
| `sbx401` | `not_submitted` with error `not_signed_in`; the account needs sign-in |

Anything else is `submitted` with a made-up receipt.

Bulk lookups run item by item in the same way. For example, `["ABC123", "SBX404"]` gives one found and
one not-found result.

## What a person does, in a sandbox
In a live organisation two steps always need a person; a sandbox client can do them itself so it can
test end to end:

- `POST /v1/sandbox/submissions/:id/approve {payloadHash}` approves the client's own submission, as a
  named operator would in the console (needs `submit`). Recorded as approved by `app:<client id>`.
  It approves in one step even when the organisation requires two-person approval (docs/SUBMISSIONS.md).
- `POST /v1/sandbox/accounts/:id/sign-in` signs a test account in again, for example after `SBX401`
  (needs any permission on the account).

Both answer `404` to a live key: for live organisations these routes do not exist, and live submissions
can only ever be approved by a named person in the console. In the console, operators can also approve
sandbox submissions (no `SUBMISSIONS_ENABLED` needed: nothing is sent) and use **Sign in again** on a
test account. Both are audited.

## How it is kept apart from the portal
- The portal worker only takes live organisations' jobs and bulk lookups; the API runs the sandbox's
  itself, with no browser and no network access. Both choices are made from the organisation's sandbox
  flag, which the database keeps from ever changing.
- The simulated portal only produces results. It holds no credentials or session data.
- Sandbox jobs do not count as worker activity, so the `worker_down` alert is about the live worker only.

## Settings
| Variable | Default | Meaning |
| --- | --- | --- |
| `SANDBOX_ENABLED` | `true` | `false` stops the API running sandbox jobs and refuses to create sandbox organisations |
| `SANDBOX_DELAY_MS` | `300` | How long each simulated portal action takes |
| `SANDBOX_POLL_MS` | `500` | How often the API looks for sandbox work |
