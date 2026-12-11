"""Realny test powtarzalnosci T3: prawdziwy LLM (hermes-cli / MiniMax-M2.7),
10 tokenow x N przebiegow, BEZ cache -> mierzymy determinizm samego LLM.

Uzycie: python3 tools/real_repeat_t3.py [przebiegi] [bundle.json]
"""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TRIAGE = os.path.dirname(HERE)
sys.path.insert(0, TRIAGE)

import triage_t3 as T3
import triage_t3_llm as LLM

runs = int(sys.argv[1]) if len(sys.argv) > 1 else 3
bundle_path = sys.argv[2] if len(sys.argv) > 2 else "/tmp/bundles_24h.json"

cfg = json.load(open(os.path.join(TRIAGE, "triage_t3_config.json"), encoding="utf-8"))
bundles = json.load(open(bundle_path, encoding="utf-8"))
# 10 tokenow z najwiekszym overlap
bundles = sorted(bundles, key=lambda b: (-b["overlap_count"], b["token"]))[:10]

transport = LLM.build_transport(cfg)
if transport is None:
    print("BRAK transportu LLM")
    raise SystemExit(2)

sigs = []
t0 = time.time()
for r in range(runs):
    client = T3.LLMClient(transport=transport, budget=None, cache_dir=None)
    res = T3.decide_all(bundles, cfg, client=client)
    sig = [(d["token"], d["signal_confidence"], d["triage_note"]) for d in res["decisions"]]
    sigs.append(sig)
    print("przebieg %d: calls=%d staty=%s" % (r + 1, res["stats"]["llm_calls"],
                                               res["stats"]))
    print("  sample:", json.dumps(sigs[-1][0], ensure_ascii=False)[:300])

same = sum(1 for i in range(1, len(sigs)) if sigs[i] == sigs[0])
print("IDENTYCZNE przebiegi: %d/%d (czas %.1fs)" % (same, len(sigs) - 1, time.time() - t0))
# per token
for i, tok in enumerate([d["token"] for d in res["decisions"]]):
    vals = {json.dumps(s[i], ensure_ascii=False) for s in sigs}
    print("  %-8s stable=%s" % (tok, len(vals) == 1))
