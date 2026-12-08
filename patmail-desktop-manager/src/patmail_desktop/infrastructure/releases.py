"""GitHub compatible release discovery."""

from __future__ import annotations

from contextlib import nullcontext
from dataclasses import dataclass
from datetime import datetime
from time import sleep
from typing import Any

import httpx
import semver


@dataclass(frozen=True)
class ReleaseAsset:
    name: str
    url: str
    size: int
    api_url: str = ""

    @property
    def download_url(self) -> str:
        return self.url


@dataclass(frozen=True)
class Release:
    version: semver.Version
    tag: str
    notes: str
    published_at: datetime | None
    prerelease: bool
    assets: tuple[ReleaseAsset, ...]

    def package_asset(self) -> ReleaseAsset:
        name = f"patmail-extension-v{self.version}.zip"
        for asset in self.assets:
            if asset.name == name:
                return asset
        raise LookupError(f"Release {self.tag} has no exact package asset {name}")


@dataclass(frozen=True)
class ReleaseCheck:
    release: Release | None
    etag: str | None = None
    not_modified: bool = False


class ReleaseProvider:
    def latest(self, channel: str = "stable", *, etag: str | None = None) -> ReleaseCheck:
        raise NotImplementedError


class GitHubReleaseProvider(ReleaseProvider):
    def __init__(
        self,
        owner: str = "haohaizi233",
        repository: str = "patmail",
        *,
        base_url: str = "https://api.github.com",
        token: str | None = None,
        timeout: float = 15.0,
        client: httpx.Client | None = None,
    ) -> None:
        self.owner, self.repository, self.base_url = owner, repository, base_url.rstrip("/")
        self.token, self.timeout, self._client = token, timeout, client

    def latest(self, channel: str = "stable", *, etag: str | None = None) -> ReleaseCheck:
        if channel not in {"stable", "beta"}:
            raise ValueError("channel must be stable or beta")
        headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if etag:
            headers["If-None-Match"] = etag
        # GitHub's /latest is repository-wide and can point to the desktop product.
        url = f"{self.base_url}/repos/{self.owner}/{self.repository}/releases"
        parsed = httpx.URL(url)
        if parsed.scheme != "https" or not parsed.host or parsed.userinfo:
            raise ValueError("release API URL must use HTTPS")
        with nullcontext(self._client) if self._client else httpx.Client(timeout=self.timeout) as client:
            for attempt in range(3):
                try:
                    response = client.get(
                        url, headers=headers, params={"per_page": 100}, follow_redirects=False
                    )
                except httpx.TransportError:
                    if attempt == 2:
                        raise
                else:
                    if response.status_code not in (500, 502, 503, 504) or attempt == 2:
                        break
                sleep(2**attempt)
        if response.is_redirect and response.status_code != 304:
            raise ValueError("release API redirects are refused to protect credentials")
        if response.status_code == 304:
            return ReleaseCheck(None, etag, True)
        response.raise_for_status()
        body = response.json()
        items: list[dict[str, Any]] = body if isinstance(body, list) else [body]
        candidates = []
        for item in items:
            if not isinstance(item, dict) or item.get("draft"):
                continue
            # The repository hosts two products. Desktop tags/releases are never
            # eligible for the extension OTA, including GitHub's /latest result.
            tag = str(item.get("tag_name", ""))
            if tag.startswith("desktop-") or any(
                str(asset.get("name", "")).startswith(("PatmailDesktopManager", "patmail-desktop"))
                for asset in item.get("assets", [])
                if isinstance(asset, dict)
            ):
                continue
            try:
                candidates.append(self._parse(item))
            except (TypeError, ValueError, KeyError):
                continue
        candidates = [r for r in candidates if (r.prerelease if channel == "beta" else not r.prerelease)]
        candidates.sort(key=lambda r: r.version, reverse=True)
        return ReleaseCheck(candidates[0] if candidates else None, response.headers.get("ETag"))

    @staticmethod
    def _parse(item: dict[str, Any]) -> Release:
        tag = str(item["tag_name"])
        version = semver.Version.parse(tag.removeprefix("v"))
        published = item.get("published_at")
        assets = tuple(
            ReleaseAsset(
                str(a["name"]), str(a["browser_download_url"]), int(a.get("size", 0)), str(a.get("url", ""))
            )
            for a in item.get("assets", [])
            if str(a.get("browser_download_url", "")).startswith("https://")
        )
        return Release(
            version,
            tag,
            str(item.get("body") or ""),
            datetime.fromisoformat(published.replace("Z", "+00:00")) if published else None,
            bool(item.get("prerelease")),
            assets,
        )
