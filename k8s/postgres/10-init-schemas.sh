#!/bin/sh
# Runs once, when the cluster's Postgres starts with an empty data directory: the postgres image runs every file in
# /docker-entrypoint-initdb.d after creating the database. It creates the three service schemas and users with
# init-schemas.sql (NIT-324), then the Images service's schema and user with provision-images.sql (NIT-342), using
# the passwords from the Secret medicore-secrets (env vars set in postgres.yaml). The passwords are handed to psql
# as variables or read from the environment (the SQL files explain why); they are never echoed or logged.
# A Postgres that already has data skips this file: k8s/deploy.ps1 / deploy.sh run the provision-*.sql files.
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
    -v identity_password="$IDENTITY_DB_PASSWORD" \
    -v clinical_password="$CLINICAL_DB_PASSWORD" \
    -v messaging_password="$MESSAGING_DB_PASSWORD" \
    -f /medicore-init/init-schemas.sql

# Reads IMAGES_DB_PASSWORD from the environment.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -f /medicore-init/provision-images.sql

# Keycloak's own database and user (NIT-978). Reads KEYCLOAK_DB_PASSWORD from the environment.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -f /medicore-init/provision-keycloak.sql
