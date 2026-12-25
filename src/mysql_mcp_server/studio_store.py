"""Revision-checked, comment-preserving editor for a single local TOML file."""

from __future__ import annotations

import hashlib
import math
import os
import re
import time
import tomllib
from copy import deepcopy
from pathlib import Path
from typing import Any

import tomlkit

from .config import (
    ConnectionRegistry,
    PROFILE_NAME_PATTERN,
    _INT_LIMITS,
    _SSH_INT_LIMITS,
    registry_from_document,
)
from .studio_metrics import atomic_write, storage

MAX_FILE = 1024 * 1024
BACKUP = re.compile(r"backup-\d{15,22}\.toml")
STRINGS = {
    "description",
    "host",
    "user",
    "database",
    "password_env",
    "credential_provider",
    "credential_ref",
    "credential_service",
    "ssl_mode",
    "ssl_ca",
    "result_format",
    "charset",
    "collation",
    "sql_mode",
    "audit_log_file",
    "audit_hmac_key_env",
}
LISTS = {
    "allowed_databases",
    "allowed_functions",
    "mask_columns",
    "audit_required_context",
}
FLAGS = {
    "audit_enabled",
    "audit_fsync",
    "audit_fail_closed",
    "allow_system_databases",
    "raise_on_warnings",
    "use_pure",
}
FLOATS = {"credential_cache_seconds", "credential_timeout_seconds"}
FIELDS = STRINGS | LISTS | FLAGS | FLOATS | set(_INT_LIMITS) | {"ssh"}
SSH_STRINGS = {"host", "user", "key_path", "remote_host"}
SSH_FIELDS = SSH_STRINGS | set(_SSH_INT_LIMITS) | {"enabled", "startup_timeout"}
Document = dict[str, Any]


class StudioError(ValueError):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _require(ok: Any, message: str = "配置格式无效") -> None:
    if not ok:
        raise StudioError(message)


def _read(path: Path) -> bytes:
    _require(path.is_file() and not path.is_symlink(), "文件不存在或不是普通文件")
    with path.open("rb") as stream:
        data = stream.read(MAX_FILE + 1)
    _require(len(data) <= MAX_FILE, "配置超过 1 MiB 上限")
    return data


def _parse(data: bytes) -> Document:
    try:
        return tomllib.loads(data.decode("utf-8-sig"))
    except (ValueError, RecursionError) as exc:
        raise StudioError("无法解析 TOML，请检查 UTF-8 编码和语法。") from exc


def _locked(p: Document) -> bool:
    return (
        "password" in p
        or "credential_command" in p
        or str(p.get("credential_provider", "")).strip().lower() == "command"
    )


def _public(doc: Document, *, importing: bool = False) -> Document:
    """Only supported settings enter the UI. Never return raw files or command arguments."""
    profiles = doc.get("connections", {})
    _require(isinstance(profiles, dict), "connections 必须是表")
    _require(isinstance(doc.get("default", ""), str), "default 必须是连接名")
    visible: Document = {}
    if importing:
        _require(
            not set(doc) - {"connections", "routes", "default"},
            "导入文件含不支持的顶层配置",
        )
    for name, p in profiles.items():
        _require(isinstance(p, dict), "连接配置必须是表")
        if importing:
            _require(
                not _locked(p),
                "不导入明文密码或外部命令。请先改用环境变量或系统凭据库。",
            )
            _require(not set(p) - FIELDS, f"{name} 含未支持的字段，请先核对原文件")
        shown = {k: v for k, v in p.items() if k in FIELDS and k != "ssh"}
        # Use the same spelling as the runtime for the UI, leaving untouched
        # TOML values and comments in their original form on disk.
        for field in ("credential_provider", "ssl_mode", "result_format"):
            if isinstance(shown.get(field), str):
                value = shown[field]
                if field == "credential_provider":
                    value = value.strip()
                shown[field] = value.upper() if field == "ssl_mode" else value.lower()
        if "ssh" in p:
            _require(isinstance(p["ssh"], dict), "ssh 必须是表")
            if importing:
                _require(not set(p["ssh"]) - SSH_FIELDS, "SSH 含未支持的配置")
            shown["ssh"] = {k: v for k, v in p["ssh"].items() if k in SSH_FIELDS}
        # Malformed TOML fields can themselves contain arbitrary tables.
        # Only expose scalars and lists of strings, even in a backup preview.
        for section in (shown, shown.get("ssh", {})):
            for field, value in section.items():
                if field == "ssh":
                    continue
                _require(
                    type(value) in (str, int, bool)
                    or (type(value) is float and math.isfinite(value))
                    or (
                        field in LISTS
                        and isinstance(value, list)
                        and all(isinstance(v, str) for v in value)
                    ),
                    f"{field} 类型错误，请检查 TOML",
                )
        visible[name] = shown
    routes = doc.get("routes", {})
    _require(isinstance(routes, dict), "routes 必须是表")
    for group, entries in routes.items():
        _require(isinstance(entries, dict), "路由必须是表")
        for target in entries.values():
            _require(
                isinstance(target, dict)
                and set(target) == {"connection", "database"}
                and all(isinstance(v, str) for v in target.values()),
                "路由须包含 connection 和 database",
            )
    return {
        "default": doc.get("default", next(iter(profiles), "")),
        "connections": visible,
        "routes": routes,
    }


