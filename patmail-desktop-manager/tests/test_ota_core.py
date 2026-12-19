import hashlib
import json
from pathlib import Path
from zipfile import ZipFile

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from patmail_desktop.application.transaction import TransactionEngine
from patmail_desktop.domain.models import UpdateState
from patmail_desktop.infrastructure.persistence import Repository
from patmail_desktop.infrastructure.security import (
    UpdateManifest,
    canonical_manifest,
    safe_extract,
    verify_manifest,
)


def extension(version: str) -> str:
    return json.dumps({"manifest_version": 3, "version": version, "name": "PatMail"})


@pytest.fixture
def ota(tmp_path: Path):
    root = tmp_path / "extensions"
    root.mkdir()
    target = root / "patmail"
    target.mkdir()
    (target / "manifest.json").write_text(extension("1.0.0"), encoding="utf-8")
    archive = tmp_path / "package.zip"
    with ZipFile(archive, "w") as z:
        z.writestr("manifest.json", extension("1.1.0"))
    manifest = UpdateManifest(
        schemaVersion=1,
        productId="patmail-extension",
        version="1.1.0",
        manifestVersion="1.1.0",
        channel="stable",
        publishedAt="2026-12-07T00:00:00Z",
        minDesktopVersion="0.1.0",
        minBackendVersion="0.0.0",
        minBrowserVersion="114",
        packageName="patmail-extension-v1.1.0.zip",
        packageSize=archive.stat().st_size,
        sha256=hashlib.sha256(archive.read_bytes()).hexdigest(),
        keyId="test",
        rolloutPercentage=100,
        releaseNotes="",
        migrationRequirements=[],
    )
    key = Ed25519PrivateKey.generate()
    payload = canonical_manifest(manifest)
    verified = verify_manifest(payload, key.sign(payload), {"test": key.public_key()})
    return root, target, archive, verified


class Browser:
    def __init__(self, *versions: str):
        self.versions = versions
        self.gated = False

    def prepare(self, transaction_id: str) -> None:
        self.gated = True

    def reload(self, transaction_id: str) -> None:
        assert self.gated

    def healthy(self, version: str) -> bool:
        return version in self.versions

    def restore(self, transaction_id: str) -> None:
        self.gated = False


def test_signed_switch(tmp_path, ota):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")
    engine = TransactionEngine(db, root, Browser("1.1.0"))
    assert engine.install(target, archive, manifest) == UpdateState.COMMITTED
    assert json.loads((target / "manifest.json").read_text())["version"] == "1.1.0"
    assert db.history()[0]["version"] == "1.1.0"


@pytest.mark.parametrize("old_healthy", [True, False])
def test_failed_health_restores_disk(tmp_path, ota, old_healthy):
    root, target, archive, manifest = ota
    browser = Browser(*(["1.0.0"] if old_healthy else []))
    engine = TransactionEngine(Repository(tmp_path / "state.db"), root, browser)
    state = engine.install(target, archive, manifest)
    assert state == (UpdateState.ROLLED_BACK if old_healthy else UpdateState.RECOVERY_REQUIRED)
    assert json.loads((target / "manifest.json").read_text())["version"] == "1.0.0"


@pytest.mark.parametrize("point", ["after_backup", "after_install", "after_restore"])
def test_interrupted_moves_recover(tmp_path, ota, point):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")

    def crash(step: str) -> None:
        if step == point:
            raise SystemExit("simulated power loss")

    with pytest.raises(SystemExit):
        TransactionEngine(db, root, Browser("1.0.0"), fault=crash).install(target, archive, manifest)
    assert TransactionEngine(db, root, Browser("1.0.0")).recover() == [UpdateState.ROLLED_BACK]
    assert json.loads((target / "manifest.json").read_text())["version"] == "1.0.0"


@pytest.mark.parametrize(
    "name",
    [
        "../outside",
        "C:/Windows/illegal",
        "aux.txt",
        "loader.ps1",
        "a/../../out",
        "window. ",
        "folder\\outside",
    ],
)
def test_zip_rejects_unsafe_paths(tmp_path, name):
    archive = tmp_path / "bad.zip"
    with ZipFile(archive, "w") as z:
        z.writestr(name.replace(chr(92), "/"), "data")
    if chr(92) in name:
        archive.write_bytes(archive.read_bytes().replace(name.replace(chr(92), "/").encode(), name.encode()))
    with pytest.raises(ValueError):
        safe_extract(archive, tmp_path / "staging")
    assert not (tmp_path / "outside").exists()


