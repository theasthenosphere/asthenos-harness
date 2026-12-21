#!/usr/bin/env python3
"""Selected OpenCode management operations for Codex."""
from __future__ import annotations
import base64
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import socket
import selectors
import time
import tempfile
import urllib.parse
import urllib.request

from mcp.server.fastmcp import FastMCP

ROOT = Path(__file__).resolve().parents[1]
server = FastMCP("opencode-management")


def project_path(directory: str) -> Path:
    p = Path(directory).resolve()
    if not p.is_dir() or not (p == ROOT or ROOT in p.parents):
        raise ValueError("Directory must be within the Asthenosphere workspace")
    return p


def cli(args: list[str], directory: str) -> str:
    executable = shutil.which("opencode")
    if not executable:
        raise RuntimeError("OpenCode CLI unavailable")
    project_path(directory)
    # The installed V1 CLI rejects this repository's V2 configuration.
    # Query the global CLI from an empty directory and filter sessions below.
    with tempfile.TemporaryDirectory(prefix="codex-opencode-") as isolated:
        p = subprocess.run([executable, "--pure", *args], cwd=isolated,
                           capture_output=True, text=True, timeout=45)
    if p.returncode:
        raise RuntimeError("OpenCode command failed: " + p.stderr[-1000:])
    if len(p.stdout) > 5_000_000:
        raise ValueError("OpenCode response exceeds size limit")
    return p.stdout


def native_cli() -> str:
    configured = os.environ.get("ASTHENOS_OPENCODE_V2_CLI")
    if configured:
        p = Path(configured)
        if not p.is_absolute() or not os.access(p, os.X_OK):
            raise ValueError("OpenCode V2 CLI must be an executable absolute path")
        return str(p)
    candidates = list((Path.home() / ".config/ai.opencode.desktop/cli").glob("*/opencode-cli"))
    def version(path):
        return tuple(int(n) for n in re.findall(r"\d+", path.parent.name))
    for p in sorted(candidates, key=version, reverse=True):
        if os.access(p, os.X_OK):
            return str(p)
    raise RuntimeError("OpenCode V2 CLI unavailable")


def native_command() -> str:
    cli_path = native_cli()
    status = subprocess.run([cli_path, "service", "status"], capture_output=True, text=True, timeout=5)
    if status.returncode or not status.stdout.strip().startswith("http://127.0.0.1:"):
        raise RuntimeError("OpenCode background service is not running")
    return cli_path


def native_request(path: str, method: str = "GET", body=None, directory: str = str(ROOT)):
    args = [native_command(), "api", method.lower(), path]
    if body is not None:
        args += ["--data", json.dumps(body)]
    p = subprocess.run(args, cwd=directory, capture_output=True, text=True, timeout=20)
    if p.returncode:
        raise RuntimeError("OpenCode V2 API request failed: " + p.stderr[-500:])
    if not p.stdout.strip():
        return {}
    if len(p.stdout) > 2_000_000:
        raise ValueError("OpenCode response exceeds size limit")
    response = json.loads(p.stdout)
    return response.get("data", response) if isinstance(response, dict) else response


def use_native_v2() -> bool:
    return not os.environ.get("ASTHENOS_OPENCODE_URL")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise RuntimeError("OpenCode redirects are disabled")


def open_request(path: str, method="GET", body=None, timeout=15):
    base = os.environ.get("ASTHENOS_OPENCODE_URL", "").rstrip("/")
    u = urllib.parse.urlsplit(base)
    if u.scheme not in ("http", "https") or u.hostname not in ("127.0.0.1", "::1", "localhost") or not u.port or u.username or u.password or u.path or u.query or u.fragment:
        raise ValueError("Set ASTHENOS_OPENCODE_URL to an explicit loopback server URL with port")
    headers = {"Accept": "application/json"}
    password = os.environ.get("OPENCODE_SERVER_PASSWORD")
    if password:
        user = os.environ.get("OPENCODE_SERVER_USERNAME", "opencode")
        headers["Authorization"] = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    return opener.open(req, timeout=timeout)


def request(path: str, method="GET", body=None):
    with open_request(path, method, body) as response:
        raw = response.read(1_000_001)
    if len(raw) > 1_000_000:
        raise ValueError("OpenCode response exceeds size limit")
    return json.loads(raw) if raw else {}



