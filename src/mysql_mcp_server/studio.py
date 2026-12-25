"""Local, explicitly launched configuration UI. Never mounted on an MCP transport."""

from __future__ import annotations

import argparse
import asyncio
import hmac
import json
import os
import secrets
import sys
import threading
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Sequence

from . import server
from .audit import build_audit_context, reset_audit_context, set_audit_context
from .config import ConnectionProfile, registry_from_document
from .credential_store import (
    CredentialProviderError,
    delete_keyring_password,
    set_keyring_password,
)
from .errors import QueryFailure
from .runtime import SshTunnelManager, close_runtime_resources
from .studio_metrics import monitor
from .studio_store import (
    Document,
    MAX_FILE,
    StudioError,
    StudioStore,
    _parse,
    _public,
    _require,
    validate,
)

ASSETS = {
    "/": ("index.html", "text/html"),
    "/studio.js": ("studio.js", "text/javascript"),
    "/studio.css": ("studio.css", "text/css"),
}


def _credentials(profile: ConnectionProfile, params: Document) -> Document:
    profile.invalidate_cached_credential()
    action = params.get("operation", "status")
    if action == "status":
        try:
            profile.resolve_password()
        except ValueError:
            return {"ready": False}
        return {"ready": True}
    _require(
        profile.credential_provider == "keyring"
        and profile.credential_service == "readonly-db-mcp",
        "仅管理 readonly-db-mcp 凭据库，其他服务请使用本机凭据管理器。",
    )
    args = (profile.credential_service, profile.credential_ref)
    try:
        if action == "set":
            value = params.get("secret", "")
            _require(
                isinstance(value, str) and 0 < len(value) <= 16384, "请输入有效密码"
            )
            set_keyring_password(*args, value)
        elif action == "delete":
            _require(params.get("confirm") == profile.name, "请确认要删除的凭据")
            delete_keyring_password(*args)
        else:
            raise StudioError("无法识别的凭据操作")
    except CredentialProviderError as exc:
        raise StudioError("系统凭据库操作失败，请检查系统权限与凭据状态。") from exc
    return {"ready": action == "set"}


class Studio:
    def __init__(self, path: Path):
        self.store = StudioStore(path)
        self.probe_lock = threading.Lock()

    def dispatch(self, action: str, params: Document) -> Document:
        store = self.store
        if action == "state":
            return {
                **store.state(),
                "python": sys.executable,
                "windows": os.name == "nt",
            }
        if action == "import":
            return {"config": store.import_toml(params.get("text", ""))}
        if action == "backup":
            data = store.backup(params)
            return {
                "config": _public(_parse(data)),
                "backupRevision": store.revision(data),
            }
        if action in ("save", "restore"):
            saved = store.save(params, restore=action == "restore")
            return {**saved, "python": sys.executable, "windows": os.name == "nt"}
        if action in ("validate", "resolve"):
            _, registry = store.candidate(params)
            if action == "validate":
                return {"default": registry.default}
            try:
                target = registry.resolve(
                    params.get("connection") or None, params.get("database") or None
                )
            except ValueError as exc:
                raise StudioError(str(exc)) from exc
            ssh = target.profile.ssh
            return {
                "connection": target.profile.name,
                "database": target.database,
                "host": ssh.remote_host if ssh.enabled else target.profile.host,
                "port": ssh.remote_port if ssh.enabled else target.profile.port,
                "routed": target.route_applied,
                "ssh": ssh.enabled,
            }
        if action not in {"monitor", "credentials", "ssh", "check"}:
            raise StudioError("未找到该操作", 404)
        name = params.get("connection", "")
        _require(isinstance(name, str) and name, "请明确选择已保存的连接")
        doc = _parse(store.checked(params))
        if action == "monitor":
            registry = registry_from_document(doc, source="studio")
            _require(name in registry.profiles, "请先保存有效连接")
            return monitor(store.path, registry.profiles[name])
        # Probes and credential operations only run on the saved, validated snapshot.
        if not self.probe_lock.acquire(blocking=False):
            raise StudioError("另一个诊断正在运行，请稍后重试。", 409)
        try:
            registry = validate(_parse(store.checked(params)))
            _require(name in registry.profiles, "请先保存有效连接")
            profile = registry.profiles[name]
            if action == "credentials":
                return _credentials(profile, params)
            if action == "ssh":
                _require(profile.ssh.enabled, "请先启用 SSH")
                manager = SshTunnelManager()
                try:
                    endpoint = manager.endpoint(profile)
                    return {"port": endpoint.port}
                except (OSError, RuntimeError, ValueError) as exc:
                    raise StudioError(
                        "SSH 隧道未建立。请检查 ssh 命令、主机信任、端口和密钥。"
                    ) from exc
                finally:
                    manager.close_all()
            try:
                context = build_audit_context(
                    params.get("audit"),
                    request_id=uuid.uuid4().hex,
                    operation="studio_check",
                )
                token = set_audit_context(context)
                try:
                    result = asyncio.run(
                        server.check_connection(connection=name, registry=registry)
                    )
                    return json.loads(result[0].text)
                finally:
                    reset_audit_context(token)
                    close_runtime_resources()
            except QueryFailure as exc:
                raise StudioError(f"连接检查失败 · {exc.payload['code']}") from exc
            except (ValueError, OSError, RuntimeError) as exc:
                raise StudioError(
                    "检查失败，请核对凭据、SSH、TLS 与必填审计信息。"
                ) from exc
        finally:
            self.probe_lock.release()


