#!/usr/bin/env bash
# One-look health check of a Bannaa server:  sudo ./deploy/status.sh
set -uo pipefail
cd "$(dirname "$0")/.."
COMPOSE="docker compose -f deploy/docker-compose.cpu.yml --env-file deploy/.env"
set -a; . deploy/.env; set +a
g() { printf '  \033[32m✓\033[0m %s\n' "$*"; }; b() { printf '  \033[31m✗\033[0m %s\n' "$*"; }
echo "Containers"
$COMPOSE ps --format '  {{.Service}}: {{.State}} {{.Health}}'
echo "Platform"
$COMPOSE exec -T bannaa wget -qO- http://127.0.0.1:8080/api/health >/dev/null 2>&1 && g "healthy inside the server" || b "not answering: $COMPOSE logs --tail 50 bannaa"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$PLATFORM_DOMAIN/api/health"); [ "$code" = 200 ] && g "https://$PLATFORM_DOMAIN → 200" || b "https://$PLATFORM_DOMAIN → ${code}"
exp=$(echo | openssl s_client -servername "$PLATFORM_DOMAIN" -connect "$PLATFORM_DOMAIN:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
[ -n "$exp" ] && g "certificate valid until $exp" || b "no certificate yet"
echo "Exposure (only 80 and 443 should be public)"
for p in 8080 8090 8091 11434; do ss -ltn | awk '{print $4}' | grep -qE "(^|:)$p$" && b "port $p is listening on the host" || g "port $p not exposed"; done
echo "Resources"
free -h | awk 'NR==2{print "  RAM: "$3" used of "$2}'
df -h / | awk 'NR==2{print "  Disk: "$3" used of "$2" ("$5")"}'
MP=$(docker volume inspect -f '{{.Mountpoint}}' bannaa_bannaa-data 2>/dev/null)
if [ -n "$MP" ] && [ -d "$MP/platform-backups" ]; then
  last=$(ls -1t "$MP/platform-backups" | head -1)
  [ -n "$last" ] && g "last platform backup: $last ($(du -sh "$MP/platform-backups/$last" | cut -f1))" || b "no platform backup yet"
fi
docker ps --format '{{.Names}}' | grep -q '^bannaa-ollama' && { echo "Internal models"; $COMPOSE exec -T ollama ollama list 2>/dev/null | sed 's/^/  /'; }
