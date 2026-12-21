#!/usr/bin/env python3
"""Opt-in diagnostics for a dedicated local Chromium debugging endpoint."""
from __future__ import annotations
import json
import os
from pathlib import Path
import re
import socket
import time
import urllib.parse
import urllib.request
import uuid

from mcp.server.fastmcp import FastMCP
from browser_artifacts import clean_url

server = FastMCP("browser-cdp")
STATE = Path(os.environ.get("ASTHENOS_CDP_ARTIFACTS", str(Path.home() / ".local/share/asthenos/browser-diagnostics")))
MAX_BYTES = 64 * 1024 * 1024


def endpoint() -> tuple[str, int]:
    u = urllib.parse.urlsplit(os.environ.get("ASTHENOS_CDP_URL", ""))
    if u.scheme != "http" or u.hostname not in ("127.0.0.1", "::1") or not u.port or u.username or u.password or u.path or u.query or u.fragment:
        raise ValueError("Set ASTHENOS_CDP_URL to http://127.0.0.1:PORT or http://[::1]:PORT")
    return u.hostname, u.port


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("Redirects disabled")


def targets() -> list[dict]:
    host, port = endpoint()
    authority = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    with opener.open(f"http://{authority}/json/list", timeout=5) as r:
        raw = r.read(1_000_001)
    if len(raw) > 1_000_000:
        raise ValueError("Target list too large")
    return json.loads(raw)


