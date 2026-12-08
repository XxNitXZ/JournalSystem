#!/usr/bin/env bash
# Deploys the whole MediCore platform (PostgreSQL, Identity, Clinical, Messaging, Search, Images, MediPortal) into the
# kind cluster and waits until it is healthy (NIT-366, NIT-868). macOS and Linux; k8s/deploy.ps1 does the same on Windows.
#
#   bash k8s/deploy.sh
#
# Idempotent: `kubectl apply -k k8s/` only changes what differs from the files. Creates k8s/secrets.env with random
# values the first time and never changes a value in it (the cluster's PostgreSQL keeps the passwords it was first
# started with); keys added later, like IMAGES_DB_PASSWORD, are filled in. After PostgreSQL is up, the Images schema
# and user are provisioned (idempotent, other data untouched). Run k8s/cluster-up.sh first. See docs/kubernetes.md.
source "$(dirname "$0")/lib.sh"
TIMEOUT="${TIMEOUT:-600}"
assert_tools docker kind kubectl curl
assert_cluster

kc get ingressclass contour -o name >/dev/null 2>&1 || die "The Ingress controller is missing. Run: bash k8s/cluster-up.sh"
LOADED="$(loaded_images)"
for name in "${SERVICES[@]}"; do
  echo "$LOADED" | grep -qx "$name" || die "Image medicore-$name:dev is not loaded into kind. Run: bash k8s/cluster-up.sh (or redeploy.sh)"
done

# Secrets: existing values are kept; only missing keys get new random values (never printed).
echo "==> k8s/secrets.env"
bash "$K8S_DIR/generate-secrets.sh"

step "Apply k8s/ (kustomize)" "Check the YAML with: kubectl kustomize k8s" kc apply -k "$K8S_DIR"
wait_platform "$TIMEOUT"

# Smoke test through the Ingress: http://localhost -> Envoy -> MediPortal, Identity, Images and Search (an upload and
# a search without a token must be refused by Images and Search themselves with 401).
echo "==> Smoke test http://localhost"
portal=$(curl -s -o /dev/null -w '%{http_code}' http://localhost/) || true
health=$(curl -s http://localhost/api/health) || true
images=$(curl -s -o /dev/null -w '%{http_code}' -X POST http://localhost/api/images) || true
search=$(curl -s -o /dev/null -w '%{http_code}' 'http://localhost/api/search/practitioners?name=an') || true
[ "$portal" = 200 ] && echo "$health" | grep -q UP && [ "$images" = 401 ] && [ "$search" = 401 ] \
  || die "http://localhost does not answer as expected (MediPortal: $portal, /api/health: $health, /api/images: $images, /api/search: $search)."
echo "    MediPortal: HTTP $portal, /api/health: $health, without a token /api/images: HTTP $images, /api/search: HTTP $search"

echo
kc -n "$NAMESPACE" get pods -o wide
echo
echo "MediCore runs at http://localhost   (logs: kubectl -n medicore logs deploy/<name>; see docs/kubernetes.md)"
