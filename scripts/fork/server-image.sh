#!/usr/bin/env bash
# Build the fork's server image from fork/main and ship it to a host. Ubuntu, macOS and Windows run the Node server;
# this script builds the Linux container image for Ubuntu hosts. The Mac .app updater stays on the desktop.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:-}"
if [[ -z "$HOST" ]]; then
  echo "Usage: scripts/fork/server-image.sh <user@host>" >&2
  exit 1
fi
SHA="$(git -C "$ROOT" rev-parse --short HEAD)"
IMAGE="openmausbot-fork:${SHA}"
echo "Building ${IMAGE} from fork/main…"
git -C "$ROOT" fetch --quiet origin fork/main 2>/dev/null || true
docker buildx build --platform linux/amd64 -t "$IMAGE" --load "$ROOT"
echo "Shipping to ${HOST}…"
docker save "$IMAGE" | ssh "$HOST" "docker load"
ssh "$HOST" "bash -s" <<EOF
set -euo pipefail
cd "\${OMB_DEPLOY_DIR:-\$HOME/openmausbot}"
if [[ -f deploy/fork/docker-compose.fork.yml ]]; then
  IMAGE=${IMAGE} docker compose -f deploy/docker-compose.yml -f deploy/fork/docker-compose.fork.yml up -d
else
  echo "Put deploy/fork/docker-compose.fork.yml on the host (image: openmausbot-fork:<sha>, pull_policy: never)." >&2
  exit 1
fi
# Keep the last 3 fork images for a rollback.
docker images 'openmausbot-fork' --format '{{.ID}} {{.CreatedAt}}' | awk 'NR>3 {print \$1}' | xargs -r docker rmi || true
EOF
echo "Server updated to ${IMAGE}."
