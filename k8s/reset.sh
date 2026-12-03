#!/usr/bin/env bash
# Destructive reset of the local Kubernetes platform, after an explicit confirmation (NIT-366). macOS and Linux;
# k8s/reset.ps1 on Windows.
#
#   bash k8s/reset.sh --data      delete namespace `medicore`: all MediCore pods and ALL DATA in the cluster's
#                                 PostgreSQL (its PersistentVolumeClaim). Cluster, Contour and images stay.
#   bash k8s/reset.sh --cluster   delete the whole kind cluster and everything in it.
#   add --yes to skip the question (for automation).
#
# Never touches k8s/secrets.env (a new, empty database is created with the same passwords), other Docker containers or
# volumes, or the local PostgreSQL (medinexus-postgres).
source "$(dirname "$0")/lib.sh"
MODE=""
YES=0
for arg in "$@"; do
  case "$arg" in
    --data) [ -z "$MODE" ] || die "Choose exactly one of --data and --cluster."; MODE=data ;;
    --cluster) [ -z "$MODE" ] || die "Choose exactly one of --data and --cluster."; MODE=cluster ;;
    --yes) YES=1 ;;
    *) die "Unknown option: $arg. Use --data or --cluster (and optionally --yes)." ;;
  esac
done
[ -n "$MODE" ] || die "Choose --data (the application and its data) or --cluster (everything)."
assert_tools docker kind kubectl

if [ "$MODE" = data ]; then
  assert_cluster
  if ! kc get namespace "$NAMESPACE" >/dev/null 2>&1; then echo "Namespace '$NAMESPACE' does not exist; nothing to reset."; exit 0; fi
  confirm_destructive "delete namespace '$NAMESPACE' in cluster '$CLUSTER_NAME': all MediCore pods and ALL DATA in the cluster's PostgreSQL." "$CLUSTER_NAME"
  step "Delete namespace $NAMESPACE" "" kc delete namespace "$NAMESPACE" --wait=true --timeout=300s
  echo "Done. Deploy again with: bash k8s/deploy.sh (empty database)."
else
  cluster_exists || { echo "Cluster '$CLUSTER_NAME' does not exist; nothing to reset."; exit 0; }
  confirm_destructive "delete the whole kind cluster '$CLUSTER_NAME' (container $CLUSTER_NAME-control-plane) and everything in it." "$CLUSTER_NAME"
  step "Delete cluster $CLUSTER_NAME" "" kind delete cluster --name "$CLUSTER_NAME"
  echo "Done. Start again with: bash k8s/cluster-up.sh && bash k8s/deploy.sh"
fi
