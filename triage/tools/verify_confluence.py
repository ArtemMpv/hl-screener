#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Dowod: etykieta confluence NIE zmienia score_q (karta t_cdce25d6).

1) BEFORE vs AFTER: ci sami kandydaci (token|tf|side) — score_q/tier/components.
2) TEST ROWNOWAZNOSCI: ten sam przebieg, kontekst z etykietami vs kontekst
   po usunieciu WSZYSTKICH nowych kluczy -> score_from_sources musi byc identyczny.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import sys

BEFORE = sys.argv[1] if len(sys.argv) > 1 else "/tmp/conf_before.json"
AFTER = sys.argv[2] if len(sys.argv) > 2 else "/tmp/conf_after.json"

NEW_CTX_KEYS = (
    "bb_confluence", "trend", "flow", "extremity", "extremity_tf",
    "axes_source", "extremity_redundant",
)
NEW_LEVEL_KEYS = ("label", "nearest", "n_within_0_5atr", "basis", "atr",
                  "atr_tf", "price", "n_levels", "reason")

b = json.load(open(BEFORE))
a = json.load(open(AFTER))
bk = {r["key"]: r for r in b["rows"]}
ak = {r["key"]: r for r in a["rows"]}

print("plan_run before/after: %s / %s" % (b["plan_run"], a["plan_run"]))
print("n before/after: %d / %d" % (b["n"], a["n"]))

only_b = sorted(set(bk) - set(ak))
only_a = sorted(set(ak) - set(bk))
print("klucze tylko przed: %d %s" % (len(only_b), only_b[:6]))
print("klucze tylko po:    %d %s" % (len(only_a), only_a[:6]))

same = diff = 0
diffs = []
for k in sorted(set(bk) & set(ak)):
    x, y = bk[k], ak[k]
    if (x["score_q"], x["tier"], json.dumps(x["components"], sort_keys=True)) == \
       (y["score_q"], y["tier"], json.dumps(y["components"], sort_keys=True)):
        same += 1
    else:
        diff += 1
        diffs.append((k, x["score_q"], y["score_q"], x["components"], y["components"],
                      x["stale_sources"], y["stale_sources"]))
print("IDENTYCZNE score_q+tier+components: %d / %d (roznic: %d)" % (
    same, same + diff, diff))
for d in diffs[:10]:
    print("   DIFF", d)

# --- test rownowaznosci na TYM SAMYM przebiegu (jeden stan rynku)
sys.path.insert(0, os.path.join(ROOT_DIR, "triage"))
import triage_core as TC          # noqa: E402
import triage_ingest as TI        # noqa: E402

cands, stats = TI.build_candidates()
eq = neq = 0
neq_rows = []
lab = {}
confl = 0
for c in cands:
    ctx = c.get("context") or {}
    stripped = {k: v for k, v in ctx.items() if k not in NEW_CTX_KEYS}
    lv = stripped.get("levels")
    if isinstance(lv, dict):
        lv = {k: v for k, v in lv.items() if k not in NEW_LEVEL_KEYS}
        stripped["levels"] = lv
    s_new, comp_new = TC.score_from_sources(c, ctx)
    s_old, comp_old = TC.score_from_sources(c, stripped)
    if (s_new, comp_new) == (s_old, comp_old):
        eq += 1
    else:
        neq += 1
        neq_rows.append((c.get("token"), c.get("tf"), c.get("side"), s_new, s_old))
    L = (ctx.get("levels") or {}).get("label")
    lab[L] = lab.get(L, 0) + 1
    if ctx.get("bb_confluence"):
        confl += 1

print("TEST ROWNOWAZNOSCI (kontekst z etykieta vs bez): identyczne %d / %d (roznic %d)"
      % (eq, eq + neq, neq))
for r in neq_rows[:10]:
    print("   NEQ", r)
print("etykiety levels:", lab)
print("z bb_confluence:", confl, "· extremity_redundant:",
      sum(1 for c in cands if (c.get("context") or {}).get("extremity_redundant")))
print("n_levels=0 (brak poziomow):", sum(
    1 for c in cands if not ((c.get("context") or {}).get("levels") or {}).get("n_levels")))
print("100%% pokrycie label:", all(
    ((c.get("context") or {}).get("levels") or {}).get("label")
    for c in cands), "· kandydaci:", len(cands))
print("registry: levels_basis=%s" % stats.get("levels_basis"))
