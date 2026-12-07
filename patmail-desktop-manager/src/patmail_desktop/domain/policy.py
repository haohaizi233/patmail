import hashlib
from dataclasses import dataclass
from typing import Protocol

from semver import Version


@dataclass(frozen=True)
class DeploymentPolicy:
    pinned_version: str | None = None
    minimum_version: str | None = None
    blocked_versions: frozenset[str] = frozenset()

    def allows(self, version: str, device_id: str, percentage: int) -> bool:
        candidate = Version.parse(version)
        if self.pinned_version is not None and str(candidate) != self.pinned_version:
            return False
        if self.minimum_version is not None and candidate < Version.parse(self.minimum_version):
            return False
        if str(candidate) in self.blocked_versions:
            return False
        bucket = int.from_bytes(hashlib.sha256(device_id.encode()).digest(), "big") % 100
        return bucket < percentage


@dataclass(frozen=True)
class UpdateOutcome:
    device_id: str
    version: str
    stage: str
    healthy: bool


class PolicyProvider(Protocol):
    def policy(self) -> DeploymentPolicy: ...

    def report(self, outcome: UpdateOutcome) -> None: ...


class LocalPolicyProvider:
    def __init__(self, policy: DeploymentPolicy | None = None) -> None:
        self._policy = policy or DeploymentPolicy()
        self.reports: list[UpdateOutcome] = []

    def policy(self) -> DeploymentPolicy:
        return self._policy

    def report(self, outcome: UpdateOutcome) -> None:
        self.reports.append(outcome)


@dataclass(frozen=True)
class DesktopUpdatePlan:
    """Input contract for a future independent desktop updater process."""

    version: str
    package_name: str
    package_sha256: str
    product_id: str = "patmail-desktop-manager"

    def matches_running_product(self, current: str) -> bool:
        candidate = Version.parse(self.version)
        return (
            self.product_id == "patmail-desktop-manager"
            and candidate > Version.parse(current)
            and self.package_name == f"PatmailDesktopManager-v{self.version}-x64.zip"
            and len(self.package_sha256) == 64
            and all(char in "0123456789abcdef" for char in self.package_sha256)
        )
