"""Offline integration coverage of the isolated local Studio."""

import json
import os
import threading
import time
import tomllib
from dataclasses import replace
from http.client import HTTPConnection
from unittest.mock import patch

import pytest

from mysql_mcp_server import server
from mysql_mcp_server.audit import AuditWriteError, JsonlAuditSink
from mysql_mcp_server.config import load_connection_registry, registry_from_document
from mysql_mcp_server.errors import QueryFailure
from mysql_mcp_server.results import QueryResult
from mysql_mcp_server.studio import Studio, StudioError, StudioHTTP
from mysql_mcp_server.studio_metrics import Metrics, monitor, storage

BASE = """# keep this
default = "dev"
[connections.dev]
user = "reader"
database = "app"
allowed_databases = ["app","second"]
port = 3306  # custom port
password_env = "STUDIO_FAKE"
"""


@pytest.fixture
def app(tmp_path, monkeypatch):
    monkeypatch.delenv("MYSQL_DEFAULT_CONNECTION", raising=False)
    path = tmp_path / "profiles.toml"
    path.write_text(BASE, encoding="utf8")
    return Studio(path)


def test_new_file_copy_and_delete(tmp_path):
    app = Studio(tmp_path / "nested" / "test.toml")
    s = app.dispatch("state", {})
    s["config"] = app.dispatch("import", {"text": BASE})["config"]
    assert not app.store.path.exists()
    s = app.dispatch("save", s)
    assert not s["backups"]
    profiles = s["config"]["connections"]
    profiles["new.db"] = {**profiles["dev"], "database": "second"}
    del profiles["dev"]
    s["config"]["default"] = "new.db"
    s = app.dispatch("save", s)
    assert list(s["config"]["connections"]) == ["new.db"]
    assert len(s["backups"]) == 1
    if os.name != "nt":
        assert not app.store.path.stat().st_mode & 0o077


def test_hot_reload_preserves_comments_and_restore(app, monkeypatch):
    path = app.store.path
    monkeypatch.setenv("MYSQL_PROFILES_FILE", str(path))
    assert load_connection_registry().get().port == 3306
    initial = path.read_bytes()
    state = app.dispatch("state", {})
    state["config"]["connections"]["dev"]["port"] = 4406
    assert app.dispatch("validate", state) == {"default": "dev"}
    assert path.read_bytes() == initial
    saved = app.dispatch("save", state)
    assert load_connection_registry().get().port == 4406
    assert "4406  # custom port" in path.read_text()
    assert path.read_text().startswith("# keep this")
    saved["backup"] = saved["backups"][0]
    preview = app.dispatch("backup", saved)
    assert preview["config"]["connections"]["dev"]["port"] == 3306
    saved.update(preview)
    restored = app.dispatch("restore", saved)
    assert path.read_bytes() == initial
    assert len(restored["backups"]) == 2
    assert load_connection_registry().get().port == 3306


def test_no_clobber_external_change_or_backup(app):
    s = app.store.state()
    s["config"]["connections"]["dev"]["port"] = 3307
    saved = app.store.save(s)
    with pytest.raises(StudioError) as conflict:
        app.store.save(s)
    assert conflict.value.status == 409
    saved["backup"] = saved["backups"][0]
    saved.update(app.dispatch("backup", saved))
    (app.store.directory / saved["backup"]).write_text(BASE + "# altered")
    with pytest.raises(StudioError, match="备份已变化"):
        app.dispatch("restore", saved)
    with pytest.raises(StudioError):
        app.dispatch("backup", {"backup": "../profiles.toml"})
    assert "3307" in app.store.path.read_text()


def test_failed_write_and_lock_leave_original(app):
    s = app.store.state()
    before = app.store.path.read_bytes()
    s["config"]["connections"]["dev"]["port"] = 3307
    with (
        patch(
            "mysql_mcp_server.studio_store.atomic_write",
            side_effect=OSError("disk full"),
        ),
        pytest.raises(OSError),
    ):
        app.store.save(s)
    assert app.store.path.read_bytes() == before
    (app.store.directory / "write.lock").touch()
    with pytest.raises(StudioError, match="正在写入"):
        app.store.save(s)


def test_recover_broken_external_edit_from_history(app):
    state = app.store.state()
    initial = app.store.path.read_bytes()
    state["config"]["connections"]["dev"]["port"] = 3307
    app.store.save(state)
    app.store.path.write_bytes(b"[broken toml")
    data = app.store.state()
    assert data["recovery"] and data["backups"]
    data["backup"] = data["backups"][0]
    data.update(app.dispatch("backup", data))
    app.dispatch("restore", data)
    assert app.store.path.read_bytes() == initial


