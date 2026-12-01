#!/usr/bin/env bash
# Optional Docker shipping path for hosts that already run containers.
# The canonical install is the native Node server on Ubuntu, macOS and Windows
# (scripts/fork/server-install.mjs). This script only builds a Linux container
# image and loads it on a remote Docker host. The Mac .app updater stays desktop-only.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="${1:-}"
if [[ -z "$HOST" ]]; then
  echo "Usage: scripts/fork/server-image.sh <user@host>" >&2
  echo "Prefer native install: node scripts/fork/server-install.mjs install" >&2
  exit 1
fi
SHA="$(git -C "$ROOT" rev-parse --short HEAD)"
BRANCH="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)"
DIRTY=""
if [[ -n "$(git -C "$ROOT" status --porcelain)" ]]; then DIRTY="-dirty"; fi
IMAGE="openmausbot-fork:${SHA}${DIRTY}"
echo "Building ${IMAGE} from ${BRANCH} @ ${SHA}${DIRTY}."
docker buildx build --platform linux/amd64 -t "$IMAGE" --load "$ROOT"
echo "Shipping to ${HOST}…"
docker save "$IMAGE" | ssh "$HOST" "docker load"
ssh "$HOST" "bash -s" <<EOF
set -euo pipefail
if [[ -n "\${OMB_DEPLOY_DIR:-}" ]]; then DIR="\$OMB_DEPLOY_DIR"
elif [[ -d /opt/openmausbot ]]; then DIR=/opt/openmausbot
else DIR="\$HOME/openmausbot"
fi
cd "\$DIR"
if [[ -f deploy/docker-compose.yml ]]; then BASE=( -f deploy/docker-compose.yml )
elif [[ -f docker-compose.yml ]]; then BASE=( -f docker-compose.yml )
elif [[ -f compose.yaml ]]; then BASE=( -f compose.yaml )
else echo "No Compose file in \$DIR." >&2; exit 1
fi
if [[ -f deploy/fork/docker-compose.fork.yml ]]; then FORK=( -f deploy/fork/docker-compose.fork.yml )
elif [[ -f docker-compose.fork.yml ]]; then FORK=( -f docker-compose.fork.yml )
else echo "Put docker-compose.fork.yml beside the Compose file in \$DIR (image: openmausbot-fork:<sha>, pull_policy: never)." >&2; exit 1
fi
IMAGE=${IMAGE} docker compose "\${BASE[@]}" "\${FORK[@]}" up -d
# Keep the last 3 fork images for a rollback.
docker images 'openmausbot-fork' --format '{{.ID}} {{.CreatedAt}}' | awk 'NR>3 {print \$1}' | xargs -r docker rmi || true
EOF
echo "Server updated to ${IMAGE}."
