#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""BEFORE/AFTER na TYCH SAMYCH danych: stary modul (backup) vs nowy triage_ingest.

Dwa przebiegi w jednym procesie, sekundy po sobie — te same pliki zrodlowe,
ten sam stan rynku. Roznica = tylko kod. Dowod DoD: score_q identyczny.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import importlib.util
import json
import sys

OLD_PATH = sys.argv[1] if len(sys.argv) > 1 else \
    os.path.join(ROOT_DIR, "backups", "confluence-20261130-1423", "triage_ingest.py")
sys.path.insert(0, os.path.join(ROOT_DIR, "triage"))
import triage_core as TC          # noqa: E402

NEW = __import__("triage_ingest")


def load_old(path):
    spec = importlib.util.spec_from_file_location("triage_ingest_old", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def scored(mod):
    cands, stats = mod.build_candidates()
    for c in cands:
        ctx = c.get("context") or {}
        if c.get("stale"):
            c["score_q"] = None
            c["components"] = {}
        else:
            s, comp = TC.score_from_sources(c, ctx)
            c["score_q"] = s
            c["components"] = comp
    TC.assign_tiers(cands)
    return {("%s|%s|%s" % (c.get("token"), c.get("tf"), c.get("side"))): c
            for c in cands}, stats


OLD = load_old(OLD_PATH)
o, ostats = scored(OLD)
n, nstats = scored(NEW)
print("plan_run old/new: %s / %s" % (ostats.get("plan_run"), nstats.get("plan_run")))
print("kandydaci old/new: %d / %d" % (len(o), len(n)))

fund_old = sum(1 for c in o.values() if "funding" in (c.get("stale_sources") or []))
fund_new = sum(1 for c in n.values() if "funding" in (c.get("stale_sources") or []))
print("stale funding old/new: %d / %d (rozjazd = fluktuacja zrodla, nie kod)"
      % (fund_old, fund_new))

same = diff = 0
diffs = []
for k in sorted(set(o) & set(n)):
    a, b = o[k], n[k]
    if (a["score_q"], a["tier"], json.dumps(a["components"], sort_keys=True)) == \
       (b["score_q"], b["tier"], json.dumps(b["components"], sort_keys=True)):
        same += 1
    else:
        diff += 1
        diffs.append((k, a["score_q"], b["score_q"], a["components"], b["components"],
                      a["stale_sources"], b["stale_sources"]))
print("IDENTYCZNE score_q+tier+components: %d / %d" % (same, same + diff))
for d in diffs[:10]:
    print("   DIFF", d)

print("\n-- NOWY kod: etykiety")
lab = {}
for c in n.values():
    L = ((c.get("context") or {}).get("levels") or {}).get("label")
    lab[L] = lab.get(L, 0) + 1
print("levels.label:", lab)
print("bb_confluence:", sum(1 for c in n.values()
                            if (c.get("context") or {}).get("bb_confluence")))
print("extremity_redundant:", sum(1 for c in n.values()
                                  if (c.get("context") or {}).get("extremity_redundant")))
print("context.levels obecne:", sum(1 for c in n.values()
                                    if isinstance((c.get("context") or {}).get("levels"), dict)))
# 20 kandydatow PRZED / PO (zrzut do raportu, ten sam stan danych)
print("\n%5s %-6s %-6s %-5s %8s %8s %-9s %-6s" % (
    "tok", "tf", "side", "tier", "score_old", "score_new", "label", "bb_confl"))
for k in sorted(set(o) & set(n))[:20]:
    a, b = o[k], n[k]
    L = ((b.get("context") or {}).get("levels") or {}).get("label")
    print("%5s %-6s %-6s %-5s %8s %8s %-9s %-6s" % (
        b.get("token"), b.get("tf"), b.get("side"), b.get("tier"),
        a["score_q"], b["score_q"], L,
        "tak" if (b.get("context") or {}).get("bb_confluence") else "-"))
