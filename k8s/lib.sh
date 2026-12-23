#!/usr/bin/env bash
# Shared helpers for k8s/*.sh (NIT-366). Loaded with `source "$(dirname "$0")/lib.sh"`; not run on its own.
# Bash 3.2+ (the default bash on macOS) and Linux. k8s/lib.ps1 is the PowerShell counterpart for Windows.
set -euo pipefail

K8S_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$K8S_DIR/.." && pwd)"
CLUSTER_NAME=medicore
CONTEXT="kind-$CLUSTER_NAME"   # every kubectl call names it, so another cluster can never be changed by accident
NAMESPACE=medicore
SERVICES=(identity clinical messaging search images mediportal)

die() { echo "ERROR: $*" >&2; exit 1; }

# One named step: prints the title, runs it, and stops with a clear message (and a hint) if it fails.
#   step "Title" "hint or empty" command args...
step() {
  local title="$1" hint="$2"; shift 2
  echo "==> $title"
  if ! "$@"; then
    die "$title failed.${hint:+ $hint}"
  fi
}

kc() { kubectl --context "$CONTEXT" "$@"; }

assert_tools() {
  local tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed or not on PATH. See docs/kubernetes.md (Prerequisites)."
  done
  docker info >/dev/null 2>&1 || die "Docker is not running. Start Docker Desktop and try again."
}

cluster_exists() { kind get clusters 2>/dev/null | grep -qx "$CLUSTER_NAME"; }

assert_cluster() { cluster_exists || die "The kind cluster '$CLUSTER_NAME' does not exist. Create it with: bash k8s/cluster-up.sh"; }

# Names of the medicore-* images loaded into the kind node, one per line.
loaded_images() {
  docker exec "$CLUSTER_NAME-control-plane" crictl images 2>/dev/null | sed -nE 's#.*medicore-([a-z]+)[[:space:]]+dev[[:space:]].*#\1#p' || true
}

# Asks before anything destructive. YES=1 skips the question.
confirm_destructive() {
  local what="$1" word="$2" answer
  [ "${YES:-0}" = 1 ] && return 0
  echo
  echo "This will $what"
  read -r -p "Type '$word' to continue, anything else cancels: " answer
  [ "$answer" = "$word" ] || die "Not confirmed. Nothing was changed."
}

# Creates the Images service's schema and user (NIT-342) and Keycloak's database and user (NIT-978) in a Postgres that
# already has data. Both files are idempotent and never touch other schemas, users or data. A fresh Postgres has
# already run them from 10-init-schemas.sh. The passwords are read from the pod's environment.
provision_database() {
  step "Provision database (images schema)" "See: kubectl -n medicore logs postgres-0" \
    kc -n "$NAMESPACE" exec postgres-0 -c postgres -- sh -c \
    'psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /medicore-init/provision-images.sql'
  step "Provision database (Keycloak)" "See: kubectl -n medicore logs postgres-0" \
    kc -n "$NAMESPACE" exec postgres-0 -c postgres -- sh -c \
    'psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /medicore-init/provision-keycloak.sql'
}

# Waits until Postgres is rolled out, provisions it, then waits for every Deployment (pods Running and Ready).
wait_platform() {
  local timeout="${1:-600}" name
  step "PostgreSQL ready" "See: kubectl -n medicore describe pod postgres-0 ; kubectl -n medicore logs postgres-0" \
    kc -n "$NAMESPACE" rollout status statefulset/postgres --timeout="${timeout}s"
  provision_database
  # SERVICES are the images we build ourselves; Keycloak's is downloaded.
  for name in keycloak "${SERVICES[@]}"; do
    step "$name ready" "See: kubectl -n medicore describe pods -l app=$name ; kubectl -n medicore logs deploy/$name" \
      kc -n "$NAMESPACE" rollout status "deployment/$name" --timeout="${timeout}s"
  done
}
