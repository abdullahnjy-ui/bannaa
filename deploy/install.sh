#!/usr/bin/env bash
# Bannaa: install on ONE fresh Linux server (Ubuntu/Debian recommended), from the repository root:
#
#   sudo PLATFORM_DOMAIN=bannaa.example.com APPS_DOMAIN=bannaa-apps.example.com \
#        ACME_EMAIL=you@example.com ADMIN_EMAIL=you@example.com \
#        ./deploy/install.sh [--models] [--yes] [--skip-dns]
#
#   --models    also run Ollama for internal models (needs 8 GB RAM or more)
#   --yes       do not ask before installing Docker
#   --skip-dns  start even if DNS does not point here yet (HTTPS will fail until it does)
#
# It never buys or rents anything. It installs Docker (free) if missing, writes deploy/.env with
# generated secrets (kept if it already exists), checks DNS, starts the platform behind HTTPS and
# checks it. Nothing is downloaded for models: do that from the Control Center (license + hardware checked).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
COMPOSE="docker compose -f deploy/docker-compose.cpu.yml --env-file deploy/.env"
MODELS=0; YES=0; SKIP_DNS=0
for a in "$@"; do case "$a" in --models) MODELS=1;; --yes) YES=1;; --skip-dns) SKIP_DNS=1;; *) echo "unknown option $a"; exit 2;; esac; done
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗ %s\033[0m\n' "$*"; exit 1; }
ask() { local v="${!1:-}"; if [ -z "$v" ]; then read -r -p "  $2: " v; fi; [ -n "$v" ] || die "$1 is required"; printf -v "$1" '%s' "$v"; }

[ "$(id -u)" = 0 ] || die "run as root (sudo)"
[ -f Dockerfile ] && [ -d server ] && [ -d web ] || die "run from the Bannaa repository root"

say "1/7 Server"
. /etc/os-release 2>/dev/null || true
RAM_GB=$(awk '/MemTotal/ {printf "%.1f", $2/1048576}' /proc/meminfo)
DISK_GB=$(df -BG --output=avail "$ROOT" | tail -1 | tr -dc 0-9)
CPUS=$(nproc)
ok "${PRETTY_NAME:-Linux} · $(uname -m) · $CPUS CPU · ${RAM_GB} GB RAM · ${DISK_GB} GB free disk"
awk "BEGIN{exit !($RAM_GB < 1.8)}" && die "at least 2 GB RAM is needed"
[ "$DISK_GB" -ge 10 ] || die "at least 10 GB free disk is needed"
if [ "$MODELS" = 1 ] && awk "BEGIN{exit !($RAM_GB < 7.5)}"; then warn "--models with ${RAM_GB} GB RAM: only the 1.5B models will fit; 8 GB+ recommended"; fi

say "2/7 Docker"
if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  if [ "$YES" != 1 ]; then read -r -p "  Docker is not installed. Install it now from get.docker.com (free)? [y/N] " r; [ "$r" = y ] || die "Docker is required"; fi
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null 2>&1 || true
ok "$(docker --version) · $(docker compose version --short)"

say "3/7 Settings (deploy/.env)"
if [ -f deploy/.env ]; then
  ok "deploy/.env exists: kept as is (secrets are not regenerated)"
  set -a; . deploy/.env; set +a
else
  ask PLATFORM_DOMAIN "Platform domain (e.g. bannaa.example.com)"
  ask APPS_DOMAIN "Apps domain, separate from the platform (e.g. bannaa-apps.example.com)"
  ask ACME_EMAIL "Email for Let's Encrypt certificates"
  ask ADMIN_EMAIL "Administrator email"
  [ "$PLATFORM_DOMAIN" != "$APPS_DOMAIN" ] || die "the apps domain must differ from the platform domain"
  case "$PLATFORM_DOMAIN" in *."$APPS_DOMAIN") die "the platform must not be under the apps domain";; esac
  ADMIN_PASSWORD=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)
  ADMIN_TOKEN=$(openssl rand -hex 24)
  PUBLIC_IP=$(curl -fsS --max-time 8 https://api.ipify.org || curl -fsS --max-time 8 https://ifconfig.me || true)
  umask 077
  cat > deploy/.env <<ENV
# Written by deploy/install.sh on $(date -u +%FT%TZ). Keep this file secret (chmod 600).
PLATFORM_DOMAIN=$PLATFORM_DOMAIN
APPS_DOMAIN=$APPS_DOMAIN
PUBLIC_URL=https://$PLATFORM_DOMAIN
APPS_IPV4=$PUBLIC_IP
APPS_CNAME_TARGET=
ACME_EMAIL=$ACME_EMAIL
ADMIN_EMAIL=$ADMIN_EMAIL
ADMIN_PASSWORD=$ADMIN_PASSWORD
ADMIN_TOKEN=$ADMIN_TOKEN
ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY:-}
BACKUP_EVERY_HOURS=24
BACKUP_KEEP=7
AI_CORE=1
PREFER_INTERNAL=1
ENV
  chmod 600 deploy/.env
  NEW_PASSWORD=1
  ok "deploy/.env written (mode 600)"