def test_bad_manifest_signature(ota):
    _, _, _, signed = ota
    with pytest.raises(ValueError):
        verify_manifest(
            canonical_manifest(signed.manifest),
            b"a" * 64,
            {"test": Ed25519PrivateKey.generate().public_key()},
        )


def signed_fixture(package: Path, version: str):
    with ZipFile(package, "w") as zip_file:
        zip_file.writestr("manifest.json", extension(version))
    model = UpdateManifest(
        schemaVersion=1,
        productId="patmail-extension",
        version=version,
        manifestVersion=version,
        channel="stable",
        publishedAt="2026-12-07T00:00:00Z",
        minDesktopVersion="0.1.0",
        minBackendVersion="0.0.0",
        minBrowserVersion="114",
        packageName=f"patmail-extension-v{version}.zip",
        packageSize=package.stat().st_size,
        sha256=hashlib.sha256(package.read_bytes()).hexdigest(),
        keyId="test",
        rolloutPercentage=100,
        releaseNotes="",
        migrationRequirements=[],
    )
    key = Ed25519PrivateKey.generate()
    payload = canonical_manifest(model)
    return verify_manifest(payload, key.sign(payload), {"test": key.public_key()})


def test_historical_version_rolls_back_and_retains_current_backup(tmp_path, ota):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")
    engine = TransactionEngine(db, root, Browser("1.1.0", "1.2.0"))
    assert engine.install(target, archive, manifest) == UpdateState.COMMITTED
    new = tmp_path / "second.zip"
    assert engine.install(target, new, signed_fixture(new, "1.2.0")) == UpdateState.COMMITTED
    versions = db.history()
    assert versions[0]["current"] == 1
    first = next(row for row in versions if row["version"] == "1.1.0")
    assert Path(first["backup"]).is_dir()
    assert engine.rollback(target, first["id"]) == UpdateState.COMMITTED
    assert next(row for row in db.history() if row["current"])["version"] == "1.1.0"
    assert json.loads((target / "manifest.json").read_text())["version"] == "1.1.0"


def test_failed_version_is_quarantined(tmp_path, ota):
    root, target, archive, manifest = ota
    engine = TransactionEngine(Repository(tmp_path / "state.db"), root, Browser("1.0.0"))
    assert engine.install(target, archive, manifest) == UpdateState.ROLLED_BACK
    with pytest.raises(ValueError, match="隔离"):
        engine.install(target, archive, manifest)


def test_existing_transaction_lock_blocks_parallel_attempt(tmp_path, ota):
    from filelock import Timeout

    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")
    engine = TransactionEngine(db, root, Browser("1.1.0"))
    with engine.lock, pytest.raises(Timeout):
        TransactionEngine(db, root, Browser()).install(target, archive, manifest)
    assert not db.pending()


def test_tampered_download_does_not_create_transaction(tmp_path, ota):
    root, target, archive, manifest = ota
    data = bytearray(archive.read_bytes())
    data[-1] ^= 1
    archive.write_bytes(data)
    db = Repository(tmp_path / "state.db")
    with pytest.raises(ValueError, match="完整性"):
        TransactionEngine(db, root, Browser("1.1.0")).install(target, archive, manifest)
    assert not db.events()


def test_permission_change_stops_before_browser_prepare(tmp_path, ota):
    root, target, archive, manifest = ota
    raw = json.loads(extension("1.0.0"))
    raw["permissions"] = ["storage"]
    (target / "manifest.json").write_text(json.dumps(raw), encoding="utf-8")
    browser = Browser("1.1.0")
    db = Repository(tmp_path / "state.db")
    with pytest.raises(ValueError, match="权限变更"):
        TransactionEngine(db, root, browser).install(target, archive, manifest)
    assert db.events()[0]["state"] == "FAILED"
    assert not browser.gated
    assert json.loads((target / "manifest.json").read_text())["permissions"] == ["storage"]


