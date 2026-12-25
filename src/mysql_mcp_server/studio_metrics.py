"""Optional local, per-process counters. No query text, users or database values."""

from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
import time
from collections import Counter
from contextlib import suppress
from pathlib import Path
from typing import Any

from .config import ConnectionProfile
from .runtime import connection_pool_manager, query_admission

logger = logging.getLogger(__name__)
COUNTERS = (
    "queries",
    "duration_ms",
    "failures",
    "timeouts",
    "active",
    "queued",
    "pools",
    "open",
    "idle",
)
STATUSES = {"started", "success", "timeout", "error", "cancelled", "denied"}


def storage(path: Path) -> Path:
    directory = path.with_name(f".{path.name}.studio")
    if directory.is_symlink():
        raise OSError("Unexpected Studio directory")
    return directory


def atomic_write(path: Path, data: bytes) -> None:
    """Stage on the same filesystem. mkstemp restricts access to the owner on POSIX."""
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=".studio-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temp)


class Metrics:
    def __init__(self) -> None:
        self.thread: threading.Thread | None = None
        self.stop_event = threading.Event()
        self.lock = threading.Lock()
        self.counters: dict[str, Counter[str]] = {}

    def record(self, name: str, status: str, duration_ms: int) -> None:
        if self.thread is None or status == "started":
            return
        with self.lock:
            stats = self.counters.setdefault(name, Counter())
            stats["queries"] += 1
            stats["duration_ms"] += duration_ms
            stats["failures"] += int(status != "success")
            stats["timeouts"] += int(status == "timeout")

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            result = {k: dict(v) for k, v in self.counters.items()}
        for key, (active, waiting) in query_admission.counts().items():
            result.setdefault(key, {}).update(active=active, queued=waiting)
        for key, pools in connection_pool_manager.counts().items():
            result.setdefault(key, {}).update(
                pools=len(pools),
                open=sum(p[0] for p in pools),
                idle=sum(p[1] for p in pools),
            )
        return {"at": time.time(), "profiles": result}

    def start(self) -> None:
        filename = os.getenv("MYSQL_PROFILES_FILE") or os.getenv(
            "MYSQL_CONNECTIONS_FILE"
        )
        if not filename or os.getenv("MYSQL_MCP_STUDIO_METRICS") != "1" or self.thread:
            return
        self.stop_event.clear()
        self.counters.clear()
        self.thread = threading.Thread(
            target=self._publish, args=(filename,), daemon=True
        )
        self.thread.start()

    def _publish(self, filename: str) -> None:
        try:
            directory = storage(Path(filename).expanduser().resolve())
            directory.mkdir(mode=0o700, exist_ok=True)
            path = directory / f"metrics-{os.getpid()}.json"
            try:
                while not self.stop_event.is_set():
                    atomic_write(path, json.dumps(self.snapshot()).encode())
                    self.stop_event.wait(2)
            finally:
                path.unlink(missing_ok=True)
        except OSError:
            logger.warning(
                "Studio metrics unavailable. Check the profile directory permissions."
            )

    def stop(self) -> None:
        if self.thread:
            self.stop_event.set()
            self.thread.join(timeout=3)
            if not self.thread.is_alive():
                self.thread = None


metrics = Metrics()


def _audit_tail(profile: ConnectionProfile) -> tuple[str, list[dict[str, Any]]]:
    if not profile.audit_enabled or not profile.audit_log_file:
        return "未配置文件审计", []
    path = Path(profile.audit_log_file).expanduser()
    events: list[dict[str, Any]] = []
    try:
        if not path.is_file():
            return "尚无日志文件", []
        with path.open("rb") as stream:
            stream.seek(max(0, os.fstat(stream.fileno()).st_size - 262144))
            lines = stream.read(262144).splitlines()
    except OSError:
        return "无法读取审计文件", []
    for line in reversed(lines):
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if (
            not isinstance(event, dict)
            or event.get("event") != "mysql_read_query"
            or event.get("connection") != profile.name
        ):
            continue
        stamp, status = event.get("timestamp"), event.get("status")
        if (
            not isinstance(stamp, str)
            or not isinstance(status, str)
            or status not in STATUSES
        ):
            continue
        events.append(
            {
                "timestamp": stamp[:30],
                "status": status,
                **{
                    key: event.get(key)
                    for key in ("duration_ms", "row_count")
                    if type(event.get(key)) is int
                },
            }
        )
        if len(events) == 50:
            break
    return "当前文件，最近 256 KiB 内最多 50 条", events


def monitor(path: Path, profile: ConnectionProfile) -> dict[str, Any]:
    totals = dict.fromkeys(COUNTERS, 0)
    count = 0
    for file in storage(path).glob("metrics-*.json"):
        try:
            if file.is_symlink() or not file.is_file() or file.stat().st_size > 1048576:
                continue
            data = json.loads(file.read_bytes())
            if not 0 <= time.time() - float(data["at"]) < 10:
                continue
            values = data["profiles"].get(profile.name, {})
            if not isinstance(values, dict):
                continue
            for key in COUNTERS:
                value = values.get(key)
                if type(value) is int and value >= 0:
                    totals[key] += value
            count += 1
        except (
            OSError,
            ValueError,
            KeyError,
            TypeError,
            AttributeError,
            OverflowError,
            RecursionError,
        ):
            continue
    audit, events = _audit_tail(profile)
    return {"processes": count, "totals": totals, "audit": audit, "events": events}
