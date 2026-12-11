#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""live_snapshot.py — PRZED/PO: co by pokazał nowy silnik na dzisiejszym rynku.

Czyta (read-only):
  /root/data/scoring/score.sqlite   — surowe score 9 wskaźników (196 tokenów)
  /root/data/observations/obs.sqlite — najświeższa geometria per token
Nadaje wskaźnikom PERCENTYL w kohorcie (naprawa braku normalizacji) i liczy
conviction_pct silnikiem z ctx_config.json. Nic nie zapisuje do baz.
"""
import sqlite3, json, collections, statistics, sys, os

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from context_engine import EngineConfig, evaluate, rank_cohort

CFG = json.load(open("ctx_config.json", encoding="utf-8"))

cfg = EngineConfig(
    version=CFG.get("version", "ctx-1"),
    weights=CFG["weights"], bias=CFG.get("bias", 0.0), base_rate=CFG.get("base_rate", 0.25),
    cells=CFG["cells"], profile_conditional=CFG.get("profile_conditional", True),
    tau=CFG.get("tau", 1.0), bands=CFG.get("bands") or {},
)

W = {"15m": 1, "1h": 2, "3h": 3, "1d": 5}


def score_map():
    c = sqlite3.connect("file:/root/data/scoring/score.sqlite?mode=ro", uri=True)
    by = collections.defaultdict(lambda: {"scalp": 0.0, "swing": 0.0})
    for tok, tf, sc, sw in c.execute("select token, tf, scalp, swing from score_cache"):
        if sc is not None:
            by[tok]["scalp"] += sc * W.get(tf, 1)
        if sw is not None:
            by[tok]["swing"] += sw * W.get(tf, 1)
    return dict(by)


def latest_obs():
    c = sqlite3.connect("file:/root/data/observations/obs.sqlite?mode=ro", uri=True)
    c.row_factory = sqlite3.Row
    latest = {}
    for r in c.execute("select * from observations order by ts desc"):
        d = dict(r)
        if d["token"] in latest:
            continue
        try:
            d["ctx"] = json.loads(d.get("context_json") or "{}")
        except Exception:
            d["ctx"] = {}
        d["direction"] = d.get("direction")
        latest[d["token"]] = d
    return latest


def pct_rank(vals):
    order = sorted(range(len(vals)), key=lambda i: vals[i])
    out = [0.0] * len(vals)
    for pos, i in enumerate(order):
        out[i] = 100.0 * pos / max(1, len(vals) - 1)
    return out


sm = score_map()
obs = latest_obs()
tokens = sorted(set(obs) & set(sm))
print("tokenów w score:", len(sm), "| w obs:", len(obs), "| wspólnych:", len(tokens))

# percentyl |swing| w kohorcie + zgodność znaku z kierunkiem geometrii
sw_vals = [sm[t]["swing"] for t in tokens]
ranks = pct_rank([abs(v) for v in sw_vals])
records = []
for t, rk in zip(tokens, ranks):
    o = obs[t]
    swing = sm[t]["swing"]
    sign = 0 if abs(swing) < 1e-9 else (1 if swing > 0 else -1)
    dsign = 1 if o.get("direction") == "LONG" else -1
    rec = dict(o)
    rec["indicator_pct"] = rk                      # siła konfluencji (percentyl)
    rec["indicator_align"] = (sign == dsign)       # czy wskaźniki popierają kierunek
    record = {
        "token": t, "tf": o.get("tf"), "direction": o.get("direction"),
        "stage": o.get("stage"), "ts": o.get("ts"), "ctx": o.get("ctx") or {},
        "indicator_pct": rec["indicator_pct"], "indicator_align": rec["indicator_align"],
        "score_q": o.get("score_q"), "swing_raw": round(swing, 1),
    }
    records.append((record, evaluate(record, cfg)))

evals = [e for _, e in records]
rank_cohort(evals)

rows = []
for rec, e in records:
    ax = e["axes"]
    rows.append({
        "token": rec["token"], "tf": rec["tf"], "dir": rec["direction"], "stage": rec["stage"],
        "conviction_pct": e.get("conviction_pct"), "band": e["band"], "profile": e["profile"]["kind"],
        "conflict": e["conflict"], "struct": ax["structure"]["x"], "pos": ax["position"]["x"],
        "trend": ax["trend"]["x"], "ind": ax["indicator"]["x"], "regime": ax["regime"]["x"],
        "score_q": rec["score_q"], "swing_raw": rec["swing_raw"],
        "verdict_old": "LONG" if rec["swing_raw"] > 0 else "SHORT/odrzucone",
    })

rows.sort(key=lambda r: -(r["conviction_pct"] or 0))
print("\n== TOP 12 wg conviction_pct (nowy widok) ==")
print("   %-8s %-4s %-5s %-6s %5s %-14s %-19s %6s %6s %6s %6s %5s | %s" % (
    "token", "tf", "kier", "etap", "pct", "band", "profil", "struct", "pos", "trend", "ind", "sq", "stary werdykt"))
for r in rows[:12]:
    print("   %-8s %-4s %-5s %-6s %5.0f %-14s %-19s %+6.2f %+6.2f %+6.2f %+6.2f %5s | %s" % (
        r["token"], r["tf"], r["dir"], r["stage"], r["conviction_pct"], r["band"], r["profile"],
        r["struct"], r["pos"], r["trend"], r["ind"], r["score_q"], r["verdict_old"]))

print("\n== ROZKŁAD ==")
print("   profile:", collections.Counter(r["profile"] for r in rows).most_common())
print("   bandy:", collections.Counter(r["band"] for r in rows).most_common())
print("   konflikt (geometria vs wskaźnik): %d/%d = %.0f%%" % (
    sum(1 for e in evals if e["conflict"] > 0), len(evals),
    100.0 * sum(1 for e in evals if e["conflict"] > 0) / max(1, len(evals))))
print("   stara logika odrzuciłaby (swing<0): %d/%d = %.0f%%" % (
    sum(1 for r in rows if r["swing_raw"] < 0), len(rows),
    100.0 * sum(1 for r in rows if r["swing_raw"] < 0) / max(1, len(rows))))
print("   z odrzuconych stary by: conviction_pct>=70: %d" % sum(
    1 for r in rows if r["swing_raw"] < 0 and (r["conviction_pct"] or 0) >= 70))
print("   z odrzuconych stary by: profil REVERSAL_SWEEP: %d" % sum(
    1 for r in rows if r["swing_raw"] < 0 and r["profile"] == "REVERSAL_SWEEP"))

with open("live_snapshot.csv", "w", encoding="utf-8") as f:
    cols = list(rows[0].keys())
    f.write(",".join(cols) + "\n")
    for r in rows:
        f.write(",".join(str(r[c]) for c in cols) + "\n")
print("\n-> live_snapshot.csv (%d tokenów)" % len(rows))