def test_unverified_admission_never_moves_target(tmp_path, ota):
    from patmail_desktop.bootstrap.backend import DisconnectedBrowser

    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")
    with pytest.raises(ConnectionError):
        TransactionEngine(db, root, DisconnectedBrowser()).install(target, archive, manifest)
    assert db.events()[0]["state"] == "FAILED"
    assert json.loads((target / "manifest.json").read_text())["version"] == "1.0.0"


def test_recovery_refuses_unrecognized_active_directory(tmp_path, ota):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")

    def inject(point: str) -> None:
        if point == "after_install":
            (target / "unexpected.txt").write_text("unexpected", encoding="utf-8")
            raise SystemExit

    with pytest.raises(SystemExit):
        TransactionEngine(db, root, Browser(), fault=inject).install(target, archive, manifest)
    assert TransactionEngine(db, root, Browser("1.0.0")).recover() == [UpdateState.RECOVERY_REQUIRED]
    assert (target / "unexpected.txt").is_file()
    assert list(root.glob(".backup-*"))


def test_recover_interruption_before_files_are_moved(tmp_path, ota):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")

    def stop_on_wait(state: UpdateState) -> None:
        if state == UpdateState.WAITING_FOR_IDLE:
            raise SystemExit

    with pytest.raises(SystemExit):
        TransactionEngine(db, root, Browser(), progress=stop_on_wait).install(target, archive, manifest)
    assert len(list(root.glob(".staging-*"))) == 1
    assert TransactionEngine(db, root, Browser()).recover() == [UpdateState.FAILED]
    assert not list(root.glob(".staging-*"))


def test_recovery_defers_when_browser_cannot_gate_existing_worker(tmp_path, ota):
    from patmail_desktop.bootstrap.backend import DisconnectedBrowser

    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")

    def crash(step: str) -> None:
        if step == "after_backup":
            raise SystemExit

    with pytest.raises(SystemExit):
        TransactionEngine(db, root, Browser(), fault=crash).install(target, archive, manifest)
    assert TransactionEngine(db, root, DisconnectedBrowser()).recover() == [UpdateState.RECOVERY_REQUIRED]
    assert not target.exists()
    assert len(list(root.glob(".backup-*"))) == 1


def test_second_update_detects_unmanaged_edits(tmp_path, ota):
    root, target, archive, manifest = ota
    engine = TransactionEngine(Repository(tmp_path / "state.db"), root, Browser("1.1.0"))
    assert engine.install(target, archive, manifest) == UpdateState.COMMITTED
    next_archive = tmp_path / "new.zip"
    next_release = signed_fixture(next_archive, "1.2.0")
    (target / "local-edit.txt").write_text("local", encoding="utf-8")
    with pytest.raises(ValueError, match="不一致"):
        engine.install(target, next_archive, next_release)


def test_installed_release_cannot_be_replaced_by_same_version(tmp_path, ota):
    from patmail_desktop.infrastructure.security import digest_file

    root, target, archive, manifest = ota
    engine = TransactionEngine(Repository(tmp_path / "state.db"), root, Browser("1.1.0"))
    assert engine.install(target, archive, manifest) == UpdateState.COMMITTED
    with ZipFile(archive, "a") as archive_file:
        archive_file.writestr("data.txt", b"different")
    model = manifest.manifest.model_copy(
        update={"packageSize": archive.stat().st_size, "sha256": digest_file(archive)}
    )
    key = Ed25519PrivateKey.generate()
    payload = canonical_manifest(model)
    replacement = verify_manifest(payload, key.sign(payload), {"test": key.public_key()})
    with pytest.raises(ValueError, match="拒绝替换"):
        engine.install(target, archive, replacement)


def test_prunes_only_backups_beyond_three_verified_points(tmp_path, ota):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")
    versions = ("1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0")
    engine = TransactionEngine(db, root, Browser(*versions))
    assert engine.install(target, archive, manifest) == UpdateState.COMMITTED
    for version in versions[1:]:
        assert engine.install(target, archive, signed_fixture(archive, version)) == UpdateState.COMMITTED
    retained = [row for row in db.history() if row["backup"]]
    assert [row["version"] for row in retained] == ["1.4.0", "1.3.0", "1.2.0"]
    assert all(Path(row["backup"]).is_dir() for row in retained)


