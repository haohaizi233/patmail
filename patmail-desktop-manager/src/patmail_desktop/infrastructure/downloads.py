"""Bounded HTTPS assets and resumable verified downloads."""

import os
import re
import shutil
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path
from threading import Event, Lock

import httpx

from patmail_desktop.infrastructure.security import assert_regular_path, digest_file

Progress = Callable[[int, int, float], None]


@contextmanager
def https_asset(
    client: httpx.Client,
    url: str,
    headers: Mapping[str, str] | None = None,
) -> Iterator[httpx.Response]:
    target = httpx.URL(url)
    original_origin = (target.scheme, target.host, target.port)
    for _ in range(6):
        if target.scheme != "https" or not target.host or target.userinfo or target.fragment:
            raise ValueError("asset requires HTTPS without embedded credentials")
        outgoing = dict(headers or {})
        if (target.scheme, target.host, target.port) != original_origin:
            outgoing = {field: value for field, value in outgoing.items() if field.lower() != "authorization"}
        with client.stream("GET", target, headers=outgoing, follow_redirects=False) as response:
            if response.is_redirect:
                target = target.join(response.headers["location"])
                continue
            yield response
            return
    raise ValueError("too many asset redirects")


class DownloadManager:
    def __init__(
        self,
        *,
        timeout: float = 60,
        max_bytes: int = 256 * 1024 * 1024,
        retries: int = 3,
        client_factory: Callable[[], httpx.Client] | None = None,
    ) -> None:
        self.timeout, self.max_bytes, self.retries = timeout, max_bytes, retries
        self.client_factory = client_factory or (lambda: httpx.Client(timeout=self.timeout))
        self._active = 0
        self._active_lock = Lock()

    def active_count(self) -> int:
        """Downloads currently in flight — the business-admission source."""
        with self._active_lock:
            return self._active

    def download(
        self,
        url: str,
        destination: Path,
        expected_sha256: str,
        expected_size: int | None = None,
        progress: Progress | None = None,
        cancel: Event | None = None,
        *,
        request_headers: Mapping[str, str] | None = None,
    ) -> Path:
        with self._active_lock:
            self._active += 1
        try:
            return self._download(
                url,
                destination,
                expected_sha256,
                expected_size,
                progress,
                cancel,
                request_headers=request_headers,
            )
        finally:
            with self._active_lock:
                self._active -= 1

    def _download(
        self,
        url: str,
        destination: Path,
        expected_sha256: str,
        expected_size: int | None = None,
        progress: Progress | None = None,
        cancel: Event | None = None,
        *,
        request_headers: Mapping[str, str] | None = None,
    ) -> Path:
        destination.parent.mkdir(parents=True, exist_ok=True)
        part = destination.with_suffix(destination.suffix + ".part")
        metadata = destination.with_suffix(destination.suffix + ".part.etag")
        for path in (destination, part, metadata):
            assert_regular_path(path, missing_ok=True)
        if expected_size is not None and (expected_size <= 0 or expected_size > self.max_bytes):
            raise ValueError("download exceeds configured size limit")
        maximum = expected_size if expected_size is not None else self.max_bytes
        for attempt in range(self.retries + 1):
            if cancel and cancel.is_set():
                raise InterruptedError("download paused")
            offset = part.stat().st_size if part.is_file() else 0
            if shutil.disk_usage(destination.parent).free < maximum - offset + 1024 * 1024:
                raise OSError("insufficient disk space for download")
            etag = (
                metadata.read_text(encoding="ascii")
                if metadata.is_file() and metadata.stat().st_size < 4096
                else ""
            )
            headers = {**(request_headers or {}), "Accept-Encoding": "identity"}
            if not 0 < offset < maximum or not etag.startswith('"') or not etag.endswith('"'):
                offset = 0
            if offset:
                headers.update({"Range": f"bytes={offset}-", "If-Range": etag})
            try:
                with self.client_factory() as client, https_asset(client, url, headers) as response:
                    if response.status_code == 416 and offset:
                        metadata.unlink(missing_ok=True)
                        raise httpx.ReadError("resume range unavailable")
                    response.raise_for_status()
                    response_etag = response.headers.get("etag", "")
                    if response.status_code == 206:
                        match = re.fullmatch(
                            r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("content-range", "")
                        )
                        if not offset or response_etag != etag or not match:
                            metadata.unlink(missing_ok=True)
                            raise httpx.ReadError("resume validator or range mismatch")
                        first, last, length = map(int, match.groups())
                        if (
                            first != offset
                            or last != length - 1
                            or length > maximum
                            or (expected_size is not None and length != maximum)
                        ):
                            metadata.unlink(missing_ok=True)
                            raise httpx.ReadError("resume range outside expected resource")
                    elif response.status_code == 200:
                        offset = 0
                    else:
                        raise ValueError("unexpected asset response")
                    if response.headers.get("content-encoding", "identity").lower() != "identity":
                        raise ValueError("unexpected encoded download")
                    done = offset
                    started = time.monotonic()
                    with part.open("ab" if offset else "wb") as stream:
                        if not offset:
                            metadata.unlink(missing_ok=True)
                            if response_etag.startswith('"') and response_etag.endswith('"'):
                                metadata.write_text(response_etag, encoding="ascii")
                        for chunk in response.iter_bytes(128 * 1024):
                            if cancel and cancel.is_set():
                                raise InterruptedError("download paused")
                            done += len(chunk)
                            if done > maximum:
                                raise ValueError("download exceeds declared size")
                            stream.write(chunk)
                            if progress:
                                progress(
                                    done,
                                    expected_size or 0,
                                    (done - offset) / max(time.monotonic() - started, 0.001),
                                )
                        stream.flush()
                        os.fsync(stream.fileno())
                if expected_size is not None and part.stat().st_size != expected_size:
                    raise httpx.ReadError("download size mismatch")
                if digest_file(part) != expected_sha256:
                    raise ValueError("download SHA-256 mismatch")
                part.replace(destination)
                metadata.unlink(missing_ok=True)
                return destination
            except ValueError:
                part.unlink(missing_ok=True)
                metadata.unlink(missing_ok=True)
                raise
            except (httpx.TransportError, httpx.HTTPStatusError) as error:
                if isinstance(error, httpx.HTTPStatusError) and error.response.status_code not in (
                    429,
                    500,
                    502,
                    503,
                    504,
                ):
                    raise
                if attempt == self.retries:
                    raise
                delay = min(2**attempt, 8)
                if cancel is None:
                    time.sleep(delay)
                elif cancel.wait(delay):
                    raise InterruptedError("download paused") from None
        raise RuntimeError("download attempts exhausted")
