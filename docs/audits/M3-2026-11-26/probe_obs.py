import os as _os
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "observations"))

import sqlite3, json, collections, statistics

DB = os.path.join(OBS_ROOT/obs.sqlite)
c = sqlite3.connect("file:" + DB + "?mode=ro", uri=True)
c.row_factory = sqlite3.Row

rows = [dict(r) for r in c.execute("select * from observations")]
print("total", len(rows))

print("\n-- kind --", collections.Counter(r["kind"] for r in rows))
print("-- source --", collections.Counter(r["source"] for r in rows).most_common(15))
print("-- status --", collections.Counter(r["status"] for r in rows))
print("-- obs_status --", collections.Counter(r["obs_status"] for r in rows))
print("-- outcome --", collections.Counter(r["outcome"] for r in rows).most_common(15))
print("-- direction --", collections.Counter(r["direction"] for r in rows))
print("-- tf --", collections.Counter(r["tf"] for r in rows))
print("-- stage --", collections.Counter(r["stage"] for r in rows))

sq = [r["score_q"] for r in rows if r["score_q"] is not None]
sq.sort()
print("\nscore_q: n=%d min=%.1f p10=%.1f p25=%.1f p50=%.1f p75=%.1f p90=%.1f max=%.1f" % (
    len(sq), sq[0], sq[int(.1*len(sq))], sq[int(.25*len(sq))], sq[int(.5*len(sq))],
    sq[int(.75*len(sq))], sq[int(.9*len(sq))], sq[-1]))

keys = collections.Counter()
for r in rows:
    cj = r["context_json"]
    if not cj:
        continue
    try:
        d = json.loads(cj)
    except Exception:
        continue
    if isinstance(d, dict):
        for k in d:
            keys[k] += 1
print("\n-- context_json keys (top 40) --")
for k, n in keys.most_common(40):
    print("   %-24s %d" % (k, n))

print("\n-- sample observations (3) --")
for r in rows[:3]:
    print(json.dumps({k: r[k] for k in ("id","ts","kind","source","token","tf","direction","stage","score_q","status","outcome","outcome_r")}, ensure_ascii=False))
    print("   ctx:", (r["context_json"] or "")[:400])
