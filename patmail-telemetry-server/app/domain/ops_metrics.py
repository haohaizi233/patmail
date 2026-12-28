"""Low-cardinality in-process platform self-monitoring metrics (Phase 12.2).

Never records high-cardinality labels (runId, eventId, installationId, raw URLs).
Never calls back into business telemetry ingestion (zero recursion).
"""

from __future__ import annotations

import threading
import time
from collections import defaultdict, deque
from typing import Any

from app.domain.analytics import percentile, utc_now_iso


class OpsMetricsCollector:
    def __init__(self, *, max_samples_per_route: int = 500) -> None:
        self._lock = threading.RLock()
        self._max_samples = max_samples_per_route
        self._started_at = utc_now_iso()
        self._started_mono = time.monotonic()
        self._in_flight = 0
        self._total_requests = 0
        self._status_classes: dict[str, int] = defaultdict(int)
        self._error_5xx = 0
        self._timeout_count = 0
        self._route_durations: dict[str, deque[float]] = defaultdict(lambda: deque(maxlen=self._max_samples))
        self._route_counts: dict[str, int] = defaultdict(int)
        self._ingest_batches = 0
        self._ingest_http_requests = 0
        self._ingest_http_5xx = 0
        self._ingest_events_received = 0
        self._ingest_events_accepted = 0
        self._ingest_events_duplicate = 0
        self._ingest_events_rejected = 0
        self._ingest_gzip_errors = 0
        self._ingest_max_batch_size = 0
        self._ingest_batch_durations_ms: deque[float] = deque(maxlen=500)
        self._slow_queries = 0
        self._db_errors = 0

    def enter_request(self) -> None:
        with self._lock:
            self._in_flight += 1

    def exit_request(self, route_template: str, status_code: int, duration_ms: float) -> None:
        cls = f"{status_code // 100}xx"
        safe_route = route_template[:120] if route_template else "unmatched"
        with self._lock:
            self._in_flight = max(0, self._in_flight - 1)
            self._total_requests += 1
            self._status_classes[cls] += 1
            if status_code >= 500:
                self._error_5xx += 1
            if status_code in (408, 504):
                self._timeout_count += 1
            self._route_counts[safe_route] += 1
            self._route_durations[safe_route].append(duration_ms)
            if safe_route == "/api/v1/telemetry/events/batch":
                self._ingest_http_requests += 1
                if status_code >= 500:
                    self._ingest_http_5xx += 1

    def record_ingest_batch(
        self,
        *,
        received: int,
        accepted: int,
        duplicate: int,
        rejected: int,
        duration_ms: float,
    ) -> None:
        with self._lock:
            self._ingest_batches += 1
            self._ingest_events_received += received
            self._ingest_events_accepted += accepted
            self._ingest_events_duplicate += duplicate
            self._ingest_events_rejected += rejected
            if received > self._ingest_max_batch_size:
                self._ingest_max_batch_size = received
            self._ingest_batch_durations_ms.append(duration_ms)

    def record_gzip_error(self) -> None:
        with self._lock:
            self._ingest_gzip_errors += 1

    def record_slow_query(self) -> None:
        with self._lock:
            self._slow_queries += 1

    def record_db_error(self) -> None:
        with self._lock:
            self._db_errors += 1

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            uptime_sec = round(time.monotonic() - self._started_mono, 1)
            all_durs: list[float] = []
            top_routes: list[dict[str, Any]] = []
            for route, durs in self._route_durations.items():
                d_list = list(durs)
                all_durs.extend(d_list)
                top_routes.append(
                    {
                        "route": route,
                        "count": self._route_counts[route],
                        "p50Ms": round(percentile(d_list, 50), 1) if d_list else None,
                        "p95Ms": round(percentile(d_list, 95), 1) if d_list else None,
                        "p99Ms": round(percentile(d_list, 99), 1) if d_list else None,
                    }
                )
            top_routes.sort(key=lambda r: -(r["p95Ms"] or 0.0))
            batch_durs = list(self._ingest_batch_durations_ms)
            return {
                "startedAt": self._started_at,
                "uptimeSeconds": uptime_sec,
                "http": {
                    "totalRequests": self._total_requests,
                    "activeRequests": self._in_flight,
                    "statusClasses": dict(self._status_classes),
                    "error5xxCount": self._error_5xx,
                    "timeoutCount": self._timeout_count,
                    "p50Ms": round(percentile(all_durs, 50), 1) if all_durs else None,
                    "p95Ms": round(percentile(all_durs, 95), 1) if all_durs else None,
                    "p99Ms": round(percentile(all_durs, 99), 1) if all_durs else None,
                    "slowestRoutes": top_routes[:10],
                },
                "ingestion": {
                    "httpRequests": self._ingest_http_requests,
                    "http5xxCount": self._ingest_http_5xx,
                    "batchesReceived": self._ingest_batches,
                    "eventsReceived": self._ingest_events_received,
                    "eventsAccepted": self._ingest_events_accepted,
                    "eventsDuplicate": self._ingest_events_duplicate,
                    "eventsRejected": self._ingest_events_rejected,
                    "gzipErrors": self._ingest_gzip_errors,
                    "maxBatchSize": self._ingest_max_batch_size,
                    "avgBatchSize": round(self._ingest_events_received / self._ingest_batches, 1)
                    if self._ingest_batches > 0
                    else 0.0,
                    "batchP50Ms": round(percentile(batch_durs, 50), 1) if batch_durs else None,
                    "batchP95Ms": round(percentile(batch_durs, 95), 1) if batch_durs else None,
                },
                "database": {
                    "slowQueryCount": self._slow_queries,
                    "dbErrorCount": self._db_errors,
                },
            }