def _fields(p: Document, *, ssh: bool = False) -> None:
    keys = SSH_FIELDS if ssh else FIELDS
    _require(isinstance(p, dict) and not set(p) - keys, "包含不支持的配置项")
    for key, value in p.items():
        if key == "ssh":
            _fields(value, ssh=True)
            continue
        if key in LISTS:
            valid = isinstance(value, list) and all(isinstance(x, str) for x in value)
        elif key in FLAGS or key == "enabled":
            valid = type(value) is bool
        elif key in FLOATS or key == "startup_timeout":
            valid = type(value) in (int, float)
        elif key in _INT_LIMITS or key in _SSH_INT_LIMITS:
            valid = type(value) is int
        else:
            valid = isinstance(value, str) and "\x00" not in value
        _require(valid, f"{key} 类型错误")
    if ssh and p.get("enabled"):
        _require(
            all(p.get(k, "").strip() for k in ("host", "user", "key_path")),
            "SSH 需要跳板机、用户与私钥路径",
        )
        _require(
            re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", p["user"]), "SSH 用户名无效"
        )
        for k in ("host", "remote_host"):
            host = p.get(k, "localhost")
            _require(
                re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9._-]*|\[[0-9a-fA-F:]+\]", host),
                "SSH 主机地址无效",
            )
    if not ssh:
        _require(p.get("host", "localhost").strip(), "主机地址不能为空")
        _require(p.get("user", "").strip(), "用户名不能为空")
        if p.get("credential_provider") == "keyring":
            _require("password_env" not in p, "请选择一种凭据来源")


def validate(doc: Document) -> ConnectionRegistry:
    clean = _public(doc)
    _require(clean["connections"], "至少保留一个连接")
    _require(
        isinstance(clean["default"], str) and clean["default"] in clean["connections"],
        "请选择有效的默认连接",
    )
    for name, profile in clean["connections"].items():
        _require(
            PROFILE_NAME_PATTERN.fullmatch(name),
            "连接名称仅支持英文、数字、点、下划线和短横线",
        )
        try:
            _fields(profile)
        except StudioError as exc:
            raise StudioError(f"{name} · {exc}") from exc
    registry = registry_from_document(doc, source="studio")
    if registry.errors:
        raise StudioError(" / ".join(registry.errors.values()))
    return registry


def _update(table: Any, before: Document, after: Document) -> None:
    """Patch edited keys only. Keep comments, table layout, and private settings."""
    for key in before.keys() - after.keys():
        del table[key]
    for key, value in after.items():
        if key in before and before[key] == value:
            continue
        if isinstance(value, dict) and key in before:
            _update(table[key], before[key], value)
        else:
            table[key] = value


