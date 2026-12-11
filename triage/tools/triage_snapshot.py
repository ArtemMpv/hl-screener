#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Zrzut kandydatow triage (ingest) do JSON — dowod "score_q bez zmian".

Uruchamiany PRZED i PO wdrozeniu etykiety confluence (karta t_cdce25d6).
Ten sam kod sciezki co run_triage.py (TRIAGE_MODE=ingest), bez zapisu do bazy.

usage: python3 triage_snapshot.py /tmp/conf_before.json
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import sys

sys.path.insert(0, os.path.join(ROOT_DIR, "triage"))
import triage_core as TC          # noqa: E402
import triage_ingest as TI        # noqa: E402


def main(out_path):
    cands, stats = TI.build_candidates()
    for c in cands:
        ctx = c.get("context") or {}
        if c.get("stale"):
            c["score_q"] = None
            c["components"] = {}
        else:
            score, comp = TC.score_from_sources(c, ctx)
            c["score_q"] = score
            c["components"] = comp
    TC.assign_tiers(cands)
    rows = []
    for c in cands:
        rows.append({
            "key": "%s|%s|%s" % (c.get("token"), c.get("tf"), c.get("side")),
            "token": c.get("token"), "tf": c.get("tf"), "side": c.get("side"),
            "kind": c.get("kind"), "engine": c.get("engine"),
            "plan_score": c.get("plan_score"),
            "score_q": c.get("score_q"), "tier": c.get("tier"),
            "components": c.get("components"),
            "stale": c.get("stale"),
            "stale_sources": c.get("stale_sources"),
            "missing": c.get("missing"),
            "context_keys": sorted((c.get("context") or {}).keys()),
        })
    doc = {"plan_run": stats.get("plan_run"), "now_ts": stats.get("now_ts"),
           "stats": {k: v for k, v in stats.items() if k != "now_ts"},
           "n": len(rows), "rows": rows}
    with open(out_path, "w") as f:
        json.dump(doc, f, ensure_ascii=False, sort_keys=True, default=str)
    print("[snapshot] %s: %d kandydatow · plan_run %s · labels %s" % (
        out_path, len(rows), stats.get("plan_run"), stats.get("levels_labels")))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "/tmp/triage_snapshot.json")
