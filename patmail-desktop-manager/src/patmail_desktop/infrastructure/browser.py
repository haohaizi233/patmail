"""Windows named-pipe transport/server, restricted to the current logon SID."""

import json
import struct
from collections.abc import Callable
from contextlib import suppress
from typing import Any

PIPE_NAME = r"\\.\pipe\PatMailDesktopManager-v1"
MAX_MESSAGE = 64 * 1024
COMMANDS = {
    "hello",
    "heartbeat",
    "status",
    "prepare",
    "reload",
    "restore",
    "poll_commands",
    "ack_command",
    "telemetry_append_batch",
    "telemetry_query_status",
    "telemetry_sync_request",
}


def _encode(value: dict) -> bytes:
    payload = json.dumps(value, separators=(",", ":")).encode("utf-8")
    if not payload or len(payload) > MAX_MESSAGE:
        raise ValueError("message exceeds limit")
    return struct.pack("<I", len(payload)) + payload


def _read(handle: int, win32file: Any) -> dict[str, Any]:
    def exact(count: int) -> bytes:
        data = bytearray()
        while len(data) < count:
            _, block = win32file.ReadFile(handle, count - len(data))
            if not block:
                raise ValueError("truncated pipe frame")
            data.extend(block)
        return bytes(data)

    header = exact(4)
    if len(header) != 4:
        raise ValueError("truncated frame header")
    size = struct.unpack("<I", header)[0]
    if size == 0 or size > MAX_MESSAGE:
        raise ValueError("invalid frame size")
    payload = exact(size)
    if len(payload) != size:
        raise ValueError("truncated frame")
    value = json.loads(payload)
    if not isinstance(value, dict):
        raise ValueError("invalid pipe message")
    return value


class NamedPipeTransport:
    def __init__(self, pipe_name: str = PIPE_NAME, timeout_ms: int = 1500):
        self.pipe_name = pipe_name
        self.timeout_ms = timeout_ms

    def request(self, message: dict) -> dict:
        if message.get("command") not in COMMANDS:
            raise ValueError("unsupported pipe command")
        try:
            import win32file
            import win32pipe
        except ImportError as exc:
            raise RuntimeError("Windows named-pipe transport requires pywin32") from exc
        win32pipe.WaitNamedPipe(self.pipe_name, self.timeout_ms)
        handle = win32file.CreateFile(
            self.pipe_name,
            win32file.GENERIC_READ | win32file.GENERIC_WRITE,
            0,
            None,
            win32file.OPEN_EXISTING,
            0,
            None,
        )
        try:
            win32file.WriteFile(int(handle), _encode(message))
            response = _read(int(handle), win32file)
            return response
        finally:
            handle.Close()


class NamedPipeServer:
    """Serve one request per connection; DACL grants access only to current user SID."""

    def __init__(self, handler: Callable[[dict], dict], pipe_name: str = PIPE_NAME):
        self.handler = handler
        self.pipe_name = pipe_name
        self._running = False

    def serve_forever(self) -> None:
        import pywintypes
        import win32api
        import win32file
        import win32pipe
        import win32security

        token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32security.TOKEN_QUERY)
        try:
            sid = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
        finally:
            close_fn = getattr(token, "Close", None)
            if callable(close_fn):
                close_fn()
            else:
                win32api.CloseHandle(int(token))
        descriptor = win32security.SECURITY_DESCRIPTOR()
        acl = win32security.ACL()
        acl.AddAccessAllowedAce(win32security.ACL_REVISION, 0x001F01FF, sid)
        descriptor.SetSecurityDescriptorDacl(True, acl, False)
        sa = pywintypes.SECURITY_ATTRIBUTES()
        sa.SECURITY_DESCRIPTOR = descriptor
        self._running = True
        while self._running:
            pipe = win32pipe.CreateNamedPipe(
                self.pipe_name,
                win32pipe.PIPE_ACCESS_DUPLEX | 0x00080000,
                win32pipe.PIPE_TYPE_BYTE | win32pipe.PIPE_READMODE_BYTE | win32pipe.PIPE_WAIT | 0x08,
                1,
                MAX_MESSAGE + 4,
                MAX_MESSAGE + 4,
                1000,
                sa,
            )
            try:
                try:
                    win32pipe.ConnectNamedPipe(int(pipe), None)
                except pywintypes.error as exc:
                    if exc.winerror != 535:
                        raise
                request = _read(int(pipe), win32file)
                if request.get("command") not in COMMANDS:
                    raise ValueError("unsupported command")
                response = self.handler(request)
                win32file.WriteFile(
                    int(pipe), _encode(response if isinstance(response, dict) else {"ok": False})
                )
                win32file.FlushFileBuffers(int(pipe))
            except Exception:
                with suppress(pywintypes.error):
                    win32file.WriteFile(int(pipe), _encode({"ok": False, "error": "request_rejected"}))
                    win32file.FlushFileBuffers(int(pipe))
            finally:
                with suppress(pywintypes.error):
                    win32pipe.DisconnectNamedPipe(int(pipe))
                pipe.Close()

    def stop(self) -> None:
        self._running = False


class DesktopBrowserCoordinator:
    """Gate updates on an explicit idle report; never infer readiness."""

    def __init__(self, transport, extension_id: str):
        self.transport = transport
        self.extension_id = extension_id
        self._prepared = False

    def prepare(self, transaction_id: str) -> None:
        response = self.transport.request(
            {"command": "prepare", "extensionId": self.extension_id, "transactionId": transaction_id}
        )
        if response.get("ok") is not True or response.get("idle") is not True:
            raise RuntimeError("browser business admission could not be established")
        self._prepared = True

    def reload(self, transaction_id: str) -> None:
        if (
            not self._prepared
            or self.transport.request(
                {"command": "reload", "extensionId": self.extension_id, "transactionId": transaction_id}
            ).get("ok")
            is not True
        ):
            raise RuntimeError("extension reload was not confirmed")

    def healthy(self, version: str) -> bool:
        response = self.transport.request({"command": "status", "extensionId": self.extension_id})
        return (
            self._prepared
            and response.get("ok") is True
            and response.get("version") == version
            and response.get("businessReady") is True
        )

    def restore(self, transaction_id: str) -> None:
        if (
            not self._prepared
            or self.transport.request(
                {"command": "restore", "extensionId": self.extension_id, "transactionId": transaction_id}
            ).get("ok")
            is not True
        ):
            raise RuntimeError("extension restore was not confirmed")
        self._prepared = False
