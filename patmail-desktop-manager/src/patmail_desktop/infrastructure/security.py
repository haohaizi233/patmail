import hashlib
import json
import os
import re
import shutil
import stat
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import Any, Literal
from zipfile import ZipFile

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from pydantic import BaseModel, ConfigDict, Field, model_validator
from semver import Version

MAX_PACKAGE = 256 * 1024 * 1024
MAX_EXTRACTED = 768 * 1024 * 1024
MAX_FILES = 12_000
_FORBIDDEN_SUFFIXES = {
    ".exe",
    ".com",
    ".bat",
    ".cmd",
    ".ps1",
    ".psm1",
    ".dll",
    ".msi",
    ".lnk",
    ".url",
    ".scr",
    ".vbs",
    ".hta",
    ".reg",
    ".sys",
}
_DEVICE = re.compile(r"^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$", re.I)


def chrome_version(value: str) -> tuple[int, int, int, int]:
    parts = value.split(".")
    if not 1 <= len(parts) <= 4 or any(not re.fullmatch(r"0|[1-9][0-9]{0,4}", p) for p in parts):
        raise ValueError("无效的浏览器扩展数字版本")
    values = [int(part) for part in parts]
    if not any(values) or max(values) > 65535:
        raise ValueError("浏览器扩展数字版本超出范围")
    values += [0] * (4 - len(values))
    return values[0], values[1], values[2], values[3]


