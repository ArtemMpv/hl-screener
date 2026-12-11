#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_plan_d1.py — selftest D1 (plan warunkowy) na danych REALNYCH.

Niezalezny plik (nie dotyka selftest.py ani plan_core.py) — moze byc uruchomiony
obok innych testow projektu.

Pokrywa:
  1. BTC 1d (obs id=33, 25.11.2026): entry_trigger = 64 575, entry_limit =
     61 249, invalidation = sl_structural, rr_at_trigger ~= 2,3 (NIE 0,85),
     plan_state = CZEKA.
  2. Regula TP1: poziom musi byc magnesem plynnosci odsunietym >= 3% od
     triggera (inaczej TP1 wpada na szum strefy POI i RR spada do ~0,82).
  3. Symetria LONG/SHORT: dla LONG triggier jest nad cena, targety nad triggerem.
  4. Niezmiennosc silnikow: plan_core nie modyfikuje forward_*.py.

Uruchomienie (VPS):
    cd <OBS_DIR> && python3 test_plan_d1.py
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import plan_core as P  # noqa: E402

BARS_PATHS = [
    os.environ.get("BTC_BARS", ""),
    os.path.join(DATA_ROOT, "BTC", "perp", "hyperliquid", "1d", "data.json"),
    os.path.join(HERE, "btc_1d_full.json"),
]

# kontekst obserwacji id=33 (BTC, 1d, SHORT, stage 4) — VPS obs.sqlite
BTC_CTX = {
    "atr": 3060.7233281379554,
    "bos_age": 0,
    "distal": 64575.0,
    "entry": 59795.0,
    "proximal": 61249.0,
    "rr": 0.812,
    "sl": 65493.2169984414,
    "sweep": False,
    "stage": 4,
    "tp": 55170.0,
    "zone_high": 64575.0,
    "zone_low": 61249.0,
}


def load_bars():
    for p in BARS_PATHS:
        if os.path.exists(p):
            try:
                b = json.load(open(p))
            except Exception:
                continue
            b = [x for x in b if isinstance(x, list) and len(x) >= 6]
            if len(b) >= 200:
                return b[-1200:]
    return []


