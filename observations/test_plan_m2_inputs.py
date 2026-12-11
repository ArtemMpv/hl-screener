#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_plan_m2_inputs.py — testy snapshotu danych wejściowych M2 (t_a10b4edd).

Uruchomienie (na VPS):
    cd <OBS_DIR> && <VENV>/bin/python test_plan_m2_inputs.py

Testy NIE dotykają produkcyjnych baz: `triage.sqlite` jest podmieniana na
tymczasową bazę w pamięci/tempie, a `context_for` jest zaślepką. Nic nie
zapisuje do `obs.sqlite` (sprawdzamy tylko czyste funkcje + `_plan_ctx`).
"""
import json
import os
import sqlite3
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import observations_sources as SRC   # noqa: E402
import run_observations as RO        # noqa: E402
import soft_rules as SRF             # noqa: E402  (konsument danych M2)

PASS = []
FAIL = []


def t(name, cond):
    (PASS if cond else FAIL).append(name)


# ---------------------------------------------------------------- fixtures
FULL_LEVELS = {
    "token": "HYPE", "price": 30.5, "atr14_1d": 1.25, "source": "time_levels",
    "as_of": "2026-12-01T17:00:00Z", "label": "time_levels_v1",
    "basis": "close", "atr": 1.2, "atr_tf": "1d", "n_levels": 42,
    "n_within_0_5atr": 7, "nearest": {"D": "open", "atr": 0.4},
    "pivots": [{"ts": 1796100000 + i * 3600, "px": 30.0 + i * 0.01,
                "kind": "H" if i % 2 else "L", "tf": "1h"} for i in range(40)],
    "M": {"open": 1}, "Q": {"open": 2}, "Y": {"open": 3},
    "D": {"open": 28.0, "high": 31.0, "low": 27.5, "close": 30.4,
          "pos_in_range": 0.83, "bucket_start": "2026-12-01T00:00:00Z",
          "dist_open_atr": 2.0},
    "W": {"open": 22.0, "high": 33.0, "low": 20.0, "close": 30.4,
          "pos_in_range": 0.8, "bucket_start": "2026-11-24T00:00:00Z"},
}

FULL_DIV = {"bycza": False, "niedzwiedzia": True, "kind": "rsi_turn",
            "tf": "1d", "source": "ichimoku_rsi",
            "detail": {"rsi": [50.0, 71.0, 68.0], "idx": [1, 2, 3]}}

FULL_DIV_BY_TF = {
    "1d": FULL_DIV,
    "3h": {"bycza": True, "niedzwiedzia": False, "kind": "rsi_turn",
           "tf": "3h", "source": "ichimoku_rsi",
           "detail": {"rsi": [30.0, 28.0]}},
}


def make_triage_db(rows, path):
    """rows: [(id, ts_s, token, ctx_dict)]"""
    if os.path.exists(path):
        os.unlink(path)
    c = sqlite3.connect(path)
    c.execute("CREATE TABLE candidates (id INTEGER PRIMARY KEY, run_id INTEGER,"
              " ts INTEGER, token TEXT, tf TEXT, side TEXT, engine TEXT,"
              " kind TEXT, score_q INTEGER, tier TEXT, components TEXT,"
              " rank_reason TEXT, missing TEXT, context TEXT)")
    for rid, ts, tok, ctx in rows:
        c.execute("INSERT INTO candidates (id, run_id, ts, token, tf, side,"
                  " context) VALUES (?,?,?,?,?,?,?)",
                  (rid, 66, ts, tok, "1h", "SHORT", json.dumps(ctx)))
    c.commit()
    c.close()


def ctx_full(levels=None, rsi=72.5, div=None, div_by_tf=None):
    return {"levels": FULL_LEVELS if levels is None else levels,
            "rsi_1d": rsi,
            "divergence": FULL_DIV if div is None else div,
            "divergence_by_tf": FULL_DIV_BY_TF if div_by_tf is None else div_by_tf,
            "plan": {"entry": 30.0}}


NOW_MS = int(time.time() * 1000)
NOW_S = NOW_MS // 1000
TMPDB = os.path.join(tempfile.gettempdir(), "test_m2_triage_%d.sqlite" % os.getpid())

# produkcyjne globalne — zapamiętaj i podmien
_ORIG_TRIAGE = SRC.TRIAGE_DB
_ORIG_CTXFOR = SRC.context_for


_UNSET = object()


def _stub_context_for(sweep=True, reclaim=False, ret=_UNSET):
    """Zaślepka produkcyjnego `context_for`; `ret=None` = brak struktury."""
    calls = []

    def f(token, tf, side, atr=None):
        calls.append((token, tf, side))
        if ret is not _UNSET:
            return ret
        return {"sweep": sweep, "reclaim": reclaim, "zone_low": 1.0}
    f.calls = calls
    return f


try:
    # ============================================ 1) przycinanie `levels`
    trim = SRC._m2_levels_trim(FULL_LEVELS)
    t("levels: zachowane price/atr14_1d/source",
      trim.get("price") == 30.5 and trim.get("atr14_1d") == 1.25
      and trim.get("source") == "time_levels")
    t("levels: sa bloki D i W", set(trim) >= {"D", "W"})
    t("levels: D ma dokladnie 6 kluczy M2",
      set(trim["D"]) == {"open", "high", "low", "close", "pos_in_range",
                         "bucket_start"})
    t("levels: bez M/Q/Y/pivots/nearest/label/basis/n_*",
      not (set(trim) & {"M", "Q", "Y", "pivots", "nearest", "label", "basis",
                        "n_levels", "n_within_0_5atr", "as_of", "atr",
                        "atr_tf", "token"}))
    t("levels: bez dist_open_atr w bloku D", "dist_open_atr" not in trim["D"])
    full_b = len(json.dumps(FULL_LEVELS))
    trim_b = len(json.dumps(trim))
    t("levels: przyciecie < 25%% oryginalu (%d B -> %d B)" % (full_b, trim_b),
      trim_b * 4 < full_b)
    t("levels: None dla nie-slownika", SRC._m2_levels_trim(None) is None
      and SRC._m2_levels_trim([]) is None)

    # ============================================ 2) przycinanie dywergencji
    td = SRC._m2_div_trim(FULL_DIV)
    t("divergence: 5 kluczy flag", set(td) == {"bycza", "niedzwiedzia", "kind",
                                              "tf", "source"})
    t("divergence: BEZ detail", "detail" not in td)
    t("divergence: zachowana wartosc flagi", td["niedzwiedzia"] is True
      and td["tf"] == "1d")
    t("divergence: None dla pustego/nie-slownika",
      SRC._m2_div_trim(None) is None and SRC._m2_div_trim({}) is None
      and SRC._m2_div_trim("x") is None)

    # ================================= 2b) divergence_by_tf: wpisy false/false out
    mixed = {"1d": FULL_DIV,
             "3h": {"bycza": False, "niedzwiedzia": False, "kind": "rsi_turn",
                    "tf": "3h", "source": "ichimoku_rsi",
                    "detail": {"rsi": [1.0, 2.0]}},
             "1w": {"bycza": True, "niedzwiedzia": False, "kind": None,
                    "tf": "1w", "source": "ichimoku_rsi"}}
    tm = SRC._m2_div_by_tf_trim(mixed)
    t("div_by_tf: wpisy bez flagi usuniete", set(tm) == {"1d", "1w"})
    t("div_by_tf: bez detail w pozostalych",
      all("detail" not in v for v in tm.values()))
    t("div_by_tf: wszystkie false -> pusta mapa (NIE None = dane sa)",
      SRC._m2_div_by_tf_trim({"1d": {"bycza": False,
                                     "niedzwiedzia": False}}) == {})
    t("div_by_tf: brak mapy -> None", SRC._m2_div_by_tf_trim(None) is None
      and SRC._m2_div_by_tf_trim({}) is None)

    # 2c) SEMANTYKA: przyciecie nie zmienia wyniku modulu M2 (soft_rules)
    ctx_full_m2 = {"atr": 1.19, "levels": FULL_LEVELS, "rsi_1d": 72.5,
                   "divergence": FULL_DIV,
                   "divergence_by_tf": FULL_DIV_BY_TF,
                   "sweep": True, "reclaim": False}
    ctx_trim_m2 = dict(ctx_full_m2)
    ctx_trim_m2["levels"] = SRC._m2_levels_trim(FULL_LEVELS)
    ctx_trim_m2["divergence"] = SRC._m2_div_trim(FULL_DIV)
    ctx_trim_m2["divergence_by_tf"] = SRC._m2_div_by_tf_trim(FULL_DIV_BY_TF)
    t("semantyka: _div_flags identyczne (pelna vs przycieta)",
      SRF._div_flags(ctx_full_m2) == SRF._div_flags(ctx_trim_m2))
    t("semantyka: exhaustion_features identyczne (pelna vs przycieta)",
      SRF.exhaustion_features("SHORT", ctx_full_m2)
      == SRF.exhaustion_features("SHORT", ctx_trim_m2))
    t("semantyka: exhaustion_after_expansion identyczne",
      SRF.exhaustion_after_expansion("SHORT", ctx_full_m2)
      == SRF.exhaustion_after_expansion("SHORT", ctx_trim_m2))

    # ============================================ 3) flaga i wiek
    t("flaga: domyslnie wlaczona", SRC.plan_m2_enabled() is True)
    os.environ["OBS_PLAN_M2_INPUTS"] = "0"
    t("flaga: '0' wylacza", SRC.plan_m2_enabled() is False)
    del os.environ["OBS_PLAN_M2_INPUTS"]
    t("wiek: domyslnie 2 h", abs(SRC.plan_m2_max_age_h() - 2.0) < 1e-9)

    # ============================================ 4) komplet danych
    SRC.TRIAGE_DB = TMPDB
    SRC.context_for = _stub_context_for(sweep=True, reclaim=False)
    make_triage_db([(900, NOW_S - 60, "HYPE", ctx_full())], TMPDB)

    inp, prov = SRC.plan_m2_inputs("HYPE", "3h", "SHORT", 1.19, now_ms=NOW_MS)
    t("komplet: atr z plan_log", inp["atr"] == 1.19)
    t("komplet: levels przyciete", set(inp["levels"]["D"]) ==
      {"open", "high", "low", "close", "pos_in_range", "bucket_start"})
    t("komplet: rsi_1d skalar", inp["rsi_1d"] == 72.5)
    t("komplet: divergence bez detail", "detail" not in inp["divergence"])
    t("komplet: divergence_by_tf mapa przycieta",
      set(inp["divergence_by_tf"]) == {"1d", "3h"}
      and all("detail" not in v for v in inp["divergence_by_tf"].values()))
    t("komplet: sweep/reclaim z context_for",
      inp["sweep"] is True and inp["reclaim"] is False)
    t("komplet: missing puste", prov["missing"] == [])
    t("komplet: asof liczbowe (ms)", all(isinstance(prov["asof"][k], int)
                                        for k in ("levels", "rsi_1d",
                                                  "divergence", "structure")))
    t("komplet: source wskazuje kandydata",
      prov["source"]["levels"] == "triage_cand:900"
      and prov["source"]["divergence"] == "triage_cand:900"
      and prov["source"]["structure"] == "context_for")
    snap_b = len(json.dumps({"inp": inp, "prov": prov}, ensure_ascii=False))
    t("komplet: rozmiar snapshotu %d B <= 1200 B (budzet karty)" % snap_b,
      snap_b <= 1200)
    t("komplet: przyciete levels %d B < 450 B" % len(json.dumps(inp["levels"])),
      len(json.dumps(inp["levels"])) < 450)

    # ============================================ 5) wiek > 2 h -> brak danych
    make_triage_db([(901, NOW_S - 3 * 3600, "OLD", ctx_full())], TMPDB)
    inp2, prov2 = SRC.plan_m2_inputs("OLD", "1h", "SHORT", 0.5, now_ms=NOW_MS)
    t("stary kandydat: levels None", inp2["levels"] is None)
    t("stary kandydat: rsi_1d None", inp2["rsi_1d"] is None)
    t("stary kandydat: divergence None", inp2["divergence"] is None)
    t("stary kandydat: missing wymienia levels/rsi_1d/divergence",
      set(prov2["missing"]) >= {"levels", "rsi_1d", "divergence"})
    t("stary kandydat: asof/source puste", prov2["asof"]["levels"] is None
      and prov2["source"]["levels"] is None)
    t("stary kandydat: atr i sweep nadal liczalne",
      inp2["atr"] == 0.5 and inp2["sweep"] is True)

    # ============================================ 6) brak kandydata
    inp3, prov3 = SRC.plan_m2_inputs("NIEISTNIEJE", "1h", "LONG", 2.0,
                                     now_ms=NOW_MS)
    t("brak kandydata: pola None", all(inp3[k] is None for k in
                                       ("levels", "rsi_1d", "divergence",
                                        "divergence_by_tf")))
    t("brak kandydata: missing komplet",
      set(prov3["missing"]) >= {"levels", "rsi_1d", "divergence",
                                "divergence_by_tf"})

    # ============================================ 7) brak struktury/atr
    SRC.context_for = _stub_context_for(ret=None)
    make_triage_db([(902, NOW_S - 60, "NOST", ctx_full())], TMPDB)
    inp4, prov4 = SRC.plan_m2_inputs("NOST", "1h", "SHORT", None,
                                     now_ms=NOW_MS)
    t("brak atr: pole None + missing", inp4["atr"] is None
      and "atr" in prov4["missing"])
    t("brak struktury: sweep/reclaim None + missing 'structure'",
      inp4["sweep"] is None and inp4["reclaim"] is None
      and "structure" in prov4["missing"])
    t("brak struktury: asof.structure None",
      prov4["asof"]["structure"] is None)

    # ============================================ 8) brak pol w kontekscie
    make_triage_db([(903, NOW_S - 60, "PART", {"rsi_1d": 41.0})], TMPDB)
    inp5, prov5 = SRC.plan_m2_inputs("PART", "1h", "SHORT", 1.0, now_ms=NOW_MS)
    t("czesciowy kontekst: rsi jest, levels None",
      inp5["rsi_1d"] == 41.0 and inp5["levels"] is None)
    t("czesciowy kontekst: missing bez rsi_1d",
      "rsi_1d" not in prov5["missing"] and "levels" in prov5["missing"])

    # ============================================ 9) _plan_ctx: wpiecie i geometria
    SRC.TRIAGE_DB = TMPDB
    SRC.context_for = _stub_context_for(sweep=True, reclaim=True)
    make_triage_db([(910, NOW_S - 60, "HYPE", ctx_full())], TMPDB)
    entry = {"token": "HYPE", "tf": "3h", "direction": "SHORT", "side": "DN",
             "plan_ts": 1796145004000, "plan_ts_sec": 1796145004,
             "plan_score": 73.0, "score_q": 73, "rank_position": 1,
             "plan": {"entry": 30.0, "invalidation": 33.0, "tp1": 24.0,
                      "tp2": 20.0, "rr": 2.0, "trigger": 30.2, "atr": 1.19},
             "both_sides": {}, "labels": [], "plan_state": "CZEKA"}
    old = RO._plan_ctx(entry, with_m2=False)
    new = RO._plan_ctx(entry, with_m2=True)
    t("_plan_ctx: with_m2=False bez pol M2", "m2_inputs" not in old
      and "levels" not in old and "atr" not in old)
    t("_plan_ctx: with_m2=True ma m2_inputs", isinstance(new.get("m2_inputs"),
                                                          dict))
    t("_plan_ctx: pola M2 na TOP-LEVEL", all(k in new for k in
                                             ("atr", "levels", "rsi_1d",
                                              "divergence", "divergence_by_tf",
                                              "sweep", "reclaim")))
    t("_plan_ctx: geometria NIE nadpisana", all(new[k] == old[k] for k in
                                                ("entry", "sl", "tp1", "tp2",
                                                 "rr", "entry_trigger",
                                                 "plan_ts", "plan")))
    t("_plan_ctx: frozen_at_plan_ts == plan_ts",
      new["m2_inputs"]["frozen_at_plan_ts"] == 1796145004000
      and new["m2_inputs"]["asof"]["plan"] == 1796145004000)
    t("_plan_ctx: atr z plan_log (nie z triage)",
      new["atr"] == 1.19)

    # 10) UPDATE tego samego plan_ts nie gubi snapshotu
    merged = dict(new)
    merged.update(old)                      # tak robi galaz UPDATE mostu
    t("UPDATE: snapshot M2 zachowany po merged.update(_plan_ctx(w/o m2))",
      merged.get("m2_inputs") == new["m2_inputs"]
      and merged.get("levels") == new["levels"]
      and merged.get("sweep") is new["sweep"])

    # 11) flaga 0 -> brak snapshotu (rollback bez deployu)
    os.environ["OBS_PLAN_M2_INPUTS"] = "0"
    off = RO._plan_ctx(entry, with_m2=True)
    t("rollback: OBS_PLAN_M2_INPUTS=0 nie dopisuje M2",
      "m2_inputs" not in off and "levels" not in off)
    del os.environ["OBS_PLAN_M2_INPUTS"]

    # 12) determinizm (dwa wywolania = ten sam snapshot)
    a = RO._plan_ctx(entry, with_m2=True)
    b = RO._plan_ctx(entry, with_m2=True)
    a["m2_inputs"]["asof"].pop("structure", None)
    b["m2_inputs"]["asof"].pop("structure", None)
    t("determinizm: dwa wywolania daja ten sam snapshot",
      json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True))

finally:
    SRC.TRIAGE_DB = _ORIG_TRIAGE
    SRC.context_for = _ORIG_CTXFOR
    try:
        os.unlink(TMPDB)
    except OSError:
        pass

print("=== test_plan_m2_inputs: %d OK, %d FAIL ===" % (len(PASS), len(FAIL)))
for n in FAIL:
    print("  FAIL:", n)
sys.exit(0 if not FAIL else 1)