def _render(data: bytes, draft: Document) -> tuple[bytes, ConnectionRegistry]:
    raw = _parse(data)
    before = _public(raw)
    _require(isinstance(draft, dict) and set(draft) == set(before))
    _require(isinstance(draft["connections"], dict))
    _require(_public(draft) == draft, "仅支持工作台中列出的字段")
    for name, profile in draft["connections"].items():
        _fields(profile)
        original = raw.get("connections", {}).get(name, {})
        if _locked(original):
            _require(
                profile == before["connections"][name],
                "含命令或明文密码的连接只支持查看和删除",
            )
        else:
            _require(
                profile.get("credential_provider") in (None, "keyring"),
                "只允许环境变量或系统凭据库",
            )
        audit_path = profile.get("audit_log_file")
        if audit_path and audit_path != original.get("audit_log_file"):
            _require(
                Path(audit_path).suffix.lower() == ".jsonl"
                and Path(audit_path).is_absolute(),
                "新增审计文件请使用 .jsonl 绝对路径",
            )
    base = deepcopy(before)
    if "default" not in raw and (
        not data or next(iter(draft["connections"]), "") != before["default"]
    ):
        base.pop("default")
    for key in ("routes", "connections"):
        if key not in raw and draft[key]:
            base.pop(key)
    try:
        doc = tomlkit.parse(data.decode("utf-8-sig"))
        _update(doc, base, draft)
        encoded = tomlkit.dumps(doc).encode("utf-8")
    except Exception as exc:
        raise StudioError("无法安全修改这份 TOML，请检查表结构。") from exc
    _require(len(encoded) <= MAX_FILE, "修改后的文件超过 1 MiB")
    parsed = _parse(encoded)
    _require(_public(parsed) == draft, "序列化前后配置不一致，已取消写入")
    return encoded, validate(parsed)


class StudioStore:
    def __init__(self, path: Path):
        self.path = path.expanduser().resolve()
        _require(self.path.suffix.lower() == ".toml", "请选择 .toml 配置文件")
        self.directory = storage(self.path)

    def read(self) -> bytes:
        return _read(self.path) if self.path.exists() else b""

    def revision(self, data: bytes) -> str:
        return hashlib.sha256(data).hexdigest()

    def state(self) -> Document:
        data = self.read()
        errors: list[str] = []
        recovery = False
        try:
            doc = _parse(data)
            public = _public(doc)
        except StudioError as exc:
            # File syntax errors should not make earlier backups inaccessible.
            errors.append(str(exc))
            doc = {}
            public = _public({})
            recovery = True
        if data and not recovery:
            try:
                validate(doc)
            except StudioError as exc:
                errors.append(str(exc))
        return {
            "path": str(self.path),
            "revision": self.revision(data),
            "config": public,
            "recovery": recovery,
            "locked": [k for k, p in doc.get("connections", {}).items() if _locked(p)],
            "override": os.getenv("MYSQL_DEFAULT_CONNECTION") or "",
            "backups": sorted(
                (
                    p.name
                    for p in self.directory.glob("backup-*.toml")
                    if BACKUP.fullmatch(p.name) and not p.is_symlink()
                ),
                reverse=True,
            ),
            "errors": errors,
            "limits": _INT_LIMITS,
            "sshLimits": _SSH_INT_LIMITS,
        }

    def checked(self, params: Document) -> bytes:
        data = self.read()
        if params.get("revision") != self.revision(data):
            raise StudioError("配置文件已变化，请重新读取并合并修改。", 409)
        return data

    def candidate(self, params: Document) -> tuple[bytes, ConnectionRegistry]:
        return _render(self.checked(params), params.get("config", {}))

    def import_toml(self, text: str) -> Document:
        _require(
            isinstance(text, str) and len(text.encode()) <= MAX_FILE,
            "导入文件过大或无效",
        )
        doc = _parse(text.encode())
        public = _public(doc, importing=True)
        validate(public)
        return public

    def backup(self, params: Document) -> bytes:
        name = params.get("backup", "")
        _require(isinstance(name, str) and BACKUP.fullmatch(name), "备份编号无效")
        data = _read(self.directory / name)
        _require(
            params.get("backupRevision", self.revision(data)) == self.revision(data),
            "备份已变化",
        )
        return data

    def save(self, params: Document, *, restore: bool = False) -> Document:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.directory.mkdir(mode=0o700, exist_ok=True)
        lock = self.directory / "write.lock"
        try:
            lock.touch(exist_ok=False)
        except FileExistsError as exc:
            raise StudioError("另一个工作台正在写入，请稍后重试。", 409) from exc
        try:
            previous = self.checked(params)
            if restore:
                _require("backupRevision" in params, "请先预览备份")
                data = self.backup(params)
                validate(_parse(data))
            else:
                data, _ = _render(previous, params.get("config", {}))
            if previous != data:
                if previous:
                    atomic_write(
                        self.directory / f"backup-{time.time_ns()}.toml", previous
                    )
                self.checked(params)
                atomic_write(self.path, data)
            return self.state()
        finally:
            lock.unlink(missing_ok=True)
