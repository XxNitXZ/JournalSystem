#!/usr/bin/env bash
# Creates the local kind cluster `medicore` with the Ingress controller (Contour) and loads the five MediCore images
# (NIT-365, NIT-366). macOS and Linux; k8s/cluster-up.ps1 does the same on Windows.
#
#   bash k8s/cluster-up.sh                cluster + Contour + build and load all images
#   bash k8s/cluster-up.sh --skip-build   load the images that are already built
#
# Idempotent: an existing cluster is reused, Contour is updated in place, the images are rebuilt (Docker reuses
# unchanged layers) and loaded again. Does not deploy the application: run k8s/deploy.sh next. See docs/kubernetes.md.
source "$(dirname "$0")/lib.sh"
SKIP_BUILD=false
[ "${1:-}" = "--skip-build" ] && SKIP_BUILD=true
assert_tools docker kind kubectl

# 1. The cluster: one node (a Docker container); ports 80/443 of this computer go to it (k8s/kind-config.yaml).
if cluster_exists; then
  echo "==> Cluster '$CLUSTER_NAME' exists; reusing it"
else
  step "Create cluster '$CLUSTER_NAME'" "Is port 80 or 443 already used by another program? See docs/kubernetes.md (Troubleshooting)." \
    kind create cluster --config "$K8S_DIR/kind-config.yaml"
fi
step "Node ready" "" kc wait --for=condition=Ready node --all --timeout=180s

# 2. Ingress controller: Contour + Envoy (k8s/ingress-controller).
step "Install Contour" "The manifest is downloaded from GitHub: is the internet reachable?" kc apply -k "$K8S_DIR/ingress-controller"
step "Contour certificates" "" kc -n projectcontour wait --for=condition=complete job --all --timeout=180s
step "Contour ready" "" kc -n projectcontour rollout status deployment/contour --timeout=300s
step "Envoy ready" "" kc -n projectcontour rollout status daemonset/envoy --timeout=300s

# 3. Images: built locally and copied into the node; no registry (imagePullPolicy: Never in the manifests).
[ "$SKIP_BUILD" = true ] || step "Build images" "" bash "$REPO/infrastructure/build-images.sh"
IMAGES=()
for name in "${SERVICES[@]}"; do IMAGES+=("medicore-$name:dev"); done
step "Load images into kind" "Build them first: bash infrastructure/build-images.sh" kind load docker-image "${IMAGES[@]}" --name "$CLUSTER_NAME"

echo
echo "Cluster '$CLUSTER_NAME' is ready (kubectl context $CONTEXT). Images in the node: $(loaded_images | tr '\n' ' ')"
echo "Next: bash k8s/deploy.sh"