def test_fail_closed_syncs_start_before_mysql_access(app):
    p = registry_from_document(tomllib.loads(BASE), source="test").get()
    p = replace(
        p,
        audit_fail_closed=True,
        audit_log_file=str(app.store.path.with_suffix(".jsonl")),
    )
    sink = JsonlAuditSink()
    with patch("mysql_mcp_server.audit.os.fsync") as sync:
        sink.write(p, {"status": "started"})
        sink.write(p, {"status": "success"})
        sync.assert_called_once()
        sync.side_effect = OSError("sync failed")
        with pytest.raises(AuditWriteError):
            sink.write(p, {"status": "started"})


@pytest.mark.asyncio
async def test_conflicting_sample_target_rejected_before_routing():
    args = {"table_name": "alias_a.orders"}
    with patch.object(server, "load_connection_registry") as registry:
        with pytest.raises(ValueError, match="must agree"):
            await server._tool_get_table_sample(
                "get_table_sample", args, "shared", "alias_b"
            )
        registry.assert_not_called()


@pytest.mark.parametrize(
    "change",
    [
        {"port": 0},
        {"port": True},
        {"max_rows": 3000},
        {"max_rows": None},
        {"database": "other"},
        {"allowed_databases": "app"},
        {"ssl_mode": "VERIFY_CA"},
        {"ssh": {"enabled": True}},
        {"credential_command": ["blocked"]},
        {"password": "blocked"},
        {"credential_provider": "command"},
        {"credential_provider": "keyring", "credential_ref": "ref"},
        {"audit_fail_closed": True},
        {"audit_log_file": "other.toml"},
        {"arbitrary": "x"},
    ],
)
def test_reject_invalid_before_write(app, change):
    state = app.store.state()
    before = app.store.path.read_bytes()
    state["config"]["connections"]["dev"].update(change)
    with pytest.raises(StudioError):
        app.dispatch("save", state)
    assert app.store.path.read_bytes() == before


def test_invalid_default_no_substitution(monkeypatch):
    monkeypatch.setenv("MYSQL_DEFAULT_CONNECTION", "missing")
    registry = registry_from_document(tomllib.loads(BASE), source="test")
    assert registry.default is None
    with pytest.raises(ValueError):
        registry.resolve()
    assert registry.resolve("dev").database == "app"


def test_explicit_empty_default_cannot_select_first_profile(app):
    registry = registry_from_document(
        {**tomllib.loads(BASE), "default": ""}, source="test"
    )
    with pytest.raises(ValueError, match="Select a valid connection explicitly"):
        registry.resolve()
    assert registry.resolve("dev").database == "app"


def test_effective_values_and_forwarding_match_runtime(app):
    app.store.path.write_text(
        BASE + """
ssl_mode = "disabled"
result_format = "JSON"
[connections.dev.ssh]
enabled = true
host = "jump"
user = "reader"
key_path = "fake_key"
remote_host = "mysql.internal"
remote_port = 3308
""",
        encoding="utf-8",
    )
    state = app.store.state()
    p = state["config"]["connections"]["dev"]
    assert p["ssl_mode"] == "DISABLED" and p["result_format"] == "json"
    result = app.dispatch("resolve", state)
    assert result["ssh"] and (result["host"], result["port"]) == (
        "mysql.internal",
        3308,
    )
    p["description"] = "new"
    app.store.save(state)
    assert 'ssl_mode = "disabled"' in app.store.path.read_text()


@pytest.mark.parametrize(
    "extra",
    [
        'description = { password = "hidden-invalid-field" }',
        'mask_columns = [{ password = "hidden-invalid-field" }]',
        "credential_cache_seconds = nan",
        "database = 2025-01-01",
    ],
)
def test_unsafe_structure_uses_recovery_view(app, extra):
    app.store.path.write_text(BASE + extra)
    result = app.dispatch("state", {})
    assert result["recovery"]
    assert "hidden-invalid-field" not in json.dumps(result, allow_nan=False)


