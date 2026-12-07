import hashlib
from pathlib import Path
from threading import Event

import httpx
import pytest

from patmail_desktop.infrastructure.downloads import DownloadManager


def test_download_hashes_then_atomically_publishes(tmp_path: Path) -> None:
    data = b"verified update"
    client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, content=data)))
    target = tmp_path / "update.zip"
    result = DownloadManager(client_factory=lambda: client).download(
        "https://example.test/update.zip", target, hashlib.sha256(data).hexdigest(), len(data)
    )
    assert result.read_bytes() == data
    assert not target.with_suffix(".zip.part").exists()


def test_bad_hash_keeps_destination_unpublished(tmp_path: Path) -> None:
    client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, content=b"bad")))
    target = tmp_path / "update.zip"
    with pytest.raises(ValueError, match="SHA-256"):
        DownloadManager(retries=0, client_factory=lambda: client).download("https://e.test", target, "0" * 64)
    assert not target.exists()


def test_cancel_stops_download(tmp_path: Path) -> None:
    event = Event()
    event.set()
    client = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, content=b"data")))
    with pytest.raises(InterruptedError):
        DownloadManager(client_factory=lambda: client).download(
            "https://e.test", tmp_path / "a.zip", "0" * 64, cancel=event
        )


def test_resume_requires_strong_validator_and_exact_range(tmp_path: Path) -> None:
    package = b"Patmail"
    target = tmp_path / "update.zip"
    target.with_suffix(".zip.part").write_bytes(package[:3])
    target.with_suffix(".zip.part.etag").write_text('"same"', encoding="ascii")

    def respond(request: httpx.Request) -> httpx.Response:
        assert request.headers["range"] == "bytes=3-"
        assert request.headers["if-range"] == '"same"'
        return httpx.Response(
            206, content=package[3:], headers={"ETag": '"same"', "Content-Range": "bytes 3-6/7"}
        )

    def client() -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(respond))

    assert (
        DownloadManager(client_factory=client)
        .download(
            "https://example.test/update.zip", target, hashlib.sha256(package).hexdigest(), len(package)
        )
        .read_bytes()
        == package
    )


def test_asset_redirect_cannot_downgrade_https(tmp_path: Path) -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        assert request.url.scheme == "https"
        return httpx.Response(302, headers={"Location": "http://example.test/update.zip"})

    with pytest.raises(ValueError, match="requires HTTPS"):
        DownloadManager(client_factory=lambda: httpx.Client(transport=httpx.MockTransport(respond))).download(
            "https://example.test/update.zip",
            tmp_path / "update.zip",
            "0" * 64,
        )
