#!/bin/bash
# =============================================================================
# BACKUP SCRIPT — Postgres + MinIO
# =============================================================================
#
# Creates a timestamped backup of:
#   1. PostgreSQL database (via pg_dump → gzip)
#   2. MinIO object storage (via Docker volume snapshot → tar.gz)
#
# Then rotates backups older than RETENTION_DAYS.
#
# Usage:
#   ./scripts/backup.sh                     # manual run (Postgres + MinIO)
#   ./scripts/backup.sh --db-only           # Postgres only, skip MinIO
#   ./scripts/backup.sh --dry-run           # print what would happen, no writes
#
# Cron (daily at 2am):
#   0 2 * * * /path/to/cogext/scripts/backup.sh >> /var/log/cogext-backup.log 2>&1
#
# Requirements on the host:
#   - docker (to exec into containers)
#   - rclone (optional, for offsite upload — install with: apt install rclone)
# =============================================================================

# `set -euo pipefail` is critical for backup scripts:
#   -e           exit immediately if any command fails
#   -u           treat unset variables as errors (catches typos)
#   -o pipefail  the WHOLE pipe fails if ANY command in it fails
#
# Why -o pipefail matters here:
#   `pg_dump | gzip` — if pg_dump crashes, gzip still exits 0 and produces
#   a valid but EMPTY .gz file. Without pipefail, the script thinks it
#   succeeded and you discover the corruption only when you try to restore.
set -euo pipefail

# =============================================================================
# CONFIGURATION — edit these for your server
# =============================================================================

# Docker Compose project name (determined by the directory name when you run
# `docker compose up`). Check with: docker volume ls | grep cogext
COMPOSE_PROJECT="cogext"

# Absolute path to the docker-compose.prod.yml file.
# This script must be run from a user who can run docker commands.
COMPOSE_FILE="/opt/cogext/docker-compose.prod.yml"

# Where to store backups on this server.
# Make sure this directory exists and the backup user has write access.
BACKUP_ROOT="/opt/backups/cogext"

# How many days of backups to keep locally.
# At ~50MB per backup (compressed), 7 days ≈ 350MB.
RETENTION_DAYS=7

# Env file path — we source it to get DB credentials.
# Alternatively, export POSTGRES_USER/POSTGRES_PASSWORD/POSTGRES_DB in cron.
ENV_FILE="/opt/cogext/.env"

# Offsite backup via rclone (optional).
# Set OFFSITE_ENABLED=true and configure OFFSITE_REMOTE to enable.
# rclone remote name (configure with: rclone config)
# Example: "b2:my-bucket/cogext-backups" for Backblaze B2
OFFSITE_ENABLED="${OFFSITE_ENABLED:-false}"
OFFSITE_REMOTE="${OFFSITE_REMOTE:-}"

# How many timestamped backup folders to KEEP offsite. Older ones are purged
# after each successful upload, so the remote doesn't grow forever. Local
# retention is separate (RETENTION_DAYS above); offsite is by count, not age,
# because you typically want a fixed handful of recent restore points off-box.
OFFSITE_RETAIN="${OFFSITE_RETAIN:-5}"

# Skip the whole backup when no CONTENT has changed since the last successful
# run — so days you don't save anything don't pile up identical backups (and
# don't burn Google Drive space via the offsite upload). We fingerprint the
# content tables (records, tags, collections, links, conversations, messages,
# reflections, ai_profile); adds bump a row count or a max() timestamp, edits
# bump records.updated_at / ai_profile.updated_at, and deletes drop a row
# count — so any of the three is detected. High-churn operational tables
# (auth_events, ai_usage, users) are deliberately EXCLUDED so a login or an AI
# call never counts as "content changed" and forces a needless backup.
#
# Set SKIP_UNCHANGED=false (or pass --force) to always back up regardless.
SKIP_UNCHANGED="${SKIP_UNCHANGED:-true}"

