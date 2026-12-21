#!/usr/bin/env bash
# opencode_backup.sh — Crash-safe backup of ALL operator-facing opencode state.
#
# Motivation (2026-09-23): a CLI uninstall previously wiped the operator's
# transcripts/session store. This script exists so NO install/uninstall/
# conflict can ever again silence session history or the auth/key store.
#
# What it captures (~/.local/share/opencode):
#   opencode.db         session/message store — via sqlite3 ONLINE .backup
#                       (safe against a live desktop app writing mid-copy)
#   auth.json           provider keys (tarball stays mode 600, dir 700)
#   storage/ transcripts/ repos/   small, precious
# What it deliberately skips: tool-output/ (4.6G recreatable), snapshot/,
#   log/ — and ~/.config/opencode/node_modules (npm-regenerable).
#
# Rotation: daily tarballs kept 15 days; a weekly tarball (Sun) kept 35 days.
# Locking: flock — overlapping runs are skipped, never doubled.
set -uo pipefail

STATE="$HOME/.local/share/opencode"
CONF="$HOME/.config/opencode"
DEST="$HOME/.local/share/asthenos/backups/opencode"
LOG="$DEST/backup.log"
LOCK="$DEST/.backup.lock"
DAY="$(date +%F)"
TS="$(date +%F_%H%M%S)"

mkdir -p "$DEST"
chmod 700 "$DEST"
exec 9>"$LOCK"
if ! flock -n 9; then
    echo "$(date -Is) SKIP another backup holds the lock" >>"$LOG"
    exit 0
fi

TMP="$(mktemp -d /tmp/opencode_backup.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

rc=0

# 1) sqlite online backup of the session store (integrity-checked .backup API)
if [ -f "$STATE/opencode.db" ]; then
    if ! sqlite3 "$STATE/opencode.db" ".timeout 10000" ".backup '$TMP/opencode.db'" 2>>"$LOG"; then
        echo "$(date -Is) WARN sqlite .backup failed; falling back to raw copy" >>"$LOG"
        cp -p "$STATE/opencode.db" "$TMP/opencode.db" 2>>"$LOG" || rc=1
    fi
fi

# 2) stage the small precious dirs
for item in auth.json storage transcripts repos; do
    [ -e "$STATE/$item" ] && cp -a "$STATE/$item" "$TMP/" || true
done

# 3) config (sans node_modules — npm-regenerable; package.json + lock captured)
if [ -d "$CONF" ]; then
    mkdir -p "$TMP/config-opencode"
    tar -C "$CONF" --exclude=node_modules --exclude=.package-lock.json -cf - . 2>>"$LOG" \
        | tar -C "$TMP/config-opencode" -xf -
fi

# 4) tarball
OUT_DAILY="$DEST/opencode-state-daily-$DAY.tar.gz"
if ! tar -C "$TMP" -czf "$OUT_DAILY.tmp" . 2>>"$LOG"; then
    echo "$(date -Is) ERROR tar failed" >>"$LOG"
    rm -f "$OUT_DAILY.tmp"
    exit 1
fi
mv "$OUT_DAILY.tmp" "$OUT_DAILY"
chmod 600 "$OUT_DAILY"

# weekly on Sundays
if [ "$(date +%u)" = "7" ]; then
    cp -p "$OUT_DAILY" "$DEST/opencode-state-weekly-$DAY.tar.gz"
    chmod 600 "$DEST/opencode-state-weekly-$DAY.tar.gz"
fi

SIZE="$(du -h "$OUT_DAILY" | cut -f1)"
echo "$(date -Is) OK $OUT_DAILY ($SIZE) rc=$rc" >>"$LOG"

# 5) rotation
find "$DEST" -name 'opencode-state-daily-*.tar.gz'  -mtime +15 -delete 2>/dev/null
find "$DEST" -name 'opencode-state-weekly-*.tar.gz' -mtime +35 -delete 2>/dev/null

exit "$rc"
