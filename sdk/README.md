# get-apad-client

A JavaScript client for the GET.APAD `/v1` API. It has no dependencies and runs on Node 18+ or any
runtime with `fetch`. Types are in `index.d.ts`. The API is described in `docs/openapi.json`, which
the gateway also serves at `GET /v1/openapi.json`.

The gateway is not production ready, and nothing here talks to the live APAD portal. The examples use
the test portal's lookup types (`fixture.record`, `fixture.evp_vehicle_check`) and submission type
(`fixture.application`). The eVP registration types shaped on the iSPKP form are in docs/EVP.md.

```js
import {GetApadClient} from './sdk/index.js';

const apad = new GetApadClient({baseUrl: 'https://gateway.example.org', apiKey: process.env.GETAPAD_KEY});
const [account] = await apad.listAccounts();          // accounts this key has any grant on, with permissions and expiresAt (when access ends, or null)
const job = await apad.lookupAndWait(account.id, 'fixture.record', {reference: 'ABC-123'});
if (job.status === 'succeeded') console.log(job.result);
```

- `baseUrl` must be `https://`. Plain `http://` is accepted only for localhost.
- The key is kept out of `JSON.stringify(client)` and out of error messages. Keep it server side and
  never ship it to a browser.
- Every failure is a `GetApadError` carrying `status`, `code` (the gateway's `error`), `fields` for
  validation errors, `currentStatus` for state conflicts, `requestId` (quote it when reporting a
  problem) and `retryAfter`.

## Vehicle data by plate number

```js
const job = await apad.lookupVehicleByPlate(account.id, 'wxy 1234');
if (job.status === 'succeeded' && job.result.found) console.log(job.result);
```

The client normalises the plate (`"wxy 1234"` and `"WXY-1234"` both become `WXY1234`). It then finds
the gateway's plate lookup, which is the one lookup type whose input is exactly `{plate}`, and waits
for the result. If the gateway offers more than one such lookup, pass `{type}` to choose. The call
fails with `no_plate_lookup` when there is none, and with `invalid_plate` when the plate is not 2–12
letters and digits. The client needs the lookup permission on the account. The result fields depend
on the lookup: the test portal's (`fixture.evp_vehicle_check`) are the live portal's Verify fields plus
`classGroup`, listed in docs/EVP.md. The convention is described in docs/PORTAL.md.

The owner's name is personal data. Fields marked `personal: true` in `listLookups()` are returned only
when the client also holds the `personal_data` permission on the account. Without it they come back as
`null`, and the job (or batch item) lists them in `withheld`, for example `{..., ownerName: null}` with
`withheld: ['ownerName']`. The permission is checked each time a result is read.

## Lookups

`lookup()` queues a job and returns `{jobId}`. `getJob()` reads it, and `waitForJob()` polls until it
reaches `succeeded`, `failed`, `needs_reauth` or `cancelled`. On `needs_reauth`, an operator has to
sign the account in again from the console. Polling counts against the key's rate limit (30 requests,
refilled at 2 per second), so keep `intervalMs` at a second or more, or use the `lookup.finished`
webhook instead.

## Bulk lookups

```js
const batch = await apad.lookupPlates(account.id, ['WXY 1234', 'JKL-88' /* … up to 500 */], {idempotencyKey: order.id});
const done = await apad.waitForBatch(batch.id);          // or wait for the batch.finished webhook
const items = await apad.allBatchItems(batch.id);         // [{index, status, error, input, result, ...}] in the order sent
const csv = await apad.getBatchResultsCsv(batch.id);      // the same as CSV
```

`createBatch(accountId, type, items)` works with any lookup type; `lookupPlates` normalises each plate
first and fails with `invalid_plate` (and `error.index`) before sending anything if one is not valid.
The gateway queues the items a few at a time and counts each as one lookup. A batch ends as `finished`,
`cancelled` (`cancelBatch`) or `stopped`: the gateway stopped queueing items because a quota ran out,
access was withdrawn or the portal session needs a new sign-in (`stopReason`), and the remaining items
are `skipped`. Send the skipped items again in a new batch once the cause is fixed. A batch larger than
the quota headroom left is refused at once with `quota_exceeded`. Results are kept for the same time as
single lookups. See docs/BATCHES.md.

## Submissions

```js
const s = await apad.prepareAndRequest(account.id, {
  type: 'fixture.application',
  idempotencyKey: order.id,              // the same key and payload return the same draft
  payload: {applicant: 'Alice Tan', vehicles: 3, startDate: '2027-01-01'},
});
// s.status === 'pending_approval': a named person must approve this exact payload in the console.
// s.approvals: {required: 1 or 2, given}. Some organisations require two different people.
const done = await apad.waitForSubmission(s.id);
```

`prepareAndRequest` creates the draft, checks that the gateway's `payloadHash` equals the SHA-256 of
the payload you sent (`payloadHash()` uses the gateway's canonical JSON), and only then asks for
submission. If the hashes differ, it stops with `payload_hash_mismatch` and nothing is requested.
Nothing reaches the portal until a person approves. `uncertain` is not a final status, because the
gateway is still checking whether the portal received the submission. The gateway never retries a
submission blindly, and you should not either: to repeat a request, reuse the same idempotency key.
Payloads and receipts are kept for the organisation's retention period after a submission ends (90 days
by default); after that `contentPurged` is true and `receipt` is null, so store a receipt you need to keep.

