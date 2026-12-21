# Codex harness bridge

MCP servers and optional hooks used to connect a Codex session to local
OpenCode, IPC, inbox, artifact, CDP-browser, and workflow endpoints.

## Modules

- `ipc.py` — MCP tools for the paired IPC channel (`AGENT_CHANNELS` root).
- `opencode_bridge.py` — OpenCode V2 service management/read bridge.
  Requires a running OpenCode V2 endpoint; only loopback URLs are used.
- `browser_artifacts.py`, `browser_cdp.py` — bounded browser artifact, profile,
  heap, trace, and CDP diagnostics helpers.
- `mcp_resources.py` — explicit allowlist client for local stdio MCP servers.
- `user_inbox.py` — records prompt/final assistant text into a local SQLite inbox.
- `workflow.py` — workflow prompt context, queued-input annotation, and
  recovery/compaction bridges to a configured Codex app-server socket.
- `workflow_prompt_hook.py`, `workflow_stop_hook.py` — optional Codex hooks
  for inbox/workflow recording; fail open and print `{}`.
- `install.py` — additive MCP server registration in `~/.codex/config.toml`.
- `install_workflow_hook.py` — additive install of the two optional hooks in
  `~/.codex/hooks.json`.

## Install

```sh
python3 install.py                 # dry run
python3 install.py --apply
python3 install_workflow_hook.py    # dry run
python3 install_workflow_hook.py --apply
```

The installer backs up an existing config file and refuses to overwrite a
server whose command differs from the entry it manages.

## Environment

- `AGENT_CHANNELS` — root directory for IPC channels.
- `ASTHENOS_OPENCODE_URL` — explicit loopback URL for the OpenCode server.
- `ASTHENOS_OPENCODE_API_VERSION` — `2` selects the V2 API paths.
- `ASTHENOS_CODEX_SOCKET` — Unix socket of a running Codex app-server.
- `ASTHENOS_CDP_URL` — loopback Chromium DevTools endpoint for `browser-cdp`.

## Tests

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m pytest -q test_ipc.py test_opencode_bridge.py test_workflow_parity.py
```