# Where the last successful backup's fingerprint is stored (one small file).
FINGERPRINT_FILE="${FINGERPRINT_FILE:-$BACKUP_ROOT/.last-backup-fingerprint}"

# Backup notifications via a healthchecks.io-style dead-man's-switch (optional).
# Set HEALTHCHECK_URL to your check's ping URL and the script will:
#   - ping <url>/start when it begins,
#   - ping <url>       on success (INCLUDING a "nothing changed" skip — the run
#                      was healthy, there was just nothing to back up),
#   - ping <url>/<rc>  on failure (rc = nonzero exit code; the service treats
#                      any nonzero as a failure and emails you).
# Why a dead-man's-switch instead of the script emailing directly: it also
# catches the case a self-sent email never can — the backup NOT RUNNING AT ALL
# (server down, cron broken, disk full before we start). If no ping arrives by
# the scheduled time + grace, the service emails you. Configure the email (and
# schedule/grace) in the healthchecks.io UI; nothing else to install — we only
# need curl, which is already here.
#
# Works with the hosted service (https://healthchecks.io) or a self-hosted one;
# it's just a URL. Leave empty to disable.
#
# Use HTTPS for any endpoint reached over an untrusted network (the hosted
# service, or a self-hosted box across the public internet). The ping URL is a
# bearer secret — anyone who can read it can send pings on your behalf — so over
# plain HTTP it's exposed in transit. HTTP is fine only for a self-hosted
# instance on a trusted local network (e.g. same host/LAN).
HEALTHCHECK_URL="${HEALTHCHECK_URL:-}"

# Run-status files for the app's admin → Backups tab (optional, best-effort).
# Every non-dry run writes, from the EXIT trap:
#   backup-last-run.json  — this run's outcome, sizes, exit code (atomic mv)
#   backup-history.jsonl  — the last BACKUP_HISTORY_KEEP runs, one per line
# This dir is mounted READ-ONLY into the app container (docker-compose.prod.yml)
# so it must hold ONLY these status files — never point it at BACKUP_ROOT, or
# the DB dumps become readable inside the app. The JSON shape is parsed by
# src/lib/backups/parse.ts; keep the two in sync.
# Deliberately NOT named BACKUP_STATUS_DIR: that's the APP's in-container path
# (/status), and this script sources the same .env.
BACKUP_STATUS_HOST_DIR="${BACKUP_STATUS_HOST_DIR:-/opt/cogext/status}"
BACKUP_HISTORY_KEEP="${BACKUP_HISTORY_KEEP:-30}"

# =============================================================================
# SETUP
# =============================================================================

DRY_RUN=false
DB_ONLY=false
FORCE=false

# What a successful run actually did, so the success ping's body tells a
# "nothing changed" skip apart from a real backup (and an offsite upload apart
# from a local-only one). Set at each exit-0 path below; report_hc reads it.
#   skipped    — content unchanged, nothing written anywhere
#   local      — backup written to $BACKUP_ROOT only (offsite disabled)
#   offsite    — backup written locally AND uploaded to $OFFSITE_REMOTE
BACKUP_OUTCOME=""

# For the status file (write_status below). Sizes stay empty (→ null) unless
# that dump step actually ran.
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
DB_SIZE_BYTES=""
MINIO_SIZE_BYTES=""

# --- Status file for the admin Backups tab (see BACKUP_STATUS_HOST_DIR above) -----
# >>> status-writer
# JSON string, or null when empty. Escapes backslash and double quote and
# flattens control whitespace — enough for the values we write (timestamps,
# hostnames, rclone remote names).
json_str() {
  local v="$1"
  if [[ -z "$v" ]]; then printf 'null'; return; fi
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  v="${v//$'\n'/ }"; v="${v//$'\r'/ }"; v="${v//$'\t'/ }"
  printf '"%s"' "$v"
}

