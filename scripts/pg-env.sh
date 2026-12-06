# Sourced by backup.sh and restore.sh. Splits DATABASE_URL so the password travels in PGPASSWORD (which
# only this user's processes can read) rather than on a command line, where `ps` would show it.
# Sets PGURL (the URL without its password) and exports PGPASSWORD.
: "${DATABASE_URL:?DATABASE_URL is required}"
{ IFS= read -r PGURL; IFS= read -r PGPASSWORD || true; } < <(node -e 'const u=new URL(process.env.DATABASE_URL);const p=decodeURIComponent(u.password);u.password="";process.stdout.write(u.href+"\n"+p)')
export PGPASSWORD