class StudioHTTP(ThreadingHTTPServer):
    def __init__(self, path: Path, port: int):
        self.app = Studio(path)
        self.token = secrets.token_urlsafe(32)
        super().__init__(("127.0.0.1", port), Handler)
        self.authority = f"127.0.0.1:{self.server_port}"
        self.origin = f"http://{self.authority}"


class Handler(BaseHTTPRequestHandler):
    server: StudioHTTP

    def setup(self) -> None:
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, format: str, *args: Any) -> None:
        pass  # Never log URLs, authorization, request bodies or local paths.

    def _send(self, status: int, data: bytes, mime: str = "application/json") -> None:
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        )
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def _json(self, data: Document, status: int = 200) -> None:
        self._send(status, json.dumps(data, allow_nan=False).encode())

    def do_GET(self) -> None:
        if self.headers.get("Host") != self.server.authority or self.path not in ASSETS:
            self._json({}, 404)
            return
        name, mime = ASSETS[self.path]
        self._send(
            200, (Path(__file__).with_name("studio_ui") / name).read_bytes(), mime
        )

    def do_POST(self) -> None:
        if (
            self.headers.get("Host") != self.server.authority
            or self.headers.get("Origin") != self.server.origin
            or not hmac.compare_digest(
                self.headers.get("Authorization", "").encode(),
                f"Bearer {self.server.token}".encode(),
            )
            or not self.path.startswith("/api/")
        ):
            self._json(
                {"error": "会话无效。请使用启动时的完整链接重新打开工作台。"}, 403
            )
            return
        try:
            size = int(self.headers.get("Content-Length", "-1"))
            _require(
                not self.headers.get("Transfer-Encoding")
                and 0 < size <= MAX_FILE * 3
                and self.headers.get_content_type() == "application/json",
                "请求大小或格式无效",
            )
            params = json.loads(self.rfile.read(size))
            _require(isinstance(params, dict))
            self._json(self.server.app.dispatch(self.path[5:], params))
        except StudioError as exc:
            self._json({"error": str(exc)}, exc.status)
        except (ValueError, KeyError, TypeError, RecursionError, OverflowError):
            self._json({"error": "无效的配置或请求数据，请检查输入。"}, 400)
        except OSError:
            self._json({"error": "本机文件读写失败，请核对文件及目录权限。"}, 500)
        except Exception:
            self._json({"error": "操作未完成，请检查本机配置。"}, 500)


def studio_main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(
        prog="readonly-db-mcp studio",
        description="Open the local MySQL MCP configuration workbench",
    )
    parser.add_argument(
        "--profiles-file",
        default=os.getenv("MYSQL_PROFILES_FILE")
        or os.getenv("MYSQL_CONNECTIONS_FILE")
        or "~/.config/readonly-db-mcp/mysql-connections.toml",
        help="TOML file to manage",
    )
    parser.add_argument(
        "--port", type=int, default=0, help="Loopback port, default is automatic"
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        help="Print the private address without opening it",
    )
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535:
        parser.error("Invalid port")
    try:
        with StudioHTTP(Path(args.profiles_file), args.port) as http:
            url = f"{http.origin}/#{http.token}"
            print(
                f"MySQL MCP Studio (private, Ctrl+C to stop)\n{url}",
                file=sys.stderr,
                flush=True,
            )
            if not args.no_browser:
                threading.Thread(
                    target=webbrowser.open, args=(url,), daemon=True
                ).start()
            http.serve_forever()
    except KeyboardInterrupt:
        pass
    except (OSError, StudioError):
        print(
            "Studio could not start. Check the port and TOML file path.",
            file=sys.stderr,
        )
        return 1
    finally:
        close_runtime_resources()
    return 0
