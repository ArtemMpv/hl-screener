#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
selftest_t3.py — testy DoD etapu T3 (karta t_4eac83cf).

DoD:
  1. 100% sygnalow z >=2 warstwami ma niepusty `triage_note`.
  2. `signal_confidence` w 0-100 albo null (nigdy 0 jako "brak").
  3. Powtarzalnosc: te same cechy -> ten sam wniosek w >=9/10 przebiegow (10 tokenow).
  4. Brak swiec w payloadzie LLM (payload nie zawiera kluczy OHLC).
  5. Koszt: srednia liczba wywolan na token <= 1.

Uruchomienie:
  python3 selftest_t3.py [--live]     # --live = prawdziwy transport LLM
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from typing import Any, Dict, List

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import triage_t3 as T3              # noqa: E402
import triage_t3_bundles as BUNDLES  # noqa: E402
import triage_t3_llm as LLM         # noqa: E402

FIXTURES = os.path.join(HERE, "triage_t3_fixtures.json")

FAILS: List[str] = []
CHECKS = [0]


def check(cond: bool, label: str, extra: str = "") -> None:
    CHECKS[0] += 1
    if cond:
        print("  OK   %s %s" % (label, extra))
    else:
        print("  FAIL %s %s" % (label, extra))
        FAILS.append(label + " " + extra)


def fixture_bundles() -> List[Dict[str, Any]]:
    with open(FIXTURES, "r", encoding="utf-8") as f:
        return json.load(f)


def ten_token_bundles() -> List[Dict[str, Any]]:
    """10 tokenow do testu powtarzalnosci (z fixtures, rozszerzone do 10)."""
    bs = fixture_bundles()
    out = list(bs)
    i = 0
    while len(out) < 10:
        b = json.loads(json.dumps(bs[i % len(bs)]))
        b["token"] = "%s_%d" % (b["token"], i)
        for s in b["signals"]:
            s["id"] = (s.get("id") or 0) + 1000 * (i + 1)
        out.append(b)
        i += 1
    return out[:10]


# ---------------------------------------------------------------- testy
def test_no_candles_in_payload(cfg) -> None:
    print("[DoD 4] payload LLM bez swiec / OHLC")
    bundles = fixture_bundles()
    for b in bundles:
        feats = T3.build_features(b, universe_widths=[0.5, 0.8, 1.2, 2.0])
        hits = T3.match_templates(feats, cfg)
        c2 = dict(cfg)
        c2["_templates_hit"] = hits
        payload = T3.llm_payload(feats, b, c2)
        try:
            T3.assert_no_candles(payload)
            ok = True
        except ValueError as e:
            ok = False
            print("     blad:", e)
        check(ok, "brak kluczy OHLC dla", str(b["token"]))
        # sanity: klucze OHLC nie wystepuja w payloadzie w ogole
        keys = set()
        def walk(o):
            if isinstance(o, dict):
                for k, v in o.items():
                    keys.add(str(k).lower())
                    walk(v)
            elif isinstance(o, list):
                for v in o:
                    walk(v)
        walk(payload)
        bad = keys & {"open", "high", "low", "close", "ohlc", "candle", "candles",
                      "tp", "sl", "entry", "price", "atr", "rr"}
        check(not bad, "payload bez kluczy OHLC/tp/sl dla", str(b["token"]))
        if b is bundles[0]:
            print("     klucze payload:", sorted(keys))


def test_confidence_range_and_note(cfg) -> None:
    print("[DoD 1+2] triage_note niepusty + confidence 0-100 albo null")
    bundles = fixture_bundles()
    res = T3.decide_all(bundles, cfg, client=None)
    for d in res["decisions"]:
        conf = d["signal_confidence"]
        check(conf is None or (isinstance(conf, int) and 0 < conf <= 100),
              "confidence w 0-100 lub null dla", str(d["token"]))
        if d["features"]["overlap_count"] >= 2:
            check(bool(d["triage_note"].strip()),
                  "triage_note niepusty dla tokenu z >=2 warstwami:", str(d["token"]))
    # per SIGNAL: kazdy sygnal z >=2 warstwami ma niepusty note
    rows = []
    for b in bundles:
        for s in b["signals"]:
            ls = T3.signal_layers(s)
            if len(ls) >= 2:
                rows.append((b["token"], s.get("id"), ls))
    by_token = {d["token"]: d for d in res["decisions"]}
    for tok, sid, ls in rows:
        d = by_token.get(tok) or {}
        check(bool((d.get("triage_note") or "").strip()),
              "note dla sygnalu z >=2 warstwami:", "%s/%s" % (tok, sid))


