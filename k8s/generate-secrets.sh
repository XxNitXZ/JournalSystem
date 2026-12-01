#!/usr/bin/env bash
# Writes k8s/secrets.env with new random values for every key in k8s/secrets.env.example (NIT-361). kustomize turns
# the file into the Secret medicore-secrets. The values are never printed.
#
#   bash k8s/generate-secrets.sh
#
# Refuses to overwrite an existing file: the cluster's Postgres keeps the passwords it was first started with on its
# disk, so new values would lock the services out. To start over, delete the cluster (or the Postgres claim) and the
# file first.
set -euo pipefail

cd "$(dirname "$0")"

if [ -e secrets.env ]; then
  echo "k8s/secrets.env already exists; not overwriting it (see the comment at the top of this script)." >&2
  exit 1
fi

umask 077
{
  for key in POSTGRES_PASSWORD IDENTITY_DB_PASSWORD CLINICAL_DB_PASSWORD MESSAGING_DB_PASSWORD; do
    echo "$key=$(openssl rand -hex 24)"
  done
  echo "JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')"
} > secrets.env

echo "Wrote k8s/secrets.env with keys: $(cut -d= -f1 secrets.env | tr '\n' ' ')"