def test_release_gate_rechecks_disk_after_business_wait(tmp_path, ota):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")

    class Stale(Browser):
        def prepare(self, transaction_id: str) -> None:
            super().prepare(transaction_id)
            (target / "modified.txt").write_text("local edit", encoding="utf-8")

    with pytest.raises(ValueError, match="等待期间"):
        TransactionEngine(db, root, Stale()).install(target, archive, manifest)
    assert (target / "modified.txt").exists()
    assert not list(root.glob(".backup-*"))


def test_worker_crash_after_reload_requires_manual_recovery(tmp_path, ota):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")

    class BrokenWorker(Browser):
        def reload(self, transaction_id: str) -> None:
            raise ConnectionError

        def healthy(self, version: str) -> bool:
            raise TimeoutError

        def restore(self, transaction_id: str) -> None:
            raise ConnectionError

    engine = TransactionEngine(db, root, BrokenWorker())
    assert engine.install(target, archive, manifest) == UpdateState.RECOVERY_REQUIRED
    assert json.loads((target / "manifest.json").read_text())["version"] == "1.0.0"
    assert TransactionEngine(db, root, Browser("1.0.0")).recover() == [UpdateState.ROLLED_BACK]


def test_backup_failure_preserves_original_files(tmp_path, ota, monkeypatch):
    root, target, archive, manifest = ota
    db = Repository(tmp_path / "state.db")
    rename = Path.rename

    def locked(path, other):
        if path == target:
            raise PermissionError("simulated file lock")
        return rename(path, other)

    monkeypatch.setattr(Path, "rename", locked)
    assert (
        TransactionEngine(db, root, Browser("1.0.0")).install(target, archive, manifest)
        == UpdateState.ROLLED_BACK
    )
    assert json.loads((target / "manifest.json").read_text())["version"] == "1.0.0"


# -------------------------------------------- first-install recovery (shared journal)


def install_row(tmp_path):
    from uuid import uuid4

    return {
        "id": uuid4().hex,
        "kind": "install",
        "target": str(tmp_path / "install-root" / "current"),
        "source": str(tmp_path / "src"),
        "version": "2.0.0",
    }


def test_recover_fails_an_install_interrupted_before_the_browser(tmp_path):
    root = tmp_path / "extensions"
    root.mkdir()
    db = Repository(tmp_path / "state.db")
    row = install_row(tmp_path)
    db.save(row, UpdateState.PREPARING_FILES, "crashed")
    engine = TransactionEngine(db, root, Browser("1.0.0"))
    assert engine.recover() == [UpdateState.FAILED]
    assert db.pending() == [], "a pre-browser interruption is closed as failed"
    event = next(e for e in db.events() if e["transaction_id"] == row["id"])
    assert "安装在浏览器介入前中断" in event["detail"]


def test_recover_defers_an_install_interrupted_inside_the_browser(tmp_path):
    root = tmp_path / "extensions"
    root.mkdir()
    db = Repository(tmp_path / "state.db")
    row = install_row(tmp_path)
    db.save(row, UpdateState.LOADING_EXTENSION, "crashed")
    engine = TransactionEngine(db, root, Browser("1.0.0"))
    assert engine.recover() == [UpdateState.RECOVERY_REQUIRED]
    pending = db.pending()
    assert [entry["state"] for entry in pending] == [UpdateState.RECOVERY_REQUIRED.value]
    event = next(e for e in db.events() if e["transaction_id"] == row["id"])
    assert "修复安装" in event["detail"]


def test_recover_cleans_abandoned_install_staging_dirs(tmp_path):
    root = tmp_path / "extensions"
    root.mkdir()
    install_root = tmp_path / "install-root"
    (install_root / "current").mkdir(parents=True)
    (install_root / "current" / "manifest.json").write_text("{}", encoding="utf-8")
    (install_root / ".stage-123").mkdir()
    (install_root / ".replaced-456").mkdir()
    db = Repository(tmp_path / "state.db")
    db.save(install_row(tmp_path), UpdateState.PREPARING_FILES, "crashed")
    TransactionEngine(db, root, Browser("1.0.0")).recover()
    assert not (install_root / ".stage-123").exists()
    assert not (install_root / ".replaced-456").exists()
    assert (install_root / "current" / "manifest.json").is_file(), "the installed tree is untouched"