# JSON integer, or null when not a non-negative integer.
json_num() {
  if [[ "$1" =~ ^[0-9]+$ ]]; then printf '%s' "$1"; else printf 'null'; fi
}

# write_status <exit code> <outcome: skipped|local|offsite|failed>
# Best-effort: callers run it as `write_status ... || true`, and any failure
# only prints a warning — it must never fail (or change the result of) the
# backup. Skipped on --dry-run, same as the healthchecks ping.
write_status() {
  local rc="$1" outcome="$2"
  [[ "$DRY_RUN" == "false" ]] || return 0
  # A malformed KEEP would break the tail arithmetic below — fall back to 30.
  [[ "$BACKUP_HISTORY_KEEP" =~ ^[1-9][0-9]*$ ]] || BACKUP_HISTORY_KEEP=30

  local ts="" remote="" kept=""
  if [[ "$outcome" == "local" || "$outcome" == "offsite" ]]; then
    ts="${TIMESTAMP:-}"
  fi
  [[ "$outcome" == "offsite" ]] && remote="${OFFSITE_REMOTE:-}"
  kept=$(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*_[0-9]*' 2>/dev/null | wc -l | tr -d ' ') || kept=""

  local json
  json=$(printf '{"finishedAt":%s,"startedAt":%s,"exitCode":%s,"outcome":%s,"timestamp":%s,"dbSizeBytes":%s,"minioSizeBytes":%s,"offsiteRemote":%s,"localBackupsKept":%s,"host":%s}' \
    "$(json_str "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" \
    "$(json_str "${STARTED_AT:-}")" \
    "$(json_num "$rc")" \
    "$(json_str "$outcome")" \
    "$(json_str "$ts")" \
    "$(json_num "${DB_SIZE_BYTES:-}")" \
    "$(json_num "${MINIO_SIZE_BYTES:-}")" \
    "$(json_str "$remote")" \
    "$(json_num "$kept")" \
    "$(json_str "$(hostname 2>/dev/null || true)")")

  local last="$BACKUP_STATUS_HOST_DIR/backup-last-run.json"
  local hist="$BACKUP_STATUS_HOST_DIR/backup-history.jsonl"
  # Write to a temp file in the same dir, then mv — the app never reads a
  # half-written file. History: keep the newest (KEEP - 1) lines + this run.
  if mkdir -p "$BACKUP_STATUS_HOST_DIR" \
    && printf '%s\n' "$json" > "$last.tmp" \
    && mv -f "$last.tmp" "$last" \
    && { if [[ -f "$hist" ]]; then tail -n "$(( BACKUP_HISTORY_KEEP - 1 ))" "$hist"; fi; printf '%s\n' "$json"; } > "$hist.tmp" \
    && mv -f "$hist.tmp" "$hist"
  then
    :
  else
    echo "⚠️  Could not write backup status to $BACKUP_STATUS_HOST_DIR (backup result unaffected)" >&2
  fi
}
# <<< status-writer

# --- Notifications: dead-man's-switch ping (see HEALTHCHECK_URL above) --------
# Defined and armed HERE — before argument parsing and .env loading — so that
# even an early failure (e.g. a missing .env, a bad flag) still reports its exit
# code, PROVIDED HEALTHCHECK_URL came from the environment (it's resolved in the
# config block above, before this point). If the URL lives only in .env (the
# documented default), it's still empty here, so a failure before .env loads
# sends no ping and is instead caught as a missed run — the dead-man's-switch
# working as intended. ping_hc NEVER fails the backup: curl errors are swallowed
# (|| true), and dry-runs are skipped (the DRY_RUN check runs at EXIT, by when
# args are parsed) so a test can't reset the timer or fake a success. Short
# timeout + retries so a network blip neither hangs the run nor drops the ping.
ping_hc() {
  local suffix="$1" body="${2:-}"
  [[ -n "$HEALTHCHECK_URL" && "$DRY_RUN" == "false" ]] || return 0
  curl -fsS -m 10 --retry 3 \
    --user-agent "cogext-backup" \
    --data-raw "$body" \
    -o /dev/null \
    "${HEALTHCHECK_URL}${suffix}" || true
}

# Report the final outcome on ANY exit path: normal completion, the early
# "nothing changed" skip (exit 0 → success), and any set -e failure or explicit
# `exit N` (→ /<rc>, which the service reports as a failure and emails about).
# rc is captured first so the report can't clobber $?.
report_hc() {
  local rc=$?
  if (( rc == 0 )); then
    local msg
    case "$BACKUP_OUTCOME" in
      skipped) msg="CogExt backup SKIPPED — no content changes since last backup. Nothing written or uploaded." ;;
      offsite) msg="CogExt backup OK — ${TIMESTAMP:-?} saved locally and uploaded to ${OFFSITE_REMOTE:-offsite}." ;;
      local)   msg="CogExt backup OK (LOCAL ONLY) — ${TIMESTAMP:-?} saved to ${BACKUP_ROOT}; offsite upload disabled." ;;
      *)       msg="CogExt backup OK." ;;
    esac
    ping_hc "" "$msg Host $(hostname), $(date)."
    write_status "$rc" "${BACKUP_OUTCOME:-local}" || true
  else
    ping_hc "/$rc" "CogExt backup FAILED (exit $rc) on $(hostname) at $(date). See /var/log/cogext-backup.log"
    write_status "$rc" "failed" || true
  fi
}
trap report_hc EXIT

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true; echo "🔍 DRY RUN — no files will be written" ;;
    --db-only) DB_ONLY=true; echo "📦 DB-ONLY mode — skipping MinIO backup" ;;
    --force)   FORCE=true;   echo "💪 FORCE — backing up even if nothing changed" ;;
  esac
