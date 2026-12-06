#!/usr/bin/env bash
# Backs up the gateway database: a custom-format pg_dump, its SHA-256, and the audit chain head.
#   DATABASE_URL=... scripts/backup.sh [output-directory]
#
# The dump holds credentials, sessions and payloads ENCRYPTED with VAULT_KEY. The key is deliberately
# NOT in the backup: store it separately (a secrets manager), together with every key the backup may
# still need (see VAULT_PREVIOUS_KEYS in docs/OPERATIONS.md). A backup without its key cannot be read;
# a backup stored with its key is as sensitive as the live system.
set -euo pipefail
. "$(dirname "$0")/pg-env.sh"
out="${1:-backups}"
umask 077
mkdir -p "$out"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$out/getapad-$stamp.dump"
pg_dump --format=custom --no-owner --no-privileges --file="$file" "$PGURL"
# The audit head lets the restore check prove no recent audit rows were lost.
head="$(psql "$PGURL" -Atc "SELECT CASE WHEN to_regclass('audit') IS NULL THEN '' ELSE coalesce((xpath('/row/h/text()',query_to_xml('SELECT hash AS h FROM audit WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1',false,false,'')))[1]::text,'') END")"
printf '%s\n' "$head" > "$file.audit-head"
# One checksum file covers the dump and the audit head, so neither can be swapped on its own.
(cd "$out" && sha256sum "$(basename "$file")" "$(basename "$file").audit-head" > "$(basename "$file").sha256")
echo "Backup written: $file"
echo "Audit head: ${head:-none}"
