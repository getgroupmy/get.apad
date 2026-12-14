# Deployment checklist

The gateway is still not production ready. The live APAD adapter (`PORTAL_ADAPTER=apad`, lookups
only) must not be enabled until APAD has authorised it and the real workflows have been verified with an
authorised test account (CLAUDE.md, docs/LIVE.md). This checklist covers everything else.

For a single machine at home or in an office, deploy/macmini/README.md is a ready-made setup: Docker,
a Cloudflare Tunnel for HTTPS, generated secrets, restarts and daily backups.

## Start-up checks

`NODE_ENV=production` (the default in compose) makes the API and worker refuse to start while any of
these is true. Outside production they are logged as warnings.

| Check | Why |
|---|---|
| `ADMIN_TOKEN` shorter than 32 characters, the example placeholder, or equal to `VAULT_KEY` | Weak or reused secret (refused in every mode) |
| `VAULT_KEY` not 32 random bytes in base64 | Encryption key (refused in every mode) |
| `METRICS_TOKEN` set but short, or equal to `ADMIN_TOKEN` | Refused in every mode |
| `DATABASE_URL` still has the example password | Refused in every mode |
| `MFA_REQUIRED=false` | Console users could sign in with a password alone |
| `PUBLIC_URL` not `https://` | No TLS in front of the API |
| `TRUST_PROXY=true` | Anyone reaching the API port could choose their own address and slip past per-address limits |
| `WEBHOOK_ALLOW_INSECURE_LOOPBACK=true` | Test-only switch that allows plain-HTTP loopback webhooks |
| `PORTAL_ADAPTER=fixture` | Test portal only |
| `DATABASE_URL` to another host without `sslmode=require`, `verify-ca` or `verify-full` | Database traffic would be unencrypted |

Warnings (logged, never fatal): `PUBLIC_URL` is https but `TRUST_PROXY` is off; `VAULT_PREVIOUS_KEYS`
still set after a rotation; `SUBMISSIONS_ENABLED=true` with the adapter disabled.

Run the same checks before deploying, without starting anything. They print findings, never values:

```
NODE_ENV=production npm run preflight
NODE_ENV=production npm run preflight -- --worker
```

## Checklist

1. **Secrets.** Generate `ADMIN_TOKEN`, `VAULT_KEY`, `METRICS_TOKEN` and the database password independently (for example `openssl rand -hex 32`, and `openssl rand -base64 32` for `VAULT_KEY`). Keep them in a secrets manager, not in the repository or the image. Store `VAULT_KEY` separately from backups.
2. **First owner.** Sign in once with `ADMIN_TOKEN`, create a named owner, set up their two-step sign-in, then keep the token offline.
3. **Database role.** Run the gateway as a role that does not own the `audit` table, so the append-only triggers cannot be switched off from the application.
4. **TLS.** `docker compose --profile tls up -d` with `DOMAIN`, `PUBLIC_URL=https://…` and `TRUST_PROXY=1` (docs/OPERATIONS.md). Keep the API port bound to 127.0.0.1.
5. **Preflight.** `NODE_ENV=production npm run preflight` reports no errors.
6. **Monitoring.** Set `METRICS_TOKEN`, scrape `/metrics` from inside the network, and add the alerts in docs/OPERATIONS.md.
7. **Logs.** Ship the JSON lines from stdout to your log store; keep them as long as your policy says (they contain addresses and usernames, never secrets or payloads).
8. **Backups.** Schedule `scripts/backup.sh`, test `scripts/restore.sh` into a separate database, and record the audit head outside the system.
9. **Portal.** Leave `PORTAL_ADAPTER=disabled` and `SUBMISSIONS_ENABLED=false`, unless APAD has authorised live lookups: then see docs/LIVE.md (`PORTAL_ADAPTER=apad`).

## Logging

The API and worker write one JSON object per line to stdout (`LOG_LEVEL`, default `info`).

- API: one `request` line per request with `reqId`, method, route pattern, path without the query string, status, duration, client address and the console username if signed in. `/health` and `/ready` are logged only when they fail.
- Unexpected errors: `unhandled error` with the request id and the error class, code and a shortened message; the client gets only `request_failed` and the request id, so a report can be matched to the log line.
- Worker: `worker started`, and one `job finished` line per job with the job, tenant and account ids, kind, final status, error code and duration.

Never logged: headers (so no `Authorization` tokens), request and response bodies, query strings, lookup inputs and results, submission payloads and receipts, portal session state, credentials or secrets. Error text is passed through a filter that removes anything shaped like a token, key or credential in a URL; the logger also drops fields named like secrets if one is ever passed by mistake.

## Housekeeping

Every API instance runs a clean-up every 10 minutes (`HOUSEKEEPING_MS`): expired console sessions and sign-in challenges, idle rate-limit buckets, workers not seen for a day, and the retention purge (docs/RETENTION.md): lookup inputs and results, submission payloads and receipts, ended bulk lookups and finished webhook deliveries past each organisation's periods. Only one instance purges at a time.
