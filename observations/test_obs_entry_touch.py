"""Karta t_8a76a73a — test dotkniecia wejscia MUSI byc po stronie limitu.

Regresja P0 (raport t_81d41928): `observations_core.resolve_outcome` testowal
dotkniecie wejscia ODWROTNIE:

    touched = (hi >= e) if LONG else (lo <= e)      # ODWROTNIE

Plan stawia `entry` po stronie rynku (SHORT: entry POWYZEJ ceny, LONG: PONIZEJ),
wiec ten warunek byl spelniony na 1. barze po alercie w ~95% przypadkow —
bramka `entry_trigger=True` NIGDY nie blokowala i obserwacja ksiegowala TP
po cenie, ktorej rynek nie odwiedzil (18 z 23 obs=TP).

Poprawny test — ten sam, ktorego uzywa paper (`run_observations._activation_fill`):

    touched = (lo <= e) if LONG else (hi >= e)

Testy sa celowo napisane na gołych listach swiec (bez numpy, bez bazy), wiec
chodza takze na systemowym pythonie:

    cd <OBS_DIR> && <VENV>/bin/python3 test_obs_entry_touch.py -v
"""

import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import observations_core as OC  # noqa: E402

H = 3_600_000
T0 = 1_700_000_000_000


def bar(ts, o, h, l, c, v=1.0):
    return [ts, o, h, l, c, v]


