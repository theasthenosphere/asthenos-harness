#!/usr/bin/env bash
# install.sh — wire this OpenCode harness directory into ~/.config/opencode.
# Idempotent. Does not touch auth.json or ~/.local/share/opencode.
set -euo pipefail
H="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OC="$HOME/.config/opencode"
SDU="$HOME/.config/systemd/user"

echo "== OpenCode harness install =="
echo "harness dir: $H"
mkdir -p "$OC"

# Render opencode.jsonc from the template with this repo's absolute path.
if [ -e "$OC/opencode.jsonc" ] && [ ! -L "$OC/opencode.jsonc" ]; then
    cp -p "$OC/opencode.jsonc" "$OC/opencode.jsonc.bak-$(date +%Y%m%d%H%M%S)"
    echo "  backed up existing opencode.jsonc"
fi
sed "s|__HARNESS_DIR__|$H|g" "$H/opencode.jsonc.template" > "$OC/opencode.jsonc.tmp"
mv "$OC/opencode.jsonc.tmp" "$OC/opencode.jsonc"
ln -sfn "$H/command" "$OC/command"
ln -sfn "$H/bin"     "$OC/bin"
echo "  wrote opencode.jsonc; linked command/ and bin/ -> $OC"

if command -v systemctl >/dev/null && systemctl --user >/dev/null 2>&1; then
    cp "$H/systemd/asthenos-opencode-backup.service" "$H/systemd/asthenos-opencode-backup.timer" "$SDU/"
    systemctl --user daemon-reload
    systemctl --user enable --now asthenos-opencode-backup.timer
    echo "  backup timer enabled (daily 04:20)"
    "$H/bin/opencode_backup.sh" && echo "  first backup taken"
else
    echo "  NOTE: systemd user manager unavailable — run bin/opencode_backup.sh manually"
fi

echo "Restart opencode after this install: configs/plugins load at startup only."
