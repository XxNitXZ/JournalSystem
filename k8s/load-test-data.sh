#!/usr/bin/env bash
# Copies the test data from your local Postgres (the medinexus-postgres container, after the Lab 1 cut-over in
# docs/architecture.md §16) into the cluster's Postgres (NIT-361):
#
#   bash k8s/load-test-data.sh
#
# Only the rows of the identity, clinical and messaging schemas: no table definitions (the services' Flyway creates
# those in the cluster) and no flyway_schema_history. pg_dump's output goes straight into psql in the postgres-0 pod;
# no dump file is written, because the data holds password hashes and personnummer.
#
# Run it once, after every service has started in the cluster (so its tables exist) and before anyone registers there.
# It refuses to load into tables that already have rows. The data survives pod restarts (it is on the Postgres disk)
# until the cluster is deleted.
#
# The local database owner's password is asked for, unless LOCAL_DB_PASSWORD is set. Other settings can be overridden:
# LOCAL_PG_CONTAINER (medinexus-postgres), LOCAL_DB (medinexus_db), LOCAL_DB_USER (medinexus), NAMESPACE (medicore).
set -euo pipefail

LOCAL_PG_CONTAINER="${LOCAL_PG_CONTAINER:-medinexus-postgres}"
LOCAL_DB="${LOCAL_DB:-medinexus_db}"
LOCAL_DB_USER="${LOCAL_DB_USER:-medinexus}"
NAMESPACE="${NAMESPACE:-medicore}"
TABLES="identity.users identity.journal_access_requests clinical.registered_patients messaging.messages"

cluster_psql() {
  kubectl -n "$NAMESPACE" exec -i postgres-0 -- psql -v ON_ERROR_STOP=1 -U medinexus -d medinexus_db "$@"
}

echo "Checking the cluster's tables…"
for table in $TABLES; do
  rows=$(cluster_psql -At -c "SELECT count(*) FROM $table") || {
    echo "Can't read $table in the cluster. Have all services started there once (kubectl -n $NAMESPACE get pods)?" >&2
    exit 1
  }
  if [ "$rows" != "0" ]; then
    echo "$table in the cluster already has $rows rows; nothing was copied. Load into a fresh cluster database." >&2
    exit 1
  fi
done

if [ -z "${LOCAL_DB_PASSWORD:-}" ]; then
  read -rs -p "Password of $LOCAL_DB_USER in the local database: " LOCAL_DB_PASSWORD
  echo
fi

echo "Copying rows from $LOCAL_PG_CONTAINER/$LOCAL_DB into the cluster…"
# --disable-triggers lets rows load in any order despite foreign keys (the cluster's medinexus user is a superuser).
# The dump also moves each id sequence past the copied ids, so new rows don't collide with them.
PGPASSWORD="$LOCAL_DB_PASSWORD" docker exec -e PGPASSWORD "$LOCAL_PG_CONTAINER" \
    pg_dump -U "$LOCAL_DB_USER" -d "$LOCAL_DB" --data-only --disable-triggers --no-owner --no-privileges \
      --schema=identity --schema=clinical --schema=messaging --exclude-table='*.flyway_schema_history' \
  | cluster_psql --quiet --single-transaction >/dev/null

echo "Done. Rows in the cluster now:"
for table in $TABLES; do
  echo "  $table: $(cluster_psql -At -c "SELECT count(*) FROM $table")"
done
