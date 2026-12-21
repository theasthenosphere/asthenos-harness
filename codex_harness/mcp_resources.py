#!/usr/bin/env python3
"""Read MCP resources through explicitly approved local server configurations."""
from __future__ import annotations
import asyncio
import json
import os
from pathlib import Path
import re

from mcp import ClientSession, StdioServerParameters, types
from mcp.client.stdio import stdio_client
from mcp.server.fastmcp import FastMCP

server = FastMCP("asthenos-mcp-resources")
CONFIG = Path(os.environ.get("ASTHENOS_MCP_RESOURCE_CONFIG", str(Path.home() / ".config/asthenos/codex-mcp-resources.json")))


def config_for(name: str) -> dict:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", name):
        raise ValueError("Invalid server name")
    if not CONFIG.is_file():
        raise ValueError("Create an operator-approved MCP resource configuration first")
    cfg = json.loads(CONFIG.read_text()).get("servers", {}).get(name)
    if not cfg or not isinstance(cfg.get("command"), str) or not isinstance(cfg.get("args", []), list):
        raise ValueError("Server is not approved in the resource configuration")
    if not Path(cfg["command"]).is_absolute():
        raise ValueError("Use an absolute executable path")
    return cfg


def bounded(value):
    result = value.model_dump(mode="json", by_alias=True, exclude_none=True) if hasattr(value, "model_dump") else value
    if len(json.dumps(result).encode()) > 2_000_000:
        raise ValueError("MCP response exceeds 2 MB")
    return result


async def run(name: str, operation: str, uri: str = "") -> dict:
    cfg = config_for(name)
    if operation == "read" and not any(uri.startswith(p) and p for p in cfg.get("uri_prefixes", [])):
        raise ValueError("Resource URI is outside the approved prefixes")
    params = StdioServerParameters(command=cfg["command"], args=cfg.get("args", []),
                                    env=cfg.get("env"))
    async with asyncio.timeout(30):
        async with stdio_client(params) as (r, w):
            async with ClientSession(r, w) as session:
                init = await session.initialize()
                if operation == "read":
                    return bounded(await session.read_resource(uri))
                if operation == "events":
                    # Experimental MCP Events extension. Preserve the raw catalog and select push events.
                    events, cursor = [], None
                    for _ in range(20):
                        request = types.Request(method="events/list", params={"cursor": cursor} if cursor else {})
                        result = await session.send_request(request, types.Result)
                        data = bounded(result)
                        events.extend(e for e in data.get("events", []) if "push" in e.get("delivery", []))
                        cursor = data.get("nextCursor")
                        if not cursor:
                            break
                    if cursor:
                        raise ValueError("MCP event catalog exceeds pagination limit")
                    return {"events": events}
                if operation == "list":
                    if init.capabilities.resources is None:
                        return {"resources": [], "templates": [], "supported": False}
                    resources, templates = [], []
                    for method, key, out in ((session.list_resources, "resources", resources),
                                              (session.list_resource_templates, "resourceTemplates", templates)):
                        cursor = None
                        for _ in range(20):
                            page = bounded(await method(cursor=cursor))
                            out.extend(page.get(key, []))
                            cursor = page.get("nextCursor")
                            if not cursor:
                                break
                        if cursor:
                            raise ValueError("MCP resource catalog exceeds pagination limit")
                    return {"resources": resources, "templates": templates, "supported": True}
                raise ValueError("Unknown operation")


@server.tool()
async def mcp_resource_list(server_name: str) -> dict:
    """List resources and templates from an operator-approved MCP server."""
    return await run(server_name, "list")


@server.tool()
async def mcp_resource_read(server_name: str, uri: str) -> dict:
    """Read a resource within the server's approved URI prefixes."""
    return await run(server_name, "read", uri)


@server.tool()
async def mcp_event_list(server_name: str) -> dict:
    """List push events when the server supports the experimental MCP Events extension."""
    return await run(server_name, "events")


if __name__ == "__main__":
    server.run(transport="stdio")