class UpdateManifest(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    schemaVersion: Literal[1]
    productId: Literal["patmail-extension"]
    version: str
    manifestVersion: str
    channel: Literal["stable", "beta"]
    publishedAt: str
    minDesktopVersion: str
    minBackendVersion: str
    minBrowserVersion: str
    packageName: str
    packageSize: int = Field(gt=0, le=MAX_PACKAGE)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    keyId: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    rolloutPercentage: int = Field(ge=0, le=100)
    releaseNotes: str = Field(max_length=65_536)
    migrationRequirements: list[str] = Field(max_length=32)

    @model_validator(mode="after")
    def check_release(self) -> "UpdateManifest":
        version = Version.parse(self.version)
        Version.parse(self.minDesktopVersion)
        Version.parse(self.minBackendVersion)
        chrome_version(self.minBrowserVersion)
        numeric = chrome_version(self.manifestVersion)
        if (version.major, version.minor, version.patch) != numeric[:3]:
            raise ValueError("发布版本和扩展版本不一致")
        if bool(version.prerelease) != (self.channel == "beta"):
            raise ValueError("发布通道和版本不一致")
        if self.packageName != f"patmail-extension-v{self.version}.zip":
            raise ValueError("更新包命名不匹配")
        if datetime.fromisoformat(self.publishedAt).utcoffset() is None:
            raise ValueError("发布时间需要时区")
        return self


class VerifiedManifest:
    def __init__(self, payload: bytes) -> None:
        self._payload = payload

    @property
    def manifest(self) -> UpdateManifest:
        return UpdateManifest.model_validate_json(self._payload)


def canonical_manifest(manifest: UpdateManifest) -> bytes:
    return json.dumps(
        manifest.model_dump(mode="json"),
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def verify_manifest(payload: bytes, signature: bytes, keys: dict[str, Ed25519PublicKey]) -> VerifiedManifest:
    if len(payload) > 256 * 1024 or len(signature) != 64:
        raise ValueError("签名产物大小无效")
    manifest = UpdateManifest.model_validate_json(payload)
    if canonical_manifest(manifest) != payload:
        raise ValueError("更新清单不是确定性序列化格式")
    key = keys.get(manifest.keyId)
    if key is None:
        raise ValueError("发布公钥未受信任")
    try:
        key.verify(signature, payload)
    except InvalidSignature as error:
        raise ValueError("发布签名校验失败") from error
    return VerifiedManifest(payload)


def digest_file(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def assert_regular_path(path: Path, *, missing_ok: bool = False) -> None:
    try:
        status = path.lstat()
    except FileNotFoundError:
        if missing_ok:
            return
        raise
    if (
        stat.S_ISLNK(status.st_mode)
        or getattr(status, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    ):
        raise ValueError("拒绝符号链接或 Windows 重解析点")
    if not (stat.S_ISREG(status.st_mode) or stat.S_ISDIR(status.st_mode)):
        raise ValueError("拒绝非普通文件")


def assert_safe_ancestry(path: Path) -> None:
    for part in (*reversed(path.parents), path):
        assert_regular_path(part)


def check_target(root: Path, target: Path) -> Path:
    root, target = root.absolute(), target.absolute()
    if root.anchor.startswith("\\\\") or root.parent == root or target.parent != root or not target.name:
        raise ValueError("仅允许白名单内的本地扩展目录")
    _archive_parts(target.name)
    assert_safe_ancestry(root)
    assert_regular_path(target, missing_ok=True)
    return target


def extension_manifest(path: Path) -> dict[str, Any]:
    entry = path / "manifest.json"
    assert_regular_path(entry)
    if entry.stat().st_size > 1024 * 1024:
        raise ValueError("扩展清单超出大小限制")
    raw = json.loads(entry.read_text(encoding="utf-8-sig"))
    if not isinstance(raw, dict) or raw.get("manifest_version") != 3:
        raise ValueError("仅支持 Manifest V3 扩展")
    if not isinstance(raw.get("name"), str) or not isinstance(raw.get("version"), str):
        raise ValueError("扩展名称或版本缺失")
    chrome_version(raw["version"])
    return raw


_PERMISSION_FIELDS = (
    "permissions",
    "optional_permissions",
    "host_permissions",
    "optional_host_permissions",
    "content_scripts",
    "externally_connectable",
    "web_accessible_resources",
    "content_security_policy",
    "sandbox",
    "oauth2",
    "devtools_page",
    "chrome_url_overrides",
    "incognito",
    "declarative_net_request",
)


def permission_differences(old: dict[str, Any], new: dict[str, Any]) -> list[str]:
    return [field for field in _PERMISSION_FIELDS if old.get(field) != new.get(field)]


def tree_digest(path: Path) -> str | None:
    assert_regular_path(path, missing_ok=True)
    if not path.exists():
        return None
    if not path.is_dir():
        raise ValueError("目标不是扩展目录")
    digest = hashlib.sha256()
    count = total = 0
    for root, dirs, files in os.walk(path, followlinks=False):
        for name in sorted(dirs) + sorted(files):
            entry = Path(root) / name
            assert_regular_path(entry)
            relative = entry.relative_to(path).as_posix()
            if entry.is_dir():
                digest.update(json.dumps(("d", relative)).encode())
            else:
                count += 1
                total += entry.stat().st_size
                if count > MAX_FILES or total > MAX_EXTRACTED:
                    raise ValueError("扩展目录超出大小限制")
                digest.update(json.dumps(("f", relative, digest_file(entry))).encode())
        dirs.sort()
    return digest.hexdigest()


def _archive_parts(name: str) -> tuple[str, ...]:
    name = name.removesuffix("/")
    parts = tuple(name.split("/"))
    if any(
        not part
        or len(part) > 240
        or part in {".", ".."}
        or part.endswith((" ", "."))
        or _DEVICE.fullmatch(part.split(".")[0].rstrip())
        or re.search(r'[<>:"\\|?*\x00-\x1f]', part)
        for part in parts
    ):
        raise ValueError("更新包含非法路径")
    if PurePosixPath(name).suffix.lower() in _FORBIDDEN_SUFFIXES:
        raise ValueError("更新包含不允许的可执行文件")
    return parts


def safe_extract(package: Path, destination: Path) -> None:
    if package.stat().st_size > MAX_PACKAGE:
        raise ValueError("更新包超出大小限制")
    assert_safe_ancestry(destination.parent)
    with ZipFile(package) as archive:
        entries = archive.infolist()
        if len(entries) > MAX_FILES or sum(info.file_size for info in entries) > MAX_EXTRACTED:
            raise ValueError("更新包解压大小或文件数量超出限制")
        validated = []
        spellings: dict[tuple[str, ...], tuple[str, ...]] = {}
        members: set[tuple[str, ...]] = set()
        files: set[tuple[str, ...]] = set()
        for info in entries:
            parts = _archive_parts(info.orig_filename)
            folded = tuple(part.casefold() for part in parts)
            if folded in members:
                raise ValueError("更新包包含重复路径")
            members.add(folded)
            for depth in range(1, len(parts) + 1):
                prefix = folded[:depth]
                if spellings.setdefault(prefix, parts[:depth]) != parts[:depth]:
                    raise ValueError("更新包包含冲突的路径大小写")
                if depth < len(parts) and prefix in files:
                    raise ValueError("更新包文件占用目录路径")
            kind = stat.S_IFMT(info.external_attr >> 16)
            if (
                kind not in (0, stat.S_IFREG, stat.S_IFDIR)
                or info.external_attr & stat.FILE_ATTRIBUTE_REPARSE_POINT
            ):
                raise ValueError("更新包包含特殊文件")
            if not info.is_dir():
                files.add(folded)
            if info.file_size > max(1024 * 1024, info.compress_size * 1000):
                raise ValueError("更新包压缩比超出限制")
            validated.append((info, parts))
        if any(parts[:depth] in files for parts in spellings for depth in range(1, len(parts))):
            raise ValueError("更新包文件占用目录路径")
        if (
            shutil.disk_usage(destination.parent).free
            < sum(info.file_size for info in entries) + 16 * 1024**2
        ):
            raise OSError("staging 所在卷的可用空间不足")
        destination.mkdir()
        for info, parts in validated:
            entry = destination.joinpath(*parts)
            if info.is_dir():
                entry.mkdir(parents=True, exist_ok=True)
                continue
            entry.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as source, entry.open("xb") as sink:
                shutil.copyfileobj(source, sink, 1024 * 1024)
                sink.flush()
                os.fsync(sink.fileno())