done

# Load environment variables from .env so we have $POSTGRES_USER etc.
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
else
  echo "❌ Env file not found: $ENV_FILE"
  exit 1
fi

# Timestamp for this backup set. Format: 20260324_020000
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_DIR="$BACKUP_ROOT/$TIMESTAMP"

echo "============================================================"
echo "CogExt Backup — $(date)"
echo "Destination: $BACKUP_DIR"
echo "============================================================"

# Tell the service we've started (the trap above is already armed). This runs
# after config load so it reflects a fully-resolved HEALTHCHECK_URL, and it lets
# the service measure runtime and flag a hung/overrunning backup via its grace
# window. Safe before a skip — that's a very short, healthy run.
ping_hc "/start"

# =============================================================================
# CHANGE DETECTION — skip when no content has changed since the last backup
# =============================================================================
# compute_fingerprint hashes the row count + newest timestamp of each content
# table into a single md5 (done inside Postgres so nothing large crosses the
# wire). Two runs with identical content produce an identical hash; any add,
# edit, or delete changes it. Keep this table list in sync with the schema's
# content tables — see the SKIP_UNCHANGED note above for what's excluded.
compute_fingerprint() {
  docker compose \
    -f "$COMPOSE_FILE" \
    exec -T db \
    psql \
      --username="$POSTGRES_USER" \
      --no-password \
      --dbname="$POSTGRES_DB" \
      --tuples-only --no-align --quiet \
      --command="
        SELECT md5(string_agg(line, E'\n' ORDER BY line)) FROM (
          SELECT 'records:'            || count(*) || ':' || COALESCE(max(GREATEST(created_at, updated_at))::text, '-') AS line FROM records
          UNION ALL SELECT 'record_tags:'        || count(*) || ':-'                                              FROM record_tags
          UNION ALL SELECT 'record_links:'       || count(*) || ':' || COALESCE(max(created_at)::text, '-')       FROM record_links
          UNION ALL SELECT 'tags:'               || count(*) || ':' || COALESCE(max(created_at)::text, '-')       FROM tags
          UNION ALL SELECT 'collections:'        || count(*) || ':' || COALESCE(max(created_at)::text, '-')       FROM collections
          UNION ALL SELECT 'collection_records:' || count(*) || ':-'                                              FROM collection_records
          UNION ALL SELECT 'ai_profile:'         || count(*) || ':' || COALESCE(max(updated_at)::text, '-')       FROM ai_profile
          UNION ALL SELECT 'conversations:'      || count(*) || ':' || COALESCE(max(created_at)::text, '-')       FROM conversations
          UNION ALL SELECT 'messages:'           || count(*) || ':' || COALESCE(max(created_at)::text, '-')       FROM messages
          UNION ALL SELECT 'reflections:'        || count(*) || ':' || COALESCE(max(created_at)::text, '-')       FROM reflections
        ) s;" \
  | tr -d '[:space:]'
}

