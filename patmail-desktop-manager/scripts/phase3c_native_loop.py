"""Phase 3C acceptance — the real Native Messaging loop (A14) and the
update/rollback matrix (T15–T17), on the real machine.

Everything below the extension is production code driven end to end:

* the real user-level Native Messaging registration (``native_host/register.py``),
* the real ``native_host/main.py`` spawned by Chrome over stdio,
* the real Windows named pipe and ``DesktopBackend.native_message`` handler,
* the real ``NativeSessions`` handshake/heartbeat/TTL machinery,
* the real admission chain (extension quiescence proof verified by
  ``NativeAckVerifier`` + desktop-side quiescence) and
* the real ``TransactionEngine`` journal, swap, health gate and rollback.

The extension side runs the *production* bridge (``extension_bridge/native-bridge.js``)
imported by a fixture service worker whose only fixture surface is the quiescence
sources (this fixture owns no WAL writers and no jobs). The fixture reports its
boot (including the persisted update lease) over a real heartbeat, so lease
continuity across Service-Worker reloads is observed from the desktop side.

Phases (each with explicit checks; anything not run is marked ``notRun``):

* A14  handshake, heartbeats and session TTL over the real chain;
* T15  a good update: committed, identity preserved, lease survives reload;
* T16  a bad release: the run is never reported successful, the old version is
       restored on disk and a real recovery run closes the transaction;
* T17  a real process crash mid-transaction (worker killed after the tree
       swap): the next start's ``recover()`` restores the old version.

Usage (from patmail-desktop-manager/):

    .venv/Scripts/python.exe scripts/phase3c_native_loop.py \
        --out docs/evidence/phase3c-native-loop.json

The extension is loaded through the production install flow (real UIA) and the
machine is restored afterwards: host unregistered, browser terminated, package
tree removed. HKCU is snapshotted before and after.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from patmail_desktop.application.install_flow import (  # noqa: E402
    InstallFlow,
    load_native_unregistrar,
    prepare_extension_package,
)
from patmail_desktop.application.transaction import TransactionEngine  # noqa: E402
from patmail_desktop.bootstrap.backend import DesktopBackend  # noqa: E402
from patmail_desktop.domain.models import UpdateState  # noqa: E402
from patmail_desktop.infrastructure.browser import (  # noqa: E402
    NamedPipeServer,
    NamedPipeTransport,
)
from patmail_desktop.infrastructure.browser_automation.chrome import ChromeUiAutomator  # noqa: E402
from patmail_desktop.infrastructure.browser_automation.uia_backend import UiaBackend  # noqa: E402
from patmail_desktop.infrastructure.chrome_env import discover_installations  # noqa: E402
from patmail_desktop.infrastructure.chrome_profiles import ChromeProfile  # noqa: E402
from patmail_desktop.infrastructure.extension_identity import extension_id_from_path  # noqa: E402
from patmail_desktop.infrastructure.extension_state import installed_extensions  # noqa: E402
from patmail_desktop.infrastructure.security import (  # noqa: E402
    UpdateManifest,
    canonical_manifest,
    digest_file,
    verify_manifest,
)

HOST_KEY = r"Software\Google\Chrome\NativeMessagingHosts\com.patmail.desktop_manager"
KEY_ID = "acceptance"
GOOD_BACKGROUND = """\
import { startDesktopBridge, bridgeRequest, readUpdateLease } from './native-bridge.js';

// This fixture owns no WAL writers and no automation jobs: every head is
// resolved and every count is zero — the honest state of this extension.
const storageApi = chrome.storage.local;
startDesktopBridge(chrome.runtime, chrome.alarms, {
  recoveryTransport: async () => ({payload: []}),
  downloadsApi: chrome.downloads,
  activeJobs: () => 0,
  storageApi,
});

