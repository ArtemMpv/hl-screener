import os as _os
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "observations"))

import sqlite3, json, collections, statistics

DB = os.path.join(OBS_ROOT/obs.sqlite)
c = sqlite3.connect("file:" + DB + "?mode=ro", uri=True)
c.row_factory = sqlite3.Row
rows = [dict(r) for r in c.execute("select * from observations")]
res = [r for r in rows if r["outcome"] in ("tp", "sl", "invalidacja") and r["outcome_r"] is not None]
print("resolved:", len(res))

rs = sorted(r["outcome_r"] for r in res)
print("outcome_r: min=%.2f p1=%.2f p5=%.2f p25=%.2f p50=%.2f p75=%.2f p95=%.2f p99=%.2f max=%.2f" % (
    rs[0], rs[int(.01*len(rs))], rs[int(.05*len(rs))], rs[int(.25*len(rs))], rs[int(.5*len(rs))],
    rs[int(.75*len(rs))], rs[int(.95*len(rs))], rs[int(.99*len(rs))], rs[-1]))
worst = sorted(res, key=lambda r: r["outcome_r"])[:8]
print("\n-- worst outcome_r --")
for r in worst:
    print("  id=%s token=%s %s %s stage=%s score_q=%s R=%.2f outcome=%s" % (
        r["id"], r["token"], r["tf"], r["direction"], r["stage"], r["score_q"], r["outcome_r"], r["outcome"]))
best = sorted(res, key=lambda r: -r["outcome_r"])[:5]
print("-- best outcome_r --")
for r in best:
    print("  id=%s token=%s %s %s stage=%s score_q=%s R=%.2f outcome=%s" % (
        r["id"], r["token"], r["tf"], r["direction"], r["stage"], r["score_q"], r["outcome_r"], r["outcome"]))

# clip for stats
def clip(x, lo=-3.0, hi=10.0):
    return max(lo, min(hi, x))

def ctx(r):
    try:
        return json.loads(r["context_json"] or "{}")
    except Exception:
        return {}

print("\n-- context sample layers/tier/role --")
for r in res[:5]:
    d = ctx(r)
    print("  layers=%r tier=%r role=%r sweep=%r has_bos=%r htf=%r trend_dir=%r" % (
        d.get("layers"), d.get("tier"), d.get("role"), d.get("sweep"), d.get("has_bos"), d.get("htf"), d.get("trend_dir")))

def nlayers(v):
    if v is None:
        return None
    if isinstance(v, (list, tuple)):
        return len(v)
    if isinstance(v, str):
        parts = [p for p in v.replace(",", "+").split("+") if p.strip()]
        return len(parts)
    try:
        return int(v)
    except Exception:
        return None

def bucket(v, edges):
    for i, e in enumerate(edges):
        if v < e:
            return i
    return len(edges)

def report(name, items, edges):
    print("\n== %s ==" % name)
    bins = collections.defaultdict(list)
    for val, r in items:
        if val is None or isinstance(val, str):
            continue
        bins[bucket(val, edges)].append(clip(r["outcome_r"]))
    tot = 0
    for b in sorted(bins):
        v = bins[b]
        lo = "-inf" if b == 0 else edges[b - 1]
        hi = "+inf" if b == len(edges) else edges[b]
        wins = sum(1 for x in v if x > 0)
        tot += len(v)
        print("  [%5s,%5s) n=%4d win%%=%5.1f avgRc=%+.3f medR=%+.3f" % (
            lo, hi, len(v), 100.0 * wins / len(v), statistics.mean(v), statistics.median(v)))
    print("  total=%d" % tot)

report("score_q", [(r["score_q"], r) for r in res], [30, 35, 40, 45, 50, 55, 60, 100])
report("stage", [(r["stage"], r) for r in res], [1, 2, 3, 4, 5, 6, 7])
report("rr", [(ctx(r).get("rr"), r) for r in res], [1, 2, 2.5, 3, 3.5, 5, 100])
report("n_layers", [(nlayers(ctx(r).get("layers")), r) for r in res], [1, 2, 3, 4, 5, 6])
report("context_score", [(ctx(r).get("context_score"), r) for r in res], [3, 4.5, 5.5, 6.5, 7.5, 10])
report("sl_atr", [(ctx(r).get("sl_atr"), r) for r in res], [0.5, 1, 2, 3, 5, 100])
report("width_atr", [(ctx(r).get("width_atr"), r) for r in res], [0.5, 1, 1.5, 2.2, 4, 100])
report("bos_age", [(ctx(r).get("bos_age"), r) for r in res], [0, 1, 3, 6, 12, 1000])
report("retrace", [(ctx(r).get("retrace"), r) for r in res], [0, 0.25, 0.5, 0.75, 1.0, 2.0])

def cat(name, fn):
    print("\n== %s ==" % name)
    g = collections.defaultdict(list)
    for r in res:
        g[str(fn(r))].append(clip(r["outcome_r"]))
    for k, v in sorted(g.items(), key=lambda kv: -len(kv[1]))[:12]:
        wins = sum(1 for x in v if x > 0)
        print("  %-30s n=%4d win%%=%5.1f avgRc=%+.3f" % (k, len(v), 100.0 * wins / len(v), statistics.mean(v)))

cat("tier", lambda r: ctx(r).get("tier"))
cat("has_bos", lambda r: ctx(r).get("has_bos"))
cat("unmitigated", lambda r: ctx(r).get("unmitigated"))
cat("sweep_kind", lambda r: (ctx(r).get("sweep") or {}).get("kind") if isinstance(ctx(r).get("sweep"), dict) else ctx(r).get("sweep"))
cat("trend_agree", lambda r: str(ctx(r).get("trend_dir")).upper()[:4] == r["direction"][:4])
cat("htf", lambda r: ctx(r).get("htf"))
cat("dominant_tf", lambda r: ctx(r).get("dominant_tf"))
cat("tf", lambda r: r["tf"])
cat("direction", lambda r: r["direction"])
cat("entry_variant", lambda r: ctx(r).get("entry_variant"))
cat("warnings_empty", lambda r: not ctx(r).get("warnings"))
cat("role", lambda r: ctx(r).get("role"))
