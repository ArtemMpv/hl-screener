import os as _os
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "observations"))

import sqlite3, json, sys

DB = os.path.join(OBS_ROOT/obs.sqlite)
c = sqlite3.connect("file:" + DB + "?mode=ro", uri=True)
c.row_factory = sqlite3.Row
out = open("/tmp/obs_export.jsonl", "w")
n = 0
for r in c.execute("select * from observations"):
    d = dict(r)
    ctx = {}
    try:
        ctx = json.loads(d.get("context_json") or "{}")
    except Exception:
        pass
    rec = {
        "id": d["id"], "ts": d["ts"], "token": d["token"], "tf": d["tf"],
        "direction": d["direction"], "stage": d["stage"], "score_q": d["score_q"],
        "kind": d["kind"], "source": d["source"],
        "outcome": d["outcome"], "outcome_r": d["outcome_r"],
        "outcome_price": d["outcome_price"], "outcome_ts": d["outcome_ts"], "status": d["status"],
        "ctx": ctx,
    }
    out.write(json.dumps(rec, ensure_ascii=False) + "\n")
    n += 1
out.close()
print("exported", n, "rows to /tmp/obs_export.jsonl")