def test_snapshot_hides_password_and_command_and_unknown_fields(app):
    secret = "not-for-the-browser"
    raw = BASE + f"""
extra_setting = "{secret}"
[connections.old]
user = "x"
password = "{secret}"
[connections.vault]
user = "y"
credential_provider = "command"
credential_command = ["external","{secret}"]
"""
    app.store.path.write_text(raw)
    saved = app.dispatch("state", {})
    assert secret not in json.dumps(saved)
    assert set(saved["locked"]) == {"old", "vault"}
    with pytest.raises(StudioError):
        app.dispatch("import", {"text": raw})
    saved["config"]["connections"]["dev"]["max_rows"] = 125
    app.dispatch("save", saved)
    assert app.store.path.read_text().count(secret) == 3
    saved = app.store.state()
    saved["config"]["connections"]["old"]["host"] = "other"
    with pytest.raises(StudioError):
        app.dispatch("save", saved)


def test_routes_follow_saved_whitelist_and_can_be_removed(app):
    s = app.store.state()
    s.update(connection="shared", database="logical")
    s["config"]["routes"] = {
        "shared": {"logical": {"connection": "dev", "database": "second"}}
    }
    target = app.dispatch("resolve", s)
    assert (
        target["routed"]
        and target["connection"] == "dev"
        and target["database"] == "second"
    )
    saved = app.dispatch("save", s)
    saved["config"]["routes"]["shared"]["logical"]["database"] = "denied"
    with pytest.raises(StudioError):
        app.dispatch("save", saved)
    saved["config"]["routes"] = {}
    assert not app.dispatch("save", saved)["config"]["routes"]


def test_keyring_and_ssh_not_automatic(app):
    s = app.store.state()
    p = s["config"]["connections"]["dev"]
    del p["password_env"]
    p.update(
        credential_provider="keyring",
        credential_ref="demo",
        ssh={
            "enabled": True,
            "host": "jump.example",
            "user": "demo",
            "key_path": "fake_key",
        },
    )
    with (
        patch("mysql_mcp_server.studio.SshTunnelManager") as manager,
        patch("mysql_mcp_server.studio.set_keyring_password") as write,
        patch("mysql_mcp_server.studio.delete_keyring_password") as delete,
    ):
        saved = app.dispatch("save", s)
        saved["connection"] = "dev"
        manager.assert_not_called()
        write.assert_not_called()
        manager.return_value.endpoint.return_value.port = 5111
        assert app.dispatch("ssh", saved) == {"port": 5111}
        manager.return_value.close_all.assert_called_once()
        saved.update(operation="set", secret="sample")
        assert app.dispatch("credentials", saved) == {"ready": True}
        write.assert_called_once_with("readonly-db-mcp", "demo", "sample")
        saved["operation"] = "delete"
        with pytest.raises(StudioError):
            app.dispatch("credentials", saved)
        saved["confirm"] = "dev"
        app.dispatch("credentials", saved)
        delete.assert_called_once_with("readonly-db-mcp", "demo")
        assert "sample" not in app.store.path.read_text()


def query_result(**kwargs):
    return QueryResult(
        "dev",
        "app",
        ["Grants"],
        [["GRANT SELECT ON app.* TO reader"]],
        0,
        kwargs.pop("truncated", False),
        1,
        "id",
        **kwargs,
    )


@pytest.mark.parametrize(
    "grants",
    [
        query_result(truncated=True),
        query_result(content_truncated=True),
        query_result(masked_columns=["Grants"]),
        QueryFailure("RESULT_TOO_LARGE", "large", "retry"),
    ],
)
def test_grant_incomplete_keeps_connection(app, grants):
    health = QueryResult(
        "dev",
        "app",
        ["version", "authenticated_user", "global_read_only"],
        [["8", "hidden@%", 0]],
        0,
        False,
        1,
        "id",
    )
    with patch.object(server, "execute_query", side_effect=[health, grants]) as call:
        r = app.dispatch("check", {**app.store.state(), "connection": "dev"})
    assert (
        call.call_args_list[0].kwargs["registry"]
        is call.call_args_list[1].kwargs["registry"]
    )
    assert r["ok"] and "hidden@" not in str(r)
    a = r["read_only_assessment"]
    assert a["assessment_complete"] is False and a["account_select_only"] is None
    assert a["defense_in_depth"] is None and a["warning"]


def test_diagnostics_do_not_expose_failures_or_swallow_timeouts(app):
    for error in [
        QueryFailure("QUERY_TIMEOUT", "secret", "secret"),
        ValueError("secret"),
    ]:
        with (
            patch.object(server, "execute_query", side_effect=[query_result(), error]),
            pytest.raises(StudioError) as caught,
        ):
            app.dispatch("check", {**app.store.state(), "connection": "dev"})
        assert "secret" not in str(caught.value)


