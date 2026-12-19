import io
import json
import struct
import sys
from threading import Event, Thread
from time import sleep
from uuid import uuid4

import pytest

from native_host.main import MAX_MESSAGE, read_message
from patmail_desktop.infrastructure.browser import (
    DesktopBrowserCoordinator,
    NamedPipeServer,
    NamedPipeTransport,
)


def frame(value):
    payload = json.dumps(value).encode()
    return struct.pack("<I", len(payload)) + payload


def test_native_protocol_rejects_unlisted_command():
    with pytest.raises(ValueError, match="unsupported"):
        read_message(io.BytesIO(frame({"command": "execute", "script": "x"})))


def test_native_protocol_rejects_oversized_frame():
    with pytest.raises(ValueError, match="size"):
        read_message(io.BytesIO(struct.pack("<I", MAX_MESSAGE + 1)))


def test_browser_prepare_fails_closed_without_business_admission():
    coordinator = DesktopBrowserCoordinator(Transport({"ok": True}), "fixed-id")
    with pytest.raises(RuntimeError, match="admission"):
        coordinator.prepare("txn-1")


def test_browser_health_requires_business_ready_and_matching_version():
    coordinator = DesktopBrowserCoordinator(Transport({"ok": True, "idle": True}), "fixed-id")
    coordinator.prepare("txn-1")
    assert not coordinator.healthy("1.2.3")


class Transport:
    def __init__(self, response):
        self.response = response

    def request(self, _message):
        return self.response


@pytest.mark.skipif(sys.platform != "win32", reason="uses actual Windows named pipe")
def test_windows_pipe_returns_response_without_request_fields():
    address = rf"\\.\pipe\Patmail-Test-{uuid4().hex}"
    accepted = Event()

    def handle(request):
        accepted.set()
        return {"ok": request["command"] == "hello", "idle": False}

    server = NamedPipeServer(handle, address)
    worker = Thread(target=server.serve_forever, daemon=True)
    worker.start()
    transport = NamedPipeTransport(address)
    for _ in range(50):
        try:
            result = transport.request({"command": "hello"})
            break
        except OSError:
            sleep(0.02)
        except Exception as error:
            if getattr(error, "winerror", None) != 2:
                raise
            sleep(0.02)
    else:
        pytest.fail("named pipe did not accept a connection")
    assert result == {"ok": True, "idle": False}
    assert accepted.is_set()
    server.stop()
