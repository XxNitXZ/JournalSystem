#!/usr/bin/env bash
# Copies the test data from your local Postgres (the medinexus-postgres container, after the Lab 1 cut-over in
# docs/architecture.md §16) into the cluster's Postgres (NIT-361):
#
#   bash k8s/load-test-data.sh
#
# Only the rows of the identity, clinical and messaging schemas: no table definitions (the services' Flyway creates
# those in the cluster) and no flyway_schema_history. The output of k8s/dump-test-data.sh goes straight into psql in the postgres-0 pod;
# no dump file is written, because the data holds personnummer.
#
# The copied accounts can't sign in until they have a Keycloak user: node k8s/move-accounts-to-keycloak.mjs <e-mail> …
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
PGPASSWORD="$LOCAL_DB_PASSWORD" docker exec -i -e PGPASSWORD "$LOCAL_PG_CONTAINER" \
    sh -s "$LOCAL_DB_USER" "$LOCAL_DB" < "$(dirname "${BASH_SOURCE[0]}")/dump-test-data.sh" \
  | cluster_psql --quiet >/dev/null

echo "Done. Rows in the cluster now:"
for table in $TABLES; do
  echo "  $table: $(cluster_psql -At -c "SELECT count(*) FROM $table")"
done
