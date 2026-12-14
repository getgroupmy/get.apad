# Deploying GET.APAD on a Mac mini

This runs the gateway on a Mac mini with Docker. Cloudflare Tunnel serves it over HTTPS at your own
address, without opening ports on your router and without exposing your home IP. Everything is driven by
one command, `deploy/macmini/gateway`.

What runs: PostgreSQL 16, the API with the console, and the Cloudflare tunnel. They restart by
themselves after a crash or a reboot. Backups use a separate tools container that runs only when needed.

What stays off: the APAD portal (`PORTAL_ADAPTER=disabled`) and submissions (`SUBMISSIONS_ENABLED=false`).
Sandbox organisations work, so connected apps can be built and tested against the simulated portal.
Live lookups need APAD's authorisation first (CLAUDE.md, docs/LIVE.md).

## Before you start

**The Mac mini**
- Any Apple silicon or Intel Mac mini with a recent macOS. The images run natively on both.
- System Settings → Energy: turn on **Prevent automatic sleeping when the display is off** and
  **Start up automatically after a power failure**.
- Docker runs in your user session, so after a power cut the gateway is back only once you are logged in.
  For it to come back unattended, turn on automatic login (System Settings → Users & Groups). macOS
  does not allow that with FileVault on: choose between disk encryption and unattended restarts.
  The gateway's own secrets are encrypted either way.

**Docker**
- Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) or [OrbStack](https://orbstack.dev).
- Set it to start when you log in. In Docker Desktop: Settings → General → **Start Docker Desktop when you sign in**.
- Allow it at least 4 GB of memory.

**Cloudflare** (one-off, in the dashboard)
1. Your domain must be on your Cloudflare account.
2. Zero Trust → Networks → Tunnels → **Create a tunnel** → Cloudflared. Name it, e.g. `getapad-macmini`.
3. On the install step choose **Docker**. Copy the token: the long string after `--token` in the command
   shown. Don't run that command: the gateway runs the tunnel itself.
4. Add a **public hostname**, e.g. `apad.example.com`. Set **Service** to type `HTTP`, URL `api:3000`.

**The code**
```bash
git clone https://github.com/getgroupmy/get.apad.git ~/get.apad
```

## Setup

```bash
~/get.apad/deploy/macmini/setup.sh
```

The script:
1. Asks for the public address (`https://apad.example.com`) and the tunnel token. Typing the token is hidden.
2. Writes `deploy/macmini/.env` with newly generated secrets: database password, `ADMIN_TOKEN` and
   `VAULT_KEY`. The file is readable only by you, and git ignores it.
3. Runs the production checks, then builds and starts everything.

It takes a few minutes the first time.

Run it again at any time: it keeps the existing `.env`. Deleting `.env` and starting over means new
secrets, and the existing database can no longer be read with them.

## After setup

1. On the Mac mini itself, open <http://127.0.0.1:3000/console>. Sign in with the `ADMIN_TOKEN` value
   from `deploy/macmini/.env`. Open the file to copy it; never paste the token anywhere else.
2. In **Admins**, create your named owner account. Sign in as that owner and set up two-step sign-in.
   From then on use the owner account; keep `ADMIN_TOKEN` for emergencies only.
3. From another device, open `https://apad.example.com/health`. It should show `{"status":"ok",...}`.
4. Put a copy of `VAULT_KEY` (from `.env`) in your password manager. Without it, no backup can be read.
   Keep it away from the backups themselves.
5. Install the daily backup: `deploy/macmini/install-backup.sh` (see Backups).

**Optional: extra protection for the console**

The console and the admin API can sit behind Cloudflare Access, so only people you allow even reach the
sign-in page:
- Zero Trust → Access → Applications → Self-hosted, on `apad.example.com/console` and `apad.example.com/admin`.
- Use email one-time codes or your identity provider.
- Leave `/v1` open: connected apps use it with their own keys.

## Day to day

| Command | What it does |
|---|---|
| `deploy/macmini/gateway status` | Containers, and whether the gateway answers |
| `deploy/macmini/gateway logs api` | Follow the API's logs (`db`, `tunnel` also work) |
| `deploy/macmini/gateway preflight` | Re-check the settings after editing `.env` |
| `deploy/macmini/gateway up` | Apply changes to `.env` or the code (rebuilds and restarts) |
| `deploy/macmini/gateway update` | `git pull` the latest main, then rebuild and restart |
| `deploy/macmini/gateway backup` | Back up the database now |
| `deploy/macmini/gateway verify` | Check every encrypted value opens with `VAULT_KEY` and the audit chain holds |
| `deploy/macmini/gateway restore FILE` | Replace the database with a backup (asks you to type RESTORE) |
| `deploy/macmini/gateway down` | Stop everything; the data is kept |

The API is also reachable on the Mac itself at `http://127.0.0.1:3000`, but not from the rest of your
network. Everything else goes through the tunnel.

## Backups

`deploy/macmini/install-backup.sh` adds a launchd job that runs `gateway backup` every day at 03:17.
It logs to `~/Library/Logs/getapad-backup.log`. Remove it with `install-backup.sh --remove`.

- **Where they go.** Backups go to `BACKUP_DIR`, which is `~/getapad-backups` by default. Each one is a
  database dump, its checksum, and the audit chain head. Backups older than `BACKUP_KEEP_DAYS` (30) are
  removed.
- **Copy them off the Mac.** For example, to an external disk or cloud storage. Never store them in the
  same place as `VAULT_KEY`.
- **Test a restore every few months.** Do it on a spare machine with the same `.env`:
  `gateway restore ~/getapad-backups/getapad-<time>.dump`. The restore checks the file's checksum and
  then verifies the data.

## Not done yet

These are open items in docs/DEPLOYMENT.md. They aren't blockers for sandbox use, but they are before
real APAD accounts are added:
- **Database role.** The gateway uses the database owner role, so it could switch off the audit log's
  append-only triggers. The plan is a separate role that does not own the `audit` table.
- **Two-step sign-in recovery.** There are no recovery codes. If an owner loses their phone, another
  owner (or `ADMIN_TOKEN`) resets it.
- **Monitoring.** `/metrics` stays off (`METRICS_TOKEN` empty). Enable it only with a scraper on your network.

## Troubleshooting

- **`gateway status` shows the tunnel restarting.** Run `gateway logs tunnel`. "Provided Tunnel token is
  not valid" means the token in `.env` is wrong: paste it again into `TUNNEL_TOKEN`, then `gateway up`.
- **Cloudflare shows error 502 or 1033.** The tunnel is up but can't reach the API. Check that the public
  hostname's service is exactly `HTTP` `api:3000`, and that `gateway status` says the gateway is ready.
- **"Not ready after 2 minutes".** Run `gateway logs api`. A setting the production checks refuse is
  named there; `gateway preflight` shows the same list.
- **Port 3000 is already in use.** Something else on the Mac uses it. Stop that, or change the API's
  `ports` line in `compose.yaml` and use that port for the console.
