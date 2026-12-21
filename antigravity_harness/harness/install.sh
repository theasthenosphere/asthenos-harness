#!/usr/bin/env bash
# install.sh — wire the Antigravity harness into ~/.gemini/config.
# Idempotent. Backs up existing files, preserves credentials, links components.
set -euo pipefail

H="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GEMINI_CONF="$HOME/.gemini/config"
PLUGINS_DIR="$GEMINI_CONF/plugins"
SDU="$HOME/.config/systemd/user"

echo "== Antigravity harness install =="
mkdir -p "$PLUGINS_DIR" "$SDU" "$HOME/.local/bin"

# Global MCP configuration
MCP_TARGET="$GEMINI_CONF/mcp_config.json"
if [ -f "$MCP_TARGET" ] && [ ! -L "$MCP_TARGET" ] && [ -s "$MCP_TARGET" ]; then
    cp -p "$MCP_TARGET" "$MCP_TARGET.bak-$(date +%Y%m%d%H%M%S)"
    echo "  backed up existing mcp_config.json"
fi
ln -sfn "$H/mcp_config.json" "$MCP_TARGET"

# Antigravity plugin deployment
PLUGIN_LINK="$PLUGINS_DIR/asthenos-harness"
ln -sfn "$H/plugin" "$PLUGIN_LINK"

# Enable plugin in ~/.gemini/config/config.json
GEMINI_CONF="$GEMINI_CONF" python3 - <<'PY'
import json, os
from pathlib import Path
cfg_path = Path(os.environ["GEMINI_CONF"]) / "config.json"
if cfg_path.exists():
    try:
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    except Exception:
        cfg = {}
else:
    cfg = {}
cfg.setdefault("plugins", {})["asthenos-harness"] = {"enabled": True}
cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
print("  enabled asthenos-harness in config.json")
PY

# Backup script + daily timer
install -m 0755 "$H/bin/antigravity_backup.sh" "$HOME/.local/bin/antigravity_backup.sh"
if command -v systemctl >/dev/null && systemctl --user >/dev/null 2>&1; then
    cp "$H/systemd/asthenos-antigravity-backup.service" "$H/systemd/asthenos-antigravity-backup.timer" "$SDU/"
    systemctl --user daemon-reload
    systemctl --user enable --now asthenos-antigravity-backup.timer 2>/dev/null || true
    echo "  backup timer enabled (daily 04:30)"
    "$HOME/.local/bin/antigravity_backup.sh" && echo "  first backup taken"
else
    echo "  NOTE: systemd user manager unavailable — run ~/.local/bin/antigravity_backup.sh manually"
fi

echo "Installed plugin: $PLUGIN_LINK"
echo "Installed MCP config: $MCP_TARGET"
echo "Restart Antigravity to load plugin and hook changes."