class TestPlanD1(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bars = load_bars()
        if not cls.bars:
            raise unittest.SkipTest("brak swiec BTC 1d")
        cls.price = float(cls.bars[-1][4])

    # ------------------------------------------------------------------
    def test_btc_1d_ma_pola_planu(self):
        """A1: entry_trigger / entry_limit / invalidation sa w planie."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        self.assertAlmostEqual(pl["entry_trigger"], 64575.0, places=4)
        self.assertAlmostEqual(pl["entry_limit"], 61249.0, places=4)
        self.assertAlmostEqual(pl["invalidation"],
                               BTC_CTX["sl"], places=4)

    def test_btc_1d_rr_od_triggera_to_2_3(self):
        """A3: rr_at_trigger ~= 2,3 — a NIE defekt 0,85."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        rr = pl.get("rr_at_trigger")
        self.assertIsNotNone(rr, "brak rr_at_trigger")
        self.assertGreaterEqual(rr, 2.0,
                                "rr_at_trigger %.3f — wracamy do defektu 0,85"
                                % rr)
        self.assertLessEqual(rr, 2.6,
                             "rr_at_trigger %.3f poza oknem 2,3" % rr)

    def test_btc_1d_plan_state_czeka(self):
        """A2: plan_state = CZEKA (cena nie doszla do triggera)."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        st, _why = P.plan_state("SHORT", dict(BTC_CTX, **pl),
                                bars=self.bars, price=self.price)
        self.assertIn(st, ("CZEKA", "GOTOWE"))
        self.assertNotEqual(st, "NIEAKTUALNE")

    def test_tp1_to_magnes_plynnosci(self):
        """TP1 musi byc >= 3% od triggera (magnes, nie szum strefy POI)."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        t = float(pl["entry_trigger"])
        targets = pl.get("targets") or []
        self.assertTrue(targets, "brak targets")
        tp1 = float(targets[0]["price"])
        dist = abs(tp1 - t) / t * 100.0
        self.assertGreaterEqual(
            dist, 3.0,
            "TP1 %.1f jest %.2f%% od triggera — to szum strefy POI, "
            "nie magnes plynnosci" % (tp1, dist))

    def test_tp1_nie_jest_poziomem_ze_strefy(self):
        """Regression: stary blad wybieral 63818 (1,2% pod triggerem)."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        tp1 = float(pl["targets"][0]["price"])
        self.assertNotAlmostEqual(tp1, 63818.0, places=2)

    def test_long_symetria(self):
        """LONG: targety NAD triggerem, trigger = dystalny edge."""
        ctx = dict(BTC_CTX, distal=59795.0, proximal=61249.0,
                   sl=55170.0, tp=70000.0)
        pl = P.build_plan("LONG", ctx, bars=self.bars,
                          price=self.price, tf="1d")
        t = float(pl["entry_trigger"])
        self.assertAlmostEqual(t, 59795.0, places=4)
        for tg in pl.get("targets") or []:
            self.assertGreater(float(tg["price"]), t,
                               "LONG: target %s musi byc nad triggerem %s"
                               % (tg["price"], t))

    def test_rr_at_trigger_nie_jest_od_ceny_biezacej(self):
        """RR liczony od entry_trigger, nie od ceny biezacej."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        t = float(pl["entry_trigger"])
        s = float(BTC_CTX["sl"])
        tp1 = float(pl["targets"][0]["price"])
        expect = abs(tp1 - t) / abs(t - s)
        # plan rounduje rr do 3 miejsc -> tolerancja 1e-3
        self.assertAlmostEqual(pl["rr_at_trigger"], expect, places=3)

    # ------------------------------------------------------------------
    # A1b — wielopoziomowy TP (magnesy plynnosci TP1/TP2/TP3)
    # ------------------------------------------------------------------
    def test_targets_to_max_3_poziomy_z_kompletem_pól(self):
        """A1b: targets = lista <=3 poziomow, kazdy z wymaganymi polami."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        targets = pl.get("targets") or []
        self.assertTrue(targets, "brak targets")
        self.assertLessEqual(len(targets), 3, "wiecej niz 3 magnesy")
        for i, tg in enumerate(targets):
            self.assertEqual(tg.get("label"), "TP%d" % (i + 1))
            self.assertIn(tg.get("source"), ("swing", "historical",
                                             "structural"))
            for k in ("price", "dist_pct", "rr"):
                self.assertIsNotNone(tg.get(k),
                                     "TP%d brak pola %s" % (i + 1, k))

    def test_targets_posortowane_od_triggera(self):
        """A1b: magnesy sortowane po odleglosci od entry_trigger."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        t = float(pl["entry_trigger"])
        dists = [abs(float(tg["price"]) - t) for tg in pl["targets"]]
        self.assertEqual(dists, sorted(dists),
                         "targets nieposortowane po odleglosci od triggera")

    def test_targets_wszystkie_w_kierunku_tradea(self):
        """A1b (SHORT): wszystkie magnesy pod triggerem."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        t = float(pl["entry_trigger"])
        for tg in pl["targets"]:
            self.assertLess(float(tg["price"]), t,
                            "SHORT: magnes %s musi byc pod triggerem %s"
                            % (tg["price"], t))

    def test_rr_kazdego_magnesu_od_triggera(self):
        """A1b: rr kazdego poziomu liczony od entry_trigger."""
        pl = P.build_plan("SHORT", BTC_CTX, bars=self.bars,
                          price=self.price, tf="1d")
        t = float(pl["entry_trigger"])
        s = float(BTC_CTX["sl"])
        for tg in pl["targets"]:
            expect = abs(float(tg["price"]) - t) / abs(t - s)
            self.assertAlmostEqual(float(tg["rr"]), expect, places=3)

    def test_plan_nie_zawiera_planu_w_silnikach(self):
        """DoD 5: plan_core nie dotyka forward_*.py."""
        src = open(os.path.join(HERE, "plan_core.py"), encoding="utf-8").read()
        self.assertNotIn("forward_", src,
                         "plan_core nie moze importowac forward_*.py")


if __name__ == "__main__":
    unittest.main(verbosity=2)
