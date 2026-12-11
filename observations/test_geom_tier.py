#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_geom_tier.py — karta t_75f566f6: degradacja geometrii przezywa
nadpisowanie `tier` przez `ingest()`.

Scenariusz z DoD: RR_tp1 < 1.0 -> tier T0 + "slaba geometria"; trigger po
zlej stronie rynku -> tier T0 + "zla strona triggera". W obu przypadkach
wiersz zostaje w bazie (setup NIE jest odrzucany), ale nie jest alertem.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import geometry_sanity as GS  # noqa: E402


class TestGeomTier(unittest.TestCase):
    def test_slaba_geometria_nadpisuje_tier_z_kandydata(self):
        out = {"tier": "T2", "entry": 1.0, "sl": 0.9, "tp1": 0.95, "atr": 0.2}
        GS.apply_to_observation_context(out, {"tf": "1h", "direction": "LONG"})
        self.assertTrue(out.get("geom_weak"), "RR 0.5 < 1.0 -> slaba geometria")
        # ingest() nadpisuje tier z kandydata
        out["tier"] = "T2"
        GS.enforce_geom_tier(out)
        self.assertEqual(out["tier"], "T0")
        self.assertEqual(out["geom_label"], "slaba geometria")

    def test_zla_strona_triggera_nadpisuje_tier_z_kandydata(self):
        out = {"tier": "T2", "direction": "SHORT", "entry": 10.0, "sl": 11.0,
               "tp1": 8.0, "atr": 0.5, "price": 10.5, "entry_trigger": 9.0}
        GS.apply_to_observation_context(out, {"tf": "1d", "direction": "SHORT"})
        self.assertTrue(out.get("geom_trigger_side_invalid"))
        out["tier"] = "T2"
        GS.enforce_geom_tier(out)
        self.assertEqual(out["tier"], "T0")
        self.assertEqual(out["geom_label"], "zla strona triggera")

    def test_plan_nie_jest_degradowany(self):
        out = {"tier": "PLAN", "entry": 1.0, "sl": 0.9, "tp1": 0.95, "atr": 0.2}
        GS.apply_to_observation_context(out, {"tf": "1h", "direction": "LONG"})
        out["tier"] = "PLAN"
        GS.enforce_geom_tier(out)
        self.assertEqual(out["tier"], "PLAN")

    def test_poprawna_geometria_nie_jest_degradowana(self):
        out = {"tier": "T2", "entry": 1.0, "sl": 0.9, "tp1": 1.3, "atr": 0.2}
        GS.apply_to_observation_context(out, {"tf": "1h", "direction": "LONG"})
        out["tier"] = "T2"
        GS.enforce_geom_tier(out)
        self.assertEqual(out["tier"], "T2")


if __name__ == "__main__":
    unittest.main(verbosity=2)
