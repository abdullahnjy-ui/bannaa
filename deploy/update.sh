#!/usr/bin/env bash
# Update Bannaa safely:  sudo ./deploy/update.sh
#   1. full platform backup (database + files)   2. keep the current image as bannaa:previous
#   3. pull the new code (if this is a git checkout) and rebuild   4. restart and health-check
#   5. if the new version is unhealthy, put the previous image back automatically
# Roll back by hand at any time:  sudo ./deploy/update.sh --rollback
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE="docker compose -f deploy/docker-compose.cpu.yml --env-file deploy/.env"
PROFILE=""; docker ps --format '{{.Names}}' | grep -q '^bannaa-ollama' && PROFILE="--profile models"
healthy() { for i in $(seq 1 30); do $COMPOSE exec -T bannaa wget -qO- http://127.0.0.1:8080/api/health >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }
rollback() {
  docker image inspect bannaa:previous >/dev/null 2>&1 || { echo "no previous image kept"; exit 1; }
  docker tag bannaa:previous bannaa:latest
  $COMPOSE $PROFILE up -d --no-build
  healthy && echo "✓ rolled back to the previous version" || { echo "✗ previous version is not healthy either: $COMPOSE logs bannaa"; exit 1; }
}
[ "${1:-}" = "--rollback" ] && { rollback; exit 0; }

echo "1. backup"
$COMPOSE exec -T bannaa node src/backupNow.js
echo "2. keep current image"
docker image inspect bannaa:latest >/dev/null 2>&1 && docker tag bannaa:latest bannaa:previous
echo "3. new code"
if [ -d .git ]; then git pull --ff-only; else echo "  (not a git checkout: using the files already here)"; fi
$COMPOSE build bannaa
echo "4. restart"
$COMPOSE $PROFILE up -d
if healthy; then echo "✓ updated and healthy"; else echo "✗ new version unhealthy: rolling back"; rollback; exit 1; fi
