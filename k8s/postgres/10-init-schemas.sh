#!/bin/sh
# Runs once, when the cluster's Postgres starts with an empty data directory: the postgres image runs every file in
# /docker-entrypoint-initdb.d after creating the database. It creates the three service schemas and users with
# init-schemas.sql (NIT-324), using the passwords from the Secret medicore-secrets (env vars set in postgres.yaml).
# The passwords are handed to psql as variables (init-schemas.sql explains why); they are never echoed or logged.
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -v identity_password="$IDENTITY_DB_PASSWORD" \
    -v clinical_password="$CLINICAL_DB_PASSWORD" \
    -v messaging_password="$MESSAGING_DB_PASSWORD" \
    -f /medicore-init/init-schemas.sql
