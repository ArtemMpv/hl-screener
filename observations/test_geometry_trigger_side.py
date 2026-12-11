#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_geometry_trigger_side.py — karta t_75f566f6 (dowod ZEC).

Regula: trigger musi lezec po wlasciwej stronie CENY RYNKOWEJ z chwili
emisji (markPx):
  LONG  -> entry_trigger <= cena  (limit kupna ponizej rynku)
  SHORT -> entry_trigger >= cena  (limit sprzedazy powyzej rynku)
Naruszenie = odwrocona strona (ZEC 1d SHORT: trigger 663,94 przy cenie
~799) -> setup NIE jest promowany do TOP (tier T0) + etykieta.
"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import geometry_sanity as GS   # noqa: E402


class TestTriggerSide(unittest.TestCase):
    def test_long_trigger_pod_cena_ok(self):
        r = GS.check_trigger_side("LONG", 90.0, 100.0)
        self.assertTrue(r["checked"])
        self.assertTrue(r["ok"])

    def test_long_trigger_nad_cena_blad(self):
        r = GS.check_trigger_side("LONG", 110.0, 100.0)
        self.assertTrue(r["checked"])
        self.assertFalse(r["ok"])

    def test_short_trigger_nad_cena_ok(self):
        r = GS.check_trigger_side("SHORT", 110.0, 100.0)
        self.assertTrue(r["checked"])
        self.assertTrue(r["ok"])

    def test_short_trigger_pod_cena_blad(self):
        r = GS.check_trigger_side("SHORT", 90.0, 100.0)
        self.assertTrue(r["checked"])
        self.assertFalse(r["ok"])

    def test_fixture_zec_1d_short_odwrocona_strona(self):
        # obs 1000000346: trigger 663,94, cena planu 827,12 (mark ~799)
        r = GS.check_trigger_side("SHORT", 663.94, 827.12)
        self.assertFalse(r["ok"])
        self.assertIn("SHORT", r["reason"])

    def test_fixture_zec_po_korekcie_artyma_ok(self):
        # reczna korekta Artema: entry 820,27 powyzej mark — geometria OK
        r = GS.check_trigger_side("SHORT", 820.27, 799.37)
        self.assertTrue(r["ok"])

    def test_brak_ceny_nie_weryfikuje(self):
        r = GS.check_trigger_side("SHORT", 663.94, None)
        self.assertFalse(r["checked"])
        self.assertTrue(r["ok"])

    def test_kontekst_odwrocona_strona_growa_tier_T0(self):
        out = {
            "tier": "T2", "direction": "SHORT", "tf": "1d",
            "entry": 783.635, "sl": 903.33, "tp1": 485.33, "atr": 99.43,
            "entry_trigger": 663.94,
            "plan": {"entry": 783.635, "sl": 903.33, "tp1": 485.33,
                     "entry_trigger": 663.94, "price": 827.12},
        }
        GS.apply_to_observation_context(out, {"tf": "1d", "direction": "SHORT"})
        self.assertTrue(out.get("geom_trigger_side_invalid"))
        self.assertEqual(out.get("tier"), "T0")
        self.assertEqual(out.get("geom_label"), "zla strona triggera")
        self.assertIn("trigger po zlej stronie rynku", out.get("geom_warnings"))

    def test_kontekst_poprawna_strona_brak_flagi(self):
        out = {
            "tier": "T2", "direction": "LONG", "tf": "1d",
            "entry": 95.0, "sl": 88.0, "tp1": 110.0, "atr": 5.0,
            "entry_trigger": 90.0,
            "plan": {"entry": 95.0, "sl": 88.0, "tp1": 110.0,
                     "entry_trigger": 90.0, "price": 100.0},
        }
        GS.apply_to_observation_context(out, {"tf": "1d", "direction": "LONG"})
        self.assertFalse(out.get("geom_trigger_side_invalid"))
        self.assertNotEqual(out.get("tier"), "T0")

    def test_konta_rownania_poziom_wskaznika_nie_jest_cena(self):
        # trigger z planu, cena z levels (brak plan.price) — walidacja
        # musi uzyc levels.price
        out = {
            "tier": "T2", "direction": "SHORT", "tf": "1d",
            "entry": 783.635, "sl": 903.33, "tp1": 485.33, "atr": 99.43,
            "entry_trigger": 663.94,
            "levels": {"price": 799.37},
        }
        GS.apply_to_observation_context(out, {"tf": "1d", "direction": "SHORT"})
        self.assertTrue(out.get("geom_trigger_side_invalid"))

    def test_parametr_z_konfigu_wylacza_walidacje(self):
        cfg = GS.load_config()
        cfg["trigger_side_check"] = False
        r = GS.check_trigger_side("SHORT", 663.94, 827.12, cfg=cfg)
        self.assertFalse(r["checked"])
        self.assertTrue(r["ok"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