## Usage and quotas

```js
const u = await apad.getUsage();   // {period, resetsAt, lookup: {used, remaining}, submission: {...}, accounts: [...]}
```

`remaining` is the headroom left this month under the tightest quota that applies, or `null` when no
quota applies. Over a quota, lookups and submission requests fail with `quota_exceeded`, and
`error.quota` holds `{kind, scope, limit, resetsAt}`. The client does not retry these. A refused
submission stays a draft. See docs/USAGE.md.

## Retries

The client retries only `429 rate_limited`, waiting as long as `Retry-After` asks (at most 30 s,
`maxRetries` times; the default is 3). Other errors are returned to you as they are, including
`429 queue_full`, which means the account's queue is full and is not a rate limit. Requests time out
after `timeoutMs` (default 30 s).

`403 ip_not_allowed` means the client has an IP allowlist and this request came from an address
outside it (as the gateway sees it). It is not retried: ask an administrator to add the server's
address, or check that the request leaves from the expected server.

`409 account_paused` means an administrator paused the account, for example during portal
maintenance. It is not retried. `error.until` says when the pause ends by itself (or is null), if it does;
`listAccounts()` shows `paused` and `pausedUntil` for each account. Work you queued before the pause
waits and runs when the account resumes.

## Request log

`listRequests({limit, before, outcome, error})` returns this client's own recent requests, newest
first: route pattern, the id in the path, status, error code, address, which key was used and how long
it took. Bodies, query strings, plates and keys are never logged. Use it to find out why requests were
refused, for example `await apad.listRequests({outcome: 'errors'})`. Pass `next` as `before` for older
entries. Every error also carries `requestId` (`X-Request-Id`), which matches the log entry.

## Key rotation

When an administrator rotates the key with an overlap, the old key keeps working for a while (up to
7 days) and every response to it carries `X-GetApad-Key-Expires`. The client exposes this as
`keyExpiresAt` (a `Date`, or `null` with a current key). Check it after a request and switch to the new
key before then:

```js
await apad.listAccounts();
if (apad.keyExpiresAt) log.warn(`API key stops working at ${apad.keyExpiresAt.toISOString()}`);
```

## Webhooks

```js
import {verifyWebhook} from './sdk/index.js';
const event = verifyWebhook(req.headers, rawBody, [currentSecret, previousSecret]); // throws on a bad signature
```

Verify the raw bytes before you parse them. Pass the previous secret too for 24 hours after a rotation.
Notices carry ids and statuses only; fetch the details with `getJob` or `getSubmission`, where access
is checked again. Each delivery has an id (`event.id`, also in `X-GetApad-Delivery`), and the gateway
may send it more than once, so ignore repeats. `examples/webhook-receiver.js` does all of this and can
be used as a starting point.

If your receiver was down and notices ran out of attempts, catch up with replays instead of polling
everything:

```js
const {deliveries} = await apad.listWebhookDeliveries({status: 'failed'});
await apad.replayWebhookDelivery(deliveries[0].id);               // one notice
await apad.replayFailedWebhooks({since: '2026-12-01T00:00:00Z'});  // every failed notice since then (up to 30 days)
```

A replayed notice keeps its id and data and is signed afresh; it also carries `X-GetApad-Replay: <n>`.
That header is not signed, so treat it as a hint only. If you ignore notices whose id you have already
handled, a replay of one you did handle is ignored too, which is usually what you want. Replays are
limited to 10 at once, then one every 30 seconds.

## Sandbox
A sandbox key (`sbx_…`, from a sandbox organisation) works exactly like a live key, against a simulated
portal: nothing reaches APAD. `apad.sandbox` is true for one, and responses carry `X-GetApad-Sandbox: true`.
Special input values act out what the portal can do (`SBX404` not found, `SBX401` sign-in needed,
`SBX500` portal error; payload text `sbxreject`, `sbxuncertain`, `sbxlost`), see docs/SANDBOX.md.
Two shortcuts exist only for sandbox keys:

```js
const s=await apad.prepareAndRequest(accountId,{type:'fixture.application',idempotencyKey:'t-1',payload});
await apad.sandboxApprove(s.id,s.payloadHash);   // what an operator does in the console
await apad.waitForSubmission(s.id,{intervalMs:500});
await apad.sandboxSignIn(accountId);             // after SBX401
```

## Examples

- `examples/client-demo.js`: command-line tour (accounts, lookups, a plate lookup, a file of plates as a
  bulk lookup with CSV output, submit, status).
  Set `GETAPAD_URL` and `GETAPAD_KEY`.
- `examples/webhook-receiver.js`: a verifying receiver. Set `GETAPAD_WEBHOOK_SECRET` and optionally
  `GETAPAD_URL` and `GETAPAD_KEY` to fetch details.

`test/sdk-integration.test.js` runs both against a local gateway, worker and the test portal: plate
lookups, a submission with operator approval, and verified webhooks. It needs a PostgreSQL database
it may write to (it is skipped otherwise):

```bash
TEST_DATABASE_URL=postgres://user:password@127.0.0.1:5432/getapad_test node --test test/sdk-integration.test.js
```