# Computed once here and reused when we record the new fingerprint at the end,
# so the "did it change?" check and the value we store can't drift apart.
CURRENT_FINGERPRINT=""

if [[ "$SKIP_UNCHANGED" == "true" && "$FORCE" == "false" ]]; then
  echo ""
  echo "🔎 Checking for content changes since last backup..."

  # Don't let a fingerprint failure (DB down, query error) silently turn into a
  # skipped backup — if we can't tell, we back up. `set -e` would otherwise
  # abort the whole script, so capture the status instead of trusting it.
  fp_status=0
  CURRENT_FINGERPRINT=$(compute_fingerprint) || fp_status=$?

  if (( fp_status != 0 )) || [[ -z "$CURRENT_FINGERPRINT" ]]; then
    echo "   ⚠️  Could not compute fingerprint — proceeding with backup to be safe."
    CURRENT_FINGERPRINT=""
  elif [[ -f "$FINGERPRINT_FILE" ]] && [[ "$CURRENT_FINGERPRINT" == "$(cat "$FINGERPRINT_FILE")" ]]; then
    echo "   ✅ No content changes since last backup — skipping."
    echo "   (override with --force, or set SKIP_UNCHANGED=false)"
    echo "============================================================"
    BACKUP_OUTCOME="skipped"
    exit 0
  else
    echo "   📝 Content changed (or first run) — proceeding with backup."
  fi
fi

if [[ "$DRY_RUN" == "false" ]]; then
  mkdir -p "$BACKUP_DIR"
fi

# =============================================================================
# STEP 1: POSTGRES BACKUP
# =============================================================================
# pg_dump creates a complete SQL dump of the database.
# It's safe to run against a live database — Postgres handles consistency.
#
# We use `docker compose exec -T` (not `docker exec`):
#   - Works by service name, not container name (more stable)
#   - `-T` disables pseudo-TTY allocation (required for piping output)
#
# Output: postgres_TIMESTAMP.sql.gz (~10-50MB depending on your data)
# =============================================================================

POSTGRES_BACKUP="$BACKUP_DIR/postgres_${TIMESTAMP}.sql.gz"

echo ""
echo "📦 [1/3] Backing up PostgreSQL..."

if [[ "$DRY_RUN" == "false" ]]; then
  # Flag notes (kept off the continuation lines — an inline `# comment` after a
  # trailing backslash breaks the line-continuation and truncates the command):
  #   --clean      include DROP statements before CREATE (safe for restore)
  #   --if-exists  makes DROP statements non-fatal if table doesn't exist
  #   --format=plain  plain SQL (readable, portable, restorable with psql)
  #   --exclude-table-data  keep the device_keys table but not its rows, so
  #                restoring an old backup can't un-revoke a Shortcut's key
  docker compose \
    -f "$COMPOSE_FILE" \
    exec -T db \
    pg_dump \
      --username="$POSTGRES_USER" \
      --no-password \
      --clean \
      --if-exists \
      --format=plain \
      --exclude-table-data=public.device_keys \
      "$POSTGRES_DB" \
  | gzip -9 > "$POSTGRES_BACKUP"

  POSTGRES_SIZE=$(du -sh "$POSTGRES_BACKUP" | cut -f1)
  DB_SIZE_BYTES=$(wc -c < "$POSTGRES_BACKUP" | tr -d ' ') || DB_SIZE_BYTES=""
  echo "   ✅ Postgres backup: $POSTGRES_BACKUP ($POSTGRES_SIZE)"
