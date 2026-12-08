#!/usr/bin/env bash
# Adds the Images service's schema and user to the local PostgreSQL container (NIT-342).
#
# Runs provision-images.sql in the medinexus-postgres container, once for each database given (default:
# medinexus_db and medinexus_test). It creates the `images` schema and the `images_svc` user if they are missing.
# An existing images_svc keeps its password unless --reset-password is given. Other schemas, users and data are
# never touched; nothing is dropped. Safe to run any number of times.
#
# Passwords come from the repository's .env and are never printed or put on a command line:
#   DB_PASSWORD          the database owner (medinexus), to run the script;
#   IMAGES_DB_PASSWORD   the password for images_svc when it is created (or with --reset-password); if missing,
#                        DB_PASSWORD is used (locally every service user has the owner's password, the project's
#                        decision).
#
# A stopped container is started for the run and stopped again afterwards. A missing container is an error: create
# it first with start-postgres.sh.
#
# Windows equivalent: provision-images.ps1.
#
#   bash infrastructure/database/provision-images.sh [--reset-password] [database ...]
set -euo pipefail

readonly CONTAINER='medinexus-postgres'
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
readonly REPO="$SCRIPT_DIR/../.."
readonly SQL_FILE="$SCRIPT_DIR/provision-images.sql"

read_dotenv() {
  local file="$REPO/.env"
  [ -f "$file" ] || return 0
  sed -n -E "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*(.*)$/\\1/p" "$file" | head -n 1 \
    | sed -E "s/[[:space:]]+$//; s/^[\"']//; s/[\"']$//" | tr -d '\r'
}

reset=0
if [ "${1:-}" = '--reset-password' ]; then reset=1; shift; fi
if [ "$#" -gt 0 ]; then databases=("$@"); else databases=(medinexus_db medinexus_test); fi

owner_password="$(read_dotenv DB_PASSWORD)"
if [ -z "$owner_password" ]; then echo 'DB_PASSWORD is missing in .env. Nothing was changed.' >&2; exit 1; fi
images_password="$(read_dotenv IMAGES_DB_PASSWORD)"
[ -n "$images_password" ] || images_password="$owner_password"

if ! state="$(docker inspect -f '{{.State.Status}}' "$CONTAINER" 2>/dev/null)"; then
  echo "Container $CONTAINER not found. Create it with infrastructure/database/start-postgres.sh." >&2
  exit 1
fi
started_here=0
stop_again() {
  if [ "$started_here" = 1 ]; then
    echo "==> Stopping $CONTAINER again"
    docker stop "$CONTAINER" >/dev/null || true
  fi
}
trap stop_again EXIT
if [ "$state" != running ]; then
  echo "==> Starting $CONTAINER for this run"
  docker start "$CONTAINER" >/dev/null
  started_here=1
  for _ in $(seq 1 30); do
    if docker exec "$CONTAINER" pg_isready -q 2>/dev/null; then break; fi
    sleep 1
  done
  docker exec "$CONTAINER" pg_isready -q || { echo "$CONTAINER did not become ready." >&2; exit 1; }
fi

# docker exec -e NAME (without =value) copies the variable from this process: the values stay off the command line.
export PGPASSWORD="$owner_password"
export IMAGES_DB_PASSWORD="$images_password"
export IMAGES_DB_PASSWORD_RESET="$reset"
for db in "${databases[@]}"; do
  if ! [[ "$db" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then echo "Invalid database name: $db" >&2; exit 1; fi
  echo "==> Provisioning images schema in $db"
  output="$(docker exec -i -e PGPASSWORD -e IMAGES_DB_PASSWORD -e IMAGES_DB_PASSWORD_RESET "$CONTAINER" \
    psql -X -q -U medinexus -d "$db" -v ON_ERROR_STOP=1 -f - < "$SQL_FILE" 2>&1)" \
    || { echo "Provisioning $db failed: $output" >&2; exit 1; }
  echo "OK: $db - $output"
done
