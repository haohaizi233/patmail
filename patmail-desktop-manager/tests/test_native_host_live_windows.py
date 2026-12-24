"""Live Windows Native Messaging host <-> Named Pipe server E2E test (R212).

Spawns the real `native_host/main.py` subprocess over stdin/stdout with 4-byte
little-endian length-prefixed Protocol v2 frames, backed by a real Windows
NamedPipeServer and DesktopTelemetryStore inside an isolated temp directory
(including a Chinese-character path).
"""

from __future__ import annotations

import json
import struct
import subprocess
import sys
import threading
import uuid
from pathlib import Path
from typing import Any

import pytest

from patmail_desktop.infrastructure.browser import NamedPipeServer
from patmail_desktop.telemetry.store import DesktopTelemetryStore

EXT_ID = "abcdefghijklmnopabcdefghijklmnop"
ORIGIN = f"chrome-extension://{EXT_ID}/"


def _frame(msg: dict[str, object]) -> bytes:
    raw = json.dumps(msg, separators=(",", ":")).encode("utf-8")
    return struct.pack("<I", len(raw)) + raw


def _read_frame(data: bytes, offset: int = 0) -> tuple[dict[str, Any], int]:
    (size,) = struct.unpack_from("<I", data, offset)
    offset += 4
    obj = json.loads(data[offset : offset + size].decode("utf-8"))
    return obj, offset + size


@pytest.mark.skipif(sys.platform != "win32", reason="Windows Named Pipe live host test")
def test_live_windows_native_host_roundtrip_and_chinese_path(tmp_path: Path) -> None:
    store = DesktopTelemetryStore(tmp_path / "遥测镜像目录" / "telemetry")
    pipe_name = rf"\\.\pipe\patmail_native_live_{uuid.uuid4().hex[:10]}"

    def handle(req: dict[str, object]) -> dict[str, object]:
        cmd = req.get("command")
        if cmd == "hello":
            return {"ok": True, "protocolVersion": 2, "sessionNonce": "nonce-live-1"}
        if cmd == "telemetry_append_batch":
            events = req.get("events")
            return store.append_batch(
                str(req.get("extensionId", EXT_ID)), events if isinstance(events, list) else []
            )
        if cmd == "telemetry_query_status":
            return store.query_status()
        return {"ok": False, "error": "unsupported_command"}

    server = NamedPipeServer(handle, pipe_name=pipe_name)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        # Inject pipe name into a tiny runner invoking real native_host.main()
        runner = (
            "import sys, patmail_desktop.infrastructure.browser as b, native_host.main as nh; "
            f"orig = b.NamedPipeTransport; b.NamedPipeTransport = lambda *a, **k: orig(pipe_name={pipe_name!r}); "
            "raise SystemExit(nh.main())"
        )
        sample_event = {
            "schemaVersion": 1,
            "eventId": "ev-win-live-1",
            "installationId": "inst-win-live",
            "sequence": 1,
            "eventType": "workflow.completed",
            "occurredAt": "2026-12-25T04:00:00Z",
        }
        stream_in = b"".join(
            [
                _frame({"protocolVersion": 2, "requestId": "req-1", "command": "hello"}),
                _frame(
                    {
                        "protocolVersion": 2,
                        "requestId": "req-2",
                        "command": "telemetry_append_batch",
                        "events": [sample_event],
                    }
                ),
                # Duplicate batch -> idempotent!
                _frame(
                    {
                        "protocolVersion": 2,
                        "requestId": "req-3",
                        "command": "telemetry_append_batch",
                        "events": [sample_event],
                    }
                ),
                _frame({"protocolVersion": 2, "requestId": "req-4", "command": "telemetry_query_status"}),
            ]
        )
        proc = subprocess.run(
            [sys.executable, "-c", runner, ORIGIN],
            input=stream_in,
            capture_output=True,
            timeout=15,
            check=False,
        )
        assert proc.returncode == 0, f"stderr={proc.stderr.decode(errors='replace')}"

        off = 0
        r1, off = _read_frame(proc.stdout, off)
        r2, off = _read_frame(proc.stdout, off)
        r3, off = _read_frame(proc.stdout, off)
        r4, off = _read_frame(proc.stdout, off)
        assert off == len(proc.stdout)

        assert r1["payload"]["ok"] is True
        assert r2["payload"]["ok"] is True and r2["payload"]["newCount"] == 1
        assert (
            r3["payload"]["ok"] is True
            and r3["payload"]["newCount"] == 0
            and r3["payload"]["duplicateCount"] == 1
        )
        assert r4["payload"]["ok"] is True and r4["payload"]["mirroredCount"] == 1

        # Verify invalid origin is strictly rejected (exit code 2)
        bad = subprocess.run(
            [sys.executable, "-m", "native_host.main", "https://evil.example/"],
            input=b"",
            capture_output=True,
            timeout=10,
            check=False,
        )
        assert bad.returncode == 2
    finally:
        server.stop()
        thread.join(timeout=3)
