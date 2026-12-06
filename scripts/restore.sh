#!/usr/bin/env bash
# Restores a backup made by scripts/backup.sh into DATABASE_URL, then runs scripts/verify.js with the
# configured VAULT_KEY (and VAULT_PREVIOUS_KEYS). Stop the API and worker first.
#   DATABASE_URL=... VAULT_KEY=... scripts/restore.sh backups/getapad-<stamp>.dump
#
# This REPLACES the gateway's tables in the target database. Restore into an empty database where you can.
set -euo pipefail
: "${DATABASE_URL:?DATABASE_URL is required}"
: "${VAULT_KEY:?VAULT_KEY is required to check the restored data}"
file="${1:?usage: scripts/restore.sh <file.dump>}"
dir="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$file.sha256" ]; then
  (cd "$(dirname "$file")" && sha256sum --check --quiet "$(basename "$file").sha256")
  echo "Checksum OK"
else
  echo "No checksum file next to the backup; refusing to restore an unverified file." >&2
  exit 1
fi
# A dump made by a newer pg_dump than the server may not load (for example PostgreSQL 17+ adds
# settings 16 does not know). Refuse early with a clear message instead of a half-explained failure.
dumped="$(pg_restore --list "$file" | sed -n 's/^; *Dumped by pg_dump version: *\([0-9]*\).*/\1/p')"
server="$(psql "$DATABASE_URL" -Atc "SELECT current_setting('server_version_num')::int/10000")"
if [ -n "$dumped" ] && [ "$dumped" -gt "$server" ]; then
  echo "This dump was made by pg_dump $dumped; the target server is PostgreSQL $server. Use pg_dump $server (or a server of version $dumped or later)." >&2
  exit 1
fi
pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --dbname="$DATABASE_URL" "$file"
echo "Restored $file"
args=()
if [ -s "$file.audit-head" ]; then args=(--expect-head "$(cat "$file.audit-head")"); fi
node "$dir/scripts/verify.js" "${args[@]}"
