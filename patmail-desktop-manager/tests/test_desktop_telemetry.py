from __future__ import annotations

from pathlib import Path

from patmail_desktop.telemetry.store import DesktopTelemetryStore


def test_desktop_telemetry_store_idempotent_append_and_status(tmp_path: Path) -> None:
    store = DesktopTelemetryStore(tmp_path / "telemetry")
    event = {
        "schemaVersion": 1,
        "eventId": "ev-desktop-1",
        "installationId": "inst-1",
        "sequence": 1,
        "eventType": "workflow.completed",
        "occurredAt": "2026-12-24T04:00:00Z",
    }

    r1 = store.append_batch("abcdefghijklmnopabcdefghijklmnop", [event])
    assert r1["ok"] is True
    assert r1["newCount"] == 1
    assert r1["duplicateCount"] == 0

    r2 = store.append_batch("abcdefghijklmnopabcdefghijklmnop", [event])
    assert r2["ok"] is True
    assert r2["newCount"] == 0
    assert r2["duplicateCount"] == 1

    status = store.query_status()
    assert status["ok"] is True
    assert status["mirroredCount"] == 1
