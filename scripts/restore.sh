#!/bin/bash
# =============================================================================
# RESTORE SCRIPT — Postgres + MinIO
# =============================================================================
#
# Restores a backup created by backup.sh.
#
# ⚠️  THIS WILL OVERWRITE ALL CURRENT DATA. Use with extreme care.
#
# Usage:
#   ./scripts/restore.sh <backup-timestamp>
#   ./scripts/restore.sh 20260324_020000
#
# To list available backups:
#   ls /opt/backups/cogext/
#
# What this does:
#   1. Stops the app container (keeps DB and MinIO running)
#   2. Loads the SQL dump into a new database, then swaps it in for the old one
#   3. Restores MinIO files from the tar archive
#   4. Restarts the app
#
# The DB and MinIO stay running during restore — we connect to them directly.
# Only the app is stopped to prevent writes during the restore window.
# =============================================================================

set -euo pipefail

# =============================================================================
# CONFIGURATION — must match backup.sh
# =============================================================================

COMPOSE_PROJECT="cogext"
COMPOSE_FILE="/opt/cogext/docker-compose.prod.yml"
BACKUP_ROOT="/opt/backups/cogext"
ENV_FILE="/opt/cogext/.env"

# =============================================================================
# VALIDATION
# =============================================================================

# Require a backup timestamp argument.
if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <backup-timestamp>"
  echo ""
  echo "Available backups:"
  find "$BACKUP_ROOT" -maxdepth 1 -type d -not -path "$BACKUP_ROOT" \
    | sort | while read -r dir; do
      SIZE=$(du -sh "$dir" 2>/dev/null | cut -f1 || echo "?")
      echo "  $SIZE  $(basename "$dir")"
    done
  exit 1
fi

TIMESTAMP="$1"
BACKUP_DIR="$BACKUP_ROOT/$TIMESTAMP"

if [[ ! -d "$BACKUP_DIR" ]]; then
  echo "❌ Backup not found: $BACKUP_DIR"
  exit 1
fi

# Load env for credentials
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
else
  echo "❌ Env file not found: $ENV_FILE"
  exit 1
fi

# Check both files before changing anything, so a missing or cut-off backup can't
# leave us half restored. pg_dump's last lines say "database dump complete"; if
# they're missing, the dump was interrupted. (Reading to the end also makes
# gunzip verify the file.)
POSTGRES_DUMP="$BACKUP_DIR/postgres_${TIMESTAMP}.sql.gz"
MINIO_BACKUP="$BACKUP_DIR/minio_${TIMESTAMP}.tar.gz"

if [[ ! -f "$POSTGRES_DUMP" ]]; then
  echo "❌ Postgres dump not found: $POSTGRES_DUMP"
  exit 1
fi
if [[ ! -f "$MINIO_BACKUP" ]]; then
  echo "❌ MinIO backup not found: $MINIO_BACKUP"
  exit 1
fi
if ! gunzip -c "$POSTGRES_DUMP" | tail -n 10 | grep "database dump complete" >/dev/null; then
  echo "❌ Postgres dump is damaged or incomplete: $POSTGRES_DUMP"
  exit 1
fi
if ! gunzip -t "$MINIO_BACKUP"; then
  echo "❌ MinIO backup is damaged: $MINIO_BACKUP"
  exit 1
fi

# =============================================================================
# CONFIRM
# =============================================================================
# This is a destructive operation. Require explicit confirmation.
echo "============================================================"
echo "⚠️  RESTORE — CogExt"
echo "============================================================"
echo ""
echo "Backup:    $BACKUP_DIR"
echo "Database:  $POSTGRES_DB"
echo ""
echo "This will OVERWRITE all current data with the backup."
echo "Type 'yes' to continue, anything else to abort:"
read -r CONFIRM

if [[ "$CONFIRM" != "yes" ]]; then
  echo "Aborted."
  exit 0
fi

# =============================================================================
# STEP 1: STOP THE APP
# =============================================================================
# Stop only the app container, not the DB or MinIO.
# This prevents new writes during the restore window.
# The app will restart automatically at the end.