@server.tool()
def opencode_models(provider: str = "", directory: str = str(ROOT)) -> str:
    """List globally cached OpenCode model IDs using the installed V1 CLI."""
    if provider and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", provider):
        raise ValueError("Invalid provider")
    if use_native_v2():
        models = native_request("/api/model", directory=str(project_path(directory)))
        return "\n".join(str(m["providerID"]) + "/" + str(m.get("modelID", m["id"]))
                         for m in models if not provider or m.get("providerID") == provider)
    return cli(["models", *([provider] if provider else [])], directory)


@server.tool()
def opencode_sessions(directory: str = str(ROOT), limit: int = 20) -> str:
    """List recent OpenCode sessions in the workspace."""
    target = str(project_path(directory))
    if use_native_v2():
        sessions = native_request("/api/session?limit=100", directory=target)
        return json.dumps([s for s in sessions if (s.get("location") or {}).get("directory") == target]
                          [:max(1, min(limit, 100))])
    raw = cli(["session", "list", "--format", "json", "--max-count", "1000"], directory)
    sessions = json.loads(raw)
    return json.dumps([s for s in sessions if s.get("directory") == target][:max(1, min(limit, 100))])


@server.tool()
def opencode_worktrees(directory: str = str(ROOT)) -> str:
    """List Git worktrees for a workspace directory."""
    p = subprocess.run(["git", "-C", str(project_path(directory)), "worktree", "list", "--porcelain"],
                       capture_output=True, text=True, timeout=15, check=True)
    return p.stdout


@server.tool()
def opencode_mcp_status() -> dict:
    """List MCP status from an explicitly configured running OpenCode server."""
    if use_native_v2():
        return {"servers": native_request("/api/mcp")}
    return request("/api/mcp" if os.environ.get("ASTHENOS_OPENCODE_API_VERSION") == "2" else "/mcp")


@server.tool()
def opencode_session_rename(session_id: str, title: str) -> dict:
    """Rename a session on the explicitly configured running OpenCode server."""
    if not re.fullmatch(r"ses_[A-Za-z0-9]+", session_id) or not title.strip():
        raise ValueError("Valid session ID and title required")
    if use_native_v2():
        return native_request("/api/session/" + session_id, "PATCH", {"title": title})
    return request(("/api/session/" if os.environ.get("ASTHENOS_OPENCODE_API_VERSION") == "2" else "/session/") + session_id, "PATCH", {"title": title})


