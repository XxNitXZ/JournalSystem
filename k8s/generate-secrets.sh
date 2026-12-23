#!/usr/bin/env bash
# Writes k8s/secrets.env with random values for the keys of k8s/secrets.env.example (NIT-361). kustomize turns the
# file into the Secret medicore-secrets. The values are never printed.
#
#   bash k8s/generate-secrets.sh
#
# Never changes a value that is already in the file: the cluster's Postgres keeps the passwords it was first started
# with on its disk, so new values would lock the services out. If the file exists, only keys it lacks are added
# (e.g. IMAGES_DB_PASSWORD, NIT-342); deploy.sh then creates the matching database user. Safe to run again.
# To start over completely, delete the cluster (or the Postgres claim) and the file first.
set -euo pipefail

cd "$(dirname "$0")"

HEX_KEYS='POSTGRES_PASSWORD IDENTITY_DB_PASSWORD CLINICAL_DB_PASSWORD MESSAGING_DB_PASSWORD IMAGES_DB_PASSWORD KEYCLOAK_DB_PASSWORD KEYCLOAK_ADMIN_PASSWORD KEYCLOAK_IDENTITY_SECRET'

umask 077
created=no
if [ ! -e secrets.env ]; then
  : > secrets.env
  created=yes
fi
# A last line without a newline would be joined with the first added key.
if [ -s secrets.env ] && [ "$(tail -c 1 secrets.env | od -An -c | tr -d ' ')" != '\n' ]; then echo >> secrets.env; fi

has_key() { grep -q "^$1=" secrets.env; }

added=''
for key in $HEX_KEYS; do
  if ! has_key "$key"; then
    echo "$key=$(openssl rand -hex 24)" >> secrets.env
    added="$added $key"
  fi
done
if ! has_key JWT_SECRET; then
  echo "JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')" >> secrets.env
  added="$added JWT_SECRET"
fi

if [ "$created" = yes ]; then
  echo "Wrote k8s/secrets.env with keys:$added"
elif [ -n "$added" ]; then
  echo "k8s/secrets.env: added missing keys:$added (existing values unchanged)"
else
  echo 'k8s/secrets.env: all keys present; nothing changed.'
fi
