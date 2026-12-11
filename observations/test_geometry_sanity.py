#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_geometry_sanity.py — fixture karty t_75f566f6 (RR 70-100 = blad geometrii).

Fixture z zgloszenia Billa (02.12):
  KAITO 1w LONG: entry 0,1475, SL 0,1380, TP1 1,0460 -> RR_tp1 101,4
  SAGA  1w LONG: entry 0,0189, SL 0,0122, TP1 0,06498 -> RR_tp1 70,0
  XLM   1w SHORT: entry 0,1196, SL 0,2271, TP1 0,0880 -> RR_tp1 0,29 (SL 90 %)

Po sanity: KAITO/SAGA RR 1,5-4,0, zero RR > 20; XLM -> slaba geometria
(RR < 1,0) -> tier T0 + etykieta, NIE alert.
"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import geometry_sanity as GS   # noqa: E402


class TestGeometrySanity(unittest.TestCase):

    def test_cfg_z_pliku_ma_progi(self):
        cfg = GS.load_config()
        self.assertEqual(cfg["max_tp_mult"]["1w"], 3.0)
        self.assertEqual(cfg["max_tp_mult"]["1d"], 3.0)
        self.assertEqual(cfg["max_tp_mult"]["default"], 4.0)
        self.assertEqual(cfg["max_sl_pct"]["1w"], 0.25)
        self.assertEqual(cfg["max_sl_pct"]["default"], 0.10)
        self.assertEqual(cfg["min_rr"], 1.0)

    def test_kaito_tp_przyciete_do_atr(self):
        # ATR 1w = 0,008 -> limit TP = 3 * 0,008 = 0,024
        r = GS.sanitize_geometry("1w", "LONG", 0.1475, 0.1380, 1.0460,
                                 atr=0.008)
        self.assertIn(GS.WARN_TP_CLIPPED, r["warnings"])
        self.assertAlmostEqual(r["tp1"], 0.1475 + 0.024, places=6)
        self.assertLessEqual(r["rr_tp1"], 20.0 + 1e-6,
                             "RR po sanity = %s" % r["rr_tp1"])
        self.assertTrue(1.5 <= r["rr_tp1"] <= 4.0,
                        "RR po sanity = %s" % r["rr_tp1"])

    def test_saga_tp_przyciete_do_atr(self):
        # ATR 1w = 0,005 -> limit TP = 0,015 ; risk = 0,0067
        r = GS.sanitize_geometry("1w", "LONG", 0.0189, 0.0122, 0.06498,
                                 atr=0.005)
        self.assertIn(GS.WARN_TP_CLIPPED, r["warnings"])
        self.assertAlmostEqual(r["tp1"], 0.0189 + 0.015, places=6)
        self.assertTrue(1.5 <= r["rr_tp1"] <= 4.0,
                        "RR po sanity = %s" % r["rr_tp1"])

    def test_xlm_sl_za_szeroki_slaba_geometria(self):
        r = GS.sanitize_geometry("1w", "SHORT", 0.1196, 0.2271, 0.0880,
                                 atr=0.010)
        self.assertIn(GS.WARN_SL_WIDE, r["warnings"])
        self.assertTrue(r["weak"], "RR_tp1=%s musi byc < 1,0" % r["rr_tp1"])
        self.assertLess(r["rr_tp1"], 1.0)

    def test_xlm_z_poprawnym_sl_daje_rr_1_5_4_0(self):
        # ten sam setup, ale SL w normalnej odleglosci (12 % od entry)
        r = GS.sanitize_geometry("1w", "SHORT", 0.1196, 0.1052, 0.0880,
                                 atr=0.010)
        self.assertNotIn(GS.WARN_SL_WIDE, r["warnings"])
        self.assertTrue(1.5 <= r["rr_tp1"] <= 4.0,
                        "RR po sanity = %s" % r["rr_tp1"])

    def test_tp_nie_przekracza_limitu_dla_nizszych_tf(self):
        # <=4h: mult 4,0
        r = GS.sanitize_geometry("3h", "LONG", 100.0, 98.0, 130.0, atr=1.0)
        self.assertAlmostEqual(r["tp1"], 104.0, places=6)
        self.assertIn(GS.WARN_TP_CLIPPED, r["warnings"])

    def test_limit_rr_zamyka_rr_20(self):
        # male ryzyko (risk 0,1 %) + ATR bez limitu -> RR>20 musi spasc
        r = GS.sanitize_geometry("3h", "LONG", 100.0, 99.9, 130.0, atr=1.0)
        self.assertLessEqual(r["rr_tp1"], 20.0 + 1e-6,
                             "RR po sanity = %s" % r["rr_tp1"])

    def test_zero_rr_po_sanity_dla_calego_fixture(self):
        rows = [
            ("1w", "LONG", 0.1475, 0.1380, 1.0460, 0.008),
            ("1w", "LONG", 0.0189, 0.0122, 0.06498, 0.005),
            ("1w", "SHORT", 0.1196, 0.2271, 0.0880, 0.010),
            ("1w", "SHORT", 0.1196, 0.1052, 0.0880, 0.010),
            ("3h", "LONG", 100.0, 98.0, 130.0, 1.0),
        ]
        for tf, side, e, s, tp, atr in rows:
            r = GS.sanitize_geometry(tf, side, e, s, tp, atr=atr)
            self.assertLessEqual(r["rr_tp1"], 20.0 + 1e-6,
                                "%s %s RR=%s" % (tf, side, r["rr_tp1"]))

    def test_context_json_dostaje_etykiety(self):
        out = {
            "entry": 0.1475, "sl": 0.1380, "tp1": 1.0460, "tp2": 1.3731,
            "atr": 0.008, "rr": 101.4,
            "plan": {"entry": 0.1475, "sl": 0.1380, "tp1": 1.0460,
                     "tp2": 1.3731, "atr": 0.008},
        }
        r = GS.apply_to_observation_context(out, {"tf": "1w",
                                                  "direction": "LONG"})
        self.assertIn(GS.WARN_TP_CLIPPED, out["geom_warnings"])
        # RR po sanity = 0,024 / 0,0095 = 2,53 -> geometria OK, brak etykiety
        self.assertNotIn("geom_label", out)
        self.assertFalse(out["geom_weak"])
        self.assertLess(out["rr"], 20.0)
        self.assertAlmostEqual(out["plan"]["tp1"], 0.1715, places=6)

    def test_degenerate_sl_przy_entry(self):
        # VPS id=3740: entry == SL (0,000569) -> ryzyko 0, RR niepoliczalne
        r = GS.sanitize_geometry("1w", "LONG", 0.000569, 0.000569,
                                 0.0005775, atr=0.0000047)
        self.assertTrue(r["degenerate"], "degenerate musi byc True")
        self.assertTrue(r["weak"], "degenerate -> slaba geometria")
        self.assertIsNone(r["rr_tp1"], "RR dla degenerate musi byc None")

    def test_degenerate_kasuje_glodowe_rr_w_kontekście(self):
        # stara wartosc RR 7,8e13 nie moze zostac w kontekście
        out = {"entry": 0.000569, "sl": 0.000569, "tp1": 0.0005775,
               "atr": 0.0000047, "rr": 7.8e13}
        GS.apply_to_observation_context(out, {"tf": "1w",
                                              "direction": "LONG"})
        self.assertIsNone(out.get("rr"), "glodowe RR musi zniknac")
        self.assertTrue(out.get("geom_weak"))
        self.assertEqual(out.get("geom_label"), "slaba geometria")
        self.assertEqual(out.get("tier"), "T0")

    def test_mikro_ryzyko_ponizej_progu_to_degenerate(self):
        # SL 0,0001 % od entry -> ryzyko bez sensu, RR bylby astronomiczny.
        # (SL 0,05 % to juz normalny stop — ten przechodzi sanity.)
        r = GS.sanitize_geometry("1w", "LONG", 100.0, 99.9999, 130.0,
                                 atr=1.0)
        self.assertTrue(r["degenerate"], "mikro-ryzyko = degenerate")
        self.assertTrue(r["weak"])

    def test_normalny_stop_nie_jest_degenerate(self):
        # SL 0,1 % od entry to normalny stop, nie "mikro-ryzyko"
        r = GS.sanitize_geometry("1w", "LONG", 100.0, 99.9, 130.0, atr=1.0)
        self.assertFalse(r["degenerate"],
                         "zwykly stop nie moze byc degenerate")
        self.assertLessEqual(r["rr_tp1"], 20.0 + 1e-6,
                             "RR po sanity = %s" % r["rr_tp1"])

    def test_tp_limit_procentowy_z_konfigu(self):
        # 1w: ATR 0,1019 (41 % ceny) — sam limit ATR daje TP 2,2x ceny.
        # Limit % (max_tp_pct) musi dociac TP do 90 % od entry.
        cfg = dict(GS.load_config())
        cfg["max_tp_pct"] = {"1w": 0.9, "1d": 0.9, "default": None}
        r = GS.sanitize_geometry("1w", "LONG", 0.247475, 0.13804,
                                 0.553051, atr=0.1019, cfg=cfg)
        self.assertAlmostEqual(r["tp1"], 0.247475 + 0.9 * 0.247475, places=6)
        self.assertLess(r["tp1"] / 0.247475, 2.0,
                        "TP nie moze byc 2x ceny")


