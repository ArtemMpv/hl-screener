import os as _os
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "observations"))

import sqlite3, json, collections, statistics, os, datetime

DB = os.path.join(OBS_ROOT/obs.sqlite)
c = sqlite3.connect("file:" + DB + "?mode=ro", uri=True)
c.row_factory = sqlite3.Row
rows = [dict(r) for r in c.execute("select * from observations")]

ts = [r["ts"] for r in rows]
print("ts span:", datetime.datetime.utcfromtimestamp(min(ts)/1000), "->", datetime.datetime.utcfromtimestamp(max(ts)/1000))
byday = collections.Counter(datetime.datetime.utcfromtimestamp(t/1000).strftime("%Y-%m-%d") for t in ts)
print("days:", len(byday), dict(list(sorted(byday.items()))[-6:]))

res = [r for r in rows if r["outcome"] in ("tp", "sl", "invalidacja") and r["outcome_r"] is not None]
print("resolved:", len(res))

# outcome composition by entry_variant / sweep
def ctx(r):
    try: return json.loads(r["context_json"] or "{}")
    except Exception: return {}

print("\n-- outcome x entry_variant --")
g = collections.Counter((r["outcome"], ctx(r).get("entry_variant")) for r in res)
for k, v in g.most_common():
    print("  ", k, v)

print("\n-- median R by outcome --")
for out in ("tp","sl","invalidacja"):
    v = [r["outcome_r"] for r in res if r["outcome"]==out]
    if v:
        print("  %-12s n=%4d medR=%+.2f meanR=%+.2f" % (out, len(v), statistics.median(v), statistics.mean(v)))

# AUC helpers
def auc(scores, labels):
    pairs = sorted(zip(scores, labels), key=lambda p: p[0])
    # rank-based
    n = len(pairs)
    ranks = [0.0]*n
    i = 0
    while i < n:
        j = i
        while j+1 < n and pairs[j+1][0] == pairs[i][0]:
            j += 1
        r = (i+j)/2.0 + 1
        for k in range(i, j+1):
            ranks[k] = r
        i = j+1
    pos = sum(1 for _, l in pairs if l == 1)
    neg = n - pos
    if pos == 0 or neg == 0:
        return float("nan")
    sum_pos = sum(r for r, (_, l) in zip(ranks, pairs) if l == 1)
    return (sum_pos - pos*(pos+1)/2.0) / (pos*neg)

def tau(scores, labels):
    # simple Somers' D proxy: mean rank diff
    return auc(scores, labels)*2-1

def test(name, fn, data):
    sc, lb = [], []
    for r in data:
        v = fn(r)
        if v is None:
            continue
        sc.append(float(v)); lb.append(1 if r["outcome_r"] > 0 else 0)
    a = auc(sc, lb)
    print("  %-34s n=%4d AUC=%.3f" % (name, len(sc), a))
    return a

print("\n-- single-axis AUC (win = outcome_r>0), all resolved --")
test("score_q (current)", lambda r: r["score_q"], res)
test("context_score", lambda r: ctx(r).get("context_score"), res)
test("stage", lambda r: r["stage"], res)
test("sweep (0/1)", lambda r: 1.0 if ctx(r).get("sweep") else 0.0, res)
test("entry_variant=post_sweep_reclaim", lambda r: 1.0 if ctx(r).get("entry_variant")=="post_sweep_reclaim" else 0.0, res)
test("role=korekta", lambda r: 1.0 if ctx(r).get("role")=="korekta" else 0.0, res)
test("retrace", lambda r: ctx(r).get("retrace"), res)
test("bos_age", lambda r: ctx(r).get("bos_age"), res)
test("rr", lambda r: ctx(r).get("rr"), res)
test("n_layers", lambda r: len([p for p in str(ctx(r).get("layers") or "").split(",") if p]), res)
test("direction LONG", lambda r: 1.0 if r["direction"]=="LONG" else 0.0, res)
test("unmitigated", lambda r: 1.0 if ctx(r).get("unmitigated") else 0.0, res)

# also R-weighted (does axis rank R?)
print("\n-- check forward_* data availability --")
for d in sorted(os.listdir(os.path.join(DATA_ROOT))):
    p = os.path.join(os.path.join(DATA_ROOT), d)
    if os.path.isdir(p) and d.startswith("forward"):
        print("  ", d, os.listdir(p)[:6])
