import json
import re
import struct
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any, BinaryIO

MAX_MESSAGE = 64 * 1024
ALLOWED = {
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


def read_message(stream: BinaryIO) -> dict[str, Any] | None:
    header = stream.read(4)
    if not header:
        return None
    if len(header) != 4:
        raise ValueError("truncated native message header")
    size = struct.unpack("<I", header)[0]
    if size == 0 or size > MAX_MESSAGE:
        raise ValueError("invalid native message size")
    payload = stream.read(size)
    if len(payload) != size:
        raise ValueError("truncated native message")
    value = json.loads(payload)
    if not isinstance(value, dict) or value.get("command") not in ALLOWED:
        raise ValueError("unsupported native message")
    return value


def write_message(stream: BinaryIO, message: dict[str, Any]) -> None:
    payload = json.dumps(message, separators=(",", ":")).encode("utf-8")
    if not payload or len(payload) > MAX_MESSAGE:
        raise ValueError("native response exceeds limit")
    stream.write(struct.pack("<I", len(payload)) + payload)
    stream.flush()


def dispatch(
    request: dict[str, Any], pipe_request: Callable[[dict[str, Any]], dict[str, Any]]
) -> dict[str, Any]:
    return pipe_request(request)


def main() -> int:
    import sys

    from patmail_desktop.infrastructure.browser import NamedPipeTransport

    origin = re.fullmatch(r"chrome-extension://([a-p]{32})/", sys.argv[1] if len(sys.argv) > 1 else "")
    if origin is None:
        return 2
    transport = NamedPipeTransport()
    try:
        while (request := read_message(sys.stdin.buffer)) is not None:
            request["extensionId"] = origin[1]
            request_id = request.get("requestId")
            if (
                request.get("protocolVersion") not in {1, 2}
                or not isinstance(request_id, str)
                or len(request_id) > 64
            ):
                return 2
            try:
                response = dispatch(request, transport.request)
            except Exception:
                response = {"ok": False, "error": "desktop_unavailable"}
            write_message(
                sys.stdout.buffer,
                {
                    "protocolVersion": request["protocolVersion"],
                    "requestId": request_id,
                    "messageType": request["command"] + "_result",
                    "timestamp": datetime.now(UTC).isoformat(),
                    "payload": response,
                },
            )
        return 0
    except Exception:
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
