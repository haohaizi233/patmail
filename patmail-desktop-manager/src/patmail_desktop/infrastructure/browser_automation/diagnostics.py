"""Evidence formatting for automation runs (logs and probes)."""

from __future__ import annotations

from typing import Any

from patmail_desktop.infrastructure.browser_automation.capabilities import ElementInfo


def summarize_tree(elements: list[ElementInfo], limit: int = 200) -> dict[str, Any]:
    """Bounded dump used by diagnostics — enough to debug selectors, no more."""
    counts: dict[str, int] = {}
    for element in elements:
        counts[element.control_type] = counts.get(element.control_type, 0) + 1
    return {
        "total": len(elements),
        "controlTypes": dict(sorted(counts.items())),
        "sample": [element.describe() for element in elements[:limit]],
    }


def selector_report(elements: list[ElementInfo], spec_role: str) -> dict[str, Any]:
    """Which elements a spec matches right now — the selector QA evidence."""
    from patmail_desktop.infrastructure.browser_automation.selectors import ALL_SPECS, collect

    spec = ALL_SPECS[spec_role]
    matches = collect(spec, elements)
    return {
        "role": spec_role,
        "names": list(spec.names),
        "controlTypes": list(spec.control_types),
        "matches": [element.describe() for element in matches[:20]],
    }