def loop_evidence(version: str) -> dict:
    from datetime import UTC, datetime

    from patmail_desktop.application.admission import REQUIRED_WRITER_SLOTS

    return {
        "auditedAt": datetime.now(UTC).isoformat(),
        "walHeads": {slot: [] for slot in REQUIRED_WRITER_SLOTS},
        "downloadsInProgress": 0,
        "automationJobsActive": 0,
        "extensionVersion": version,
    }


class LoopExtension:
    """A stand-in bound extension: polls for commands, acks audited silence
    and re-handshakes with the on-disk version after a reload — the same
    observable behaviour as the production bridge + reloaded Service Worker."""

    def __init__(self, sessions, extension_id: str, target):
        from threading import Thread

        self.sessions, self.extension, self.target = sessions, extension_id, target
        self.envelopes: list[dict] = []
        self.running = True
        hello = sessions.receive(extension_id, "hello", {"extensionVersion": self.version()})
        self.nonce = str(hello["sessionNonce"])
        self.thread = Thread(target=self._run, daemon=True)
        self.thread.start()

    def version(self) -> str:
        return json.loads((self.target / "manifest.json").read_text(encoding="utf-8"))["version"]

    def _run(self) -> None:
        from time import sleep

        while self.running:
            reply = self.sessions.receive(
                self.extension, "poll_commands", {"sessionNonce": self.nonce}
            )
            for envelope in list(reply.get("commands") or []):
                self.envelopes.append(dict(envelope))
                self.sessions.receive(
                    self.extension,
                    "ack_command",
                    {
                        "sessionNonce": self.nonce,
                        "commandId": envelope["commandId"],
                        "transactionId": envelope["transactionId"],
                        "status": "accepted",
                        **loop_evidence(self.version()),
                    },
                )
                if envelope["action"] == "reload":
                    sleep(0.05)  # the real worker restarts its runtime after the ack
                    hello = self.sessions.receive(
                        self.extension, "hello", {"extensionVersion": self.version()}
                    )
                    self.nonce = str(hello["sessionNonce"])
            sleep(0.01)

    def stop(self) -> None:
        self.running = False
        self.thread.join(2)


def test_the_update_transaction_admits_its_own_commands_end_to_end(tmp_path, ota):
    """Engine → sessions → verified admission → shared journal, no mocks below
    the extension. Without transaction-bound exclusion the desktop probe would
    count the engine's own journal row as debt and deadlock every update."""
    from patmail_desktop.application.admission import (
        DesktopQuiescence,
        GlobalAdmission,
        NativeAckVerifier,
    )
    from patmail_desktop.infrastructure.native_sessions import (
        NativeSessions,
        PollingBrowserCoordinator,
    )

    root, target, archive, verified = ota
    db = Repository(tmp_path / "state.db")
    sessions = NativeSessions(
        NativeAckVerifier(
            GlobalAdmission(
                DesktopQuiescence(
                    pending_transactions=lambda active: len(
                        [row for row in db.pending() if row.get("id") != active]
                    ),
                    active_downloads=lambda: 0,
                    active_jobs=lambda: 0,
                )
            )
        )
    )
    extension = "a" * 32
    runner = LoopExtension(sessions, extension, target)
    try:
        coordinator = PollingBrowserCoordinator(sessions, lambda: extension, health_budget=3.0)
        state = TransactionEngine(db, root, coordinator).install(target, archive, verified)
    finally:
        runner.stop()
    assert state == UpdateState.COMMITTED
    assert json.loads((target / "manifest.json").read_text())["version"] == "1.1.0"
    assert [entry["action"] for entry in runner.envelopes] == ["prepare", "reload", "restore"]
    # the envelope carries the journal row id of the requesting transaction
    assert {entry["transactionId"] for entry in runner.envelopes} == {runner.envelopes[0]["transactionId"]}
    assert runner.envelopes[0]["transactionId"]
