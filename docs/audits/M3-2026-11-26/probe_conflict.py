import os as _os
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "observations"))

import sqlite3, json, collections, statistics, os

OBS = os.path.join(OBS_ROOT/obs.sqlite)
SC = os.path.join(DATA_ROOT/scoring/score.sqlite)

o = sqlite3.connect("file:" + OBS + "?mode=ro", uri=True)
o.row_factory = sqlite3.Row
rows = [dict(r) for r in o.execute("select * from observations order by ts desc")]
latest = {}
for r in rows:
    key = (r["token"], r["tf"])
    if key not in latest:
        latest[key] = r
# latest per token (any tf)
lat_tok = {}
for r in rows:
    lat_tok.setdefault(r["token"], r)

s = sqlite3.connect("file:" + SC + "?mode=ro", uri=True)
W = {"15m": 1, "1h": 2, "3h": 3, "1d": 5}
by = collections.defaultdict(lambda: {"scalp": 0.0, "swing": 0.0, "tfs": []})
for tok, tf, sc, sw in s.execute("select token, tf, scalp, swing from score_cache"):
    if sc is not None:
        by[tok]["scalp"] += sc * W.get(tf, 1)
    if sw is not None:
        by[tok]["swing"] += sw * W.get(tf, 1)
    by[tok]["tfs"].append(tf)

print("obs tokens:", len(lat_tok), " score tokens:", len(by))
both = sorted(set(lat_tok) & set(by))
print("intersection:", len(both))

def ctxnum(r):
    try:
        return json.loads(r["context_json"] or "{}")
    except Exception:
        return {}

tab = collections.Counter()
conflicts = []
for tok in both:
    r = lat_tok[tok]
    d = ctxnum(r)
    sc = by[tok]["swing"]
    geom = r["direction"]
    sweep = bool(d.get("sweep")) or d.get("entry_variant") == "post_sweep_reclaim"
    role = d.get("role")
    score_sign = 0 if abs(sc) < 1e-9 else (1 if sc > 0 else -1)
    dir_sign = 1 if geom == "LONG" else -1
    agree = score_sign == dir_sign
    tab[(geom, "score+" if score_sign > 0 else ("score-" if score_sign < 0 else "0"), "sweep" if sweep else "noSweep")] += 1
    if not agree:
        conflicts.append((tok, geom, round(sc, 1), round(by[tok]["scalp"], 1), r["stage"], d.get("entry_variant"), role, sweep, r["score_q"], r["tf"]))

print("\n-- cross-tab: geometry direction x score sign (latest obs per token) --")
for k, v in sorted(tab.items(), key=lambda kv: -kv[1]):
    print("   %-6s %-8s %-8s %d" % (k[0], k[1], k[2], v))

print("\nconflicts (geometry vs score):", len(conflicts), "of", len(both), "= %.0f%%" % (100.0*len(conflicts)/len(both)))
print("-- 12 examples --")
for c in conflicts[:12]:
    print("   %-8s geom=%-5s swing=%9.1f scalp=%8.1f stage=%s variant=%-19s role=%-7s sweep=%s score_q=%s tf=%s" % c)

# normalization pathology: score magnitude per token, and share of universe negative
sw = {k: v["swing"] for k, v in by.items()}
vals = sorted(sw.values())
med = statistics.median(vals)
print("\nswing: median=%.1f  IQR=[%.1f, %.1f]  min=%.1f max=%.1f" % (
    med, statistics.quantiles(vals, n=4)[0], statistics.quantiles(vals, n=4)[2], vals[0], vals[-1]))
neg = sum(1 for v in vals if v < 0)
print("negative swing: %d/%d = %.0f%%" % (neg, len(vals), 100.0*neg/len(vals)))
print("tokens passing |swing|>=25 in + direction: %d, in - direction: %d" % (
    sum(1 for v in vals if v >= 25), sum(1 for v in vals if v <= -25)))
# dispersion of the score / token relative to 1d contribution
spread = []
for tok, v in by.items():
    tfs = v["tfs"]
    if "1d" in tfs:
        spread.append(abs(v["swing"]))
print("tokens with 1d contribution: %d" % len(spread))
