import os as _os
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR if "ROOT_DIR" in globals() else _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))), "observations"))

import sqlite3, os, json

DBS = [os.path.join(OBS_ROOT/obs.sqlite),
       os.path.join(DATA_ROOT/forward_lilben/lb.sqlite),
       os.path.join(DATA_ROOT/forward_v34/v34.sqlite),
       os.path.join(OBS_ROOT/score_cache.sqlite)]

for db in DBS:
    if not os.path.exists(db):
        print("MISSING", db)
        continue
    print("=" * 78)
    print(db, round(os.path.getsize(db) / 1e6, 2), "MB")
    c = sqlite3.connect("file:" + db + "?mode=ro", uri=True)
    names = [r[0] for r in c.execute("select name from sqlite_master where type='table' order by name")]
    for name in names:
        try:
            n = c.execute("select count(*) from [%s]" % name).fetchone()[0]
        except Exception as e:
            n = "ERR:%s" % e
        cols = [r[1] for r in c.execute("PRAGMA table_info([%s])" % name)]
        print("  %-22s %8s rows | %s" % (name, n, ", ".join(cols)))
