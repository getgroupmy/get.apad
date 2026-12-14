#!/usr/bin/env bash
# First-time setup on the Mac mini (deploy/macmini/README.md): checks the tools, writes
# deploy/macmini/.env with freshly generated secrets (only readable by you, never committed), runs the
# production checks and starts the gateway. Running it again keeps the existing .env.
#
# Asks for: the public address (https://...) and the Cloudflare Tunnel token. Both can be given in the
# environment instead (PUBLIC_URL=... TUNNEL_TOKEN=... deploy/macmini/setup.sh) for an unattended run.
# Works with the bash 3.2 that ships with macOS.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
envfile="$here/.env"

for t in docker openssl curl git; do command -v "$t" >/dev/null || { echo "Missing: $t. See 'Before you start' in deploy/macmini/README.md." >&2; exit 1; }; done
docker compose version >/dev/null 2>&1 || { echo "Docker Compose is missing (it comes with Docker Desktop and OrbStack)." >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker is not running. Start Docker Desktop (or OrbStack) and try again." >&2; exit 1; }

if [ -f "$envfile" ]; then
 echo "Keeping the existing $envfile (delete it only if you mean to start over with new secrets and an empty database)."
else
 url="${PUBLIC_URL:-}"
 while ! printf '%s' "$url" | grep -Eq '^https://[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'; do
  [ -n "$url" ] && echo "Use the full address with https:// and no path, for example https://apad.example.com"
  printf 'Public address (the hostname you give the tunnel in Cloudflare): '; read -r url
 done
 token="${TUNNEL_TOKEN:-}"
 while [ "${#token}" -lt 40 ]; do
  [ -n "$token" ] && echo "That does not look like a tunnel token (a long string from the Cloudflare dashboard)."
  printf 'Cloudflare Tunnel token (typing is hidden): '; read -rs token; echo
 done
 backups="${BACKUP_DIR:-$HOME/getapad-backups}"
 mkdir -p "$backups"; chmod 700 "$backups"
 pw="$(openssl rand -hex 24)"
 umask 077
 cat > "$envfile" <<ENV
# GET.APAD on the Mac mini. Written by deploy/macmini/setup.sh on $(date -u +%Y-%m-%dT%H:%MZ).
# SECRETS: never commit, share or paste this file. Keep a copy of VAULT_KEY in your password manager,
# apart from the backups: without it no backup can be read.
NODE_ENV=production
POSTGRES_PASSWORD=$pw
DATABASE_URL=postgres://getapad:$pw@db:5432/getapad
ADMIN_TOKEN=$(openssl rand -hex 32)
VAULT_KEY=$(openssl rand -base64 32)
VAULT_PREVIOUS_KEYS=
MFA_REQUIRED=true
PUBLIC_URL=$url
# One proxy hop: Cloudflare's tunnel container. The API port is only on 127.0.0.1 of this Mac.
TRUST_PROXY=1
TUNNEL_TOKEN=$token
# The APAD portal stays off (CLAUDE.md). Only change these after APAD authorises it (docs/LIVE.md).
PORTAL_ADAPTER=disabled
SUBMISSIONS_ENABLED=false
USAGE_TIMEZONE=Asia/Kuala_Lumpur
METRICS_TOKEN=
BACKUP_DIR=$backups
BACKUP_KEEP_DAYS=30
LOG_LEVEL=info
ENV
 chmod 600 "$envfile"
 echo "Wrote $envfile with new secrets (readable only by you)."
fi

"$here/gateway" preflight
"$here/gateway" up
cat <<'NEXT'

The gateway is running. Next (deploy/macmini/README.md, "After setup"):
 1. On this Mac, open http://127.0.0.1:3000/console and sign in with the ADMIN_TOKEN value from
    deploy/macmini/.env (open the file; do not paste the token anywhere else).
 2. Create your named owner account in Admins, sign in as that owner and set up two-step sign-in.
 3. Check https://<your address>/health from another device: it should answer {"status":"ok",...}.
 4. Copy VAULT_KEY from deploy/macmini/.env into your password manager.
 5. Install the daily backup: deploy/macmini/install-backup.sh
NEXT