def test_budget(cfg, tmpdir: str) -> None:
    print("[DoD 2b] przekrocenie budzetu -> confidence=null (nie zgadywac)")
    c = json.loads(json.dumps(cfg))
    c["llm"]["budget_state_path"] = os.path.join(tmpdir, "budget.json")
    c["llm"]["max_calls_per_day"] = 1
    c["llm"]["cache_dir"] = os.path.join(tmpdir, "cache")
    bundles = fixture_bundles()
    b = T3.Budget(c["llm"]["budget_state_path"], 1)
    client = T3.LLMClient(transport=LLM.stub_transport(), budget=b,
                           cache_dir=c["llm"]["cache_dir"])
    T3.decide_all(bundles, c, client=client)
    check(b.used() == 1, "budzet zatrzymal sie po 1 wywolaniu", "used=%d" % b.used())
    # drugi przebieg: budzet wyczerpany -> confidence null
    b2 = T3.Budget(c["llm"]["budget_state_path"], 1)
    client2 = T3.LLMClient(transport=LLM.stub_transport(), budget=b2,
                            cache_dir=c["llm"]["cache_dir"])
    res2 = T3.decide_all(bundles, c, client=client2)
    nulls = sum(1 for d in res2["decisions"] if d["signal_confidence"] is None)
    check(nulls >= 1, "po wyczerpaniu budzetu confidence=null dla czesci tokenow",
          "nulls=%d/%d" % (nulls, len(res2["decisions"])))
    check(b2.used() == 1, "po wyczerpaniu budzetu nie ma dodatkowych wywolan",
          "used=%d" % b2.used())


def test_repeatability(cfg, tmpdir: str, live: bool) -> None:
    print("[DoD 3] powtarzalnosc: te same cechy -> ten sam wniosek (10 tokenow x 10 przebiegow)")
    bundles = ten_token_bundles()
    cache = os.path.join(tmpdir, "cache")
    os.makedirs(cache, exist_ok=True)
    transport = (LLM.build_transport(cfg) if live else LLM.stub_transport())
    sigs = []
    for run in range(10):
        c = json.loads(json.dumps(cfg))
        c["llm"]["cache_dir"] = cache
        c["llm"]["budget_state_path"] = os.path.join(tmpdir, "budget_rep.json")
        client = T3.LLMClient(transport=transport, budget=None, cache_dir=cache)
        res = T3.decide_all(bundles, c, client=client)
        sig = [(d["token"], d["signal_confidence"], d["triage_note"]) for d in res["decisions"]]
        sigs.append(sig)
    same = 0
    for i in range(1, len(sigs)):
        if sigs[i] == sigs[0]:
            same += 1
    check(same >= 9, "9/10 przebiegow identycznych", "same=%d/9" % same)
    # wariant bez cache: sam algorytm (template) musi byc deterministyczny
    c = json.loads(json.dumps(cfg))
    c["llm"]["cache_dir"] = os.path.join(tmpdir, "cache_none")
    a = T3.decide_all(bundles, c, client=None)
    bb = T3.decide_all(bundles, c, client=None)
    check([(d["token"], d["signal_confidence"], d["triage_note"]) for d in a["decisions"]] ==
          [(d["token"], d["signal_confidence"], d["triage_note"]) for d in bb["decisions"]],
          "algorytm (bez LLM) deterministyczny")


def test_cost(cfg, tmpdir: str) -> None:
    print("[DoD 5] srednia liczba wywolan na token <= 1")
    bundles = ten_token_bundles()
    cache = os.path.join(tmpdir, "cache_cost")
    c = json.loads(json.dumps(cfg))
    c["llm"]["cache_dir"] = cache
    client = T3.LLMClient(transport=LLM.stub_transport(), budget=None, cache_dir=cache)
    res = T3.decide_all(bundles, c, client=client)
    cpt = res["stats"]["calls_per_token"]
    check(cpt <= 1.0, "calls_per_token <= 1", "%.3f" % cpt)
    # drugi przebieg z cache: 0 nowych wywolan
    client2 = T3.LLMClient(transport=LLM.stub_transport(), budget=None, cache_dir=cache)
    res2 = T3.decide_all(bundles, c, client=client2)
    check(res2["stats"]["calls_per_token"] == 0.0,
          "cache: drugi przebieg bez nowych wywolan",
          "%.3f" % res2["stats"]["calls_per_token"])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--live", action="store_true", help="uzyj prawdziwego transportu LLM")
    ap.add_argument("--tmpdir", default="/tmp/t3_selftest")
    args = ap.parse_args()
    os.makedirs(args.tmpdir, exist_ok=True)
    cfg = T3.json.loads(open(os.path.join(HERE, "triage_t3_config.json"), encoding="utf-8").read())

    test_no_candles_in_payload(cfg)
    test_confidence_range_and_note(cfg)
    test_budget(cfg, args.tmpdir)
    test_repeatability(cfg, args.tmpdir, args.live)
    test_cost(cfg, args.tmpdir)

    print("\n=== %d checkow, %d FAIL ===" % (CHECKS[0], len(FAILS)))
    for f in FAILS:
        print("  -", f)
    return 1 if FAILS else 0


if __name__ == "__main__":
    raise SystemExit(main())
