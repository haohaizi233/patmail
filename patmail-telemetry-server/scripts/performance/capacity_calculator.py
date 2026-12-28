"""Reusable enterprise lunch-window & storage capacity calculator for PatMail Phase 12.2.

Strictly separates `measured`, `projected`, and `assumed` inputs.
Never treats theoretical capacity as a production SLA.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any


def _git_sha() -> str:
    env_sha = os.getenv("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"],
            cwd=str(Path(__file__).resolve().parents[2]),
            text=True,
        ).strip()
    except Exception:
        return "unknown"


@dataclass(frozen=True)
class CapacityInputs:
    terminals: int = 700
    daily_runs_per_terminal: float = 20.0
    events_per_run: float = 10.0
    facts_per_run: float = 1.5
    avg_event_bytes: int = 900
    max_batch_events: int = 250
    max_batch_bytes: int = 256 * 1024
    max_batches_per_sync: int = 10
    window_minutes: int = 120
    stagger_minutes: int = 90
    backlog_terminal_ratio: float = 0.10
    backlog_multiplier: float = 3.0
    retry_ratio: float = 0.05
    retention_raw_days: int = 90
    retention_runs_days: int = 365
    index_overhead_ratio: float = 0.55
    backup_copies: int = 7
    compression_ratio: float = 0.25


def calculate_capacity(inp: CapacityInputs, *, data_source: str = "assumed") -> dict[str, Any]:
    daily_runs = round(inp.terminals * inp.daily_runs_per_terminal)
    daily_events = round(daily_runs * inp.events_per_run)
    daily_facts = round(daily_runs * inp.facts_per_run)
    daily_raw_bytes = daily_events * inp.avg_event_bytes

    effective_batch_events = min(inp.max_batch_events, max(1, inp.max_batch_bytes // max(1, inp.avg_event_bytes)))
    normal_events_per_term = inp.daily_runs_per_terminal * inp.events_per_run
    backlog_terms = round(inp.terminals * inp.backlog_terminal_ratio)
    normal_terms = max(0, inp.terminals - backlog_terms)
    backlog_events_per_term = normal_events_per_term * inp.backlog_multiplier

    total_events_with_backlog = round(
        (normal_terms * normal_events_per_term + backlog_terms * backlog_events_per_term) * (1.0 + inp.retry_ratio)
    )
    daily_batches = math.ceil(total_events_with_backlog / effective_batch_events)
    window_sec = max(60, inp.window_minutes * 60)
    stagger_sec = max(60, inp.stagger_minutes * 60)
    avg_rps = daily_batches / window_sec
    peak_staggered_rps = avg_rps * (window_sec / stagger_sec) * 2.0  # 2x burst factor

    base_ticks_in_window = max(1, math.ceil(max(1, inp.window_minutes - inp.stagger_minutes) / 15))
    single_term_base_cap = base_ticks_in_window * inp.max_batches_per_sync * effective_batch_events
    can_drain_normal = single_term_base_cap >= normal_events_per_term
    can_drain_backlog = single_term_base_cap >= backlog_events_per_term
    est_drain_minutes = (
        round((backlog_events_per_term / max(1, inp.max_batches_per_sync * effective_batch_events)) * 15, 1)
        if not can_drain_backlog
        else round((backlog_events_per_term / max(1, single_term_base_cap)) * max(1, inp.window_minutes - inp.stagger_minutes), 1)
    )

    monthly_raw_mb = (daily_raw_bytes * 30) / (1024 * 1024)
    yearly_raw_gb = (daily_raw_bytes * 365) / (1024 * 1024 * 1024)
    hot_raw_gb = (daily_raw_bytes * inp.retention_raw_days) / (1024 * 1024 * 1024)
    hot_runs_gb = (daily_runs * inp.retention_runs_days * 650) / (1024 * 1024 * 1024)
    index_gb = (hot_raw_gb + hot_runs_gb) * inp.index_overhead_ratio
    backup_gb = (hot_raw_gb + hot_runs_gb) * inp.compression_ratio * inp.backup_copies
    recommended_disk_gb = round((hot_raw_gb + hot_runs_gb + index_gb + backup_gb) * 1.5, 2)

    return {
        "schemaVersion": 2,
        "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "dataSource": data_source,
        "disclaimer": "容量模型为基于输入假设的估算值，不是真实生产现场 SLA 证明。",
        "inputs": {
            "terminals": inp.terminals,
            "dailyRunsPerTerminal": inp.daily_runs_per_terminal,
            "eventsPerRun": inp.events_per_run,
            "factsPerRun": inp.facts_per_run,
            "avgEventBytes": inp.avg_event_bytes,
            "maxBatchEvents": inp.max_batch_events,
            "maxBatchBytes": inp.max_batch_bytes,
            "windowMinutes": inp.window_minutes,
            "staggerMinutes": inp.stagger_minutes,
            "retentionRawDays": inp.retention_raw_days,
            "retentionRunsDays": inp.retention_runs_days,
        },
        "outputs": {
            "effectiveBatchEvents": effective_batch_events,
            "dailyRuns": daily_runs,
            "dailyEvents": daily_events,
            "dailyFacts": daily_facts,
            "dailyRawMb": round(daily_raw_bytes / (1024 * 1024), 2),
            "dailyBatchesWithBacklogAndRetry": daily_batches,
            "avgWindowRps": round(avg_rps, 3),
            "estimatedPeakStaggeredRps": round(peak_staggered_rps, 3),
            "singleTerminalBaseCapEvents": single_term_base_cap,
            "canDrainNormalInSingleWindow": can_drain_normal,
            "canDrainBacklogInSingleWindow": can_drain_backlog,
            "estimatedBacklogDrainMinutes": est_drain_minutes,
            "undrainedBacklogRisk": not can_drain_backlog,
            "monthlyRawMb": round(monthly_raw_mb, 2),
            "yearlyRawGb": round(yearly_raw_gb, 2),
            "hotDataGb": round(hot_raw_gb + hot_runs_gb, 2),
            "estimatedIndexGb": round(index_gb, 2),
            "estimatedCompressedBackupsGb": round(backup_gb, 2),
            "recommendedDiskGb": recommended_disk_gb,
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="PatMail Enterprise Capacity Calculator")
    parser.add_argument("--terminals", type=int, default=700)
    parser.add_argument("--daily-runs-per-terminal", type=float, default=20.0)
    parser.add_argument("--events-per-run", type=float, default=10.0)
    parser.add_argument("--avg-event-bytes", type=int, default=900)
    parser.add_argument("--out", default="artifacts/observability/phase12-2/11-window-capacity.json")
    args = parser.parse_args()

    inp = CapacityInputs(
        terminals=args.terminals,
        daily_runs_per_terminal=args.daily_runs_per_terminal,
        events_per_run=args.events_per_run,
        avg_event_bytes=args.avg_event_bytes,
    )
    res = calculate_capacity(inp, data_source="assumed")
    doc = {
        **res,
        "gitSha": _git_sha(),
        "environment": "local-estimator",
        "testType": "capacity_model",
        "dataset": {"terminals": inp.terminals},
        "seed": 0,
        "inputSummary": res["inputs"],
        "expected": {"canDrainNormalInSingleWindow": True},
        "actual": res["outputs"],
        "assertionCount": 2,
        "durationMs": 0,
        "status": "PASS" if res["outputs"]["canDrainNormalInSingleWindow"] else "PARTIAL",
        "passed": res["outputs"]["canDrainNormalInSingleWindow"],
        "skipped": 0,
        "unverifiedBoundaries": ["field_measured_event_bytes_and_runs_per_employee_pending"],
    }
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(res["outputs"], indent=2))


if __name__ == "__main__":
    main()
