#!/usr/bin/env bash
# Rebuilds, reloads and restarts MediCore services after a code change (NIT-366). macOS and Linux; k8s/redeploy.ps1 on
# Windows.
#
#   bash k8s/redeploy.sh                               all six (Identity, Clinical, Messaging, Search, Images, MediPortal)
#   bash k8s/redeploy.sh images                        only the Images service (Node.js)
#   bash k8s/redeploy.sh search                        only the Search service (Quarkus)
#   bash k8s/redeploy.sh identity mediportal           only these
#   bash k8s/redeploy.sh --skip-build clinical         reload and restart without building
#
# The manifests use the fixed tag :dev, so Kubernetes does not notice a new image by itself: each service is built,
# loaded into the kind node and restarted with `kubectl rollout restart` (new pods replace the old ones once they are
# Ready). Data in PostgreSQL is kept. Configuration changes in k8s/ are applied with k8s/deploy.sh instead.
source "$(dirname "$0")/lib.sh"
SKIP_BUILD=false
if [ "${1:-}" = "--skip-build" ]; then SKIP_BUILD=true; shift; fi
assert_tools docker kind kubectl
assert_cluster

SELECTED=("$@")
[ ${#SELECTED[@]} -eq 0 ] && SELECTED=("${SERVICES[@]}")
for name in "${SELECTED[@]}"; do
  case " ${SERVICES[*]} " in *" $name "*) ;; *) die "Unknown service: $name. Choose from: ${SERVICES[*]}" ;; esac
done
kc -n "$NAMESPACE" get deployment identity -o name >/dev/null 2>&1 || die "MediCore is not deployed yet. Run: bash k8s/deploy.sh"

[ "$SKIP_BUILD" = true ] || step "Build ${SELECTED[*]}" "" bash "$REPO/infrastructure/build-images.sh" "${SELECTED[@]}"
IMAGES=()
for name in "${SELECTED[@]}"; do IMAGES+=("medicore-$name:dev"); done
step "Load images into kind" "" kind load docker-image "${IMAGES[@]}" --name "$CLUSTER_NAME"
for name in "${SELECTED[@]}"; do
  step "Restart $name" "" kc -n "$NAMESPACE" rollout restart "deployment/$name"
done
for name in "${SELECTED[@]}"; do
  step "$name ready" "The new pods did not become Ready; the old ones keep running. See: kubectl -n medicore logs deploy/$name" \
    kc -n "$NAMESPACE" rollout status "deployment/$name" --timeout=600s
done
echo
echo "Redeployed: ${SELECTED[*]}"