def test_metrics_publish_snapshot_and_audit_filter(app, monkeypatch):
    f = app.store.path.with_suffix(".jsonl")
    p = app.store.state()
    p["config"]["connections"]["dev"]["audit_log_file"] = str(f)
    app.store.save(p)
    entry = dict(
        event="mysql_read_query",
        connection="dev",
        status="success",
        timestamp="2026-01-01T00:00:00Z",
        duration_ms=42,
        row_count=1,
        actor="private",
        sql="never expose",
    )
    f.write_text(
        json.dumps(entry)
        + "\n"
        + json.dumps({**entry, "connection": "elsewhere"})
        + "\ninvalid"
    )
    profile = registry_from_document(
        tomllib.loads(app.store.path.read_text()), source="test"
    ).get()
    monkeypatch.setenv("MYSQL_PROFILES_FILE", str(app.store.path))
    monkeypatch.setenv("MYSQL_MCP_STUDIO_METRICS", "1")
    m = Metrics()
    m.start()
    try:
        limit = time.monotonic() + 3
        while (
            not monitor(app.store.path, profile)["processes"]
            and time.monotonic() < limit
        ):
            time.sleep(0.02)
        out = monitor(app.store.path, profile)
        assert out["processes"] == 1
        assert len(out["events"]) == 1 and out["events"][0]["duration_ms"] == 42
        assert "private" not in str(out) and "never expose" not in str(out)
        m.record("dev", "started", 0)
        m.record("dev", "success", 15)
        m.record("dev", "timeout", 27)
        with (
            patch(
                "mysql_mcp_server.studio_metrics.connection_pool_manager.counts",
                return_value={"dev": [(3, 1), (1, 1)]},
            ),
            patch(
                "mysql_mcp_server.studio_metrics.query_admission.counts",
                return_value={"dev": (2, 4)},
            ),
        ):
            assert m.snapshot()["profiles"]["dev"] == dict(
                active=2,
                queued=4,
                pools=2,
                open=4,
                idle=2,
                queries=2,
                failures=1,
                timeouts=1,
                duration_ms=42,
            )
    finally:
        m.stop()
    (storage(app.store.path) / "metrics-0.json").write_text('{"at":0,"profiles":{}}')
    assert not monitor(app.store.path, profile)["processes"]


def test_http_requires_local_host_origin_and_token(app):
    with StudioHTTP(app.store.path, 0) as http:
        worker = threading.Thread(target=http.serve_forever, daemon=True)
        worker.start()
        try:

            def request(path="/api/state", *, method="POST", overrides=None, data=None):
                headers = {
                    "Origin": http.origin,
                    "Authorization": f"Bearer {http.token}",
                    "Content-Type": "application/json",
                }
                client = HTTPConnection("127.0.0.1", http.server_port, timeout=4)
                client.request(
                    method,
                    path,
                    body=json.dumps(data or {}),
                    headers={**headers, **(overrides or {})},
                )
                reply = client.getresponse()
                body = reply.read()
                client.close()
                return reply, body

            for file in ["/", "/studio.css", "/studio.js"]:
                res, body = request(file, method="GET")
                assert (
                    res.status == 200
                    and http.token.encode() not in body
                    and len(body) > 150
                )
                assert "frame-ancestors 'none'" in res.getheader(
                    "Content-Security-Policy"
                )
                assert res.getheader("Cache-Control") == "no-store"
            assert request("/profiles.toml", method="GET")[0].status == 404
            for invalid in [
                {"Host": "localhost"},
                {"Origin": "null"},
                {"Origin": "https://example.com"},
                {"Authorization": ""},
            ]:
                assert request(overrides=invalid)[0].status == 403
            assert request("/api/not-an-action")[0].status == 404
            assert request(overrides={"Content-Type": "text/plain"})[0].status == 400
            state = json.loads(request()[1])
            state["config"]["connections"]["dev"]["max_rows"] = 88
            assert request("/api/save", data=state)[0].status == 200
            assert request("/api/save", data=state)[0].status == 409
            assert (
                tomllib.loads(app.store.path.read_text())["connections"]["dev"][
                    "max_rows"
                ]
                == 88
            )
        finally:
            http.shutdown()
            worker.join(timeout=4)