class TestTriggerSide(unittest.TestCase):
    """Dowod #2 (Bill, 02.12): ZEC 1D SHORT — trigger po zlej stronie rynku.

    ZEC 1d SHORT: entry_trigger 663,94, mark 827,12 -> trigger jest poziomem
    WSPARCIA (ponizej ceny), dla shorta odwrocony. Setup nie wychodzi ze
    stanu CZEKA i nie jest promowany do TOP.
    """

    def test_zec_1d_short_trigger_ponizej_ceny_lapany(self):
        r = GS.check_trigger_side("SHORT", 663.94, 827.12, tf="1d")
        self.assertTrue(r["checked"])
        self.assertFalse(r["ok"], "ZEC 1d SHORT musi byc zlapany")
        self.assertIn("odwrocona strona", r["reason"])

    def test_zec_1d_short_w_context_dostaje_flage_i_tier_T0(self):
        out = {
            "entry": 783.635, "sl": 903.33, "tp1": 485.33, "atr": 99.43,
            "price": 827.12, "entry_trigger": 663.94,
            "plan": {"entry": 783.635, "sl": 903.33, "tp1": 485.33,
                     "atr": 99.43, "price": 827.12, "entry_trigger": 663.94},
        }
        GS.apply_to_observation_context(out, {"tf": "1d",
                                              "direction": "SHORT"})
        self.assertTrue(out.get("geom_trigger_side_invalid"))
        self.assertIn(GS.WARN_TRIGGER_SIDE, out.get("geom_warnings", []))
        self.assertEqual(out.get("geom_label"), GS.LABEL_SIDE)
        self.assertEqual(out.get("tier"), "T0")

    def test_poprawna_strona_nie_jest_flagiem(self):
        # LONG: trigger ponizej ceny (czekamy na pullback) — OK
        r = GS.check_trigger_side("LONG", 100.0, 110.0, tf="1h")
        self.assertTrue(r["ok"])
        # SHORT: trigger powyzej ceny (czekamy na rally do oporu) — OK
        r = GS.check_trigger_side("SHORT", 120.0, 110.0, tf="1h")
        self.assertTrue(r["ok"])

    def test_szum_1h_nie_jest_flagiem(self):
        # 1h: trigger 0,3 % ponizej ceny dla SHORT — to szum, nie odwrocenie.
        r = GS.check_trigger_side("SHORT", 109.67, 110.0, tf="1h")
        self.assertTrue(r["ok"], "0,3 % na 1h to szum, nie blad geometrii")

    def test_tolerancja_skalowana_tf(self):
        # 1d ma szersza tolerancje niz 1h (poziomy strukturalne dalej od ceny)
        cfg = GS.load_config()
        self.assertEqual(cfg["trigger_side_tol_pct"]["1h"], 3.0)
        self.assertEqual(cfg["trigger_side_tol_pct"]["1d"], 10.0)
        self.assertEqual(cfg["trigger_side_tol_pct"]["1w"], 15.0)
        # 1h: 5 % ponizej ceny dla SHORT -> blad
        self.assertFalse(GS.check_trigger_side("SHORT", 104.0, 110.0,
                                               tf="1h", cfg=cfg)["ok"])
        # 1d: 5 % ponizej ceny dla SHORT -> jeszcze OK (tolerancja 10 %)
        self.assertTrue(GS.check_trigger_side("SHORT", 104.0, 110.0,
                                              tf="1d", cfg=cfg)["ok"])

    def test_brak_ceny_nie_flaguje(self):
        r = GS.check_trigger_side("SHORT", 663.94, None, tf="1d")
        self.assertFalse(r["checked"])
        self.assertTrue(r["ok"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