def target_url(target_id: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", target_id):
        raise ValueError("Invalid target ID")
    host, port = endpoint()
    for item in targets():
        if item.get("id") != target_id or item.get("type") != "page":
            continue
        u = urllib.parse.urlsplit(item.get("webSocketDebuggerUrl", ""))
        if (u.scheme != "ws" or u.hostname != host or u.port != port or u.username or u.password
                or u.query or u.fragment or u.path != "/devtools/page/" + target_id):
            raise ValueError("Unexpected debugger WebSocket address")
        if item.get("attached"):
            raise ValueError("Target already has a debugger attached")
        return u.geturl()
    raise ValueError("Page target not found")


class CDP:
    def __init__(self, url: str):
        import websocket
        host, port = endpoint()
        sock = socket.create_connection((host, port), timeout=5)
        try:
            self.ws = websocket.create_connection(url, socket=sock, timeout=5, suppress_origin=True)
        except Exception:
            sock.close()
            raise
        self.seq = 0
        self.events = []
        self.event_bytes = 0
        self.handler = None

    def receive(self, timeout: float):
        import websocket
        self.ws.settimeout(max(0.01, timeout))
        try:
            raw = self.ws.recv()
        except websocket.WebSocketTimeoutException:
            return None
        if not raw or len(raw) > MAX_BYTES:
            raise ValueError("Invalid or oversized debugger message")
        msg = json.loads(raw)
        if "method" in msg and self.handler:
            self.handler(msg)
        return msg

    def command(self, method: str, params: dict | None = None, timeout: float = 15):
        self.seq += 1
        ident = self.seq
        self.ws.send(json.dumps({"id": ident, "method": method, "params": params or {}}))
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            msg = self.receive(min(1, deadline - time.monotonic()))
            if msg and msg.get("id") == ident:
                if "error" in msg:
                    raise RuntimeError(str(msg["error"].get("message", "CDP error"))[:300])
                return msg.get("result", {})
        raise TimeoutError(method + " timed out")

    def close(self):
        self.ws.close()


def save(kind: str, data: object) -> str:
    encoded = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
    if len(encoded) > MAX_BYTES:
        raise ValueError("Diagnostic output exceeds 64 MiB")
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    suffix = {"cpu": ".cpuprofile", "heap": ".heapsnapshot", "trace": ".trace"}.get(kind, ".json")
    path = STATE / (kind + "-" + uuid.uuid4().hex + suffix)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(encoded)
    return str(path)


@server.tool()
def cdp_targets() -> dict:
    """List page targets on the explicitly configured local debugging endpoint."""
    return {"targets": [{"id": t.get("id"), "url": clean_url(t.get("url", "")),
                         "attached": bool(t.get("attached"))} for t in targets() if t.get("type") == "page"]}


@server.tool()
def cdp_capture(target_id: str, kind: str, seconds: int = 3) -> dict:
    """Capture CPU, heap, trace, network metadata or console on a dedicated local browser."""
    if os.environ.get("ASTHENOS_CDP_DEDICATED") != "1":
        raise ValueError("Set ASTHENOS_CDP_DEDICATED=1 only for a dedicated debugging browser")
    if kind not in {"cpu", "heap", "trace", "network", "console"} or not 1 <= seconds <= 10:
        raise ValueError("Choose a supported kind and 1–10 seconds")
    client = CDP(target_url(target_id))
    data = None
    active = None
    collected = []
    size = 0
    trace_stream = []

    def event(msg):
        nonlocal size
        method, p = msg.get("method"), msg.get("params", {})
        value = None
        if kind == "heap" and method == "HeapProfiler.addHeapSnapshotChunk":
            value = p.get("chunk", "")
        elif kind == "trace" and method == "Tracing.tracingComplete":
            trace_stream.append(p.get("stream"))
        elif kind == "network" and method == "Network.responseReceived":
            r = p.get("response", {})
            value = {"url": clean_url(r.get("url", "")), "status": r.get("status"),
                     "mimeType": r.get("mimeType"), "encodedDataLength": r.get("encodedDataLength")}
        elif kind == "network" and method == "Network.loadingFailed":
            value = {"failed": True, "error": str(p.get("errorText", ""))[:200]}
        elif kind == "console" and method == "Runtime.consoleAPICalled":
            value = {"type": p.get("type"), "args": [str(a.get("value", a.get("description", "")))[:500]
                                                        for a in p.get("args", [])[:20]]}
        if value is not None:
            size += len(json.dumps(value))
            if size > MAX_BYTES:
                raise ValueError("Capture exceeds 64 MiB")
            collected.append(value)

    client.handler = event
    try:
        if kind == "cpu":
            client.command("Profiler.enable")
            client.command("Profiler.start")
            active = "Profiler.stop"
        elif kind == "trace":
            client.command("Tracing.start", {"transferMode": "ReturnAsStream",
                "categories": "devtools.timeline,v8,blink.user_timing"})
            active = "Tracing.end"
        elif kind == "heap":
            client.command("HeapProfiler.enable")
            client.command("HeapProfiler.takeHeapSnapshot", {"reportProgress": False}, timeout=90)
            data = json.loads("".join(collected))
        else:
            domain = "Network" if kind == "network" else "Runtime"
            client.command(domain + ".enable")
            active = domain + ".disable"
        if active:
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                client.receive(min(0.2, max(0.01, deadline - time.monotonic())))
            result = client.command(active)
            active = None
            if kind == "cpu":
                data = result["profile"]
            elif kind == "trace":
                deadline = time.monotonic() + 15
                while not trace_stream and time.monotonic() < deadline:
                    client.receive(0.5)
                if not trace_stream or not trace_stream[0]:
                    raise RuntimeError("No trace stream returned")
                handle = trace_stream[0]
                chunks = []
                total = 0
                try:
                    while True:
                        part = client.command("IO.read", {"handle": handle, "size": 65536})
                        if part.get("base64Encoded"):
                            raise ValueError("Unexpected encoded trace stream")
                        chunk = part.get("data", "")
                        total += len(chunk.encode())
                        if total > MAX_BYTES:
                            raise ValueError("Trace exceeds 64 MiB")
                        chunks.append(chunk)
                        if part.get("eof"):
                            break
                finally:
                    client.command("IO.close", {"handle": handle})
                data = json.loads("".join(chunks))
            else:
                data = {"kind": kind, "entries": collected}
        return {"kind": kind, "artifact": save(kind, data), "bytes_limit": MAX_BYTES}
    finally:
        if active:
            try:
                client.command(active, timeout=5)
            except Exception:
                pass
        client.close()


@server.tool()
def cdp_set_file(target_id: str, selector: str, file_path: str) -> dict:
    """Set a file input on a dedicated loopback page. Call only with user authorization."""
    from browser_artifacts import ROOT
    if os.environ.get("ASTHENOS_CDP_DEDICATED") != "1":
        raise ValueError("Dedicated debugging browser required")
    url = target_url(target_id)
    page = next(t for t in targets() if t.get("id") == target_id)
    location = urllib.parse.urlsplit(page.get("url", ""))
    if location.scheme not in ("http", "https") or location.hostname not in ("127.0.0.1", "::1"):
        raise ValueError("File inputs are restricted to loopback pages")
    raw = Path(file_path)
    path = raw if raw.is_absolute() else ROOT / raw
    resolved = path.resolve(strict=True)
    if (path != resolved or not resolved.is_relative_to(ROOT) or
            any(p.startswith(".") for p in resolved.relative_to(ROOT).parts) or
            any(p.lower() in {"credentials", "secrets", "auth.json"} for p in resolved.relative_to(ROOT).parts) or
            resolved.suffix.lower() in {".key", ".pem", ".p12"} or not resolved.is_file() or
            resolved.stat().st_nlink != 1 or resolved.stat().st_size > MAX_BYTES):
        raise ValueError("Choose a non-hidden regular workspace file without links")
    client = CDP(url)
    try:
        root = client.command("DOM.getDocument")["root"]["nodeId"]
        node = client.command("DOM.querySelector", {"nodeId": root, "selector": selector})["nodeId"]
        if not node:
            raise ValueError("File input not found")
        origin = client.command("Runtime.evaluate", {"expression": "location.origin", "returnByValue": True})
        current = urllib.parse.urlsplit(origin.get("result", {}).get("value", ""))
        if current.scheme not in ("http", "https") or current.hostname not in ("127.0.0.1", "::1"):
            raise ValueError("Page navigated away from loopback")
        client.command("DOM.setFileInputFiles", {"nodeId": node, "files": [str(resolved)]})
        return {"set": True, "file": str(resolved)}
    finally:
        client.close()


if __name__ == "__main__":
    server.run(transport="stdio")
