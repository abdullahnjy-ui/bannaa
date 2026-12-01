#!/usr/bin/env bash
# Copy the platform backups OFF this server (a backup on the same disk does not survive losing the server).
#   sudo BACKUP_TARGET=user@backup-host:/backups/bannaa ./deploy/offsite-backup.sh
# Any rsync/ssh target works (another server, a NAS, a storage box). Run it daily from cron:
#   15 3 * * * cd /opt/bannaa && BACKUP_TARGET=user@host:/backups/bannaa ./deploy/offsite-backup.sh >> /var/log/bannaa-offsite.log 2>&1
set -euo pipefail
: "${BACKUP_TARGET:?set BACKUP_TARGET=user@host:/path}"
MP=$(docker volume inspect -f '{{.Mountpoint}}' bannaa_bannaa-data)
[ -d "$MP/platform-backups" ] || { echo "no platform backups yet in $MP/platform-backups"; exit 1; }
command -v rsync >/dev/null || { apt-get install -y rsync >/dev/null 2>&1 || { echo "install rsync"; exit 1; }; }
rsync -az --delete-after "$MP/platform-backups/" "$BACKUP_TARGET/"
echo "$(date -u +%FT%TZ) copied $(ls -1 "$MP/platform-backups" | wc -l) backup(s) to $BACKUP_TARGET"