echo ""
echo "⏹️  [1/4] Stopping app container..."
docker compose -f "$COMPOSE_FILE" stop app
echo "   ✅ App stopped."


# =============================================================================
# STEP 2: RESTORE POSTGRES
# =============================================================================
# We use psql (not pg_restore) because we dumped in plain SQL format.
#
# The dump goes into a new, empty database beside the live one, which is replaced
# only once the whole dump has loaded. Restoring straight over the live database
# fails when it has tables newer than the backup: the dump can't drop a table
# (e.g. users) that a newer one still references.
#
# ON_ERROR_STOP=1 matters: without it psql carries on after an error and exits 0,
# so a restore that did nothing would be reported as a success.

echo ""
echo "🔄 [2/4] Restoring PostgreSQL..."

RESTORE_DB="${POSTGRES_DB}_restore"

# Run SQL from the `postgres` database: you can't drop the one you're connected to.
admin_sql() {
  docker compose -f "$COMPOSE_FILE" exec -T db \
    psql --username="$POSTGRES_USER" --dbname=postgres \
      --set=ON_ERROR_STOP=1 --quiet --command="$1"
}

load_dump() {
  # Left over from an earlier failed restore, if it exists.
  admin_sql "DROP DATABASE IF EXISTS \"$RESTORE_DB\" WITH (FORCE)" &&
  admin_sql "CREATE DATABASE \"$RESTORE_DB\" TEMPLATE template0" &&
  gunzip -c "$POSTGRES_DUMP" |
    docker compose -f "$COMPOSE_FILE" exec -T db \
      psql \
        --username="$POSTGRES_USER" \
        --dbname="$RESTORE_DB" \
        --set=ON_ERROR_STOP=1 \
        --single-transaction \
        --quiet \
        --output=/dev/null
}

if ! load_dump; then
  echo "❌ The backup didn't load (see the error above). Your current data is unchanged."
  echo "   Restarting the app..."
  docker compose -f "$COMPOSE_FILE" start app
  exit 1
fi

# Swap. FORCE disconnects anything still using the old database.
admin_sql "DROP DATABASE IF EXISTS \"$POSTGRES_DB\" WITH (FORCE)"
if ! admin_sql "ALTER DATABASE \"$RESTORE_DB\" RENAME TO \"$POSTGRES_DB\""; then
  echo "❌ The backup loaded, but is still named $RESTORE_DB. Rename it to $POSTGRES_DB by hand."
  exit 1
fi

echo "   ✅ PostgreSQL restored."


# =============================================================================
# STEP 3: RESTORE MINIO FILES
# =============================================================================
# We restore by:
#   1. Clearing the existing volume contents (tar --overwrite handles this)
#   2. Extracting the backup tar into the volume via a temp Alpine container
#
# The volume must exist (it was created by docker compose up).
# We DON'T recreate the volume — that would require stopping MinIO.
# Instead we extract files on top of the existing volume contents.

echo ""
echo "🗄️  [3/4] Restoring MinIO files..."

MINIO_VOLUME="${COMPOSE_PROJECT}_minio_data"

# Stop MinIO before restoring its data (avoid corrupted state from concurrent writes)
docker compose -f "$COMPOSE_FILE" stop minio

# Clear existing volume contents and extract backup
docker run --rm \
  -v "${MINIO_VOLUME}:/data" \
  -v "${BACKUP_DIR}:/backup:ro" \
  alpine \
  sh -c "rm -rf /data/* && tar xzf /backup/minio_${TIMESTAMP}.tar.gz -C /data"

# Restart MinIO
docker compose -f "$COMPOSE_FILE" start minio

echo "   ✅ MinIO restored."


# =============================================================================
# STEP 4: RESTART APP
# =============================================================================
# Start the app back up. The entrypoint runs any migrations newer than the backup
# (the restored __drizzle_migrations table says which ones it already has).

echo ""
echo "🚀 [4/4] Restarting app..."
docker compose -f "$COMPOSE_FILE" start app
echo "   ✅ App restarted."


# =============================================================================
# DONE
# =============================================================================

echo ""
echo "============================================================"
echo "✅ Restore complete — $(date)"
echo "   Restored from: $BACKUP_DIR"
echo "============================================================"
