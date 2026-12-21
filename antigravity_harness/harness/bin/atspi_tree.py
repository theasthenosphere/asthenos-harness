#!/usr/bin/env python3
"""atspi_tree.py — Lightweight Linux AT-SPI2 desktop accessibility inspector.

Lets agents inspect live desktop application windows and widget trees over D-Bus
without guessing pixel coordinates blindly.
"""
from __future__ import annotations

import argparse
import json
import sys

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, GLib


def _safe_str(fn, default: str = "") -> str:
    try:
        return fn() or default
    except (GLib.Error, RuntimeError, TypeError, AttributeError):
        return default


def _walk(node: Atspi.Accessible, depth: int, max_depth: int, max_nodes: list[int]) -> dict | None:
    if max_nodes[0] <= 0:
        return None
    max_nodes[0] -= 1
    role = _safe_str(node.get_role_name, "unknown")
    name = _safe_str(node.get_name, "")
    entry: dict[str, object] = {"role": role, "name": name}
    if depth < max_depth:
        children = []
        try:
            count = node.get_child_count()
        except (GLib.Error, RuntimeError, AttributeError):
            count = 0
        for i in range(min(count, 60)):
            if max_nodes[0] <= 0:
                break
            try:
                child = node.get_child_at_index(i)
            except (GLib.Error, RuntimeError, AttributeError):
                child = None
            if child is not None:
                c = _walk(child, depth + 1, max_depth, max_nodes)
                if c is not None:
                    children.append(c)
        if children:
            entry["children"] = children
    return entry


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Inspect Linux AT-SPI2 accessible apps and widgets.")
    ap.add_argument("--apps", action="store_true", help="List accessible top-level applications.")
    ap.add_argument("--app", help="Filter by substring match on application name.")
    ap.add_argument("--max-depth", type=int, default=3, help="Tree traversal depth (default: 3).")
    ap.add_argument("--max-nodes", type=int, default=200, help="Node cap per matched app (default: 200).")
    args = ap.parse_args(argv)

    desktop = Atspi.get_desktop(0)
    apps = []
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        aname = _safe_str(app.get_name, "<unnamed>")
        if args.apps and not args.app:
            apps.append({"index": i, "name": aname, "windows": app.get_child_count()})
        elif not args.app or args.app.lower() in aname.lower():
            budget = [args.max_nodes]
            tree = _walk(app, 0, args.max_depth, budget)
            if tree:
                apps.append(tree)
    json.dump(apps, sys.stdout, indent=2)
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
