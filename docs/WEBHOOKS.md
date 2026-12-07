# Webhooks

Each API client can register one webhook URL. The gateway then sends a signed notice when:

| Event | When | `data` |
|---|---|---|
| `submission.updated` | One of the client's submissions is created or changes status | `submissionId`, `accountId`, `type`, `status`, `previousStatus`, `attempts` |
| `lookup.finished` | One of the client's lookup jobs ends (`succeeded`, `failed`, `needs_reauth`, `cancelled`). Not sent for items of a batch | `jobId`, `accountId`, `type`, `status` |
| `batch.finished` | One of the client's bulk lookups ends (`finished`, `cancelled`, `stopped`; see docs/BATCHES.md) | `batchId`, `accountId`, `type`, `status`, `stopReason`, `total`, `counts` |
| `webhook.test` | An administrator presses **Send test** | `appId` |

Notices hold identifiers and statuses only. They never contain lookup input or results, submission payloads or receipts. To get details, the client calls the API (`GET /v1/jobs/:id`, `GET /v1/submissions/:id`), where its key and grants are checked again. A client that has lost access gets a notice but cannot read anything with it.

Events are written by database triggers in the same transaction as the change (db/006.sql), so a notice is never sent for a change that rolled back, and is never lost if the gateway restarts.

## Request

```
POST <your URL>
Content-Type: application/json
X-GetApad-Event: submission.updated
X-GetApad-Delivery: 0b6c…              same on every retry of this notice
X-GetApad-Replay: 1                    only when the notice was sent again on request (see Replays)
X-GetApad-Signature: t=1796540000,v1=<hex>[,v1=<hex>]

{"id":"0b6c…","event":"submission.updated","createdAt":"…","data":{…}}
```

## Checking the signature

`v1` is HMAC-SHA256, keyed with the signing secret (`whsec_…`), over `<t>.<raw request body>`, in lowercase hex. Accept the notice if any `v1` matches and `t` is within five minutes of now. Compare in constant time, and use the raw body bytes before any JSON parsing.

```js
import {createHmac,timingSafeEqual} from 'node:crypto';
function verify(header,rawBody,secret){
  const parts=header.split(','),t=Number(parts.find(p=>p.startsWith('t=')).slice(2));
  if(Math.abs(Date.now()/1000-t)>300)return false;
  const want=Buffer.from(createHmac('sha256',secret).update(t+'.'+rawBody).digest('hex'));
  return parts.filter(p=>p.startsWith('v1=')).some(p=>{const got=Buffer.from(p.slice(3));return got.length===want.length&&timingSafeEqual(got,want);});
}
```

Use `X-GetApad-Delivery` to ignore duplicates: a notice can arrive more than once (for example when your server processed it but the response was lost).

## Delivery and retries

- Any 2xx response is success. Anything else, a timeout (10 seconds) or a connection error is retried with exponential back-off: 30 s, 1 min, 2 min, … (`WEBHOOK_RETRY_BASE_MS`), 8 attempts in all, then the notice is marked failed.
- Redirects are not followed.
- The URL must be `https://` on a public address. The gateway resolves the name and refuses private, loopback, link-local, carrier-grade NAT, multicast and documentation ranges (IPv4 and IPv6, including IPv4-mapped addresses), at connection time, so a name that later resolves to an internal address is refused too.
- Notices are not guaranteed to arrive in order. Use `status` and `previousStatus`, or read the current state from the API.

## Managing webhooks

In the console: **API clients → Webhook**. Or through the admin API (operators and owners):

- `PUT /admin/apps/:id/webhook {tenantId,url}` sets or changes the URL. The first time, it returns `{url,secret}`: the signing secret is shown only then. Changing the URL later keeps the secret.
- `POST /admin/apps/:id/webhook/rotate {tenantId}` issues a new secret (returned once). For 24 hours, every notice carries two `v1` signatures, one with each secret, so the client can switch at its own pace.
- `POST /admin/apps/:id/webhook/test {tenantId}` queues a `webhook.test` notice.
- `POST /admin/apps/:id/webhook/remove {tenantId}` stops notices, deletes both secrets and fails anything still pending.
- `GET /admin/apps/:id/webhook?tenantId=` shows the URL, when the secret was issued, the rotation window and the last 25 deliveries (viewers included). Secrets are never returned here.

## Replays

If a receiver was down long enough for notices to run out of attempts, they can be sent again instead of the client polling everything.

- A delivered or failed notice can be replayed; one still pending cannot (409 `invalid_state`). A replay puts it back in the queue with a fresh set of 8 attempts. It keeps its id, event and data, is signed with the current secret(s) at sending time, and carries `X-GetApad-Replay: <n>` (how many times it has been replayed). That header is not signed: treat it as a hint. A receiver that ignores ids it has already handled will ignore a replay of a notice it did handle, which is usually right.
- Only a client that is active and still has a webhook can have notices replayed (409 `no_webhook`). Notices carry identifiers and statuses only, as before; details are fetched through the API, where grants are checked again.
- Administrators (operators and owners): `POST /admin/apps/:id/webhook/deliveries/:deliveryId/replay {tenantId}` returns `{deliveryId}`; `POST /admin/apps/:id/webhook/replay {tenantId,since}` replays every failed notice created since `since` (ISO time, not in the future, at most 30 days ago; 400 `invalid_since`), oldest first, at most 1000 a call, and returns `{queued,more}`. In the console: **API clients → Webhook → Re-send** on a row, or **Re-send failed (7 days)**.
- Clients, with their own key: `GET /v1/webhook/deliveries?status&limit&before` lists their own notices with data (newest first, `next` for older), `POST /v1/webhook/deliveries/:id/replay` and `POST /v1/webhook/replay {since}` work as above. Client replays are limited to 10 at once, then one every 30 seconds (429 `rate_limited` with Retry-After). Another client's notice is `not_found`.
- Every replay is in the audit log (`webhook.replay` with the delivery id, `webhook.replay_failed` with the time and the count); a client's replays are recorded as `app:<id>`.

Secrets are stored sealed with VAULT_KEY. Every change is in the audit log (`webhook.set`, `webhook.rotate_secret`, `webhook.test`, `webhook.remove`, `webhook.replay`, `webhook.replay_failed`).

Delivery runs inside the API process (several instances share the work safely). Set `WEBHOOKS_ENABLED=false` to stop sending; events still queue and are sent when it is turned back on.
