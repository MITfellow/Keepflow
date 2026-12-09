#!/usr/bin/env bash
# Backup/restore drill (M13): pg_dump the agentstore DB, restore into a
# scratch database, compare row counts, drop the scratch DB. Prints one
# JSON line. Run inside WSL2 Ubuntu as root:
#   wsl -d Ubuntu -u root -- bash /mnt/c/.../scripts/backup-restore-drill.sh
set -eu
rm -f /tmp/agentstore-drill-before.txt /tmp/agentstore-drill-after.txt
export PGPASSWORD="${PGPASSWORD:-agentstore_dev}"
HOST="${PGHOST:-127.0.0.1}"
DBUSER="${PGUSER:-agentstore}"
SRC="${PGDATABASE:-agentstore}"
SCRATCH="agentstore_restore_drill"
OUT="/tmp/agentstore-backup-$(date +%Y%m%d%H%M%S).dump"
BIN="/usr/lib/postgresql/18/bin"

COUNTS_SQL="SELECT json_build_object(
  'users', (SELECT count(*) FROM users),
  'workspaces', (SELECT count(*) FROM workspaces),
  'agents', (SELECT count(*) FROM agents),
  'agent_versions', (SELECT count(*) FROM agent_versions),
  'ledger_entries', (SELECT count(*) FROM ledger_entries),
  'audit_events', (SELECT count(*) FROM audit_events)
)::text;"

psql -h "$HOST" -U "$DBUSER" -d "$SRC" -tAc "$COUNTS_SQL" > /tmp/agentstore-drill-before.txt
pg_dump -h "$HOST" -U "$DBUSER" -d "$SRC" -Fc -f "$OUT"

runuser -u postgres -- "$BIN/dropdb" --if-exists "$SCRATCH" >/dev/null 2>&1 || true
runuser -u postgres -- "$BIN/createdb" -O "$DBUSER" "$SCRATCH"
pg_restore -h "$HOST" -U "$DBUSER" -d "$SCRATCH" --no-owner "$OUT" >/dev/null 2>&1 || \
  pg_restore -h "$HOST" -U "$DBUSER" -d "$SCRATCH" --no-owner --exit-on-error "$OUT" >/dev/null
psql -h "$HOST" -U "$DBUSER" -d "$SCRATCH" -tAc "$COUNTS_SQL" > /tmp/agentstore-drill-after.txt
runuser -u postgres -- "$BIN/dropdb" --if-exists "$SCRATCH" >/dev/null 2>&1 || true
rm -f "$OUT"

BEFORE=$(cat /tmp/agentstore-drill-before.txt)
AFTER=$(cat /tmp/agentstore-drill-after.txt)
if [ "$BEFORE" = "$AFTER" ]; then MATCH=true; else MATCH=false; fi
printf '{"drill":"backup-restore","countsMatch":%s,"before":%s,"after":%s,"at":"%s"}\n' \
  "$MATCH" "$BEFORE" "$AFTER" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[ "$MATCH" = "true" ]
