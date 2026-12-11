import sqlite3, json, collections, statistics

c = sqlite3.connect("file:/root/data/observations/obs.sqlite?mode=ro", uri=True)
c.row_factory = sqlite3.Row
rows = [dict(r) for r in c.execute("select * from observations where outcome_price is not null and outcome is not null")]

def ctx(r):
    try: return json.loads(r["context_json"] or "{}")
    except Exception: return {}

print("rows with outcome_price:", len(rows))
print("\n-- 10 samples: plan vs realized --")
print("  %-6s %-5s %-6s %10s %10s %10s %10s %8s %8s" % ("token","dir","outcome","entry","sl","tp","out_price","R_stored","R_plan"))
bad = 0
recs = []
for r in rows[:10]:
    d = ctx(r)
    e, sl, tp = d.get("entry"), d.get("sl"), d.get("tp")
    op = r["outcome_price"]
    rp = None
    if e and sl and op is not None and abs(e - sl) > 0:
        rp = (op - e) / (e - sl) if r["direction"] == "LONG" else (e - op) / (sl - e)
    print("  %-6s %-5s %-6s %10s %10s %10s %10s %8s %8s" % (
        r["token"], r["direction"], r["outcome"], e, sl, tp, op,
        round(r["outcome_r"], 2) if r["outcome_r"] is not None else None, round(rp, 2) if rp else None))

for r in rows:
    d = ctx(r)
    e, sl, tp = d.get("entry"), d.get("sl"), d.get("tp")
    op = r["outcome_price"]
    if not (e and sl and op is not None and abs(e - sl) > 0):
        continue
    rp = (op - e) / (e - sl) if r["direction"] == "LONG" else (e - op) / (sl - e)
    recs.append((r, rp))

print("\nrecomputable:", len(recs))
diffs = [abs(rp - (r["outcome_r"] or 0)) for r, rp in recs]
print("median |R_stored - R_plan| = %.2f R" % statistics.median(diffs))
agree = sum(1 for d in diffs if d < 0.25)
print("agreement (<0.25R): %d/%d = %.0f%%" % (agree, len(recs), 100.0*agree/len(recs)))

print("\n-- win rate & expectancy by outcome class using plan R --")
g = collections.defaultdict(list)
for r, rp in recs:
    g[r["outcome"]].append((rp, r["outcome_r"]))
for k, v in sorted(g.items(), key=lambda kv: -len(kv[1])):
    rps = [x[0] for x in v]
    st = [x[1] for x in v]
    print("  %-14s n=%4d planR med=%+.2f mean=%+.2f | storedR med=%+.2f mean=%+.2f | planR>0: %.0f%%" % (
        k, len(v), statistics.median(rps), statistics.mean(rps),
        statistics.median(st), statistics.mean(st), 100.0*sum(1 for x in rps if x > 0)/len(rps)))

print("\n-- if we use plan R: win% by stage (only tp/sl, i.e. real trades) --")
trades = [(r, rp) for r, rp in recs if r["outcome"] in ("tp", "sl")]
gg = collections.defaultdict(list)
for r, rp in trades:
    gg[r["stage"]].append(rp)
for k in sorted(gg):
    v = gg[k]
    print("  stage=%s n=%3d win%%=%5.1f meanR=%+.2f" % (k, len(v), 100.0*sum(1 for x in v if x > 0)/len(v), statistics.mean(v)))