fi
if [ ! -f server/config/models.json ]; then
  if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    printf '{\n  "models": [\n    { "id": "claude", "label": "Claude (external)", "type": "external", "kind": "anthropic", "model": "claude-sonnet-5-5", "apiKeyEnv": "ANTHROPIC_API_KEY", "maxTokens": 32000, "license": "Commercial API" }\n  ]\n}\n' > server/config/models.json
    ok "models.json: external Claude as fallback (key stays in deploy/.env)"
  else
    printf '{ "models": [] }\n' > server/config/models.json
    warn "models.json: no external model. The platform builds only after an internal model is installed (Control Center → Bannaa AI Intelligence)."
  fi
fi

say "4/7 DNS"
PUBLIC_IP=${APPS_IPV4:-$(curl -fsS --max-time 8 https://api.ipify.org || true)}
ok "this server's public IP: ${PUBLIC_IP:-unknown}"
dns_ok=1
for h in "$PLATFORM_DOMAIN" "dnscheck-$RANDOM.$APPS_DOMAIN"; do
  got=$(getent ahostsv4 "$h" | awk 'NR==1{print $1}')
  if [ "$got" = "$PUBLIC_IP" ]; then ok "$h → $got"; else warn "$h → ${got:-not found} (expected $PUBLIC_IP)"; dns_ok=0; fi
done
if [ "$dns_ok" != 1 ]; then
  echo "  Add these records at your domain registrar, then run this script again:"
  echo "    A   $PLATFORM_DOMAIN        $PUBLIC_IP"
  echo "    A   *.$APPS_DOMAIN          $PUBLIC_IP"
  [ "$SKIP_DNS" = 1 ] || die "DNS does not point here yet (or use --skip-dns)"
fi

say "5/7 Firewall"
if command -v ufw >/dev/null && ufw status | grep -q active; then ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443 >/dev/null; ok "ufw: 22, 80, 443 open"; else ok "no active ufw; make sure your provider's firewall allows 80 and 443 (and only those plus SSH)"; fi

say "6/7 Start"
PROFILE=""; [ "$MODELS" = 1 ] && PROFILE="--profile models"
$COMPOSE $PROFILE up -d --build
$COMPOSE exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && ok "Caddyfile valid" || die "Caddyfile invalid: $COMPOSE exec caddy caddy validate --config /etc/caddy/Caddyfile"
for i in $(seq 1 30); do $COMPOSE exec -T bannaa wget -qO- http://127.0.0.1:8080/api/health >/dev/null 2>&1 && break; sleep 2; done
$COMPOSE exec -T bannaa wget -qO- http://127.0.0.1:8080/api/health >/dev/null 2>&1 && ok "platform healthy inside the server" || die "platform did not start: $COMPOSE logs bannaa"

say "7/7 HTTPS from outside"
https_ok=0
for i in $(seq 1 20); do if curl -fsS --max-time 10 "https://$PLATFORM_DOMAIN/api/health" >/dev/null 2>&1; then https_ok=1; break; fi; sleep 6; done
[ "$https_ok" = 1 ] && ok "https://$PLATFORM_DOMAIN answers with a valid certificate" || warn "https://$PLATFORM_DOMAIN not reachable yet (DNS or certificate still pending). Check: ./deploy/status.sh"

say "Done"
echo "  Platform:        https://$PLATFORM_DOMAIN"
echo "  Control Center:  https://$PLATFORM_DOMAIN/control"
echo "  Admin:           $ADMIN_EMAIL"
[ "${NEW_PASSWORD:-0}" = 1 ] && echo "  Password:        $ADMIN_PASSWORD   (shown once; also in deploy/.env — change it after signing in)"
echo "  Published apps:  https://<name>.$APPS_DOMAIN"
[ "$MODELS" = 1 ] && echo "  Internal models: Control Center → Bannaa AI Intelligence → download a model that fits"
echo
echo "  Hosting is NOT confirmed until the internet test passes. From another computer:"
echo "    cd server && PLATFORM=https://$PLATFORM_DOMAIN APP=https://<published-app>.$APPS_DOMAIN node test-live/cloud.js"
echo "  Status: ./deploy/status.sh   Update: ./deploy/update.sh   Off-site backups: ./deploy/offsite-backup.sh"