class TestEntryTouchSide(unittest.TestCase):
    """SHORT: entry POWYZEJ rynku (limit sell). LONG: entry PONIZEJ rynku."""

    # ---------------------------------------------------------------- SHORT
    def short_bars_never_reach_entry(self):
        """SHORT entry=100, ale `high` max 99.0 — cena nie doszla do limitu.

        Potem cena spada do TP=96. Stary (odwrocony) test uznawal wejscie na
        1. barze (lo <= 100) i ksiegowal TP z R=2.0. Poprawnie: rynek nie
        odwiedzil 100, wiec NIE MA wejscia i nie ma TP.
        """
        return [
            bar(T0, 98.5, 99.0, 97.5, 98.0),
            bar(T0 + 1 * H, 98.0, 98.6, 96.5, 96.8),
            bar(T0 + 2 * H, 96.8, 97.0, 95.5, 95.8),   # low 95.5 <= TP 96
        ]

    def test_short_entry_nie_dotkniete_nie_ma_tp(self):
        res = OC.resolve_outcome(
            direction="SHORT", entry=100.0, sl=102.0, tp=96.0,
            zone_low=96.0, zone_high=102.0, obs_ts=T0,
            bars=self.short_bars_never_reach_entry(), ttl_bars=40,
            levels_active=True, entry_trigger=True)
        self.assertNotEqual(res["outcome"], "tp",
                            "TP zaliczone bez dojscia ceny do planowego entry "
                            "(odwrocony test dotkniecia: %r)" % (res,))
        self.assertNotEqual(res["outcome"], "sl")
        self.assertIn(res["outcome"], ("nierozstrzygnieta", "invalidacja",
                                       "wygasla_ttl"))

    def test_short_entry_nie_dotkniete_r_nie_jest_2(self):
        res = OC.resolve_outcome(
            direction="SHORT", entry=100.0, sl=102.0, tp=96.0,
            zone_low=96.0, zone_high=102.0, obs_ts=T0,
            bars=self.short_bars_never_reach_entry(), ttl_bars=40,
            levels_active=True, entry_trigger=True)
        self.assertNotEqual(res["r"], 2.0)

    def test_short_entry_dotkniete_then_tp(self):
        """Kontrola dodatnia: cena wchodzi na 100 i dopiero potem spada do 96."""
        bars = [
            bar(T0, 98.5, 99.0, 97.5, 98.0),
            bar(T0 + 1 * H, 98.0, 100.4, 97.8, 100.1),   # high 100.4 >= entry 100
            bar(T0 + 2 * H, 100.1, 100.2, 95.8, 96.0),   # low 95.8 <= TP 96
        ]
        res = OC.resolve_outcome(
            direction="SHORT", entry=100.0, sl=102.0, tp=96.0,
            zone_low=96.0, zone_high=102.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=True)
        self.assertEqual(res["outcome"], "tp")
        self.assertAlmostEqual(res["r"], 2.0, places=3)
        self.assertEqual(res["bar_ts"], T0 + 2 * H)

    def test_short_wejscie_i_sl_w_tym_samym_barze_to_sl(self):
        """Bar, ktory jednoczesnie dotyka limitu i SL — pesymistycznie SL."""
        bars = [
            bar(T0, 98.5, 99.0, 97.5, 98.0),
            bar(T0 + 1 * H, 99.0, 102.6, 98.9, 102.0),   # entry 100 i SL 102
        ]
        res = OC.resolve_outcome(
            direction="SHORT", entry=100.0, sl=102.0, tp=96.0,
            zone_low=96.0, zone_high=102.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=True)
        self.assertEqual(res["outcome"], "sl")

    def test_short_sl_przed_dotknieciem_entry_nie_liczy_sie(self):
        """Cena rosnie do 102.6, ale entry=100 lezy nizej — dotkniete po drodze.

        (Dokumentuje, ze nie da sie 'przeskoczyc' limitu: kazdy ruch przez
        entry oznacza fill, wiec SL w tym samym barze wygrywa.)
        """
        bars = [bar(T0, 103.0, 103.5, 102.4, 103.2)]   # caly bar POWYZEJ entry
        res = OC.resolve_outcome(
            direction="SHORT", entry=100.0, sl=102.0, tp=96.0,
            zone_low=96.0, zone_high=102.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=True)
        self.assertNotEqual(res["outcome"], "tp")

    # ----------------------------------------------------------------- LONG
    def long_bars_never_reach_entry(self):
        """LONG entry=98 (PONIZEJ rynku 100), `low` min 99.0 — limit nietkniety.

        Cena rosnie do TP=103 bez cofniecia do 98. Stary test uznawal wejscie
        (hi >= 98) i ksiegowal TP; poprawnie — nie ma fillu, nie ma TP.
        """
        return [
            bar(T0, 100.5, 101.0, 99.5, 100.8),
            bar(T0 + 1 * H, 100.8, 102.4, 99.9, 102.0),
            bar(T0 + 2 * H, 102.0, 103.6, 101.8, 103.4),   # high 103.6 >= TP 103
        ]

    def test_long_entry_nie_dotkniete_nie_ma_tp(self):
        res = OC.resolve_outcome(
            direction="LONG", entry=98.0, sl=96.0, tp=103.0,
            zone_low=96.0, zone_high=104.0, obs_ts=T0,
            bars=self.long_bars_never_reach_entry(), ttl_bars=40,
            levels_active=True, entry_trigger=True)
        self.assertNotEqual(res["outcome"], "tp",
                            "TP zaliczone bez dojscia ceny do planowego entry "
                            "(odwrocony test dotkniecia: %r)" % (res,))
        self.assertNotEqual(res["outcome"], "sl")
        self.assertIn(res["outcome"], ("nierozstrzygnieta", "invalidacja",
                                       "wygasla_ttl"))

    def test_long_entry_dotkniete_then_tp(self):
        """Kontrola dodatnia: cena cofa sie do 98 i dopiero potem rosnie do TP."""
        bars = [
            bar(T0, 100.5, 101.0, 99.5, 100.8),
            bar(T0 + 1 * H, 100.8, 100.9, 97.6, 98.2),    # low 97.6 <= entry 98
            bar(T0 + 2 * H, 98.2, 103.4, 98.0, 103.2),    # high 103.4 >= TP 103
        ]
        res = OC.resolve_outcome(
            direction="LONG", entry=98.0, sl=96.0, tp=103.0,
            zone_low=96.0, zone_high=104.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=True)
        self.assertEqual(res["outcome"], "tp")
        self.assertEqual(res["bar_ts"], T0 + 2 * H)

    def test_long_sl_przed_dotknieciem_entry_nie_liczy_sie(self):
        """Cena spada do SL 96 — entry 98 lezy po drodze, wiec fill nastepuje
        w tym samym barze i SL sie liczy (bar bez wewnatrzbarowej kolejnosci)."""
        bars = [bar(T0, 100.5, 101.0, 96.0, 96.2)]
        res = OC.resolve_outcome(
            direction="LONG", entry=98.0, sl=96.0, tp=103.0,
            zone_low=96.0, zone_high=104.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=True)
        self.assertEqual(res["outcome"], "sl")

    # --------------------------------------------------- alerty bez bramki
    def test_alert_bez_entry_trigger_nie_zmienia_semantyki(self):
        """`entry_trigger=False` (alerty/struktury) — wejscie liczone od razu."""
        bars = [
            bar(T0, 98.5, 99.0, 97.5, 98.0),
            bar(T0 + 1 * H, 98.0, 98.6, 95.5, 96.0),
        ]
        res = OC.resolve_outcome(
            direction="SHORT", entry=100.0, sl=102.0, tp=96.0,
            zone_low=96.0, zone_high=102.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=False)
        self.assertEqual(res["outcome"], "tp")

    # --------------------------------------- regresja na stalych z produkcji
    def test_fixture_z_raportu_short_r_2_0(self):
        """Dokladny fixture z raportu t_81d41928 (`diag4.py`): SHORT
        entry=100/sl=102/tp=96, high max 99.0 -> outcome NIE MOZE byc `tp`
        (na starym kodzie bylo `tp` z R=2.0)."""
        bars = self.short_bars_never_reach_entry()
        res = OC.resolve_outcome(
            direction="SHORT", entry=100.0, sl=102.0, tp=96.0,
            zone_low=96.0, zone_high=102.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=True)
        self.assertNotEqual((res["outcome"], res["r"]), ("tp", 2.0))

    # ------------------------------------------------- granice i parytet z paper
    def test_granica_short_high_rowny_entry(self):
        """`high == entry` dokladnie -> dotkniete (operator >=)."""
        bars = [bar(T0, 99.0, 100.0, 98.8, 99.5),
                bar(T0 + H, 99.5, 99.6, 95.9, 96.0)]
        res = OC.resolve_outcome(
            direction="SHORT", entry=100.0, sl=102.0, tp=96.0,
            zone_low=96.0, zone_high=102.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=True)
        self.assertEqual(res["outcome"], "tp")

    def test_granica_long_low_rowny_entry(self):
        """`low == entry` dokladnie -> dotkniete (operator <=)."""
        bars = [bar(T0, 101.0, 101.2, 100.0, 100.4),
                bar(T0 + H, 100.4, 104.2, 100.3, 104.0)]
        res = OC.resolve_outcome(
            direction="LONG", entry=100.0, sl=98.0, tp=104.0,
            zone_low=98.0, zone_high=105.0, obs_ts=T0,
            bars=bars, ttl_bars=40, levels_active=True, entry_trigger=True)
        self.assertEqual(res["outcome"], "tp")

    def test_formula_zgodna_z_paper(self):
        """Parytet ze zrodlem: ten sam warunek, co `_activation_fill` w paperze.

        Guard na przyszlosc — jesli ktos znow odwroci test, ten test padnie
        nawet gdyby wszystkie fixture'y zostaly przepisane pod bledna semantyke.
        """
        import inspect
        src = inspect.getsource(OC.resolve_outcome)
        code = "\n".join(line.split("#")[0] for line in src.splitlines())
        self.assertIn("(lo <= e) if lg else (hi >= e)", code,
                      "resolve_outcome nie testuje dotkniecia po stronie limitu "
                      "(LONG: lo <= entry, SHORT: hi >= entry)")


if __name__ == "__main__":
    unittest.main(verbosity=2)
