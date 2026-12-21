#!/usr/bin/env bash
# antigravity_backup.sh — Crash-safe backup of ALL operator-facing Antigravity state.
#
# Part of the Asthenosphere Unified Harness. Mirrors the discipline of
# opencode_backup.sh so no install, upgrade, or crash can ever silent session
# history, transcripts, summaries, or configs.
#
# What it captures (~/.gemini):
#   antigravity/conversation_summaries.db   via sqlite3 ONLINE .backup
#   antigravity/conversations/              full conversation transcripts/records
#   antigravity/antigravity_state.pbtxt     session/installation state
#   config/                                 all global & project configuration
#
# Rotation: daily tarballs kept 15 days; weekly tarball (Sun) kept 35 days.
# Locking: flock — overlapping runs are skipped, never doubled.
set -uo pipefail

AGY_HOME="$HOME/.gemini/antigravity"
CONF="$HOME/.gemini/config"
DEST="$HOME/.local/share/asthenos/backups/antigravity"
LOG="$DEST/backup.log"
LOCK="$DEST/.backup.lock"
DAY="$(date +%F)"

mkdir -p "$DEST"
chmod 700 "$DEST"
exec 9>"$LOCK"
if ! flock -n 9; then
    echo "$(date -Is) SKIP another backup holds the lock" >>"$LOG"
    exit 0
fi

TMP="$(mktemp -d /tmp/antigravity_backup.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

rc=0

# 1) sqlite online backup of conversation summaries database
if [ -f "$AGY_HOME/conversation_summaries.db" ]; then
    if ! sqlite3 "$AGY_HOME/conversation_summaries.db" ".timeout 10000" ".backup '$TMP/conversation_summaries.db'" 2>>"$LOG"; then
        echo "$(date -Is) WARN sqlite .backup failed; falling back to raw copy" >>"$LOG"
        cp -p "$AGY_HOME/conversation_summaries.db" "$TMP/conversation_summaries.db" 2>>"$LOG" || rc=1
    fi
fi

# 2) conversations and state
for item in conversations antigravity_state.pbtxt installation_id; do
    [ -e "$AGY_HOME/$item" ] && cp -a "$AGY_HOME/$item" "$TMP/" || true
done

# 3) config directory
if [ -d "$CONF" ]; then
    mkdir -p "$TMP/gemini-config"
    tar -C "$CONF" --exclude=node_modules -cf - . 2>>"$LOG" \
        | tar -C "$TMP/gemini-config" -xf -
fi

# 4) create tarball
OUT_DAILY="$DEST/antigravity-state-daily-$DAY.tar.gz"
if ! tar -C "$TMP" -czf "$OUT_DAILY.tmp" . 2>>"$LOG"; then
    echo "$(date -Is) ERROR tar failed" >>"$LOG"
    rm -f "$OUT_DAILY.tmp"
    exit 1
fi
mv "$OUT_DAILY.tmp" "$OUT_DAILY"
chmod 600 "$OUT_DAILY"

# weekly on Sundays
if [ "$(date +%u)" = "7" ]; then
    cp -p "$OUT_DAILY" "$DEST/antigravity-state-weekly-$DAY.tar.gz"
    chmod 600 "$DEST/antigravity-state-weekly-$DAY.tar.gz"
fi

SIZE="$(du -h "$OUT_DAILY" | cut -f1)"
echo "$(date -Is) OK $OUT_DAILY ($SIZE) rc=$rc" >>"$LOG"

# 5) rotation
find "$DEST" -name 'antigravity-state-daily-*.tar.gz'  -mtime +15 -delete 2>/dev/null
find "$DEST" -name 'antigravity-state-weekly-*.tar.gz' -mtime +35 -delete 2>/dev/null

exit "$rc"
