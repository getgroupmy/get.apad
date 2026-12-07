# Operations: TLS, monitoring, backups and key rotation

The gateway is still a development foundation (see the README). This guide covers how to run it safely once it is deployed.

## TLS

Run the API behind a TLS proxy. Compose includes one: Caddy, which gets and renews a certificate automatically.

```
DOMAIN=gateway.example.org PUBLIC_URL=https://gateway.example.org TRUST_PROXY=1 \
  docker compose --profile tls up -d
```

- `DOMAIN` must resolve to the host, with ports 80 and 443 open.
- The API port stays bound to 127.0.0.1; only the proxy is public.
- `PUBLIC_URL` starting with `https://` makes the API send `Strict-Transport-Security`.
- `TRUST_PROXY` makes the API take the client address from `X-Forwarded-For`, which the per-address limits (sign-in, API) depend on. Use `1` (one proxy hop) with the compose proxy, whose API port is bound to 127.0.0.1 so nothing else can reach it, or the proxy's address or network. `true` is refused in production: it would let anyone who reaches the API port directly choose their own address.
- The proxy answers 404 for `/metrics`; scrape it from inside the network.
- Database: on a separate host use TLS to PostgreSQL as well, for example `DATABASE_URL=postgres://…/getapad?sslmode=verify-full` with the server's CA available to Node (`NODE_EXTRA_CA_CERTS`).

## Monitoring

- `GET /health`: the process is up. `GET /ready`: the database answers (503 if not).
- `GET /metrics`: Prometheus text format, off (404) unless `METRICS_TOKEN` is set (at least 32 characters). Send it as `Authorization: Bearer <token>`. Counts only, no identifiers:
  - `getapad_database_up`
  - `getapad_jobs{kind,status}`, `getapad_jobs_oldest_queued_seconds`
  - `getapad_browser_sessions{status}`, `getapad_submissions{status}`
  - `getapad_webhook_deliveries{status}`
  - `getapad_workers_live`, `getapad_worker_last_seen_seconds` (workers record a heartbeat every 10 seconds)
  - `getapad_alerts_open{severity}`: open alerts (docs/ALERTS.md)
- `GET /admin/status` (console, **Overview → System status**): worker, queue, webhook failures, submissions waiting, and for owners the vault key in use and how many values are still on an old key.

The gateway raises most of these itself, per organisation, in the console and by notice (docs/ALERTS.md).
From outside, it cannot report its own database or every instance being down, so also alert on:

| Condition | Meaning |
|---|---|
| `getapad_database_up == 0` or `/ready` failing | Database down |
| `getapad_alerts_open{severity="critical"} > 0` | A critical alert is open (console: Overview → Alerts) |
| `getapad_workers_live == 0` while the adapter is enabled | Worker down; jobs queue up |
| `getapad_jobs_oldest_queued_seconds > 300` | Queue stuck or worker overloaded |
| `getapad_submissions{status="uncertain"} > 0` | A person must reconcile (docs/SUBMISSIONS.md) |
| `getapad_browser_sessions{status="needs_reauth"} > 0` | A person must sign in to the portal again |
| `increase(getapad_webhook_deliveries{status="failed"}[1h]) > 0` | A client's webhook is failing |

Also keep the audit head from `GET /admin/audit/verify` outside the system now and then (docs/ADMIN.md).

Before db/020.sql, two audit records written at the same moment could be chained out of id order, and verification then reported the chain broken at the first of them although nothing was changed. If a gateway that ran an earlier version reports `brokenAt`, compare that record with the one after it: when the record with the higher id links to the record before the reported one and was written within milliseconds, it was this race, not tampering. Records written since db/020.sql are chained in id order.

## Backups

```
DATABASE_URL=… scripts/backup.sh /secure/backups
```

This writes `getapad-<time>.dump` (pg_dump custom format), `.audit-head` (the newest audit hash) and `.sha256`, which covers both. Files are created readable by the owner only. The database password is passed to the PostgreSQL tools in `PGPASSWORD`, not on the command line. Use pg_dump of the same major version as the server.

The dump contains credentials, portal sessions, payloads and webhook secrets **encrypted with VAULT_KEY**. The key is not in the backup. Store the key separately (a secrets manager), and keep every key a backup may need for as long as you keep that backup. A backup without its key cannot be read; a backup stored with its key is as sensitive as the live system.

## Restore

Stop the API and worker, then:

```
DATABASE_URL=… VAULT_KEY=… [VAULT_PREVIOUS_KEYS=…] scripts/restore.sh /secure/backups/getapad-<time>.dump
```

The script refuses a file whose checksum does not match, restores it in one transaction (replacing the gateway's tables), then runs `scripts/verify.js`. The check confirms every table exists, the audit chain is intact and still contains the head recorded at backup time, and a sample of every encrypted column opens with the configured keys. It exits non-zero if any of that fails, for example with the wrong VAULT_KEY. Run `npm run verify` on its own at any time.

Use pg_dump and pg_restore of the same major version as the server. The restore script refuses a dump made by a newer pg_dump than the target server.

Test a restore regularly, into a separate database.

## Key rotation

| Secret | How |
|---|---|
| API client key | Console **Rotate key** or `POST /admin/apps/:id/rotate`. Choose an overlap (up to 7 days) to keep the old key working while the client switches; otherwise it stops at once. |
| Webhook signing secret | Console **Rotate secret** or `POST /admin/apps/:id/webhook/rotate`. Both secrets sign for 24 hours. |
| Console passwords and two-step sign-in | Owners revoke the user or reset two-step sign-in. |
| `ADMIN_TOKEN` | Generate a new value, update the environment, restart the API. Prefer named console users; keep the bootstrap token for emergencies. |
| `METRICS_TOKEN` | Update the API and the monitoring system together. |
| `VAULT_KEY` | Below. |

### VAULT_KEY

Values are sealed as `k1.<key id>.…`, where the key id is the first 8 hex characters of SHA-256 of the key.

1. Take a backup.
2. Generate a key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
3. Restart the API and worker with `VAULT_KEY=<new>` and `VAULT_PREVIOUS_KEYS=<old>`. New values use the new key; old ones still open.
4. `DATABASE_URL=… VAULT_KEY=<new> VAULT_PREVIOUS_KEYS=<old> npm run rotate-vault-key` re-seals every encrypted column. It only replaces a value it has just read, so it is safe while the gateway runs, and safe to run again. It prints counts only and writes `vault.rotate` to the audit log.
5. `npm run rotate-vault-key -- --check` exits 0 once nothing is left on an old key (the console shows the same).
6. Remove the old key from `VAULT_PREVIOUS_KEYS` and restart. Keep it in the secrets manager only for as long as you keep backups taken before step 4.

Values written before key ids existed (no `k1.` prefix) are still read, and the rotation script converts them.
