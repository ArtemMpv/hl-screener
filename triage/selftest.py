#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""selftest.py — testy jednostkowe logiki TRIAGE (wymog karty: >= 25/25 PASS).

Uruchomienie:  python3 selftest.py
Bramki: warstwy skorelowane = 1, brak T2 przy zgodnosci z betą rynku,
cooldown 6h/1h, cap 5/dzien, ciche godziny, klaster, progi geometryczne.
"""
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import triage_core as TC

TESTS = []


def t(fn):
    TESTS.append(fn)
    return fn


def eq(a, b, msg=""):
    assert a == b, "%s: %r != %r" % (msg, a, b)


def close(a, b, tol=1e-6, msg=""):
    assert abs(a - b) <= tol, "%s: %r != %r" % (msg, a, b)


# ------------------------------------------------------------------ stage_of
@t
def test_stage_no_data():
    eq(TC.stage_of({}), 0, "pusty ctx")
    eq(TC.stage_of({"lb_disqualifier": "brak_danych", "atr": 1.0}), 0, "brak_danych")


@t
def test_stage_range_only():
    eq(TC.stage_of({"has_bos": False, "atr": 1.0}), 1, "brak BOS")


@t
def test_stage_bos_no_zone():
    eq(TC.stage_of({"has_bos": True, "zone_type": "brak", "atr": 1.0}), 2, "BOS bez strefy")


@t
def test_stage_zone_formed():
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": False, "retr_depth": 0.2}), 3, "strefa+dotknieta")


@t
def test_stage_retrace_band():
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": True, "retr_depth": 0.56}), 4, "retracement w pasmie")


@t
def test_stage_retrace_out_of_band():
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": True, "retr_depth": 0.95}), 3, "retracement poza pasmem")


@t
def test_stage_sweep():
    # KONTAKT PM (Bill, 25.11): "stage_of na syntetycznym ctx z sweep=True,
    # reclaim=True, retr_depth=0.6, zone_fresh=True MUSI zwrocic 5".
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": True, "retr_depth": 0.6, "sweep_seen": True,
                    "reclaim_ok": True}), 5, "sweep (kontrakt PM)")


@t
def test_stage_sweep_only():
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": True, "retr_depth": 0.56, "sweep_seen": True}), 5,
       "sweep bez reclaim")


@t
def test_stage_reclaim_only():
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": True, "retr_depth": 0.56, "reclaim_ok": True}), 5,
       "reclaim bez sweep")


@t
def test_stage_no_sweep_stays_4():
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": True, "retr_depth": 0.56,
                    "sweep_seen": False, "reclaim_ok": False}), 4,
       "swieza strefa + retracement bez plynnosci = etap 4")


@t
def test_stage_short_names_same_as_long():
    """Nazwy z observations_sources.context_for() daja TEN SAM etap."""
    long_ctx = {"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                "zone_fresh": True, "retr_depth": 0.56, "sweep_seen": True,
                "reclaim_ok": True, "rr_structural": 4.2, "geom_ok": True,
                "zone_width_atr": 1.2, "bars_since_bos": 8}
    short_ctx = {"has_bos": True, "atr": 1.0, "unmitigated": True, "retrace": 0.56,
                 "sweep": True, "reclaim": True, "rr": 4.2,
                 "width_atr": 1.2, "bos_age": 8, "entry": 100.0,
                 "sl": 99.0, "tp": 103.0}
    eq(TC.stage_of(long_ctx), 6, "etap z nazw dlugich")
    eq(TC.stage_of(short_ctx), TC.stage_of(long_ctx),
       "etap z nazw krotkich == etap z nazw dlugich")


@t
def test_stage_short_names_consistency_20():
    """KONTAKT PM: >= 20 przypadkow zgodnosci nazw dlugich/krotkich."""
    n = 0
    for fresh in (True, False):
        for sweep in (True, False):
            for reclaim in (True, False):
                for rd in (0.3, 0.56, 0.7, 0.9):
                    for rr in (None, 1.8, 4.2):
                        long_ctx = {"has_bos": True, "zone_type": "demand_OB",
                                    "atr": 1.0, "zone_fresh": fresh,
                                    "retr_depth": rd, "sweep_seen": sweep,
                                    "reclaim_ok": reclaim, "rr_structural": rr,
                                    "geom_ok": True, "zone_width_atr": 1.2,
                                    "bars_since_bos": 8}
                        short_ctx = {"has_bos": True, "atr": 1.0,
                                     "unmitigated": fresh, "retrace": rd,
                                     "sweep": sweep, "reclaim": reclaim, "rr": rr,
                                     "width_atr": 1.2, "bos_age": 8,
                                     "entry": 100.0, "sl": 99.0, "tp": 103.0}
                        eq(TC.stage_of(short_ctx), TC.stage_of(long_ctx),
                           "zgodnosc nazw: %r" % (long_ctx,))
                        n += 1
    assert n >= 20, "za malo przypadkow: %d" % n


@t
def test_stage_complete():
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": True, "retr_depth": 0.56, "sweep_seen": True,
                    "rr_structural": 4.2, "geom_ok": True, "zone_width_atr": 1.2,
                    "bars_since_bos": 8}), 6, "setup kompletny")


@t
def test_stage_complete_blocked_by_wide_zone():
    eq(TC.stage_of({"has_bos": True, "zone_type": "demand_OB", "atr": 1.0,
                    "zone_fresh": True, "retr_depth": 0.56, "sweep_seen": True,
                    "rr_structural": 4.2, "geom_ok": True, "zone_width_atr": 3.0,
                    "bars_since_bos": 8}), 5, "strefa >2,5 ATR blokuje etap 6")


@t
def test_structure_missing_lists_gaps():
    miss = TC.structure_missing({"has_bos": False, "atr": 1.0})
    assert any("BOS" in m for m in miss), miss


# ------------------------------------------------------------------- warstwy
@t
def test_correlated_layers_count_once():
    ms = [{"family": "momentum", "name": "rsi_3h", "aligned": True},
          {"family": "momentum", "name": "stoch_3h", "aligned": True}]
    n, fams, names = TC.independent_layers(ms)
    eq(n, 1, "RSI + stochastic = JEDNA warstwa")
    eq(fams, ["momentum"], "rodzina")


@t
def test_layers_from_different_families():
    ms = [{"family": f, "name": f, "aligned": True} for f in
          ("structure", "htf", "momentum", "volume")]
    n, fams, _ = TC.independent_layers(ms)
    eq(n, 4, "4 niezalezne warstwy")


@t
def test_layers_unaligned_ignored():
    ms = [{"family": "structure", "name": "s", "aligned": True},
          {"family": "htf", "name": "h", "aligned": False}]
    n, fams, _ = TC.independent_layers(ms)
    eq(n, 1, "niezgodna warstwa nie liczy sie")


@t
def test_layers_unknown_family_ignored():
    ms = [{"family": "magic", "name": "x", "aligned": True}]
    eq(TC.independent_layers(ms)[0], 0, "nieznana rodzina pomijana")


@t
def test_layer_points_mapping():
    eq(TC.LAYER_POINTS[1], 0)
    eq(TC.LAYER_POINTS[2], 8)
    eq(TC.LAYER_POINTS[3], 14)
    eq(TC.LAYER_POINTS[4], 20)


@t
def test_stage_points_mapping():
    eq(TC.STAGE_POINTS[3], 10)
    eq(TC.STAGE_POINTS[4], 15)
    eq(TC.STAGE_POINTS[5], 22)
    eq(TC.STAGE_POINTS[6], 25)
    eq(TC.STAGE_POINTS[1], 0)


# ------------------------------------------------------------------- score_q
def _sig(**kw):
    base = dict(stage=6, measures=[{"family": f, "name": f, "aligned": True} for f in
                                   ("structure", "htf", "momentum", "volume")],
                rsi_pctile=1.0, divergence=True, rr=5.0, sl_atr=0.5,
                zone_width_atr=1.0, tf="4h", side="LONG")
    base.update(kw)
    return base


def _mkt(score=8.0, **kw):
    d = dict(score=score, breadth_over_ema200=20.0, breadth_pos24h=30.0,
             btc_over_ema200=False, btc_chg24h=-2.0, regime="test")
    d.update(kw)
    return d


@t
def test_score_max_components():
    sq = TC.score_q(_sig(), _mkt())
    eq(sq["c_structure"], 25)
    eq(sq["c_layers"], 20)
    eq(sq["c_extreme"], 15)
    eq(sq["c_tf"], 13)
    eq(sq["c_geometry"], 15)
    eq(sq["c_context"], 8)
    eq(sq["score_q"], 25 + 20 + 15 + 13 + 15 + 8, "suma skladnikow")


@t
def test_score_tf_weight():
    eq(TC.score_q(_sig(tf="15m"), _mkt())["c_tf"], 4)
    eq(TC.score_q(_sig(tf="1h"), _mkt())["c_tf"], 7)
    eq(TC.score_q(_sig(tf="1d"), _mkt())["c_tf"], 15)


@t
def test_score_extreme_ladder():
    eq(TC.score_q(_sig(rsi_pctile=50.0, divergence=False), _mkt())["c_extreme"], 0)
    eq(TC.score_q(_sig(rsi_pctile=3.0, divergence=False), _mkt())["c_extreme"], 10)
    eq(TC.score_q(_sig(rsi_pctile=1.0, divergence=False), _mkt())["c_extreme"], 15)
    eq(TC.score_q(_sig(rsi_pctile=3.0, divergence=True), _mkt())["c_extreme"], 15, "cap 15")


@t
def test_score_geometry_ladder_and_penalty():
    # v2: stopniowana skala (klif 2,5 zostal tylko jako brama etapu 6 / G3)
    eq(TC.score_q(_sig(rr=5.1), _mkt())["c_geometry"], 15)
    eq(TC.score_q(_sig(rr=3.6), _mkt())["c_geometry"], 10)
    eq(TC.score_q(_sig(rr=2.6), _mkt())["c_geometry"], 5)
    eq(TC.score_q(_sig(rr=2.2), _mkt())["c_geometry"], 3)
    eq(TC.score_q(_sig(rr=1.7), _mkt())["c_geometry"], 2)
    eq(TC.score_q(_sig(rr=1.0), _mkt())["c_geometry"], 1, "RR 1,0 = 1 pkt (v2, nie 0)")
    eq(TC.score_q(_sig(rr=0.8), _mkt())["c_geometry"], 0)
    eq(TC.score_q(_sig(rr=5.1, sl_atr=3.5), _mkt())["c_geometry"], 10, "kara -5 za SL>3ATR")
    eq(TC.score_q(_sig(rr=5.1, zone_width_atr=2.5), _mkt())["c_geometry"], 10, "kara -5 za strefe >2,2ATR")


@t
def test_score_capped_100():
    sq = TC.score_q(_sig(tf="1d"), _mkt(score=20.0))
    assert sq["score_q"] <= 100, sq["score_q"]


# --------------------------------------------------------------- kontekst
@t
def test_context_score_breadth_extreme():
    hi = TC.context_score(90, 88, True, 4.0, 0.0, 85, 20)
    mid = TC.context_score(50, 50, None, 0.0, 0.0, 50, 0)
    assert hi["score"] > mid["score"], (hi["score"], mid["score"])


@t
def test_context_score_concentration():
    lo = TC.context_score(50, 50, None, 0.0, 0.0, 50, 2)
    hi = TC.context_score(50, 50, None, 0.0, 0.0, 50, 20)
    eq(lo["pts_conc"], 0.0)
    eq(hi["pts_conc"], 2.0)
    assert hi["score"] > lo["score"]


@t
def test_context_btc_disagreement_penalised():
    agree = TC.context_score(20, 20, False, -3.0, 0.0, 50, 0, side="SHORT")
    against = TC.context_score(20, 20, False, -3.0, 0.0, 50, 0, side="LONG")
    assert agree["pts_btc"] >= against["pts_btc"], (agree["pts_btc"], against["pts_btc"])


@t
def test_beta_aligned():
    assert TC.beta_aligned("LONG", 80, True, 3.0) is True
    assert TC.beta_aligned("SHORT", 80, True, 3.0) is False
    assert TC.beta_aligned("SHORT", 15, False, -3.0) is True


# -------------------------------------------------------------------- triage
@t
def test_t2_requires_trigger():
    # score >= t2 bez triggera: etap 3, 3 warstwy (G1 wymaga stage_at_trigger >= 4),
    # bez dywergencji, 1d, RR 5
    sig = _sig(stage=3, rr=5.0, tf="1d", rsi_pctile=3.0, divergence=False,
               measures=[{"family": "htf", "name": "h", "aligned": True},
                         {"family": "momentum", "name": "m", "aligned": True},
                         {"family": "volume", "name": "v", "aligned": True}])
    tri = TC.triage(sig, _mkt())
    assert tri["score_q"] >= TC.THRESHOLDS["t2"], tri["score_q"]
    eq(tri["triggers"], [], "brak triggerow")
    eq(tri["tier"], "T1", "bez triggera nie ma T2")
    assert any("trigger" in m for m in tri["missing"])


@t
def test_t2_with_g1():
    tri = TC.triage(_sig(side="SHORT", rsi_pctile=50.0, divergence=False), _mkt())
    assert "G1" in tri["triggers"], tri["triggers"]
    eq(tri["tier"], "T2", "4 warstwy + stage 6 => T2")


@t
def test_no_t2_on_market_beta():
    # kierunek = beta rynku (LONG przy breadth 80 i BTC nad EMA200), brak wlasnej struktury
    sig = _sig(stage=0, rr=5.0, tf="1d", rsi_pctile=1.0, divergence=True,
               measures=[{"family": "htf", "name": "h", "aligned": True},
                         {"family": "momentum", "name": "m", "aligned": True},
                         {"family": "volume", "name": "v", "aligned": True},
                         {"family": "positioning", "name": "p", "aligned": True}])
    mkt = _mkt(score=10.0, breadth_over_ema200=85.0, breadth_pos24h=80.0,
               btc_over_ema200=True, btc_chg24h=4.0)
    tri = TC.triage(sig, mkt)
    eq(tri["beta_aligned"], True, "zgodne z betą")
    assert tri["beta_only"] is True, "brak wlasnej struktury"
    eq(tri["tier"], "T1", "beta-only nie dostaje T2")
    assert any("beta" in m for m in tri["missing"])


@t
def test_t2_allowed_when_own_structure_present():
    sig = _sig(side="LONG", rsi_pctile=1.0, divergence=True)
    mkt = _mkt(score=10.0, breadth_over_ema200=85.0, btc_over_ema200=True, btc_chg24h=4.0)
    tri = TC.triage(sig, mkt)
    eq(tri["beta_aligned"], True)
    assert tri["own_structure"] is True
    eq(tri["tier"], "T2", "wlasna struktura zdejmuje zakaz bety")


@t
def test_t2_blocked_by_market_concentration():
    # sygnal systemowy: >15% uniwersum ma ten sam sygnal, a kierunek = beta rynku
    sig = _sig(side="LONG", rsi_pctile=1.0, divergence=True)
    mkt = _mkt(score=10.0, breadth_over_ema200=85.0, btc_over_ema200=True, btc_chg24h=4.0)
    mkt["concentration_pct"] = 22.0
    tri = TC.triage(sig, mkt)
    assert tri["own_structure"] is True
    eq(tri["beta_only"], True, "koncentracja >15% = sygnal systemowy")
    eq(tri["tier"], "T1", "sygnal systemowy nie dostaje T2")


@t
def test_t0_below_threshold():
    sig = _sig(stage=1, rr=None, tf="15m", rsi_pctile=50.0, divergence=False,
               measures=[])
    tri = TC.triage(sig, _mkt(score=1.0))
    eq(tri["tier"], "T0")
    assert tri["score_q"] < TC.THRESHOLDS["t1"]


@t
def test_thresholds_marked_provisional():
    sig = _sig(side="SHORT", rsi_pctile=50.0, divergence=False)
    tri = TC.triage(sig, _mkt(breadth_over_ema200=90.0, btc_over_ema200=True, btc_chg24h=3.0))
    eq(tri["thresholds"]["status"], "provisional")
    eq(tri["thresholds"]["t1"], 50)
    eq(tri["thresholds"]["t2"], 60, "round5(P92)=60 po poprawce §2a (bylo 55 placeholder)")


@t
def test_g3_stage6_4h():
    sig = _sig(stage=6, rr=4.5, tf="4h", rsi_pctile=50.0, divergence=False,
               measures=[{"family": "structure", "name": "s", "aligned": True}])
    trg, det = TC.triggers(TC.score_q(sig, _mkt()), sig, _mkt())
    assert "G3" in trg, (trg, det)


@t
def test_g2_needs_divergence_and_hard_percentile():
    sig = _sig(stage=3, rsi_pctile=1.0, divergence=False,
               measures=[{"family": "structure", "name": "s", "aligned": True}])
    trg, _ = TC.triggers(TC.score_q(sig, _mkt()), sig, _mkt())
    assert "G2" not in trg, trg
    sig2 = dict(sig, divergence=True)
    trg2, _ = TC.triggers(TC.score_q(sig2, _mkt()), sig2, _mkt())
    assert "G2" in trg2, trg2


@t
def test_g4_regime_change():
    sig = _sig(stage=6, rsi_pctile=50.0, divergence=False)
    mkt = _mkt(regime_change="crash BTC -9%/24h")
    trg, det = TC.triggers(TC.score_q(sig, mkt), sig, mkt)
    assert "G4" in trg, (trg, det)


# ------------------------------------------------------------------ tłumienie
def _cand(token, tier="T2", score=90, side="LONG", triggers=("G1",)):
    return {"token": token, "tier": tier, "score_q": score, "side": side,
            "triggers": list(triggers)}


@t
def test_cooldown_t2_blocks_repeat():
    hist = [{"token": "AAA", "ts": 1_000_000, "tier": "T2"}]
    alerts, dropped = TC.suppress([_cand("AAA")], 1_000_000 + 3 * 3600,
                                 history=hist, tz_hour=12)
    eq(alerts, [], "w cooldownie 6h nie ma alertu")
    assert dropped and "cooldown" in dropped[0]["suppressed"]


@t
def test_t1_cooldown_one_hour():
    hist = [{"token": "AAA", "ts": 1_000_000, "tier": "T1"}]
    a1, d1 = TC.suppress([_cand("AAA", tier="T1", score=50)], 1_000_000 + 1800,
                         history=hist, tz_hour=12)
    eq(a1, [], "T1 w cooldownie 1h")
    a2, d2 = TC.suppress([_cand("AAA", tier="T1", score=50)], 1_000_000 + 5400,
                         history=hist, tz_hour=12)
    eq(len(a2), 1, "po 1h T1 przechodzi")


@t
def test_daily_cap_five():
    cands = [_cand("T%d" % i, score=90 - i) for i in range(7)]
    alerts, dropped = TC.suppress(cands, 2_000_000, history=[], cap_t2=5, tz_hour=12)
    eq(len(alerts), 5, "cap 5 alertow/dzien")
    eq(len(dropped), 2, "nadwyzka odrzucona")
    assert all("cap" in d["suppressed"] for d in dropped)


@t
def test_quiet_hours_defer():
    alerts, dropped = TC.suppress([_cand("AAA")], 2_000_000, history=[],
                                 tz_hour=2, quiet_hours=(23, 7))
    eq(alerts, [], "ciche godziny blokuja T2")
    assert "ciche" in dropped[0]["suppressed"]


@t
def test_quiet_hours_g4_exception():
    alerts, _ = TC.suppress([_cand("AAA", triggers=("G4",))], 2_000_000,
                           history=[], tz_hour=2, quiet_hours=(23, 7))
    eq(len(alerts), 1, "G4 przechodzi przez ciche godziny")


@t
def test_cluster_grouping():
    clusters = {"A%d" % i: "C0" for i in range(4)}
    cands = [_cand("A%d" % i) for i in range(4)]
    alerts, _ = TC.suppress(cands, 2_000_000, history=[], clusters=clusters, tz_hour=12)
    eq(len(alerts), 1, "klaster => jedno powiadomienie")
    eq(alerts[0]["type"], "cluster")
    eq(len(alerts[0]["tokens"]), 4)


@t
def test_cluster_below_four_not_grouped():
    clusters = {"A%d" % i: "C0" for i in range(3)}
    cands = [_cand("A%d" % i) for i in range(3)]
    alerts, _ = TC.suppress(cands, 2_000_000, history=[], clusters=clusters, tz_hour=12)
    eq(len(alerts), 3, "3 tokeny to nie klaster")


@t
def test_t0_silent():
    alerts, dropped = TC.suppress([_cand("AAA", tier="T0", score=10)], 2_000_000,
                                 history=[], tz_hour=12)
    eq(alerts, [])
    assert "T0" in dropped[0]["suppressed"]


# --------------------------------------------------- v2 §2a — nowe wektory
@t
def test_geometry_points_ladder_v2():
    """Wektory obowiazkowe z karty t_964701a7 (KROK 1b)."""
    eq(TC.geometry_points(0.99), 0)
    eq(TC.geometry_points(1.0), 1)
    eq(TC.geometry_points(1.49), 1)
    eq(TC.geometry_points(1.5), 2)
    eq(TC.geometry_points(1.99), 2)
    eq(TC.geometry_points(2.0), 3)
    eq(TC.geometry_points(2.49), 3)
    eq(TC.geometry_points(2.5), 5)
    eq(TC.geometry_points(3.5), 10)
    eq(TC.geometry_points(5.0), 15)
    eq(TC.geometry_points(None), 0)


@t
def test_geometry_points_penalty_v2():
    eq(TC.geometry_points(2.5, sl_atr=3.5), 0, "5 - 5 kara, max(0,...)")
    eq(TC.geometry_points(2.5, sl_atr=3.0), 5, "3,0 ATR nie jest > 3,0")
    eq(TC.geometry_points(2.5, zone_width_atr=2.2), 5, "2,2 ATR nie jest > 2,2")
    eq(TC.geometry_points(5.0, sl_atr=3.1), 10)


@t
def test_g1_v2_layers3_stage4():
    """G1 v2: >= 3 warstwy I stage_at_trigger >= 4 (bylo: 4 warstwy i etap 5)."""
    ms = [{"family": "structure", "name": "s", "aligned": True},
          {"family": "htf", "name": "h", "aligned": True},
          {"family": "momentum", "name": "m", "aligned": True}]
    ok = _sig(stage=3, stage_at_trigger=4, measures=ms, rsi_pctile=50.0, divergence=False)
    trg, _ = TC.triggers(TC.score_q(ok, _mkt()), ok, _mkt())
    assert "G1" in trg, trg

    low_stage = _sig(stage=3, stage_at_trigger=3, measures=ms, rsi_pctile=50.0, divergence=False)
    trg2, _ = TC.triggers(TC.score_q(low_stage, _mkt()), low_stage, _mkt())
    assert "G1" not in trg2, trg2

    two_layers = dict(low_stage, stage_at_trigger=5,
                      measures=[{"family": "structure", "name": "s", "aligned": True},
                                {"family": "htf", "name": "h", "aligned": True}])
    trg3, _ = TC.triggers(TC.score_q(two_layers, _mkt()), two_layers, _mkt())
    assert "G1" not in trg3, trg3


@t
def test_g1_v2_pending_setup_has_no_trigger():
    """PENDING_RETEST nie ma triggera => G1 nie zapala na planie (etap z triggera)."""
    ms = [{"family": "structure", "name": "s", "aligned": True},
          {"family": "htf", "name": "h", "aligned": True},
          {"family": "momentum", "name": "m", "aligned": True}]
    sig = _sig(stage=4, stage_at_trigger=None, setup_state="PENDING_RETEST",
               score_basis="current", measures=ms, rsi_pctile=50.0, divergence=False)
    tri = TC.triage(sig, _mkt())
    assert "G1" not in tri["triggers"], tri["triggers"]
    eq(tri["score_basis"], "current")


@t
def test_score_q_uses_rr_entry_not_close():
    """score_q czyta rr_entry; rr_close jest tylko obserwacyjne."""
    sq = TC.score_q(_sig(rr_entry=1.24, rr_close=0.44), _mkt())
    eq(sq["c_geometry"], 1, "geometria z rr_entry (1,24 -> 1 pkt), nie z rr_close")
    eq(sq["rr_entry"], 1.24)
    eq(sq["rr_close"], 0.44)
    sq2 = TC.score_q(_sig(rr_entry=0.86, rr_close=11.0), _mkt())
    eq(sq2["c_geometry"], 0, "rr_close 11 nie moze podniesc geometrii")


@t
def test_score_q_invalidated_zero_geometry():
    sq = TC.score_q(_sig(rr_entry=5.0, rr_close=5.0, setup_state="INVALIDATED"), _mkt())
    eq(sq["c_geometry"], 0, "INVALIDATED = 0 pkt geometrii")
    eq(sq["geometry_points"], 15, "punkty przed kara raportowane osobno")
    eq(sq["setup_state"], "INVALIDATED")


@t
def test_score_q_stage_from_trigger():
    """Etap do punktacji pochodzi z triggera, nie z biezacej swiecy."""
    sq = TC.score_q(_sig(stage_current=6, stage_at_trigger=3, score_basis="trigger"), _mkt())
    eq(sq["c_structure"], 10, "etap 3 z triggera = 10 pkt (nie 25 za etap 6)")
    eq(sq["stage_at_trigger"], 3)
    eq(sq["stage_current"], 6)


def _candles(rows):
    import numpy as np
    a = np.array([[float(i), o, h, l, c, 100.0] for i, (o, h, l, c) in enumerate(rows)])
    return a


@t
def test_setup_state_pending_filled_invalidated():
    import run_triage as RT
    # LONG: prox 100, distal 95
    a = _candles([(99.5, 101, 99.0, 100.5),      # bar BOS
                  (100.5, 102, 100.2, 101.5)])   # cena nie dotknela prox
    s = RT.setup_state_of(a, 1, "LONG", 100.0, 95.0, 0)
    eq(s["setup_state"], "PENDING_RETEST")
    eq(s["touch_idx"], None)

    a = _candles([(99.5, 101, 99.0, 100.5),
                  (100.5, 102, 99.8, 96.5)])     # dotknela prox, zamknela nad distalem
    s = RT.setup_state_of(a, 1, "LONG", 100.0, 95.0, 0)
    eq(s["setup_state"], "FILLED")
    eq(s["touch_idx"], 1)

    a = _candles([(99.5, 101, 99.0, 100.5),
                  (100.5, 102, 96.0, 94.5)])     # przeszla przez strefe i zamknela poza distalem
    s = RT.setup_state_of(a, 1, "LONG", 100.0, 95.0, 0)
    eq(s["setup_state"], "INVALIDATED")
    eq(s["filled_before_invalidation"], True)


@t
def test_setup_state_invalidated_before_touch():
    import run_triage as RT
    # SHORT: prox 100, distal 105; swieca nie dotknela prox (h=99,5), ale zamknela nad distalem
    a = _candles([(99.0, 99.2, 98.0, 98.5),
                  (98.5, 99.5, 97.5, 106.0)])
    s = RT.setup_state_of(a, 1, "SHORT", 100.0, 105.0, 0)
    eq(s["setup_state"], "INVALIDATED")
    eq(s["invalidated_before_touch"], True)
    eq(s["touch_idx"], None)


@t
def test_setup_state_invalidated_by_age():
    import run_triage as RT
    rows = [(98.0, 99.0, 97.0, 98.5)] * 42
    a = _candles(rows)
    s = RT.setup_state_of(a, 41, "SHORT", 100.0, 105.0, 0)
    eq(s["bars_since_bos"], 41)
    eq(s["setup_state"], "INVALIDATED", "wiek BOS > 40 barow bez dotkniecia prox")


@t
def test_setup_state_vvv_short_vector():
    """VVV 4h LONG: cena przeszla przez strefe (close = distal) => INVALIDATED."""
    import run_triage as RT
    a = _candles([(27.0, 27.2, 26.0, 26.8),
                  (26.8, 27.0, 24.70, 24.61)])
    s = RT.setup_state_of(a, 1, "LONG", 26.46, 24.61, 0)
    eq(s["setup_state"], "INVALIDATED")


@t
def test_rr_entry_live_vectors_arithmetic():
    """Wektory z karty: rr = |tp-entry| / |entry-sl| -> punkty (tolerancja 0.01)."""
    vec = [("PURR", 0.070183, 0.079906, 0.058091, 1.24, 1),
           ("MORPHO", 1.578, 1.728, 1.449, 0.86, 0),
           ("DOGE", 0.055338, 0.061304, 0.050763, 0.77, 0),
           ("BTC", 61249.0, 65453.0, 55170.0, 1.45, 1),
           ("VVV", 26.46, 24.27, 27.05, 0.27, 0)]
    for name, entry, sl, tp, exp_rr, exp_pts in vec:
        rr = abs(tp - entry) / abs(entry - sl)
        close(rr, exp_rr, 0.01, name + " rr_entry")
        eq(TC.geometry_points(rr), exp_pts, name + " punkty geometrii")


# ------------------------------------------------------------------ adaptery
# Tryb INGEST (karta t_4302e73f) — triage jako selektor
import triage_ingest as TI


@t
def test_read_ichimoku_plans():
    rows, run = TI.read_ichimoku_plans()
    assert run is not None, "brak run_id w plan_log"
    assert len(rows) >= 100, "plan_log: tylko %d wierszy (oczekiwane >=100)" % len(rows)
    for r in rows[:100]:
        for k in ("token", "tf", "plan_score"):
            assert k in r, "brak kolumny %s" % k
    for r in rows:
        assert r.get("plan_up_state") == "WAIT" or r.get("plan_dn_state") == "WAIT", \
            "wiersz nieaktywny: %s" % r.get("token")


@t
def test_read_bollinger_signals():
    sigs = TI.read_bollinger_signals()
    assert isinstance(sigs, list), "nie lista"
    for s in sigs:
        assert s.get("confirmed") is True, "sygnal niepotwierdzony: %r" % s.get("token")


@t
def test_read_lilben_positions():
    """Adapter `read_lilben_positions` czyta PLANY (karta t_64b47017)."""
    plans = TI.read_lilben_positions()
    assert isinstance(plans, list)
    for p in plans[:20]:
        assert "entry" in p and "entry_trigger" in p, "brak pol planu: %r" % sorted(p)
        assert "stage" in p and "tf" in p and "side" in p, "brak pol planu"
        assert isinstance(p.get("ctx"), dict), "context_json nie sparsowany"


@t
def test_is_stale():
    eq(TI.is_stale(70, 60), True, "70 min vs interwal 60")
    eq(TI.is_stale(30, 60), False, "30 min vs interwal 60")
    eq(TI.is_stale(None, 60), False, "brak wieku = nie stale")
    eq(TI.is_stale(60, 60), False, "granica = 2x interwal")


# --------------------------------------------------------------------- score
@t
def test_score_from_sources_high():
    s, comp = TC.score_from_sources(
        {"plan_score": 76, "side": "LONG", "tf": "1d", "missing": []},
        {"regime": "RISK-ON", "sector_z": 2.0, "oi_aligned": True})
    assert s >= 60, "score %r < 60" % s
    assert s <= 80, "score %r > 80" % s
    eq(comp["plan_quality"], 23, "30 * 0.76 * waga 1d 1.0")
    eq(comp["regime_fit"], 15, "zgodny z rezimem")
    eq(comp["flow"], 15, "|z|=2.0 -> cap")
    eq(comp["positioning"], 10, "OI aligned")
    eq(comp["freshness"], 10, "swiezy")
    eq(comp["data_penalty"], 0, "brak brakow danych -> 0")


@t
def test_plan_quality_tf_weight():
    """Waga TF w plan_quality (karta t_a39422df): 1d 1.0 / 3h 0.85 / 1h 0.6."""
    ctx = {"regime": "RISK-ON", "sector_z": 0, "oi_aligned": False}
    def pq(tf):
        return TC.score_from_sources(
            {"plan_score": 100, "side": "LONG", "tf": tf, "missing": []}, ctx)[1]["plan_quality"]
    eq(pq("1d"), 30, "1d x 1.0")
    eq(pq("1w"), 30, "1w x 1.0 (wyzszy TF nie jest gorszy)")
    eq(pq("3h"), 26, "30 * 0.85 = 25.5 -> 26")
    eq(pq("4h"), 26, "4h jak 3h")
    eq(pq("1h"), 18, "30 * 0.6")
    eq(pq("2h"), 18, "2h jak 1h")
    eq(pq("15m"), 14, "15m 0.45 -> 13.5 -> 14")
    assert pq("15m") < pq("1h") < pq("3h") < pq("1d"), "kolejnosc wag TF"
    eq(TC.plan_tf_weight("nieznany"), TC.TF_PLAN_WEIGHT_DEFAULT, "nieznany TF -> default")


@t
def test_data_penalty_per_missing():
    """Kara za brak danych: -4 pkt za kazda pozycje `missing` (karta t_a39422df)."""
    ctx = {"regime": "RISK-ON", "sector_z": 0, "oi_aligned": False}
    one, comp1 = TC.score_from_sources(
        {"plan_score": 100, "side": "LONG", "tf": "1d", "missing": ["funding"]}, ctx)
    eq(comp1["data_penalty"], -4, "1 brak -> -4")
    two, comp2 = TC.score_from_sources(
        {"plan_score": 100, "side": "LONG", "tf": "1d",
         "missing": ["funding", "oi_delta_24h"]}, ctx)
    eq(comp2["data_penalty"], -8, "2 braki -> -8")
    eq(one - two, 4, "drugi brak obniza score o 4")
    pts, counted = TC.data_penalty({"tf": "1h", "missing": ["funding", " ", "levels"]})
    eq(pts, -8, "puste pozycje nie licza sie")
    eq(counted, ["funding", "levels"], "lista policzonych brakow")


@t
def test_data_penalty_exempt_engine_scope():
    """Brak dywergencji na TF, ktorego silnik nie liczy (15m/30m/2h) — bez kary."""
    ctx = {"regime": "RISK-ON", "sector_z": 0, "oi_aligned": False}
    for tf in ("15m", "30m", "2h"):
        _s, comp = TC.score_from_sources(
            {"plan_score": 100, "side": "LONG", "tf": tf, "missing": ["divergence"]}, ctx)
        eq(comp["data_penalty"], 0, "divergence na %s = zakres silnika, nie kara" % tf)
    _s, comp = TC.score_from_sources(
        {"plan_score": 100, "side": "LONG", "tf": "1h", "missing": ["divergence"]}, ctx)
    eq(comp["data_penalty"], -4, "divergence na 1h (silnik liczy) -> kara")


@t
def test_score_from_sources_never_negative():
    """Kara nie schodzi ponizej 0 — score_q jest zawsze >= 0."""
    s, comp = TC.score_from_sources(
        {"plan_score": 0, "side": "LONG", "tf": "1h", "stale": True,
         "missing": ["funding", "levels", "sector_flow"]},
        {"regime": "RISK-OFF", "sector_z": 0, "oi_aligned": False})
    eq(s, 0, "score przycięty do 0")
    eq(comp["data_penalty"], -12, "3 braki -> -12")


@t
def test_penalty_skip_sources_feed_outage():
    """Zrodlo brakujace w >=50% przebiegu = awaria feedu -> pomijane w karze."""
    cands = []
    for i in range(10):
        miss = ["funding"] if i < 6 else []
        if i < 4:
            miss.append("levels")
        cands.append({"tf": "1h", "missing": miss})
    skip, cov = TC.penalty_skip_sources(cands)
    eq(skip, {"funding"}, "funding 6/10 = 60% -> pominiety; levels 4/10 = 40% -> karany")
    eq(cov["funding"], (6, 10, 0.6), "pokrycie funding")
    eq(cov["levels"], (4, 10, 0.4), "pokrycie levels")
    # STALE nie licza sie do pokrycia (nie sa punktowani)
    stale = [{"tf": "1h", "stale": True, "missing": ["funding"]}] * 5 + \
            [{"tf": "1d", "missing": ["funding"]}]
    skip2, cov2 = TC.penalty_skip_sources(stale)
    eq(cov2["funding"][1], 1, "mianownik = tylko kandydaci nie-STALE")
    eq(skip2, {"funding"}, "1/1 = 100% -> pominiety")


@t
def test_data_penalty_run_ctx_skip():
    """run_ctx.penalty_skip wylacza kare za zrodlo objete awaria feedu."""
    ctx = {"regime": "RISK-ON", "sector_z": 0, "oi_aligned": False}
    c = {"plan_score": 100, "side": "LONG", "tf": "1d",
         "missing": ["funding", "oi_delta_24h"]}
    bez, comp_bez = TC.score_from_sources(c, ctx)
    eq(comp_bez["data_penalty"], -8, "bez run_ctx: oba braki karane")
    z, comp_z = TC.score_from_sources(c, ctx, run_ctx={"penalty_skip": {"funding"}})
    eq(comp_z["data_penalty"], -4, "funding pominiety (awaria feedu) -> tylko -4")
    eq(z - bez, 4, "pominiecie feedu podnosi score o 4")


@t
def test_score_from_sources_low():
    s, comp = TC.score_from_sources(
        {"plan_score": 0, "side": "LONG", "tf": "1d", "missing": []},
        {"regime": "RISK-OFF", "sector_z": 0, "oi_aligned": False})
    assert s < 40, "score %r >= 40" % s
    eq(comp["regime_fit"], 0, "RISK-OFF -> kierunek SHORT")
    eq(comp["flow"], 0, "z=0")
    eq(comp["positioning"], 0, "OI niealigned")


@t
def test_score_from_sources_stale():
    s, comp = TC.score_from_sources(
        {"plan_score": 100, "side": "LONG", "tf": "1d", "stale": True},
        {"regime": "RISK-ON", "sector_z": 2.0, "oi_aligned": True})
    eq(comp["freshness"], 0, "zrodlo nieaktualne -> 0 pkt")


@t
def test_score_from_sources_partial_stale():
    """Czesciowo stare zrodlo: freshness proporcjonalne do udzialu swiezego."""
    s, comp = TC.score_from_sources(
        {"plan_score": 50, "side": "LONG", "tf": "1d", "stale": False,
         "stale_sources": ["bollinger_confirm"]},
        {"regime": "RISK-ON", "sector_z": 1.0, "oi_aligned": True,
         "fresh_sources": ["ichimoku_rsi"]})
    eq(comp["freshness"], 5, "1 swieze + 1 stare -> 10 * 1/2 = 5")
    assert comp["freshness"] > 0, "nie jest w pelni stary"


# --------------------------------------------------------------- adaptory v2
@t
def test_bb_max_stale_bars_from_engine():
    """Tolerancja BB czytana z konfiguracji silnika (parzystosc z produkcja)."""
    bars = TI.bb_max_stale_bars()
    assert isinstance(bars, int) and bars >= 1, "max_stale_bars=%r" % bars


@t
def test_lilben_setups_only_armed_and_alive():
    """Setupy lilben: tylko ARMED i niewygasle (armed_expiry_ms w przyszlosci)."""
    rows = TI.read_lilben_setups()
    assert isinstance(rows, list), "lista"
    now_ms = int(time.time() * 1000)
    for r in rows:
        eq(r.get("action"), "ARMED", "tylko ARMED")
        exp = r.get("armed_expiry_ms")
        assert exp is None or exp > now_ms, "setup wygasly: %r" % r.get("token")


@t
def test_lilben_positions_only_open():
    """Plan lilben: tylko stage=3 (czeka na trigger); reszta to nie kandydat."""
    rows = TI.read_lilben_positions()
    for r in rows:
        eq(r.get("stage"), TI.LILBEN_PLAN_STAGE_OPEN, "plan nieczekajacy to nie kandydat")


@t
def test_lilben_plan_geometry_contract():
    """Plan Lil Bena -> context.plan z kompletnym kontraktem dla observations."""
    rows = TI.read_lilben_positions()
    assert rows, "brak planow Lil Bena w bazie (silnik LB_MODE=plans?)"
    g = TI.lilben_plan_geometry(rows[0])
    for k in ("entry", "entry_trigger", "sl", "tp1", "tp2", "rr", "state",
              "variant", "plan_ts", "tf", "distal", "proximal"):
        assert k in g, "brak klucza %r w geometrii planu" % k
    eq(g["state"], "WAIT", "plan czeka na trigger")
    eq(g["engine"], "forward_lilben", "silnik zrodla")
    eq(g["distal"], g["entry_trigger"], "distal = poziom aktywacji")
    eq(g["proximal"], g["entry"], "proximal = limit wejscia")
    assert g["plan_expires_ts"] and g["plan_expires_ts"] > g["plan_ts"], \
        "plan_expires_ts po plan_ts (ms)"


@t
def test_candidates_stale_only_if_all_sources_stale():
    """Kandydat STALE tylko gdy WSZYSTKIE zrodla sa nieaktualne."""
    cands, stats = TI.build_candidates()
    assert len(cands) >= 100, "kandydaci=%d (za malo)" % len(cands)
    for c in cands:
        fresh = c["context"].get("fresh_sources") or []
        stale = c["context"].get("stale_sources") or []
        if c.get("stale"):
            assert fresh == [], "STALE a ma swieze zrodla: %r" % c
            assert stale, "STALE bez zrodel"
        else:
            assert fresh, "kandydat nie-STALE bez swiezego zrodla: %r" % c


@t
def test_candidates_cover_all_sources():
    """Kandydaci pochodza ze zrodel: plan (ichi-rsi + lilben) oraz bb."""
    cands, stats = TI.build_candidates()
    kinds = set()
    engines = set()
    for c in cands:
        for k in (c["kind"] or "").split("+"):
            kinds.add(k)
        for e in (c["engine"] or "").split(","):
            engines.add(e)
    for k in ("plan", "bb"):
        assert k in kinds, "brak zrodla %r w %r" % (k, sorted(kinds))
    # Lil Ben: kandydaci z planow maja engine='forward_lilben' i kind='plan'
    lb = [c for c in cands if "forward_lilben" in (c["engine"] or "")]
    assert lb, "brak kandydatow z forward_lilben (tabela plans pusta?)"
    assert all("plan" in (c["kind"] or "") for c in lb), "lilben bez kind='plan'"
    geoms = [c for c in lb if (c["context"].get("plan") or {}).get("entry")]
    assert geoms, "kandydaci lilben bez geometrii planu (context.plan.entry)"


# --------------------------------------------------------------------- tiery
@t
def test_assign_tiers_percentile_band():
    """Pasek percentyli: n=10 -> T2 band = max(1, round(0.2)) = 1, T1 band = 1."""
    cands = [{"score_q": 70 - i, "stale": False} for i in range(10)]
    TC.assign_tiers(cands)
    n2 = sum(1 for c in cands if c["tier"] == "T2")
    n1 = sum(1 for c in cands if c["tier"] == "T1")
    eq(n2, 1, "T2 = max(1, round(10*0.02)) = 1")
    eq(n1, 1, "T1 = max(1, round(10*0.10)) = 1")
    eq(cands[0]["tier"], "T2", "najlepszy = T2")


@t
def test_assign_tiers_band_never_empty():
    """Próg percentyla NIGDY nie pusty (max(1, round(n*pct)))."""
    for n in (1, 10, 49, 50, 400):
        cands = [{"score_q": 70, "stale": False} for _ in range(n)]
        TC.assign_tiers(cands)
        n2 = sum(1 for c in cands if c["tier"] == "T2")
        assert n2 >= 1, "T2 puste przy n=%d" % n
        n1 = sum(1 for c in cands if c["tier"] == "T1")
        if n >= 2:
            assert n1 >= 1, "T1 puste przy n=%d" % n


@t
def test_assign_tiers_score_gate():
    """Progi score: T2 >= 45, T1 >= 40 (kandydat z bandu T2 bez 45 pkt -> nie T2)."""
    cands = [{"score_q": 44, "stale": False} for _ in range(10)]
    TC.assign_tiers(cands)
    eq(sum(1 for c in cands if c["tier"] == "T2"), 0, "44 pkt nie przechodzi progu T2=45")
    assert sum(1 for c in cands if c["tier"] == "T1") >= 1, "T1 puste"
    cands = [{"score_q": 45, "stale": False} for _ in range(10)]
    TC.assign_tiers(cands)
    eq(sum(1 for c in cands if c["tier"] == "T2"), 1, "45 pkt = T2")


@t
def test_assign_tiers_stale():
    cands = [{"score_q": None, "stale": True} for i in range(3)]
    TC.assign_tiers(cands)
    for c in cands:
        eq(c["tier"], "STALE", "zrodlo nieaktualne -> STALE, score None")


@t
def test_assign_tiers_big():
    cands = [{"score_q": (i * 7) % 81, "stale": False} for i in range(400)]
    TC.assign_tiers(cands)
    n2 = sum(1 for c in cands if c["tier"] == "T2")
    n1 = sum(1 for c in cands if c["tier"] == "T1")
    assert n2 <= max(1, round(400 * 0.02)) + 1, "T2 za duze: %d" % n2
    assert n1 <= max(1, round(400 * 0.10)) + 2, "T1 za duze: %d" % n1


# ------------------------------------------------- geometria planu (t_9ca05076)
def _plan_row(**kw):
    """Wiersz `plan_log` (ichimoku_rsi) — tylko pola uzywane przez geometrie."""
    r = {
        "run_id": 29, "ts": 1796029800, "token": "USELESS", "tf": "1h",
        "price": 0.0772, "trigger_up": 0.0725, "trigger_dn": 0.0660,
        "invalidation_up": 0.0660, "invalidation_dn": 0.0790,
        "entry_v1_up": 0.0725, "entry_v2_up": 0.0725,
        "entry_v1_dn": 0.0660, "entry_v2_dn": 0.0725,
        "tp1_up": 0.0744, "tp2_up": 0.0750,
        "tp1_dn": 0.0627, "tp2_dn": 0.0610,
        "rr_up": 0.30, "rr_dn": 1.51,
        "rr_v1_up": 0.30, "rr_v2_up": 0.30,
        "rr_v1_dn": 0.25, "rr_v2_dn": 1.51,
        "plan_up_state": "WAIT", "plan_dn_state": "WAIT",
        "plan_v1_up_state": "NO_PLAN", "plan_v2_up_state": "WAIT",
        "plan_v1_dn_state": "NO_PLAN", "plan_v2_dn_state": "WAIT",
        "plan_score": 18.23,
    }
    r.update(kw)
    return r


@t
def test_plan_geometry_wariant_v2():
    """Karta t_9ca05076 §A: wybieramy wariant z `plan_v*_state='WAIT'` (V2)."""
    import triage_ingest as TI
    g = TI.plan_geometry(_plan_row(), "SHORT")
    eq(g["variant"], "v2", "wariant SHORT")
    close(g["entry"], 0.0725, msg="entry = poziom V2 (tenkan)")
    close(g["entry_trigger"], 0.0660, msg="entry_trigger = trigger V1")
    close(g["sl"], 0.0790, msg="SL strukturalny SHORT")
    close(g["tp1"], 0.0627, msg="tp1 strony SHORT")
    eq(g["state"], "WAIT", "stan strony planu")
    eq(g["plan_run_id"], 29, "run_id planu")
    # okno zycia planu: plan_ts (ms) + 40 barow TF 1h
    eq(g["plan_ts"], 1796029800 * 1000, "plan_ts w ms (konwencja ctx)")
    eq(g["plan_expires_ts"], (1796029800 + 40 * 3600) * 1000,
       "plan_expires_ts")


@t
def test_plan_geometry_strona_i_typowanie():
    """Strona kandydata = strona planu (LONG -> *_up), przy remisie wyzej rr."""
    import triage_ingest as TI
    # oba warianty WAIT dla LONG: remis rozstrzyga wyzsze rr_v1
    row = _plan_row(plan_v1_up_state="WAIT", rr_v1_up=2.4,
                    rr_v2_up=1.7, entry_v1_up=0.0700, trigger_up=0.0710)
    g = TI.plan_geometry(row, "LONG")
    eq(g["variant"], "v1", "przy remisie wyzej rr_v1")
    close(g["entry"], 0.0700, msg="entry = poziom wybranego wariantu V1")
    close(g["entry_trigger"], 0.0710, msg="trigger aktywacji")
    close(g["sl"], 0.0660, msg="SL strony LONG")
    close(g["tp1"], 0.0744, msg="tp1 strony LONG")
    # brak zaakceptowanego wariantu -> zachowujemy geometrie strony, variant None
    row2 = _plan_row(plan_v2_up_state="NO_PLAN", plan_v1_up_state="NO_PLAN")
    g2 = TI.plan_geometry(row2, "LONG")
    eq(g2["variant"], None, "brak wariantu = None")


@t
def test_plan_geometry_has_geometry():
    """Paper wymaga kompletu entry/SL/TP1 — inaczej 'brak planu'."""
    import triage_ingest as TI
    eq(TI.has_geometry(TI.plan_geometry(_plan_row(), "SHORT")), True)
    eq(TI.has_geometry({}), False, "pusty plan")
    row = _plan_row(tp1_dn=None, tp2_dn=None)
    eq(TI.has_geometry(TI.plan_geometry(row, "SHORT")), False, "brak TP")


@t
def test_rsi_state_wszystkie_tokeny():
    """Karta t_07ec446e: RSI liczy WYLACZNIE silnik ichi-rsi, dla WSZYSTKICH.

    Regresja, ktora to lapie: silnik publikowal `rsi_val` tylko w `signals`
    (3/179 tokenow), wiec triage oznaczal `missing: rsi_1d` przy 434/440
    kandydatach. Teraz `rsi_state` ma wiersz na (token, TF).
    """
    st = TI.read_ichimoku_rsi_state()
    assert st, "rsi_state puste — silnik nie publikuje RSI (regresja t_07ec446e)"
    r1d = {tok for (tok, tf), v in st.items()
           if tf == "1d" and v.get("rsi_val") is not None}
    assert len(r1d) >= 100, "RSI(1d) tylko dla %d tokenow (oczekiwane setki)" % len(r1d)
    for (tok, tf), v in st.items():
        if v.get("rsi_val") is None:
            continue
        assert 0.0 <= v["rsi_val"] <= 100.0, "RSI poza 0-100: %s/%s %r" % (
            tok, tf, v["rsi_val"])
    # fallback: bez rsi_state mapa z `signals` jest czesciowa, ale nie wywala sie
    assert isinstance(TI.read_ichimoku_rsi_1d(), dict), "rsi_1d nie jest dict"


def main():
    ok = fail = 0
    for fn in TESTS:
        try:
            fn()
            ok += 1
            print("PASS  %s" % fn.__name__)
        except AssertionError as e:
            fail += 1
            print("FAIL  %s — %s" % (fn.__name__, e))
        except Exception as e:
            fail += 1
            print("ERROR %s — %r" % (fn.__name__, e))
    print("\n%d/%d PASS" % (ok, ok + fail))
    return 0 if fail == 0 else 1


if __name__ == "__main__":
    sys.exit(main())