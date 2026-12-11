#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""validate_engine.py — walidacja out-of-fold silnika kontekstu (obs.sqlite).

Protokół: 5 bloków czasowych (kolejne równe porcje posortowanych po ts).
Dla każdego bloku: trening na pozostałych, ocena na bloku (out-of-sample).
Raportuje średnie AUC: score_q (obecny scoring) vs osie silnika vs silnik.
Dodatkowo: tabela liftów cech, kalibracja decylowa, presety, profil.
"""

import json
import collections
import statistics
import datetime
from context_engine import (evaluate, fit, extract_features, axis_scores,
                            fit_cells, _cells_from_config, auc, sigmoid, AXES, rank_cohort)

PATH = "obs_export.jsonl"
RESOLVED = {"tp", "sl", "invalidacja"}
K_FOLDS = 5

rows = [json.loads(l) for l in open(PATH, encoding="utf-8")]
rows.sort(key=lambda r: r["ts"])
print("wczytano:", len(rows))


def day(ts):
    return datetime.datetime.utcfromtimestamp(ts / 1000).strftime("%Y-%m-%d")


def win_of(r):
    if r.get("outcome") not in RESOLVED or r.get("outcome_r") is None:
        return None
    return 1 if r["outcome_r"] > 0 else 0


def plan_r(r):
    ctx = r.get("ctx") or {}
    e, sl, op = ctx.get("entry"), ctx.get("sl"), r.get("outcome_price")
    if not (e and sl and op is not None and abs(e - sl) > 0):
        return None
    return (op - e) / (e - sl) if r.get("direction") == "LONG" else (e - op) / (sl - e)


lab = [r for r in rows if win_of(r) is not None]
print("rozliczone z targetem:", len(lab), "| dni:", collections.Counter(day(r["ts"]) for r in lab))
base_all = sum(win_of(r) for r in lab) / len(lab)
print("bazowy odsetek zwycięstw: %.1f%%" % (100 * base_all))

# ── podział na bloki czasowe
blocks = [[] for _ in range(K_FOLDS)]
for i, r in enumerate(lab):
    blocks[int(i * K_FOLDS / len(lab))].append(r)
for i, b in enumerate(blocks):
    print("  blok %d: n=%3d  %s -> %s  win%%=%.1f" % (
        i, len(b), day(b[0]["ts"]), day(b[-1]["ts"]), 100 * sum(win_of(r) for r in b) / len(b)))

# ── walidacja krzyżowa
res = collections.defaultdict(list)
oof = []
for k in range(K_FOLDS):
    test = blocks[k]
    train = [r for i, b in enumerate(blocks) if i != k for r in b]
    cfg, info = fit(train, win_fn=win_of, version="oof-%d" % k)
    cells = _cells_from_config(cfg)

    # baseline 1: obecny scoring
    res["score_q"].append(auc([r.get("score_q") or 0 for r in test], [win_of(r) for r in test]))
    # baseline 2: obecny sedzia rynku
    res["context_score"].append(auc([(r.get("ctx") or {}).get("context_score") or 0 for r in test],
                                    [win_of(r) for r in test]))
    # oś struktury sama (surowy x)
    res["axis_structure"].append(auc([axis_scores(extract_features(r), cells)["structure"]["x"] for r in test],
                                     [win_of(r) for r in test]))
    # model 1-oś: tylko struktura
    tr = [(axis_scores(extract_features(r), cells)["structure"]["x"], win_of(r)) for r in train]
    best = None
    for w in [x / 10.0 for x in range(-30, 31)]:
        for b in [y / 10.0 for y in range(-20, 21)]:
            a = auc([sigmoid(b + w * x) for x, _ in tr], [y for _, y in tr])
            if best is None or a > best[0]:
                best = (a, w, b)
    _, w1, b1 = best
    res["model_structure_only"].append(
        auc([sigmoid(b1 + w1 * axis_scores(extract_features(r), cells)["structure"]["x"]) for r in test],
            [win_of(r) for r in test]))
    # model pełny (wieloosiowy, ranking po logit_rank)
    evs = [evaluate(r, cfg) for r in test]
    res["engine_multi_axis"].append(auc([e["logit_rank"] for e in evs], [win_of(r) for r in test]))
    for e, r in zip(evs, test):
        e["_win"] = win_of(r)
        e["_planR"] = plan_r(r)
        e["_row"] = r
    oof.extend(evs)
    print("  fold %d: score_q %.3f | ctx_score %.3f | axis_struct %.3f | model_struct %.3f | engine %.3f" % (
        k, res["score_q"][-1], res["context_score"][-1], res["axis_structure"][-1],
        res["model_structure_only"][-1], res["engine_multi_axis"][-1]))

print("\n== ŚREDNIE AUC OUT-OF-FOLD (n=%d, %d bloków) ==" % (len(lab), K_FOLDS))
for k, v in res.items():
    print("   %-24s AUC=%.3f  (min %.3f, max %.3f)" % (k, statistics.mean(v), min(v), max(v)))

# ── finalny config na wszystkich danych (do produkcji)
cfg_all, info_all = fit(lab, win_fn=win_of, version="ctx-1-20261126")
json.dump(json.loads(cfg_all.to_json()), open("ctx_config.json", "w"), ensure_ascii=False, indent=1)
print("\n== WAGI OSI (fit na wszystkich %d rozliczonych) ==" % len(lab))
for k, v in sorted(cfg_all.weights.items(), key=lambda kv: -abs(kv[1])):
    print("   %-11s %+.3f" % (k, v))
print("   bias %+.3f | base_rate %.3f" % (cfg_all.bias, cfg_all.base_rate))

# ── lifts cech (co naprawdę niesie informację)
cells = _cells_from_config(cfg_all)
print("\n== LIFTY CECH (log-odds vs baza, po kurczeniu k=12) — top/bottom ==")
flat = []
for f, labs in cells.items():
    for lab_, c in labs.items():
        if c.n >= 40:
            flat.append((c.lift, c.n, f, lab_))
flat.sort()
for lift, n, f, lab_ in flat[:8]:
    print("   %-20s %-26s n=%4d lift=%+.2f" % (f, lab_, n, lift))
print("   ...")
for lift, n, f, lab_ in flat[-8:]:
    print("   %-20s %-26s n=%4d lift=%+.2f" % (f, lab_, n, lift))

# ── kalibracja + presety na OOF
rank_cohort(oof)
oof.sort(key=lambda e: e["conviction_pct"])
n = len(oof)
print("\n== KALIBRACJA OOF po conviction_pct (decyle) ==")
print("   %-7s %-13s %4s %6s %8s %7s %8s %8s" % ("decyl", "pct", "n", "win%", "planR", "sweep%", "LATE%", "REV%"))
for d in range(10):
    ch = oof[int(d * n / 10):int((d + 1) * n / 10)]
    if not ch:
        continue
    prs = [e["_planR"] for e in ch if e["_planR"] is not None]
    print("   %-7d %-13s %4d %6.1f %8s %6.0f%% %6.0f%% %6.0f%%" % (
        d + 1, "%.0f-%.0f" % (ch[0]["conviction_pct"], ch[-1]["conviction_pct"]), len(ch),
        100.0 * sum(e["_win"] for e in ch) / len(ch),
        ("%+.2f" % statistics.mean(prs)) if prs else "-",
        100.0 * sum(1 for e in ch if (e["_row"].get("ctx") or {}).get("sweep")) / len(ch),
        100.0 * sum(1 for e in ch if e["profile"]["kind"] == "LATE_CHASE") / len(ch),
        100.0 * sum(1 for e in ch if e["profile"]["kind"] == "REVERSAL_SWEEP") / len(ch)))

print("\n== PRESETY na OOF (n=%d, baza win%%=%.1f) ==" % (len(oof), 100.0 * sum(e["_win"] for e in oof) / len(oof)))


def preset(name, cond):
    sel = [e for e in oof if cond(e)]
    if not sel:
        print("   %-46s BRAK" % name)
        return
    prs = [e["_planR"] for e in sel if e["_planR"] is not None]
    print("   %-46s n=%3d (%3.0f%%) win%%=%5.1f planR=%s" % (
        name, len(sel), 100.0 * len(sel) / len(oof), 100.0 * sum(e["_win"] for e in sel) / len(sel),
        ("%+.2f" % statistics.mean(prs)) if prs else "-"))


preset("WSZYSTKO", lambda e: True)
preset("conviction_pct >= 70", lambda e: e["conviction_pct"] >= 70)
preset("conviction_pct >= 90", lambda e: e["conviction_pct"] >= 90)
preset("REVERSAL_SWEEP (profil)", lambda e: e["profile"]["kind"] == "REVERSAL_SWEEP")
preset("REVERSAL_SWEEP + pct>=50", lambda e: e["profile"]["kind"] == "REVERSAL_SWEEP" and e["conviction_pct"] >= 50)
preset("bez LATE_CHASE + pct>=50", lambda e: e["profile"]["kind"] != "LATE_CHASE" and e["conviction_pct"] >= 50)
preset("score_q >= 50 (obecna logika)", lambda e: (e["_row"].get("score_q") or 0) >= 50)
preset("score_q >= 55 (obecna logika)", lambda e: (e["_row"].get("score_q") or 0) >= 55)

out = {
    "n_rows": len(rows), "n_labelled": len(lab), "folds": K_FOLDS,
    "base_rate": round(base_all, 4),
    "auc_oof": {k: round(statistics.mean(v), 4) for k, v in res.items()},
    "auc_oof_min": {k: round(min(v), 4) for k, v in res.items()},
    "auc_oof_max": {k: round(max(v), 4) for k, v in res.items()},
    "weights": cfg_all.weights, "bias": cfg_all.bias,
    "feature_lifts_top": [{"feature": f, "bin": l, "n": n_, "lift": round(lf, 3)} for lf, n_, f, l in flat[-10:]],
    "feature_lifts_bottom": [{"feature": f, "bin": l, "n": n_, "lift": round(lf, 3)} for lf, n_, f, l in flat[:10]],
}
json.dump(out, open("validation_results.json", "w"), ensure_ascii=False, indent=1)
print("\n-> validation_results.json, ctx_config.json")
