import sqlite3, os, json

DBS = ["/root/data/observations/obs.sqlite",
       "/root/data/forward_lilben/lb.sqlite",
       "/root/data/forward_v34/v34.sqlite",
       "/root/data/observations/score_cache.sqlite"]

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
