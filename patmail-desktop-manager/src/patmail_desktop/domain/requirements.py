"""Product compatibility requirements — the single source of version gates.

Every module that needs "which Chrome is new enough" must read it from here or
from the shipped extension manifest; duplicating literals elsewhere is banned.
"""

from __future__ import annotations

from typing import Any, Final

# PatMail MV3 扩展声明的最低 Chrome 版本（manifest.json minimum_chrome_version）。
MIN_BROWSER_VERSION: Final[str] = "114"
MIN_DESKTOP_VERSION: Final[str] = "0.2.0"
PRODUCT_EXTENSION_NAME: Final[str] = "patmail"
MANIFEST_SCHEMA: Final[int] = 3


def manifest_browser_requirement(manifest: dict[str, Any]) -> str:
    """Cross-check the built extension manifest against the product requirement."""
    value = manifest.get("minimum_chrome_version")
    if not isinstance(value, str):
        raise ValueError("扩展 manifest 缺少 minimum_chrome_version")
    _numeric(value)
    if _numeric(value) != _numeric(MIN_BROWSER_VERSION):
        raise ValueError("扩展 manifest 的浏览器版本要求与产品要求不一致")
    return value


def _numeric(value: str) -> tuple[int, ...]:
    parts = value.split(".")
    if not 1 <= len(parts) <= 4 or any(
        not part.isdigit() or (len(part) > 1 and part[0] == "0") for part in parts
    ):
        raise ValueError("无效的浏览器版本号")
    return tuple(int(part) for part in parts)


def browser_version_supported(version: str) -> bool:
    try:
        return _numeric(version) >= _numeric(MIN_BROWSER_VERSION)
    except ValueError:
        return False
