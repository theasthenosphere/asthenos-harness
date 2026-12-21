#!/usr/bin/env python3
"""Read-only analysis of exported browser diagnostics in the workspace."""
from __future__ import annotations
from collections import Counter
import json
import os
from pathlib import Path
import stat
from urllib.parse import urlsplit

from mcp.server.fastmcp import FastMCP

ROOT = Path(__file__).resolve().parents[1]
server = FastMCP("browser-artifacts")


def artifact(path: str) -> object:
    raw = Path(path)
    private = Path(os.environ.get("ASTHENOS_CDP_ARTIFACTS", str(Path.home() / ".local/share/asthenos/browser-diagnostics"))).resolve()
    p = raw if raw.is_absolute() else ROOT / raw
    resolved = p.resolve(strict=True)
    if not any(resolved.is_relative_to(base) for base in (ROOT, private)) or p != resolved:
        raise ValueError("Use a non-symlink path within Asthenosphere")
    base = ROOT if resolved.is_relative_to(ROOT) else private
    if any(part.startswith(".") for part in resolved.relative_to(base).parts):
        raise ValueError("Hidden paths are unavailable")
    info = resolved.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 64 * 1024 * 1024:
        raise ValueError("Expected a regular, single-linked file of at most 64 MiB")
    if resolved.suffix.lower() not in {".har", ".json", ".cpuprofile", ".heapsnapshot", ".trace"}:
        raise ValueError("Unsupported diagnostic file extension")
    with resolved.open(encoding="utf-8") as f:
        return json.load(f)


def clean_url(value: str) -> str:
    try:
        u = urlsplit(value)
        if u.scheme in ("http", "https", "file"):
            host = u.hostname or ""
            return (u.scheme + "://" + host + u.path)[:250]
    except ValueError:
        pass
    return value.split("?")[0].split("#")[0][:250]


def top(counter: Counter, limit: int) -> list:
    return [{"name": k, "value": v} for k, v in counter.most_common(max(1, min(limit, 100)))]


def har_summary(doc: dict, limit: int) -> dict:
    entries = doc["log"]["entries"]
    hosts, statuses = Counter(), Counter()
    slow = []
    total_ms = 0.0
    for e in entries:
        req, res = e.get("request", {}), e.get("response", {})
        url = clean_url(req.get("url", ""))
        hosts[urlsplit(url).hostname or "(unknown)"] += 1
        statuses[str(res.get("status", "unknown"))] += 1
        duration = max(0, float(e.get("time", 0)))
        total_ms += duration
        slow.append({"url": url, "ms": duration, "status": res.get("status")})
    return {"entries": len(entries), "sum_request_ms": total_ms, "hosts": top(hosts, limit),
            "statuses": dict(statuses), "slowest": sorted(slow, key=lambda x: x["ms"], reverse=True)[:max(1, min(limit, 100))]}


def trace_summary(doc: object, limit: int) -> dict:
    events = doc.get("traceEvents", []) if isinstance(doc, dict) else doc
    durations, counts = Counter(), Counter()
    long_tasks = []
    for event in events:
        if event.get("ph") != "X":
            continue
        name = str(event.get("name", "(unnamed)"))[:150]
        dur = max(0, float(event.get("dur", 0))) / 1000
        durations[name] += dur
        counts[name] += 1
        if dur >= 50 and name in {"RunTask", "ThreadControllerImpl::RunTask", "Task"}:
            long_tasks.append({"name": name, "ms": dur})
    return {"events": len(events), "inclusive_ms_by_name": top(durations, limit),
            "complete_events_by_name": top(counts, limit),
            "long_tasks": sorted(long_tasks, key=lambda x: x["ms"], reverse=True)[:max(1, min(limit, 100))],
            "note": "Inclusive durations may overlap."}


def cpu_summary(doc: dict, limit: int) -> dict:
    nodes = {n["id"]: n.get("callFrame", {}) for n in doc.get("nodes", [])}
    samples, deltas = doc.get("samples", []), doc.get("timeDeltas", [])
    if deltas and len(deltas) != len(samples):
        raise ValueError("Sample and time delta lengths differ")
    weights = Counter()
    for i, node in enumerate(samples):
        frame = nodes.get(node, {})
        name = str(frame.get("functionName") or "(anonymous)")[:150]
        url = clean_url(str(frame.get("url", "")))
        label = name + (" @ " + url if url else "")
        weights[label] += max(0, deltas[i]) / 1000 if deltas else 1
    return {"samples": len(samples), "unit": "self_ms" if deltas else "samples",
            "top": top(weights, limit)}


def heap_summary(doc: dict, limit: int) -> dict:
    meta = doc["snapshot"]["meta"]
    fields, types = meta["node_fields"], meta["node_types"]
    width = len(fields)
    ti, ni, si = (fields.index(n) for n in ("type", "name", "self_size"))
    type_names = types[ti]
    nodes, strings = doc["nodes"], doc["strings"]
    if not width or len(nodes) % width:
        raise ValueError("Invalid heap node array")
    sizes, counts = Counter(), Counter()
    for offset in range(0, len(nodes), width):
        kind = type_names[nodes[offset + ti]]
        name = str(strings[nodes[offset + ni]])[:150]
        label = str(kind) + ": " + name
        sizes[label] += nodes[offset + si]
        counts[str(kind)] += 1
    return {"nodes": len(nodes) // width, "self_bytes": sum(sizes.values()),
            "nodes_by_type": dict(counts), "top_self_bytes": top(sizes, limit),
            "note": "Self size excludes retained descendants."}


@server.tool()
def browser_diagnostics(path: str, limit: int = 20) -> dict:
    """Summarize an exported HAR, Chrome trace, CPU profile or V8 heap snapshot."""
    doc = artifact(path)
    if isinstance(doc, dict) and doc.get("kind") in {"network", "console"}:
        kind = doc["kind"]
        entries = doc.get("entries", [])
        return {"kind": kind, "count": len(entries), "entries": entries[:max(1, min(limit, 100))]}
    if isinstance(doc, dict) and "log" in doc and "entries" in doc["log"]:
        kind, result = "har", har_summary(doc, limit)
    elif isinstance(doc, dict) and "snapshot" in doc and "nodes" in doc:
        kind, result = "heap", heap_summary(doc, limit)
    elif isinstance(doc, dict) and "nodes" in doc and "samples" in doc:
        kind, result = "cpu", cpu_summary(doc, limit)
    elif isinstance(doc, list) or isinstance(doc, dict) and "traceEvents" in doc:
        kind, result = "trace", trace_summary(doc, limit)
    else:
        raise ValueError("Unrecognized diagnostic format")
    return {"kind": kind, **result}


if __name__ == "__main__":
    server.run(transport="stdio")
