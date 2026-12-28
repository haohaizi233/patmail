"""Compare Phase 12.2 before/after query benchmark artifacts."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


def compare(before_path: Path, after_path: Path) -> dict[str, Any]:
    before = json.loads(before_path.read_text(encoding="utf-8"))
    after = json.loads(after_path.read_text(encoding="utf-8"))
    b_ep = before["actual"]["endpoints"]
    a_ep = after["actual"]["endpoints"]
    rows: list[dict[str, Any]] = []
    for name in sorted(set(b_ep.keys()) & set(a_ep.keys())):
        bm, am = b_ep[name], a_ep[name]
        speedup_p95 = round(bm["p95Ms"] / am["p95Ms"], 2) if am["p95Ms"] > 0 else None
        rows.append(
            {
                "endpoint": name,
                "beforeP95Ms": bm["p95Ms"],
                "afterP95Ms": am["p95Ms"],
                "speedupP95": speedup_p95,
                "beforeMemMb": bm["peakMemoryMb"],
                "afterMemMb": am["peakMemoryMb"],
                "beforeRows": bm["rowsReturnedFromDb"],
                "afterRows": am["rowsReturnedFromDb"],
                "targetP95Ms": am.get("targetP95Ms"),
                "targetMet": am.get("targetMet"),
            }
        )
    return {"beforeLabel": before.get("label"), "afterLabel": after.get("label"), "comparisons": rows}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--before", required=True)
    parser.add_argument("--after", required=True)
    args = parser.parse_args()
    res = compare(Path(args.before), Path(args.after))
    for r in res["comparisons"]:
        print(
            f"{r['endpoint']:22s} P95: {r['beforeP95Ms']:7.1f}ms -> {r['afterP95Ms']:7.1f}ms "
            f"({r['speedupP95']}x) | Mem: {r['beforeMemMb']:6.2f} -> {r['afterMemMb']:6.2f}MB | "
            f"DB rows: {r['beforeRows']:7d} -> {r['afterRows']:5d}"
        )


if __name__ == "__main__":
    main()
