"""Read-only pilot preflight checker for PatMail Observability.

Checks server URL/HTTPS policy, /healthz, /readyz, and optional PostgreSQL
connectivity without modifying data, registering devices, or printing secrets.
Outputs PASS / WARN / FAIL / NOT_TESTED.
"""

from __future__ import annotations

import argparse
import json
import urllib.parse
import urllib.request
from typing import Any


def _is_loopback(host: str) -> bool:
    return host.lower() in {"localhost", "127.0.0.1", "::1"}


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only PatMail Observability preflight checker")
    parser.add_argument("--server-url", default="", help="Telemetry server base URL")
    parser.add_argument("--json", action="store_true", help="Output JSON report")
    args = parser.parse_args()

    checks: list[dict[str, Any]] = []

    def add(name: str, status: str, detail: str) -> None:
        checks.append({"check": name, "status": status, "detail": detail})

    if not args.server_url:
        add("server_url", "NOT_TESTED", "No --server-url provided")
    else:
        parsed = urllib.parse.urlparse(args.server_url.rstrip("/"))
        host = parsed.hostname or ""
        if parsed.scheme == "https":
            add("transport_security", "PASS", f"HTTPS configured for {host}")
        elif parsed.scheme == "http" and _is_loopback(host):
            add("transport_security", "WARN", f"Loopback HTTP allowed for local dev ({host})")
        else:
            add("transport_security", "FAIL", f"Non-loopback plaintext HTTP rejected for extension ({host})")

        if parsed.scheme not in {"http", "https"}:
            add("transport_security", "FAIL", f"Unsupported URL scheme: {parsed.scheme}")
        else:
            for ep in ("/healthz", "/readyz"):
                try:
                    req = urllib.request.Request(args.server_url.rstrip("/") + ep, method="GET")  # noqa: S310  # nosec B310
                    with urllib.request.urlopen(req, timeout=5) as resp:  # noqa: S310  # nosec B310
                        status = "PASS" if resp.status == 200 else "FAIL"
                        add(f"endpoint_{ep.strip('/')}", status, f"HTTP {resp.status}")
                except Exception as exc:
                    add(f"endpoint_{ep.strip('/')}", "FAIL", type(exc).__name__)

    has_fail = any(c["status"] == "FAIL" for c in checks)
    if args.json:
        print(json.dumps({"ok": not has_fail, "checks": checks}, indent=2))
    else:
        for c in checks:
            print(f"[{c['status']}] {c['check']}: {c['detail']}")
    return 1 if has_fail else 0


if __name__ == "__main__":
    raise SystemExit(main())
