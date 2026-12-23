#!/usr/bin/env bash
# Builds the MediCore images, tagged :dev for the local Kubernetes cluster (NIT-359). CI runs it too and sets IMAGE_TAG
# to the commit SHA (NIT-975).
#
#   bash infrastructure/build-images.sh                       all images
#   bash infrastructure/build-images.sh identity mediportal   only these
#   IMAGE_TAG=1a2b3c bash infrastructure/build-images.sh      another tag
#
# Run it again after changing code: Docker reuses every unchanged layer and the Maven/npm caches, so only what changed
# is rebuilt. The images are built locally; loading them into kind is a separate step (US-03.02).
set -euo pipefail

cd "$(dirname "$0")/.."

TAG=${IMAGE_TAG:-dev}
ALL=(identity clinical messaging search images mediportal)
SELECTED=("$@")
[ ${#SELECTED[@]} -eq 0 ] && SELECTED=("${ALL[@]}")

for name in "${SELECTED[@]}"; do
  case "$name" in
    identity|clinical|messaging)
      echo "==> medicore-$name:$TAG"
      docker build -f infrastructure/spring-service/Dockerfile --build-arg SERVICE="$name" -t "medicore-$name:$TAG" .
      ;;
    search)
      echo "==> medicore-search:$TAG"
      docker build -f infrastructure/search/Dockerfile -t "medicore-search:$TAG" .
      ;;
    mediportal)
      echo "==> medicore-mediportal:$TAG"
      docker build -f infrastructure/mediportal/Dockerfile -t "medicore-mediportal:$TAG" MediPortal
      ;;
    images)
      echo "==> medicore-images:$TAG"
      docker build -f infrastructure/images/Dockerfile -t "medicore-images:$TAG" services/images
      ;;
    *)
      echo "Unknown image '$name'. Choose from: ${ALL[*]}" >&2
      exit 1
      ;;
  esac
done

echo
docker image ls --filter "reference=medicore-*:$TAG"