else
  echo "   [dry-run] Would create: $POSTGRES_BACKUP"
fi


# =============================================================================
# STEP 2: MINIO FILES BACKUP
# =============================================================================
# MinIO stores its data in a Docker named volume (`minio_data`).
# We back it up by mounting the volume READ-ONLY into a temporary Alpine
# container and creating a tar archive.
#
# Why not use `mc mirror` (MinIO client)?
#   - Would require network access to MinIO's API
#   - More complex: needs credentials, bucket name, endpoint
#   - Volume approach is simpler and doesn't depend on MinIO being up
#
# The volume name is: {compose_project}_{volume_name}
#   e.g., cogext_minio_data
#
# Verify with: docker volume ls | grep minio
# =============================================================================

if [[ "$DB_ONLY" == "false" ]]; then

MINIO_BACKUP="$BACKUP_DIR/minio_${TIMESTAMP}.tar.gz"
MINIO_VOLUME="${COMPOSE_PROJECT}_minio_data"

echo ""
echo "🗄️  [2/3] Backing up MinIO files..."

if [[ "$DRY_RUN" == "false" ]]; then
  docker run --rm \
    --name "cogext-backup-minio-$$" \
    -v "${MINIO_VOLUME}:/data:ro" \
    -v "${BACKUP_DIR}:/backup" \
    alpine \
    tar czf "/backup/minio_${TIMESTAMP}.tar.gz" -C /data .

  MINIO_SIZE=$(du -sh "$MINIO_BACKUP" | cut -f1)
  MINIO_SIZE_BYTES=$(wc -c < "$MINIO_BACKUP" | tr -d ' ') || MINIO_SIZE_BYTES=""
  echo "   ✅ MinIO backup: $MINIO_BACKUP ($MINIO_SIZE)"
else
  echo "   [dry-run] Would create: $MINIO_BACKUP (from volume: $MINIO_VOLUME)"
fi

fi  # end DB_ONLY check


# =============================================================================
# STEP 3: OFFSITE UPLOAD (optional)
# =============================================================================
# rclone syncs the backup directory to remote storage (Backblaze B2, S3, etc.).
#
# Setup:
#   1. Install rclone: apt install rclone (or https://rclone.org/install/)
#   2. Configure a remote: rclone config
#      - For Backblaze B2: https://rclone.org/b2/
#      - For Cloudflare R2: https://rclone.org/s3/#cloudflare-r2
#   3. Set OFFSITE_ENABLED=true and OFFSITE_REMOTE=<name>:<bucket>/<path>
#      in your .env or cron environment.
#
# rclone copy (not sync) — only copies new files, doesn't delete old remote ones.
# We manage retention separately below.
# =============================================================================

