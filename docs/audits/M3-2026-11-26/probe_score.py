import os as _os
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "data"))

import sqlite3, os, collections, statistics, json

p = os.path.join(DATA_ROOT/scoring/score.sqlite)
print("exists:", os.path.exists(p), os.path.getsize(p) if os.path.exists(p) else 0)
c = sqlite3.connect("file:" + p + "?mode=ro", uri=True)
print("tables:", [r[0] for r in c.execute("select name from sqlite_master where type='table'")])
cols = [r[1] for r in c.execute("PRAGMA table_info(score_cache)")]
print("score_cache cols:", cols, "rows:", c.execute("select count(*) from score_cache").fetchone()[0])
print("distinct tokens:", c.execute("select count(distinct token) from score_cache").fetchone()[0])
print("distinct config_hash:", c.execute("select config_hash, count(*) from score_cache group by 1").fetchall()[:5])
print("tf rows:", c.execute("select tf, count(*) from score_cache group by 1").fetchall())
print("computed_ts range:", c.execute("select min(computed_ts), max(computed_ts) from score_cache").fetchone())

try:
    print("score_config:", c.execute("select config_json from score_config").fetchone())
except Exception as e:
    print("config err", e)

# distribution of per-token weighted sums (as in README semantics)
rows = list(c.execute("select token, tf, scalp, swing from score_cache"))
W = {"15m": 1, "1h": 2, "3h": 3, "1d": 5}
by = collections.defaultdict(lambda: {"scalp": 0.0, "swing": 0.0})
for tok, tf, sc, sw in rows:
    if sc is not None: by[tok]["scalp"] += sc * W.get(tf, 1)
    if sw is not None: by[tok]["swing"] += sw * W.get(tf, 1)
scalp = sorted(v["scalp"] for v in by.values())
swing = sorted(v["swing"] for v in by.values())
def q(a, f): return a[min(len(a)-1, int(f*len(a)))]
print("\ntokens:", len(by))
print("scalp: min=%.1f p10=%.1f p25=%.1f p50=%.1f p75=%.1f p90=%.1f max=%.1f" % (
    scalp[0], q(scalp,.1), q(scalp,.25), q(scalp,.5), q(scalp,.75), q(scalp,.9), scalp[-1]))
print("swing: min=%.1f p10=%.1f p25=%.1f p50=%.1f p75=%.1f p90=%.1f max=%.1f" % (
    swing[0], q(swing,.1), q(swing,.25), q(swing,.5), q(swing,.75), q(swing,.9), swing[-1]))
neg = sum(1 for x in swing if x < 0); pos = sum(1 for x in swing if x > 0)
print("swing sign: neg=%d pos=%d zero=%d -> binary split would kill %d%% of universe" % (
    neg, pos, len(swing)-neg-pos, int(100.0*max(neg,pos)/len(swing))))
print("\nsample tokens by |swing|:", sorted(by.items(), key=lambda kv: -abs(kv[1]["swing"]))[:5])
