import pytest
from ipc import invoke


def test_requires_explicit_identity():
    for channel, actor, session in [("", "codex", "s1"), ("test", "codex", ""), ("../test", "codex", "s1")]:
        with pytest.raises(ValueError):
            invoke(channel, actor, session, "read", [])


def test_channel_binding_and_peek(tmp_path, monkeypatch):
    import subprocess, sys
    from ipc import COLLAB
    monkeypatch.setenv("AGENT_CHANNELS", str(tmp_path))
    subprocess.run([sys.executable, str(COLLAB), "channel", "open", "test-pair",
                    "--as", "codex", "--peer", "opencode", "--session", "session-1"],
                   capture_output=True, text=True, check=True)
    assert "0 new message" in invoke("test-pair", "codex", "session-1", "read", ["--as=codex", "--peek"])
    with pytest.raises(ValueError, match="REFUSED"):
        invoke("test-pair", "codex", "wrong-session", "read", ["--as=codex", "--peek"])
    assert not list(tmp_path.rglob("codex.json"))


def test_post_only_to_bound_channel(tmp_path, monkeypatch):
    import subprocess, sys
    from ipc import COLLAB, ipc_post, ipc_peek
    monkeypatch.setenv("AGENT_CHANNELS", str(tmp_path))
    subprocess.run([sys.executable, str(COLLAB), "channel", "open", "test-pair",
                    "--as", "codex", "--peer", "opencode", "--session", "session-1"],
                   capture_output=True, text=True, check=True)
    with pytest.raises(ValueError, match="REFUSED"):
        ipc_post("test-pair", "codex", "wrong-session", "opencode", "test", "hello")
    assert "test" in ipc_post("test-pair", "codex", "session-1", "opencode", "test", "hello")
    with pytest.raises(ValueError, match="Legacy"):
        ipc_peek("geode", "codex", "session-1")
