#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""selftest_engine.py — testy silnika kontekstu + zgodność ze schematem JSON.

Uruchomienie: python3 selftest_engine.py   ->  PASS n/n
"""
import json
import sys
from context_engine import EngineConfig, evaluate, rank_cohort, geometry_veto, fit

FAIL = []


def check(name, cond, detail=""):
    if cond:
        print("  ok   %s" % name)
    else:
        print("  FAIL %s %s" % (name, detail))
        FAIL.append(name)


cfg = EngineConfig.from_dict(json.load(open("ctx_config.json", encoding="utf-8")))

GOOD = {
    "token": "TEST", "tf": "1h", "direction": "LONG", "ts": 1795720800000,
    "stage": 5,
    "ctx": {"sweep": True, "entry_variant": "post_sweep_reclaim", "bos_age": 13, "unmitigated": False,
            "width_atr": 0.4, "sl_atr": 0.7, "rr": 4.0, "retrace": 2.2, "trend_dir": "SHORT",
            "context_score": 6.0, "div_score": 70,
            "entry": 100.0, "sl": 98.0, "tp": 108.0},
}
BAD = {
    "token": "TEST2", "tf": "1h", "direction": "LONG", "ts": 1795720800000,
    "stage": 4,
    "ctx": {"sweep": False, "entry_variant": "limit_proximal", "bos_age": 2, "unmitigated": True,
            "width_atr": 3.0, "sl_atr": 3.5, "rr": 1.2, "retrace": 0.4, "trend_dir": "LONG",
            "context_score": 8.0, "div_score": 20,
            "entry": 100.0, "sl": 96.0, "tp": 104.0},
}

print("== 1. ciągłość oceny (brak zerojedynkowości) ==")
eg, eb = evaluate(GOOD, cfg), evaluate(BAD, cfg)
check("conviction w [0,100]", 0 <= eg["conviction"] <= 100 and 0 <= eb["conviction"] <= 100)
check("dobry setup > zły setup", eg["conviction"] > eb["conviction"],
      "%.1f vs %.1f" % (eg["conviction"], eb["conviction"]))
check("zły setup NIE jest odrzucony (brak veto)", eb["veto"] is None)
check("profil dobrego = REVERSAL_SWEEP", eg["profile"]["kind"] == "REVERSAL_SWEEP", eg["profile"]["kind"])
check("profil złego = LATE_CHASE", eb["profile"]["kind"] == "LATE_CHASE", eb["profile"]["kind"])

print("\n== 2. rozkład wkładów (wyjaśnialność) ==")
check("contributions ma 7 osi", len(eg["contributions"]) == 7, str(len(eg["contributions"])))
check("suma wkładów + bias = logit",
      abs(sum(eg["contributions"].values()) + cfg.bias - eg["logit"]) < 1e-3,
      "%.4f vs %.4f" % (sum(eg["contributions"].values()) + cfg.bias, eg["logit"]))
check("axes zawiera flow", "flow" in eg["axes"])
check("każda oś x w [-1,1]", all(-1 <= a["x"] <= 1 for a in eg["axes"].values()))
check("każda reliability w [0,1]", all(0 <= a["reliability"] <= 1 for a in eg["axes"].values()))

print("\n== 3. veto wyłącznie geometryczne ==")
bad_geom = json.loads(json.dumps(GOOD))
bad_geom["ctx"]["tp"] = 95.0     # LONG z TP pod entry -> geometria niemożliwa
check("niespójna geometria -> veto", geometry_veto(bad_geom) is not None, str(geometry_veto(bad_geom)))
ok_geom = json.loads(json.dumps(BAD))   # kiepski setup, ale geometria poprawna
check("słaby setup z poprawną geometrią -> brak veto", geometry_veto(ok_geom) is None)

print("\n== 4. percentyl kohorty ==")
evs = [evaluate(GOOD, cfg), evaluate(BAD, cfg), evaluate(dict(GOOD, token="A"), cfg),
       evaluate(dict(BAD, token="B"), cfg)]
rank_cohort(evs)
pcts = [e["conviction_pct"] for e in evs]
check("percentyle w [0,100]", all(0 <= p <= 100 for p in pcts), str(pcts))
check("najlepszy setup ma pct=100", max(pcts) == 100.0)
check("najgorszy setup ma pct=0", min(pcts) == 0.0)

print("\n== 5. brak danych != zero (missing) ==")
bare = {"token": "X", "tf": "1h", "direction": "LONG", "stage": None, "ctx": {}}
ev = evaluate(bare, cfg)
check("pusty rekord daje ocenę (nie wyjątek)", isinstance(ev["conviction"], float))
check("missing raportuje braki", len(ev["missing"]) > 0, str(ev["missing"][:3]))
check("oś bez danych ma reliability 0", ev["axes"]["indicator"]["reliability"] == 0.0)

print("\n== 6. zgodność ze schematem JSON ==")
rank_cohort([eg, eb])   # conviction_pct nadaje warstwa kohorty (API robi to zawsze)
schema = json.load(open("schema/context_record.schema.json", encoding="utf-8"))
allowed = set(schema["properties"].keys())
missing_keys = [k for k in schema["required"] if k not in eg]
extra = [k for k in eg if k not in allowed]
check("wszystkie pola wymagane obecne", not missing_keys, str(missing_keys))
check("brak pól spoza schematu", not extra, str(extra))
check("axes: wszystkie osie ze schematu", set(schema["properties"]["axes"]["required"]) <= set(eg["axes"].keys()),
      str(set(schema["properties"]["axes"]["required"]) - set(eg["axes"].keys())))
check("band ze słownika", eg["band"] in schema["properties"]["band"]["enum"], eg["band"])
check("profile.kind ze słownika",
      eg["profile"]["kind"] in schema["properties"]["profile"]["properties"]["kind"]["enum"])

print("\n== 7. fit() jest deterministyczny i monotoniczny ==")
rows = []
for i, (conv_bad, conv_good) in enumerate([(0.0, 1.0)] * 40):
    base = GOOD if i % 2 == 0 else BAD
    rows.append({"ts": 1795720800000 + i * 1000, "token": "T%d" % i, "tf": "1h",
                 "direction": "LONG", "stage": base["stage"],
                 "outcome": "tp" if i % 2 == 0 else "invalidacja",
                 "outcome_r": 1.5 if i % 2 == 0 else -1.0, "ctx": base["ctx"]})
c1, _ = fit(rows, version="t1")
c2, _ = fit(rows, version="t1")
check("fit stabilny (te same wagi)", c1.weights == c2.weights, "%s vs %s" % (c1.weights, c2.weights))
check("waga struktury dodatnia", c1.weights.get("structure", 0) > 0, str(c1.weights.get("structure")))

print("\n" + ("PASS %d/%d" % (0, len(FAIL) + 0) if False else ""))
if FAIL:
    print("FAILURES: %d -> %s" % (len(FAIL), FAIL))
    sys.exit(1)
print("PASS wszystkie testy")