if [[ "$OFFSITE_ENABLED" == "true" && -n "$OFFSITE_REMOTE" ]]; then
  echo ""
  echo "☁️  [3/3] Uploading to offsite storage ($OFFSITE_REMOTE)..."

  if [[ "$DRY_RUN" == "false" ]]; then
    rclone copy "$BACKUP_DIR" "$OFFSITE_REMOTE/$TIMESTAMP" \
      --log-level INFO \
      --stats 60s

    echo "   ✅ Offsite upload complete"
    BACKUP_OUTCOME="offsite"
  else
    echo "   [dry-run] Would upload: $BACKUP_DIR → $OFFSITE_REMOTE/$TIMESTAMP"
  fi

  # ---- Offsite retention: keep only the newest OFFSITE_RETAIN folders ----
  # The remote holds one folder per run, named by timestamp (YYYYMMDD_HHMMSS),
  # which sorts chronologically. We list them, then purge everything except the
  # newest N. The timestamp regex is a guard so we only ever purge our OWN
  # backup folders, never another file that happens to live under the remote.
  # We compute the count and use a positive `head -n <prune count>` (portable)
  # rather than `head -n -N` (GNU-only), so this behaves the same everywhere.
  echo ""
  echo "🧹 Offsite retention — keeping newest $OFFSITE_RETAIN..."

  # Validate OFFSITE_RETAIN FIRST — this is destructive input. It must be a
  # positive integer: in bash arithmetic a non-numeric value collapses to 0, so
  # `head -n $((count - 0))` would select EVERY folder for purge. Reject 0,
  # negatives, empty, and malformed values (no leading zero → no octal surprise)
  # before any listing or deletion happens.
  if ! [[ "$OFFSITE_RETAIN" =~ ^[1-9][0-9]*$ ]]; then
    echo "❌ OFFSITE_RETAIN must be a positive integer (got: '$OFFSITE_RETAIN'). Aborting before any prune." >&2
    exit 1
  fi

  # List the remote, keeping the lsf exit status separate from grep's. grep
  # exits 1 on "no matches", which is a legitimately EMPTY remote — not a
  # failure — so we run lsf on its own and branch on the exit code:
  #   3  = "directory not found" — the destination folder doesn't exist until
  #        the first upload creates it (a dry-run, or the very first real run),
  #        so treat it as "nothing there yet", not a fault.
  #   !0 = a real problem (auth, network, misconfig) — abort, and surface
  #        rclone's own error so the cron log says WHY. Masking it (as
  #        `2>/dev/null | ... || true` did) would look identical to an empty
  #        remote and silently skip pruning forever.
  lsf_errfile=$(mktemp)
  lsf_status=0
  RAW_REMOTE=$(rclone lsf --dirs-only --dir-slash=false "$OFFSITE_REMOTE" 2>"$lsf_errfile") || lsf_status=$?
  if (( lsf_status == 3 )); then
    RAW_REMOTE=""   # folder not created yet — nothing to prune
  elif (( lsf_status != 0 )); then
    echo "❌ Could not list offsite remote ($OFFSITE_REMOTE) — skipping prune rather than masking the fault." >&2
    [[ -s "$lsf_errfile" ]] && sed 's/^/   rclone: /' "$lsf_errfile" >&2
    rm -f "$lsf_errfile"
    exit 1
  fi
  rm -f "$lsf_errfile"
  ALL_REMOTE=$(printf '%s\n' "$RAW_REMOTE" | grep -E '^[0-9]{8}_[0-9]{6}$' | sort || true)

  OLD_REMOTE=""
  if [[ -n "$ALL_REMOTE" ]]; then
    REMOTE_COUNT=$(printf '%s\n' "$ALL_REMOTE" | wc -l | tr -d ' ')
    if (( REMOTE_COUNT > OFFSITE_RETAIN )); then
      OLD_REMOTE=$(printf '%s\n' "$ALL_REMOTE" | head -n "$(( REMOTE_COUNT - OFFSITE_RETAIN ))")
    fi
  fi

  if [[ -z "$OLD_REMOTE" ]]; then
    echo "   Nothing to prune offsite (≤ $OFFSITE_RETAIN kept)."
  else
    # Attempt every prune, but remember any failure and exit nonzero at the end
    # so a swallowed purge error can't slip past as a "successful" backup run.
    purge_failed=0
    while IFS= read -r old; do
      if [[ "$DRY_RUN" == "false" ]]; then
        if rclone purge "$OFFSITE_REMOTE/$old"; then
          echo "   🗑️  pruned offsite $old"
        else
          echo "   ⚠️  failed to prune offsite $old" >&2
          purge_failed=1
        fi
      else
        echo "   [dry-run] Would purge offsite $old"
      fi
    done <<< "$OLD_REMOTE"

    if (( purge_failed != 0 )); then
      echo "❌ One or more offsite prunes failed — see warnings above." >&2
      exit 1
    fi
  fi
