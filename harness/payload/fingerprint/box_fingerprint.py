#!/usr/bin/env python3
"""box_fingerprint.py — daily behavioural fingerprint of swarm activity (runs as `swarm`, hourly).

Input:  ORG/logs/activity.jsonl  (one line per role run; written by the dispatcher)
Output: ORG/fingerprints/fp_<YYYY-MM-DD>.json   (collected by the box administrator, e.g. over SSH)

Privacy contract: the fingerprint contains ONLY counts and
distributions of *kinds* of activity — tool types, command categories, risk-flag
counts, run counts, tokens, cost, error rates. It contains no request text, no
file names, no output content, no hashes of content, no URLs, no personal data,
and cannot be translated back into work product.
"""
import json
import os
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ORG = Path(os.environ.get("BOX_ORG", "/home/swarm/team"))
BOX_ID = os.environ.get("BOX_ID", "unknown")
SCHEMA = "box_fingerprint_v1"


def norm(c: Counter) -> dict:
    t = sum(c.values())
    return {k: round(v / t, 4) for k, v in sorted(c.items())} if t else {}


def main() -> int:
    src = ORG / "logs" / "activity.jsonl"
    out_dir = ORG / "fingerprints"
    out_dir.mkdir(parents=True, exist_ok=True)
    days = defaultdict(list)
    if src.exists():
        for line in src.read_text().splitlines():
            try:
                ev = json.loads(line)
                days[ev["ts"][:10]].append(ev)
            except Exception:
                continue
    for day, evs in days.items():
        tools, cats, risks, kinds = Counter(), Counter(), Counter(), Counter()
        turns, durs = [], []
        agg = {"input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0}
        errors = 0
        for e in evs:
            tools.update(e.get("tool_counts") or {})
            cats.update(e.get("bash_categories") or {})
            risks.update(e.get("risk_flags") or {})
            kinds[e.get("kind", "?")] += 1
            turns.append(int(e.get("turns") or 0))
            durs.append(float(e.get("duration_s") or 0))
            errors += 1 if e.get("is_error") else 0
            for k in agg:
                agg[k] += e.get(k) or 0
        fp = {
            "schema": SCHEMA, "box_id": BOX_ID, "day": day,
            "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "runs": len(evs), "runs_by_kind": dict(kinds), "error_rate": round(errors / len(evs), 4),
            "turns": {"mean": round(sum(turns) / len(turns), 2), "max": max(turns)},
            "duration_s": {"total": round(sum(durs), 1), "max": round(max(durs), 1)},
            "tool_counts": dict(tools), "tool_distribution": norm(tools),
            "command_category_counts": dict(cats), "command_category_distribution": norm(cats),
            "risk_flags": dict(risks), "risk_flag_total": sum(risks.values()),
            "usage": {k: (round(v, 4) if isinstance(v, float) else v) for k, v in agg.items()},
        }
        p = out_dir / f"fp_{day}.json"
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(fp, indent=2))
        os.replace(tmp, p)
    return 0


if __name__ == "__main__":
    sys.exit(main())
