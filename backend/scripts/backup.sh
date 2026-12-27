#!/usr/bin/env bash
# Backs up the production database (docker-compose.prod.yml).
#
#   bash scripts/backup.sh
#
# Writes a compressed pg_dump (custom format) into BACKUP_DIR, then deletes dumps older than
# RETENTION_DAYS.
#
#   BACKUP_DIR       default: $HOME/tiltguard-backups
#   RETENTION_DAYS   default: 14
#
# COMPOSE_FILE and COMPOSE_PROJECT_NAME are honoured, as by docker compose itself.
#
# A dump holds every account's email and password hash: it is created readable by you only. Copy
# dumps off the server too, or losing the disk loses the database and its backups together.
#
# CRON: run `crontab -e` as the user that runs docker, and add (nightly at 03:15):
#
#   15 3 * * * bash /opt/tiltguard/backend/scripts/backup.sh >> $HOME/tiltguard-backup.log 2>&1
#
# RESTORE: run from backend/. This REPLACES the whole database with the dump.
#
#   F=~/tiltguard-backups/tiltguard-YYYYMMDD-HHMMSSZ.dump
#   docker compose -f docker-compose.prod.yml stop api
#   docker compose -f docker-compose.prod.yml exec -T db sh -c 'dropdb --force -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
#   docker compose -f docker-compose.prod.yml exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --single-transaction --exit-on-error' < "$F"
#   docker compose -f docker-compose.prod.yml up -d    # migrate brings an older dump up to date first

set -euo pipefail
umask 077

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/tiltguard-backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

mkdir -p "$BACKUP_DIR"
file="$BACKUP_DIR/tiltguard-$(date -u +%Y%m%d-%H%M%SZ).dump"
trap 'rm -f "$file.partial"' EXIT

docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > "$file.partial"
# A dump pg_restore cannot read is not a backup.
docker compose exec -T db pg_restore --list < "$file.partial" > /dev/null
mv "$file.partial" "$file"

# Only after a good new dump, so a failing job never eats the old ones.
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'tiltguard-*.dump' -mtime "+$RETENTION_DAYS" -delete

echo "$(date -u +%FT%TZ) wrote $file ($(du -h "$file" | cut -f1))"
