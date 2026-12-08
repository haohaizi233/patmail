from pathlib import Path

from patmail_desktop.bootstrap.backend import DesktopBackend


def test_automatic_download_is_opt_in_and_respects_failure_backoff(tmp_path: Path, monkeypatch) -> None:
    backend = DesktopBackend(tmp_path)
    calls = []
    monkeypatch.setattr(backend, "_check", lambda: {"state": "UPDATE_AVAILABLE"})

    def refuse(progress):
        calls.append("download")
        raise ValueError("no trusted manifest")

    monkeypatch.setattr(backend, "_download", refuse)
    assert backend.invoke("auto_cycle", {})["state"] == "UPDATE_AVAILABLE"
    assert calls == []
    backend.configure_settings({"autoDownload": True})
    result = backend.invoke("auto_cycle", {})
    assert result["state"] == "FAILED"
    assert backend.invoke("auto_cycle", {})["state"] == "WAITING_FOR_RETRY"
    assert calls == ["download"]