def project_id(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        raise ValueError("Invalid project ID")
    return value


def approved_directory(directory: str) -> Path:
    target = Path(directory).resolve(strict=True)
    roots = [ROOT] + [Path(p).resolve() for p in os.environ.get("ASTHENOS_OPENCODE_MOVE_ROOTS", "").split(os.pathsep) if p]
    if not target.is_dir() or not any(target.is_relative_to(root) for root in roots):
        raise ValueError("Directory must be in an approved project root")
    return target


@server.tool()
def opencode_worktree_list(project: str) -> dict:
    """List saved OpenCode V2 worktrees for a project."""
    if not use_native_v2():
        raise ValueError("Saved worktree inventory requires the native V2 service")
    return {"worktrees": native_request("/api/worktree?projectID=" + project_id(project))}


@server.tool()
def opencode_worktree_create(project: str, name: str = "") -> dict:
    """Create a V2 worktree and run project setup. Call only with user authorization."""
    if not use_native_v2():
        raise ValueError("Worktree creation requires the native V2 service")
    if name and not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", name):
        raise ValueError("Invalid worktree name")
    body = {"projectID": project_id(project)}
    if name:
        body["name"] = name
    return native_request("/api/worktree", "POST", body)


@server.tool()
def opencode_worktree_remove(project: str, directory: str) -> dict:
    """Remove a saved V2 worktree without force. Call only with user authorization."""
    if not use_native_v2():
        raise ValueError("Worktree removal requires the native V2 service")
    target = approved_directory(directory)
    if target == ROOT:
        raise ValueError("Refusing to remove the main workspace")
    pid = project_id(project)
    listing = native_request("/api/worktree?projectID=" + pid)
    entries = listing.get("worktrees", listing.get("entries", [])) if isinstance(listing, dict) else listing
    if not any(e.get("directory") == str(target) and e.get("type") == "worktree" for e in entries):
        raise ValueError("Directory is not a saved worktree for this project")
    native_request("/api/worktree", "DELETE", {"projectID": pid, "directory": str(target), "force": False})
    return {"requested": True, "directory": str(target)}


@server.tool()
def opencode_session_move(session_id: str, directory: str, delivery: str = "queue") -> dict:
    """Move an OpenCode V2 session at the chosen delivery boundary. Requires user authorization."""
    if not re.fullmatch(r"ses_[A-Za-z0-9]+", session_id) or delivery not in {"queue", "steer"}:
        raise ValueError("Valid session ID and delivery queue or steer required")
    target = approved_directory(directory)
    if use_native_v2():
        native_request("/api/session/" + session_id + "/move", "POST", {"directory": str(target), "delivery": delivery})
    else:
        if os.environ.get("ASTHENOS_OPENCODE_API_VERSION") != "2":
            raise ValueError("Session move requires an OpenCode V2 endpoint")
        request("/api/session/" + session_id + "/move", "POST", {"directory": str(target), "delivery": delivery})
    return {"requested": True, "session_id": session_id, "directory": str(target), "delivery": delivery}


@server.tool()
def opencode_resource_catalog() -> dict:
    """Read the resource catalog of connected OpenCode V2 MCP servers."""
    if use_native_v2():
        return native_request("/api/mcp/resource")
    if os.environ.get("ASTHENOS_OPENCODE_API_VERSION") != "2":
        raise ValueError("Resource catalog requires an OpenCode V2 endpoint")
    return request("/api/mcp/resource")


def native_events(seconds: int, limit: int) -> dict:
    path = "/api/event?types=mcp.status.changed&types=mcp.resources.changed&types=experimental.mcp.event"
    proc = subprocess.Popen([native_command(), "api", "get", path], cwd=ROOT,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    events, pending, size = [], b"", 0
    deadline = time.monotonic() + seconds
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(proc.stdout, selectors.EVENT_READ)
            while time.monotonic() < deadline and len(events) < limit:
                if not selector.select(max(0, deadline - time.monotonic())):
                    break
                chunk = os.read(proc.stdout.fileno(), 65536)
                if not chunk:
                    break
                size += len(chunk)
                if size > 1_000_000:
                    raise ValueError("OpenCode event sample exceeds size limit")
                pending += chunk
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    if line.startswith(b"data:"):
                        event = json.loads(line[5:])
                        if event.get("type") in {"mcp.status.changed", "mcp.resources.changed", "experimental.mcp.event"}:
                            events.append(event)
                            if len(events) >= limit:
                                break
        if proc.poll() not in (None, 0) and not events:
            raise RuntimeError("OpenCode event stream failed")
        return {"events": events, "bounded": True}
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()
        proc.stderr.close()


@server.tool()
def opencode_events(seconds: int = 3, limit: int = 20) -> dict:
    """Observe a bounded sample of the configured OpenCode server's event stream."""
    duration = max(1, min(seconds, 10))
    maximum = max(1, min(limit, 100))
    if use_native_v2():
        return native_events(duration, maximum)
    events, data = [], []
    deadline = time.monotonic() + duration
    event_path = ("/api/event?types=mcp.status.changed&types=mcp.resources.changed&types=experimental.mcp.event"
                  if os.environ.get("ASTHENOS_OPENCODE_API_VERSION") == "2" else "/event")
    with open_request(event_path, timeout=duration) as response:
        while time.monotonic() < deadline and len(events) < maximum:
            try:
                line = response.readline(65537)
            except (TimeoutError, socket.timeout):
                break
            if not line:
                break
            if len(line) > 65536:
                raise ValueError("OpenCode event line exceeds size limit")
            line = line.decode("utf-8", errors="replace").rstrip("\r\n")
            if line.startswith("data:"):
                data.append(line[5:].lstrip())
                if sum(map(len, data)) > 65536:
                    raise ValueError("OpenCode event exceeds size limit")
            elif not line and data:
                events.append(json.loads("\n".join(data)))
                data = []
    return {"events": events, "bounded": True}




if __name__ == "__main__":
    server.run(transport="stdio")
