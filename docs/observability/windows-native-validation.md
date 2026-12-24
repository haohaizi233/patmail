# Windows Native Messaging Validation Report (R212)

## Live Windows Verification Completed
- Script: `patmail-desktop-manager/scripts/verify-native-mirror.ps1`
- Live E2E test: `patmail-desktop-manager/tests/test_native_host_live_windows.py`
- Executed on: **Windows (`win32`, Python 3.13.14, pytest 9.2.0)**
- Verified:
  1. Real Windows `NamedPipeServer` backed by `DesktopTelemetryStore` in an isolated Chinese-character directory (`遥测镜像目录/telemetry`).
  2. Real `native_host/main.py` subprocess exchanging 4-byte little-endian length-prefixed Protocol v2 frames over `stdin`/`stdout`.
  3. `hello` handshake -> `telemetry_append_batch` (`newCount == 1`) -> duplicate `telemetry_append_batch` (`newCount == 0`, `duplicateCount == 1`) -> `telemetry_query_status` (`mirroredCount == 1`).
  4. Invalid origin (`https://evil.example/`) rejected with exit code `2`.
- Result: **2/2 passed in 3.31s** (`test_native_host_live_windows.py` + `test_desktop_telemetry.py`).
