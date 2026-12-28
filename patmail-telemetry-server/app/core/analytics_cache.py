"""Bounded watermark-aware adaptive analytics cache (Phase 12.2).

Thread-safe LRU + TTL cache keyed by organization, permission scope, endpoint,
sorted query parameters, org write watermark, and catalog revision.
Strictly no cross-org leakage, bounded memory, toggleable, and observable.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections import OrderedDict
from typing import Any


class AnalyticsCache:
    def __init__(
        self,
        *,
        enabled: bool = True,
        max_entries: int = 256,
        ttl_seconds: float = 30.0,
    ) -> None:
        self.enabled = enabled
        self.max_entries = max(1, int(max_entries))
        self.ttl_seconds = max(0.0, float(ttl_seconds))
        self._lock = threading.RLock()
        self._entries: OrderedDict[str, tuple[float, str, dict[str, Any]]] = OrderedDict()
        self._watermarks: dict[str, int] = {}
        self._hits = 0
        self._misses = 0
        self._evictions = 0
        self._invalidations = 0

    def get_watermark(self, organization_id: str) -> int:
        with self._lock:
            return self._watermarks.get(organization_id, 1)

    def bump_org(self, organization_id: str) -> int:
        with self._lock:
            nxt = self._watermarks.get(organization_id, 1) + 1
            self._watermarks[organization_id] = nxt
            # Evict stale entries for this org eagerly so memory never grows unbounded on writes.
            prefix = f"{organization_id}|"
            stale_keys = [k for k in self._entries if k.startswith(prefix)]
            for k in stale_keys:
                self._entries.pop(k, None)
            self._invalidations += len(stale_keys)
            return nxt

    def make_key(
        self,
        *,
        organization_id: str,
        scope_signature: str,
        endpoint: str,
        params: dict[str, Any],
        catalog_revision: int = 0,
    ) -> str:
        wm = self.get_watermark(organization_id)
        payload = json.dumps(params, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)
        digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()[:24]
        return f"{organization_id}|{wm}|{catalog_revision}|{scope_signature}|{endpoint}|{digest}"

    def get(self, key: str) -> tuple[dict[str, Any], str] | None:
        if not self.enabled or self.ttl_seconds <= 0:
            return None
        now = time.monotonic()
        with self._lock:
            item = self._entries.get(key)
            if item is None:
                self._misses += 1
                return None
            expires_at, etag, value = item
            if now >= expires_at:
                self._entries.pop(key, None)
                self._misses += 1
                return None
            self._entries.move_to_end(key)
            self._hits += 1
            return value, etag

    def set(self, key: str, value: dict[str, Any]) -> str:
        raw = json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)
        etag = f'"{hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]}"'
        if not self.enabled or self.ttl_seconds <= 0:
            return etag
        expires_at = time.monotonic() + self.ttl_seconds
        with self._lock:
            self._entries[key] = (expires_at, etag, value)
            self._entries.move_to_end(key)
            while len(self._entries) > self.max_entries:
                self._entries.popitem(last=False)
                self._evictions += 1
        return etag

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._watermarks.clear()

    def stats(self) -> dict[str, Any]:
        with self._lock:
            total = self._hits + self._misses
            return {
                "enabled": self.enabled,
                "entries": len(self._entries),
                "maxEntries": self.max_entries,
                "ttlSeconds": self.ttl_seconds,
                "hits": self._hits,
                "misses": self._misses,
                "hitRate": round(self._hits / total, 4) if total > 0 else None,
                "evictions": self._evictions,
                "invalidations": self._invalidations,
            }
