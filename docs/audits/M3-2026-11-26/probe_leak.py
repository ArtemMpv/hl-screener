import sqlite3, json, collections, statistics, datetime

c = sqlite3.connect("file:/root/data/observations/obs.sqlite?mode=ro", uri=True)
c.row_factory = sqlite3.Row
rows = [dict(r) for r in c.execute("select * from observations where outcome_ts is not null")]
print("resolved with ts:", len(rows))

def ctx(r):
    try: return json.loads(r["context_json"] or "{}")
    except Exception: return {}

print("\n-- resolution time (h) by stage --")
g = collections.defaultdict(list)
for r in rows:
    if r["outcome_ts"] and r["ts"]:
        g[r["stage"]].append((r["outcome_ts"] - r["ts"]) / 3.6e6)
for k in sorted(g):
    v = sorted(g[k])
    print("  stage=%s n=%4d median=%.2fh p90=%.2fh max=%.1fh" % (k, len(v), statistics.median(v), v[int(.9*len(v))], v[-1]))

print("\n-- resolution time by entry_variant --")
g = collections.defaultdict(list)
for r in rows:
    if r["outcome_ts"] and r["ts"]:
        g[str(ctx(r).get("entry_variant"))].append((r["outcome_ts"] - r["ts"]) / 3.6e6)
for k, v in sorted(g.items(), key=lambda kv: -len(kv[1])):
    v = sorted(v)
    print("  %-22s n=%4d median=%.2fh p90=%.2fh" % (k, len(v), statistics.median(v), v[int(.9*len(v))]))

print("\n-- resolution time by sweep --")
g = collections.defaultdict(list)
for r in rows:
    if r["outcome_ts"] and r["ts"]:
        g[str(bool(ctx(r).get("sweep")))].append((r["outcome_ts"] - r["ts"]) / 3.6e6)
for k, v in g.items():
    v = sorted(v)
    print("  sweep=%-6s n=%4d median=%.2fh p90=%.2fh" % (k, len(v), statistics.median(v), v[int(.9*len(v))]))

print("\n-- first vs second day split (ts day) --")
g = collections.defaultdict(list)
for r in rows:
    d = datetime.datetime.utcfromtimestamp(r["ts"]/1000).strftime("%Y-%m-%d")
    g[d].append(1 if (r["outcome_r"] or 0) > 0 else 0)
for k, v in sorted(g.items()):
    print("  %s n=%4d win%%=%.1f" % (k, len(v), 100.0*sum(v)/len(v)))

print("\n-- resolved_by / method --")
print(collections.Counter(r[0] for r in c.execute("select method from obs_outcome_log")).most_common(8))
print(collections.Counter(r[0] for r in c.execute("select resolved_by from obs_outcome_log")).most_common(8))
