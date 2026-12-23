#!/bin/sh
# Prints the test data of the local database as SQL. load-test-data.sh and .ps1 run this inside the local Postgres
# container and send the output straight into the cluster's Postgres: sh -s <user> <database>.
#
# The accounts are copied column by column, not with pg_dump: a local database whose Identity service hasn't been started
# since NIT-1021 still has the column password_hash, which the cluster no longer has. COMMIT is printed last, so nothing
# is stored if a step fails halfway.
set -eu
user="$1"
database="$2"
columns="id, email, role, fhir_patient_id, fhir_practitioner_id, given_name, family_name, personnummer, phone_number"

echo "BEGIN;"
echo "COPY identity.users ($columns) FROM stdin;"
psql -X -q -v ON_ERROR_STOP=1 -U "$user" -d "$database" -c "COPY identity.users ($columns) TO STDOUT"
echo '\.'
# --disable-triggers lets rows load in any order despite foreign keys (the cluster's medinexus user is a superuser).
# The dump also moves each id sequence past the copied ids, so new rows don't collide with them.
pg_dump -U "$user" -d "$database" --data-only --disable-triggers --no-owner --no-privileges \
  --schema=identity --schema=clinical --schema=messaging --exclude-table='*.flyway_schema_history' \
  --exclude-table=identity.users
echo "SELECT setval(pg_get_serial_sequence('identity.users', 'id'), max(id)) FROM identity.users HAVING max(id) IS NOT NULL;"
echo "COMMIT;"
