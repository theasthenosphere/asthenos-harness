import json
import pytest
import opencode_bridge as bridge


def test_rejects_external_server(monkeypatch):
    for url in ["https://example.com:443", "http://127.0.0.1", "http://user@127.0.0.1:1234"]:
        monkeypatch.setenv("ASTHENOS_OPENCODE_URL", url)
        with pytest.raises(ValueError):
            bridge.request("/mcp")


def test_rename_requires_valid_id(monkeypatch):
    calls = []
    monkeypatch.setattr(bridge, "use_native_v2", lambda: False)
    monkeypatch.setattr(bridge, "request", lambda *args: calls.append(args) or {})
    with pytest.raises(ValueError):
        bridge.opencode_session_rename("../bad", "title")
    bridge.opencode_session_rename("ses_abc123", "New title")
    assert calls == [("/session/ses_abc123", "PATCH", {"title": "New title"})]


def test_sessions_filter_project(monkeypatch):
    root = str(bridge.ROOT)
    monkeypatch.setattr(bridge, "use_native_v2", lambda: True)
    monkeypatch.setattr(bridge, "native_request", lambda *a, **k: [
        {"id": "ses_a", "location": {"directory": "/other"}},
        {"id": "ses_b", "location": {"directory": root}}])
    assert json.loads(bridge.opencode_sessions()) == [{"id": "ses_b", "location": {"directory": root}}]
    monkeypatch.setattr(bridge, "use_native_v2", lambda: False)
    monkeypatch.setattr(bridge, "cli", lambda *a: json.dumps([
        {"id": "ses_a", "directory": "/other"}, {"id": "ses_b", "directory": root}]))
    assert json.loads(bridge.opencode_sessions()) == [{"id": "ses_b", "directory": root}]


def test_native_move_uses_v2_api(monkeypatch, tmp_path):
    calls = []
    monkeypatch.delenv("ASTHENOS_OPENCODE_URL", raising=False)
    monkeypatch.setenv("ASTHENOS_OPENCODE_MOVE_ROOTS", str(tmp_path))
    monkeypatch.setattr(bridge, "native_request", lambda *args: calls.append(args) or {})
    result = bridge.opencode_session_move("ses_test123", str(tmp_path))
    assert result["requested"]
    assert calls == [("/api/session/ses_test123/move", "POST", {"directory": str(tmp_path), "delivery": "queue"})]


def test_native_catalog(monkeypatch):
    monkeypatch.delenv("ASTHENOS_OPENCODE_URL", raising=False)
    monkeypatch.setattr(bridge, "native_request", lambda path: {"resources": [], "templates": []})
    assert bridge.opencode_resource_catalog() == {"resources": [], "templates": []}