else
  echo ""
  echo "⏭️  [3/3] Offsite upload skipped (OFFSITE_ENABLED=$OFFSITE_ENABLED)"
  echo "   To enable: set OFFSITE_ENABLED=true and OFFSITE_REMOTE=<rclone-remote> in .env"
fi


# =============================================================================
# STEP 4: ROTATE OLD BACKUPS
# =============================================================================
# Delete local backup directories older than RETENTION_DAYS.
# -maxdepth 1: only look at direct children of BACKUP_ROOT (not subdirs)
# -type d: only directories (each backup is a timestamped directory)
# -mtime +N: modified more than N days ago
# =============================================================================

echo ""
echo "🗑️  Rotating backups older than ${RETENTION_DAYS} days..."

if [[ "$DRY_RUN" == "false" ]]; then
  DELETED=$(find "$BACKUP_ROOT" \
    -maxdepth 1 \
    -type d \
    -mtime +"$RETENTION_DAYS" \
    -print \
    -exec rm -rf {} + \
  2>/dev/null || true)

  if [[ -n "$DELETED" ]]; then
    echo "   Deleted: $DELETED"
  else
    echo "   Nothing to rotate."
  fi
else
  OLD_BACKUPS=$(find "$BACKUP_ROOT" -maxdepth 1 -type d -mtime +"$RETENTION_DAYS" 2>/dev/null || true)
  if [[ -n "$OLD_BACKUPS" ]]; then
    echo "   [dry-run] Would delete: $OLD_BACKUPS"
  else
    echo "   [dry-run] Nothing to rotate."
  fi
fi


# =============================================================================
# RECORD FINGERPRINT
# =============================================================================
# Only reached after every step above succeeded (set -e aborts on failure), so
# a failed backup never updates the fingerprint — the next run will see the old
# value, detect the "change", and retry. Written last for the same reason.
if [[ "$DRY_RUN" == "false" && "$SKIP_UNCHANGED" == "true" ]]; then
  # We may not have computed it (e.g. --force skips the check), so compute now
  # if needed. A failure here shouldn't fail an otherwise-good backup — worst
  # case the next run backs up once unnecessarily.
  if [[ -z "$CURRENT_FINGERPRINT" ]]; then
    CURRENT_FINGERPRINT=$(compute_fingerprint 2>/dev/null || true)
  fi
  if [[ -n "$CURRENT_FINGERPRINT" ]]; then
    printf '%s\n' "$CURRENT_FINGERPRINT" > "$FINGERPRINT_FILE"
    echo ""
    echo "🔖 Recorded content fingerprint for next run's change check."
  fi
fi


# =============================================================================
# SUMMARY
# =============================================================================

# Offsite step sets "offsite" on a real upload; anything else that got here
# wrote a local backup only.
[[ -n "$BACKUP_OUTCOME" ]] || BACKUP_OUTCOME="local"

echo ""
echo "============================================================"
echo "✅ Backup complete — $(date)"
echo "   Location: $BACKUP_DIR"

if [[ "$DRY_RUN" == "false" ]]; then
  TOTAL_SIZE=$(du -sh "$BACKUP_DIR" | cut -f1)
  echo "   Total size: $TOTAL_SIZE"
fi

# List current local backups
echo ""
echo "📋 Current local backups:"
find "$BACKUP_ROOT" -maxdepth 1 -type d -not -path "$BACKUP_ROOT" \
  | sort | while read -r dir; do
    SIZE=$(du -sh "$dir" 2>/dev/null | cut -f1 || echo "?")
    echo "   $SIZE  $(basename "$dir")"
  done

echo "============================================================"
