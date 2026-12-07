#!/usr/bin/env bash
# Deploys the whole MediCore platform (PostgreSQL, Identity, Clinical, Messaging, Search, MediPortal) into the kind cluster and
# waits until it is healthy (NIT-366). macOS and Linux; k8s/deploy.ps1 does the same on Windows.
#
#   bash k8s/deploy.sh
#
# Idempotent: `kubectl apply -k k8s/` only changes what differs from the files. Creates k8s/secrets.env with random
# values the first time and never overwrites it: the cluster's PostgreSQL keeps the passwords it was first started
# with. Run k8s/cluster-up.sh first. See docs/kubernetes.md.
source "$(dirname "$0")/lib.sh"
TIMEOUT="${TIMEOUT:-600}"
assert_tools docker kind kubectl curl
assert_cluster

kc get ingressclass contour -o name >/dev/null 2>&1 || die "The Ingress controller is missing. Run: bash k8s/cluster-up.sh"
LOADED="$(loaded_images)"
for name in "${SERVICES[@]}"; do
  echo "$LOADED" | grep -qx "$name" || die "Image medicore-$name:dev is not loaded into kind. Run: bash k8s/cluster-up.sh (or redeploy.sh)"
done

# Secrets: created once, never overwritten (generate-secrets.sh refuses to overwrite as well).
if [ -e "$K8S_DIR/secrets.env" ]; then
  echo "==> k8s/secrets.env exists; keeping it"
else
  echo "==> Creating k8s/secrets.env (random values, never printed)"
  bash "$K8S_DIR/generate-secrets.sh"
fi

step "Apply k8s/ (kustomize)" "Check the YAML with: kubectl kustomize k8s" kc apply -k "$K8S_DIR"
wait_platform "$TIMEOUT"

# Smoke test through the Ingress: http://localhost -> Envoy -> MediPortal and Identity.
echo "==> Smoke test http://localhost"
portal=$(curl -s -o /dev/null -w '%{http_code}' http://localhost/) || true
health=$(curl -s http://localhost/api/health) || true
[ "$portal" = 200 ] && echo "$health" | grep -q UP || die "http://localhost does not answer as expected (MediPortal: $portal, /api/health: $health)."
echo "    MediPortal: HTTP $portal, /api/health: $health"

echo
kc -n "$NAMESPACE" get pods -o wide
echo
echo "MediCore runs at http://localhost   (logs: kubectl -n medicore logs deploy/<name>; see docs/kubernetes.md)"