// Report this worker's boot (with the persisted update lease) over a real
// heartbeat so the desktop can observe lease continuity across reloads.
async function bootReport() {
  for (let attempt = 0; attempt < 24; attempt++) {
    try {
      const lease = await readUpdateLease(storageApi);
      const reply = await bridgeRequest('heartbeat', chrome.runtime, {
        boot: {
          bootedAt: new Date().toISOString(),
          manifestVersion: chrome.runtime.getManifest().version,
          updateLease: lease,
        },
      });
      if (reply?.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
bootReport();
"""
BROKEN_BACKGROUND = "throw new Error('intentionally broken release for acceptance T16');\n"


# --------------------------------------------------------------- fixture trees
def build_tree(root: Path, version: str, background: str) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    manifest = {
        "manifest_version": 3,
        "name": "PatMail 3C Loop Fixture",
        "version": version,
        "minimum_chrome_version": "114",
        "permissions": ["nativeMessaging", "alarms", "storage", "downloads"],
        "background": {"service_worker": "background.js", "type": "module"},
        "action": {"default_title": "PatMail 3C Loop"},
    }
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    (root / "background.js").write_text(background, encoding="utf-8")
    bridge = Path(__file__).resolve().parent.parent / "extension_bridge" / "native-bridge.js"
    (root / "native-bridge.js").write_text(bridge.read_text(encoding="utf-8"), encoding="utf-8")
    return root


def zip_tree(tree: Path, archive: Path) -> Path:
    archive.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive, "w") as z:
        for file in sorted(tree.rglob("*")):
            if file.is_file():
                z.write(file, file.relative_to(tree).as_posix())
    return archive


def sign_package(archive: Path, version: str, private_key) -> tuple[bytes, bytes]:
    raw = archive.read_bytes()
    manifest = UpdateManifest(
        schemaVersion=1,
        productId="patmail-extension",
        version=version,
        manifestVersion=version,
        channel="stable",
        publishedAt="2026-12-18T12:00:00Z",
        minDesktopVersion="0.1.0",
        minBackendVersion="0.0.0",
        minBrowserVersion="114",
        packageName=f"patmail-extension-v{version}.zip",
        packageSize=len(raw),
        sha256=hashlib.sha256(raw).hexdigest(),
        keyId=KEY_ID,
        rolloutPercentage=100,
        releaseNotes="phase3c acceptance fixture",
        migrationRequirements=[],
    )
    payload = canonical_manifest(manifest)
    return payload, private_key.sign(payload)


# --------------------------------------------------------------------- helpers
def host_registration() -> dict[str, object]:
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, HOST_KEY) as key:
            value, _ = winreg.QueryValueEx(key, "")
    except OSError:
        return {"present": False}
    manifest = Path(str(value)) if value else None
    return {"present": True, "manifestPath": str(manifest)}


def wait_for(predicate, budget: float, interval: float = 0.25):
    deadline = time.monotonic() + budget
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    return predicate()


class PipeService:
    """One production NamedPipeServer on a daemon thread, stoppable mid-run."""

    def __init__(self, handler) -> None:
        from threading import Thread

        self.server = NamedPipeServer(handler)
        self.thread = Thread(target=self.server.serve_forever, daemon=True)

    def start(self) -> None:
        self.thread.start()
        time.sleep(0.3)

    def stop(self) -> None:
        self.server.stop()
        # Unblock the pending ConnectNamedPipe so the loop observes the stop
        # flag and releases the (single-instance) pipe name.
        for _ in range(40):
            if not self.thread.is_alive():
                break
            try:
                NamedPipeTransport(timeout_ms=300).request(
                    {"command": "hello", "extensionId": "z" * 32, "protocolVersion": 2, "payload": {}}
                )
            except Exception:
                pass
            time.sleep(0.1)
        self.thread.join(2)


class Traffic:
    """Records what crossed the real pipe, for evidence."""

    def __init__(self) -> None:
        self.hellos: list[dict] = []
        self.heartbeats: list[dict] = []
        self.acks: list[dict] = []
        self.polls = 0

    def record(self, request: dict, response: dict) -> None:
        command = str(request.get("command"))
        payload = request.get("payload") if isinstance(request.get("payload"), dict) else {}
        entry = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "ok": response.get("ok") is True,
            "payload": payload,
        }
        if response.get("ok") is not True:
            entry["error"] = response.get("error")
        if command == "hello":
            entry["sessionNonce"] = response.get("sessionNonce")
            self.hellos.append(dict(entry))
        elif command == "heartbeat":
            self.heartbeats.append(entry)
        elif command == "ack_command":
            self.acks.append(entry)
        elif command == "poll_commands":
            self.polls += 1
        for log in (self.hellos, self.heartbeats, self.acks):
            del log[:-500]

    def describe(self) -> dict[str, object]:
        return {
            "hellos": list(self.hellos),
            "heartbeats": list(self.heartbeats),
            "acks": list(self.acks),
            "polls": self.polls,
        }


# ------------------------------------------------------------------ crash mode
def crash_worker(argv: list[str]) -> int:
    """Run one engine install in a dedicated process and die mid-transaction.

    ``os._exit`` at the engine's ``after_install`` fault point is a real process
    crash: no cleanup, no atexit, the journal row is left where it fell.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--signed", type=Path, required=True)
    parser.add_argument("--work-dir", type=Path, required=True)
    args = parser.parse_args(argv)

    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    blob = json.loads(args.signed.read_text(encoding="utf-8"))
    key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(blob["publicKey"]))
    signed = verify_manifest(
        bytes.fromhex(blob["payload"]), bytes.fromhex(blob["signature"]), {KEY_ID: key}
    )

    backend = DesktopBackend(args.data_dir)
    log_path = args.work_dir / "worker-traffic.jsonl"
    traffic = Traffic()

    def handler(request: dict) -> dict:
        response = backend.native_message(request)
        traffic.record(request, response)
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps({"request": request.get("command"), "ok": response.get("ok")}, ensure_ascii=False) + "\n")
        return response

    service = PipeService(handler)
    service.start()
    binding = backend.settings().get("binding") or {}
    extension_id = str(binding.get("extensionId", ""))
    started = time.monotonic()
    while not backend._sessions.snapshot(extension_id):
        if time.monotonic() - started > 90:
            (args.work_dir / "worker-outcome.json").write_text(
                json.dumps({"outcome": "no-session"}), encoding="utf-8"
            )
            return 2
        time.sleep(0.25)

    target = backend.root / "current"
    # The fault hook fires right after the tree swap — the transaction is at
    # its most dangerous point when this process dies.
    engine = TransactionEngine(
        backend.db,
        backend.root,
        backend.coordinator,
        fault=lambda name: os._exit(3) if name == "after_install" else None,
    )
    engine.install(target, args.package, signed)
    (args.work_dir / "worker-outcome.json").write_text(
        json.dumps({"outcome": "install-completed-without-crash"}), encoding="utf-8"
    )
    return 2


# ----------------------------------------------------------------------- main
def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, help="also write the evidence JSON to this file")
    parser.add_argument("--skip-ttl", action="store_true", help="skip the real 150s TTL wait")
    parser.add_argument("--ttl-wait", type=float, default=155.0)
    parser.add_argument("--alarm-budget", type=float, default=80.0)
    args = parser.parse_args()

    evidence: dict[str, object] = {"probe": "phase3c-native-loop"}
    installations = [item for item in discover_installations() if item.channel == "stable"]
    if not installations:
        evidence["error"] = "no stable Chrome installation found"
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 1
    installation = installations[0]
    evidence["installation"] = installation.describe()

    before = host_registration()
    evidence["hostRegistration:before"] = before
    if before.get("present"):
        evidence["error"] = "a Native Messaging host registration already exists; refusing"
        print(json.dumps(evidence, ensure_ascii=False, indent=2))
        return 2

    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    private_key = Ed25519PrivateKey.generate()

    with tempfile.TemporaryDirectory(prefix="patmail-phase3c-loop-", ignore_cleanup_errors=True) as tmp:
        tmp_path = Path(tmp)
        data_dir = tmp_path / "data"
        install_root = data_dir / "extensions"
        profile = ChromeProfile(
            directory_name="Default",
            path=tmp_path / "User Data" / "Default",
            display_name="Acceptance",
            last_used="",
            is_default=True,
        )
        profile.path.mkdir(parents=True, exist_ok=True)

        source = build_tree(tmp_path / "src-0.0.3", "0.0.3", GOOD_BACKGROUND)
        target = install_root / "current"
        extension_id = extension_id_from_path(target)
        evidence["extensionId"] = extension_id

        backend = DesktopBackend(data_dir)
        traffic = Traffic()

        def handler(request: dict) -> dict:
            response = backend.native_message(request)
            traffic.record(request, response)
            return response

        service = PipeService(handler)
        traffic_recorder = traffic
        _current_service.update({"service": service, "traffic": traffic_recorder})
        automator = ChromeUiAutomator(
            installation, profile, UiaBackend(), timeout=45.0, poll_interval=0.25
        )
        def flush() -> None:
            """Persist evidence after every phase; real-machine runs are costly."""
            if args.out:
                args.out.write_text(
                    json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8"
                )

        try:
            service.start()
            prepared = prepare_extension_package(source, install_root)
            backend.invoke("bind", {"path": str(prepared.path), "extension_id": extension_id})

            # ---- setup: the production install flow loads the fixture for real.
            flow = InstallFlow(
                installation=installation,
                profile=profile,
                automator=automator,
                handshake=lambda: backend._sessions.snapshot(extension_id),
                handshake_timeout=30.0,
                journal=backend.db,
            )
            report = flow.run(source, install_root=install_root, expected_extension_id=extension_id)
            evidence["setup"] = {
                "report": report.describe(),
                "handshakeStep": {
                    "ok": any(s.operation == "native_handshake" and s.ok for s in report.steps),
                    "evidence": next(
                        (s.evidence for s in report.steps if s.operation == "native_handshake"), {}
                    ),
                },
            }
            if not report.ok:
                evidence["error"] = "setup install did not complete; loop phases not run"
                return 1

            phase_a14(evidence, backend, traffic, args)
            flush()
            if not args.skip_ttl:
                phase_ttl(evidence, backend, automator, extension_id, args)
            else:
                evidence["ttl"] = {"notRun": True, "reason": "--skip-ttl"}
            flush()
            phase_t15(evidence, backend, tmp_path, target, private_key)
            flush()
            phase_t16(evidence, backend, tmp_path, target, private_key, automator, extension_id)
            flush()
            phase_t17(evidence, backend, tmp_path, target, private_key, automator, extension_id)
        except Exception as error:  # evidence must survive a failing phase
            evidence["error"] = f"{type(error).__name__}: {error}"
            raise
        finally:
            evidence["traffic"] = traffic.describe()
            evidence["cleanup"] = cleanup(
                backend, automator, extension_id, install_root, profile, tmp_path
            )
            flush()

    text = json.dumps(evidence, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        args.out.write_text(text, encoding="utf-8")
    return 0


# ------------------------------------------------------------------ A14 / TTL
def phase_a14(evidence, backend, traffic, args) -> None:
    ext_id = str(backend.settings()["binding"]["extensionId"])
    checks: dict[str, object] = {}
    checks["handshakeObserved"] = any(entry["ok"] for entry in traffic.hellos)
    checks["sessionEstablished"] = bool(backend._sessions.snapshot(ext_id))
    first = backend._sessions.snapshot(ext_id)
    checks["protocolVersion2"] = first.get("protocolVersion") == 2
    checks["heartbeatObserved"] = any(entry["ok"] for entry in traffic.heartbeats)
    checks["bootReportCarriedOverHeartbeat"] = any(
        entry["ok"] and entry["payload"].get("boot") for entry in traffic.heartbeats
    )
    # The production alarm heartbeat (periodInMinutes: 1) must arrive too.
    alarm = wait_for(
        lambda: next((e for e in traffic.heartbeats if e["ok"] and not e["payload"].get("boot")), None),
        args.alarm_budget,
        interval=1.0,
    )
    checks["alarmHeartbeatObserved"] = alarm is not None
    # Session liveness: heartbeats/polls keep advancing lastHeartbeat.
    time.sleep(2.0)
    later = backend._sessions.snapshot(ext_id)
    checks["lastHeartbeatAdvances"] = bool(
        later and later.get("lastHeartbeat") != first.get("lastHeartbeat")
    )
    evidence["a14"] = {
        "checks": checks,
        "firstSession": first,
        "laterSession": later,
        "hellos": len(traffic.hellos),
        "heartbeats": len(traffic.heartbeats),
    }


def phase_ttl(evidence, backend, automator, extension_id, args) -> None:
    checks: dict[str, object] = {}
    automator.backend.terminate_launches()
    time.sleep(2.0)
    residue = backend._sessions.snapshot(extension_id)
    checks["sessionResidueWithinTtl"] = bool(residue)
    expired = wait_for(lambda: not backend._sessions.snapshot(extension_id), args.ttl_wait, interval=2.0)
    checks["ttlExpiredAfterSilence"] = bool(expired)
    relaunched = automator.launch_browser()
    checks["browserRelaunched"] = relaunched.ok
    restored = wait_for(lambda: backend._sessions.snapshot(extension_id), 60.0)
    checks["sessionReestablishedAfterRelaunch"] = bool(restored)
    evidence["ttl"] = {
        "checks": checks,
        "ttlWaitSeconds": args.ttl_wait,
        "residue": residue,
        "restored": restored or {},
    }


# ------------------------------------------------------------------- T15/T16
def phase_t15(evidence, backend, tmp_path, target, private_key) -> None:
    checks: dict[str, object] = {}
    ext_id = str(backend.settings()["binding"]["extensionId"])
    identity_before = extension_id_from_path(target)
    digest_before = digest_file(target / "manifest.json")

    good = build_tree(tmp_path / "src-0.0.4", "0.0.4", GOOD_BACKGROUND)
    archive = zip_tree(good, tmp_path / "build" / "patmail-extension-v0.0.4.zip")
    payload, signature = sign_package(archive, "0.0.4", private_key)
    signed = verify_manifest(payload, signature, {KEY_ID: private_key.public_key()})

    engine = TransactionEngine(backend.db, backend.root, backend.coordinator)
    started = time.monotonic()
    state = engine.install(target, archive, signed)
    checks["updateCommitted"] = state is UpdateState.COMMITTED
    checks["identityPreserved"] = (
        extension_id_from_path(target) == identity_before == ext_id
    )
    checks["versionSwappedOnDisk"] = json.loads((target / "manifest.json").read_text(encoding="utf-8"))[
        "version"
    ] == "0.0.4"
    running = wait_for(
        lambda: (lambda snap: snap if snap.get("runningVersion") == "0.0.4" else None)(
            backend._sessions.snapshot(ext_id)
        ),
        30.0,
    )
    checks["runningVersionAfterReload"] = bool(running)
    checks["treeDigestChanged"] = digest_file(target / "manifest.json") != digest_before

    # The prepare ack is the one whose lease transition was "prepare"
    # (reload acks carry the *extended* lease, restore acks none).
    prepare_ack = next(
        (
            a
            for a in traffic_acks(backend)
            if (a["payload"].get("updateLease") or {}).get("action") == "prepare"
        ),
        None,
    )
    checks["ackCarriesFlatLeaseEnvelope"] = prepare_ack is not None and (
        "priorLease" in prepare_ack["payload"] and "updateLease" in prepare_ack["payload"]
    )
    lease_command = (prepare_ack or {}).get("payload", {}).get("updateLease", {}).get("commandId")
    # The lease continuity proof is the *payload* of a post-prepare boot
    # report. Its transport status proves nothing: the first boot report
    # after a reload legitimately races session re-establishment and is
    # answered invalid_or_expired_session.
    boot_after = next(
        (
            h
            for h in backend_traffic(backend)["heartbeats"]
            if ((h["payload"].get("boot") or {}).get("updateLease") or {}).get("commandId")
            == lease_command
        ),
        None,
    )
    checks["leaseSurvivedServiceWorkerReload"] = lease_command is not None and boot_after is not None
    rows = backend.db.events()
    checks["journalRowBoundToCommands"] = bool(
        prepare_ack
        and any(
            row.get("transaction_id") == prepare_ack["payload"].get("transactionId") for row in rows
        )
    )
    evidence["t15"] = {
        "checks": checks,
        "state": state.value,
        "elapsedMs": int((time.monotonic() - started) * 1000),
        "session": running or {},
        "prepareAck": prepare_ack,
        "bootLeaseReport": boot_after,
    }


def phase_t16(evidence, backend, tmp_path, target, private_key, automator, extension_id) -> None:
    checks: dict[str, object] = {}
    digest_before = digest_file(target / "manifest.json")

    bad = build_tree(tmp_path / "src-0.0.5", "0.0.5", BROKEN_BACKGROUND)
    archive = zip_tree(bad, tmp_path / "build" / "patmail-extension-v0.0.5.zip")
    payload, signature = sign_package(archive, "0.0.5", private_key)
    signed = verify_manifest(payload, signature, {KEY_ID: private_key.public_key()})

    engine = TransactionEngine(backend.db, backend.root, backend.coordinator)
    started = time.monotonic()
    state = engine.install(target, archive, signed)
    checks["neverReportedAsSuccess"] = state is not UpdateState.COMMITTED
    checks["honestOutcome"] = state is UpdateState.RECOVERY_REQUIRED
    checks["oldVersionRestoredOnDisk"] = (
        json.loads((target / "manifest.json").read_text(encoding="utf-8"))["version"] == "0.0.4"
        and digest_file(target / "manifest.json") == digest_before
    )

    # Recovery: the broken Service Worker must go — a full browser restart
    # reloads the restored version from disk; then the journal row closes as
    # ROLLED_BACK, proven by a post-reload session, never by guess.
    automator.backend.terminate_launches()
    time.sleep(2.0)
    relaunched = automator.launch_browser()
    checks["browserRelaunched"] = relaunched.ok
    restored = wait_for(lambda: backend._sessions.snapshot(extension_id), 60.0)
    checks["oldVersionRunningAgain"] = bool(restored) and restored.get("runningVersion") == "0.0.4"
    recovery = backend.invoke("recover", {})["recovery"]
    checks["recoveryClosesRolledBack"] = recovery == [UpdateState.ROLLED_BACK.value]

    # A re-release of the quarantined version must be refused outright.
    try:
        engine.install(target, archive, signed)
        checks["failedReleaseQuarantined"] = False
    except ValueError as error:
        checks["failedReleaseQuarantined"] = "隔离" in str(error)
    evidence["t16"] = {
        "checks": checks,
        "state": state.value,
        "elapsedMs": int((time.monotonic() - started) * 1000),
        "recovery": recovery,
        "session": restored or {},
    }


# ----------------------------------------------------------------------- T17
def phase_t17(evidence, backend, tmp_path, target, private_key, automator, extension_id) -> None:
    checks: dict[str, object] = {}
    ext_id = str(backend.settings()["binding"]["extensionId"])

    good = build_tree(tmp_path / "src-0.0.6", "0.0.6", GOOD_BACKGROUND)
    archive = zip_tree(good, tmp_path / "build" / "patmail-extension-v0.0.6.zip")
    payload, signature = sign_package(archive, "0.0.6", private_key)

    work = tmp_path / "crash-work"
    work.mkdir(exist_ok=True)
    signed_blob = work / "signed.json"
    signed_blob.write_text(
        json.dumps(
            {
                "payload": payload.hex(),
                "signature": signature.hex(),
                "publicKey": private_key.public_key().public_bytes_raw().hex(),
            }
        ),
        encoding="utf-8",
    )

    # The crash worker owns the pipe while it runs — release the name first.
    stop_current_service(backend)

    worker = subprocess.run(
        [
            sys.executable,
            str(Path(__file__).resolve()),
            "--crash-worker",
            "--data-dir",
            str(tmp_path / "data"),
            "--package",
            str(archive),
            "--signed",
            str(signed_blob),
            "--work-dir",
            str(work),
        ],
        timeout=180,
        capture_output=True,
        text=True,
    )
    checks["workerCrashedAsPlanned"] = worker.returncode == 3
    outcome = {}
    if (work / "worker-outcome.json").is_file():
        outcome = json.loads((work / "worker-outcome.json").read_text(encoding="utf-8"))
    checks["crashAtTreeSwap"] = outcome.get("outcome") != "install-completed-without-crash"

    # "Next start": bring the desktop back and let the bridge re-handshake.
    restart_service(backend)
    resumed = wait_for(lambda: backend._sessions.snapshot(ext_id), 60.0)
    checks["bridgeSelfHealedAfterDesktopRestart"] = bool(resumed)
    pending = backend.db.pending()
    checks["journalShowsInterruptedTransaction"] = any(
        row.get("state") == UpdateState.INSTALLING.value for row in pending
    )
    recovery_diag: dict[str, object] = {}
    original_prepare = backend.coordinator.prepare

    def traced_prepare(transaction_id: str) -> None:
        try:
            original_prepare(transaction_id)
        except Exception as error:  # evidence names the failure, never hides it
            recovery_diag["prepareError"] = f"{type(error).__name__}: {error}"
            raise

    backend.coordinator.prepare = traced_prepare  # type: ignore[method-assign]
    try:
        recovery = backend.invoke("recover", {})["recovery"]
    finally:
        backend.coordinator.prepare = original_prepare  # type: ignore[method-assign]
    checks["recoveryRestoresOldVersion"] = recovery == [UpdateState.ROLLED_BACK.value]
    recovery_diag["rowEvents"] = [
        {"state": row.get("state"), "detail": row.get("detail")}
        for row in backend.db.events()
        if row.get("transaction_id") == (pending[0]["id"] if pending else "")
    ][:6]
    checks["oldVersionBackOnDisk"] = (
        json.loads((target / "manifest.json").read_text(encoding="utf-8"))["version"] == "0.0.4"
    )
    running = wait_for(
        lambda: (lambda snap: snap if snap.get("runningVersion") == "0.0.4" else None)(
            backend._sessions.snapshot(ext_id)
        ),
        30.0,
    )
    checks["oldVersionRunning"] = bool(running)
    evidence["t17"] = {
        "checks": checks,
        "workerExit": worker.returncode,
        "workerStderr": (worker.stderr or "")[-500:],
        "recovery": recovery,
        "recoveryDiag": recovery_diag,
        "pendingBeforeRecovery": [{k: row.get(k) for k in ("id", "state")} for row in pending],
        "session": running or {},
    }


# ------------------------------------------------------- service stop/restart
_current_service: dict[str, object] = {}


def stop_current_service(backend) -> None:
    service = _current_service.get("service")
    if service is not None:
        service.stop()
        _current_service["service"] = None


def restart_service(backend) -> None:
    traffic: Traffic = _current_service["traffic"]

    def handler(request: dict) -> dict:
        response = backend.native_message(request)
        traffic.record(request, response)
        return response

    service = PipeService(handler)
    service.start()
    _current_service["service"] = service


def traffic_acks(backend) -> list[dict]:
    return list(_current_service["traffic"].acks)


def backend_traffic(backend) -> dict[str, object]:
    traffic: Traffic = _current_service["traffic"]
    return {"heartbeats": list(traffic.heartbeats)}


# ------------------------------------------------------------------- cleanup
def cleanup(backend, automator, extension_id, install_root, profile, tmp_path) -> dict[str, object]:
    stop_current_service(backend)
    try:
        load_native_unregistrar()(extension_id)
    except Exception as error:  # evidence records, cleanup continues
        unregister_error = str(error)
    else:
        unregister_error = ""
    automator.backend.terminate_launches()
    time.sleep(1.5)
    return {
        "hostRegistration:final": host_registration(),
        "unregisterError": unregister_error,
        "installRootEntries": sorted(e.name for e in install_root.iterdir())
        if install_root.exists()
        else [],
        "profileExtensions": [
            item.describe() for item in installed_extensions(profile.path).values()
        ],
    }


if __name__ == "__main__":
    if "--crash-worker" in sys.argv:
        raise SystemExit(crash_worker(sys.argv[sys.argv.index("--crash-worker") + 1 :]))
    raise SystemExit(main())
