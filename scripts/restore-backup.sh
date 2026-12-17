#!/usr/bin/env bash
# Restore an encrypted Bombparty backup into a Postgres database.
#
#   BACKUP_PASSPHRASE=... scripts/restore-backup.sh bombparty-2026-12-18.pgc.gpg postgres://user:pw@host/dbname
#
# The target database should be EMPTY (a new one). To restore over a live database
# pass --replace as a third argument: existing tables are dropped first.
set -euo pipefail
FILE="${1:?usage: restore-backup.sh <file.pgc.gpg> <target database url> [--replace]}"
TARGET="${2:?missing target database url}"
MODE="${3:-}"
: "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE in the environment}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
umask 077
printf '%s' "$BACKUP_PASSPHRASE" | gpg --batch --quiet --pinentry-mode loopback --passphrase-fd 0 --decrypt "$FILE" > "$TMP/dump.pgc"
if [ "$MODE" = "--replace" ]; then
  pg_restore --dbname="$TARGET" --no-owner --no-privileges --clean --if-exists --single-transaction "$TMP/dump.pgc"
else
  EXISTING=$(psql "$TARGET" -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")
  if [ "$EXISTING" != "0" ]; then echo "Target database is not empty ($EXISTING tables). Use a new database, or pass --replace." >&2; exit 1; fi
  pg_restore --dbname="$TARGET" --no-owner --no-privileges --single-transaction "$TMP/dump.pgc"
fi
echo "Restored. Row counts:"
psql "$TARGET" -Atc "SELECT 'accounts', count(*) FROM accounts UNION ALL SELECT 'word_events', count(*) FROM word_events"
