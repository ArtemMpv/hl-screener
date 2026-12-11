import json, os
src = "/tmp/bundles_24h.json"
dst = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "triage_t3_fixtures.json")
b = json.load(open(src))
by_overlap = {}
for x in b:
    by_overlap.setdefault(x["overlap_count"], []).append(x)
pick = []
for k in sorted(by_overlap):
    pick.append(by_overlap[k][0])
pick = pick[:3]
json.dump(pick, open(dst, "w"), ensure_ascii=False, indent=1)
print([(p["token"], p["overlap_count"], len(p["signals"])) for p in pick])
