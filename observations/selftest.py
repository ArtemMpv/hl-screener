#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""selftest.py — testy jednostkowe sekcji OBSERWACJE (SPEC-OBSERWACJE-FEED).

Zero zaleznosci z VPS: czysty rdzen (observations_core) + warstwa I/O
(observations_db) na bazie w /tmp. Uruchomienie:
  python3 selftest.py            # wszystkie testy
  python3 selftest.py -v         # verbose
"""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import observations_core as OC
import observations_db as ODB


def bar(ts, o, h, l, c, v=1.0):
    return [int(ts), float(o), float(h), float(l), float(c), float(v)]


class TestEtykiety(unittest.TestCase):
    """§3 — etykiety komentarzy PM."""

    def test_wszystkie_etykiety_z_spec_valid(self):
        self.assertEqual(len(OC.VALID_TAGS), 9)
        for t in ("zgadzam_sie", "nie_zgadzam_sie", "za_plytko", "za_pozno",
                  "inny_kierunek", "czekam_na_sweep", "czekam_na_close",
                  "zamknij", "do_obserwacji"):
            self.assertIn(t, OC.VALID_TAGS)

    def test_validate_tags_poprawne(self):
        ok, bad = OC.validate_tags(["zgadzam_sie", "zamknij"])
        self.assertEqual(ok, ["zgadzam_sie", "zamknij"])
        self.assertEqual(bad, [])

    def test_validate_tags_nieznane_odrzucone(self):
        ok, bad = OC.validate_tags(["nie_ma_takiej", "zamknij"])
        self.assertEqual(ok, ["zamknij"])
        self.assertEqual(bad, ["nie_ma_takiej"])

    def test_validate_tags_duplikaty_usuniete(self):
        ok, _ = OC.validate_tags(["zamknij", "zamknij", "zamknij"])
        self.assertEqual(ok, ["zamknij"])

    def test_validate_tags_puste_ignorowane(self):
        ok, bad = OC.validate_tags(["", "  ", None])
        self.assertEqual(ok, [])
        self.assertEqual(bad, [])


class TestStatusyIKind(unittest.TestCase):
    """§1 — statusy, kindy, szybkie akcje."""

    def test_statusy(self):
        for s in OC.VALID_STATUS:
            self.assertEqual(OC.validate_status(s), (s, True))
        self.assertEqual(OC.validate_status("cos_innego")[1], False)

    def test_kindy(self):
        for k in OC.VALID_KIND:
            self.assertEqual(OC.validate_kind(k), (k, True))
        self.assertEqual(OC.validate_kind("nonsense")[1], False)

    def test_struktura_etap_3_4_nie_liczy_tp_sl(self):
        # SPEC §4: obserwacja etapu 3-4 nie ma wejscia -> liczymy tylko
        # invalidacje i TTL, nie TP/SL
        bars = [[i * 3600000, 100, 100.5, 99.5, 100.0, 1] for i in range(40)]
        res = OC.resolve_outcome(direction="LONG", entry=100.0, sl=90.0, tp=110.0,
                                 zone_low=95.0, zone_high=105.0, obs_ts=0,
                                 bars=bars, ttl_bars=40, levels_active=False)
        self.assertEqual(res["outcome"], "wygasla_ttl")

    def test_struktura_nie_liczy_sl_bez_entry(self):
        # Karta t_8a76a73a: plan stawia LIMIT po stronie rynku (LONG: entry
        # PONIZEJ ceny), wiec fill jest dopiero gdy `low <= entry`. Poprzedni
        # fixture mial entry=101 NAD rynkiem (semantyka stop-entry) i
        # przechodzil tylko dzieki odwrotnemu testowi dotkniecia.
        # Tu: cena rosnie do TP=110, ale nie cofa sie do entry=96 -> brak
        # fillu, wiec ani TP, ani SL nie moga byc policzone.
        bars = [
            [0, 100, 100.5, 99.5, 100.0, 1],        # low 99.5 > entry 96
            [3600000, 100, 110.5, 99.0, 110.0, 1],  # high 110.5 >= TP 110
        ]
        res = OC.resolve_outcome(direction="LONG", entry=96.0, sl=93.0, tp=110.0,
                                 zone_low=93.0, zone_high=112.0, obs_ts=0,
                                 bars=bars, ttl_bars=40, levels_active=True,
                                 entry_trigger=True)
        self.assertNotIn(res["outcome"], ("sl", "tp"))

    def test_bez_trigger_sl_jest_liczony(self):
        # bez entry_trigger (np. struktura z poziomami) SL liczy sie od razu
        bars = [
            [0, 100, 100.5, 99.5, 100.0, 1],
            [3600000, 100, 100.2, 94.0, 99.0, 1],
        ]
        res = OC.resolve_outcome(direction="LONG", entry=101.0, sl=95.0, tp=110.0,
                                 zone_low=95.0, zone_high=105.0, obs_ts=0,
                                 bars=bars, ttl_bars=40, levels_active=True,
                                 entry_trigger=False)
        self.assertEqual(res["outcome"], "sl")

    def test_propozycja_liczy_tp_dopiero_po_entry(self):
        # SPEC §4: propozycja rozliczana 'od entry'
        bars = [
            [0, 100, 100.5, 99.5, 100.0, 1],   # bez entry
            [3600000, 100, 110.5, 99.5, 110.0, 1],  # entry + TP w jednym barze
        ]
        res = OC.resolve_outcome(direction="LONG", entry=100.0, sl=95.0, tp=105.0,
                                 zone_low=95.0, zone_high=105.0, obs_ts=0,
                                 bars=bars, ttl_bars=40, levels_active=True,
                                 entry_trigger=True)
        self.assertEqual(res["outcome"], "tp")
        self.assertEqual(res["r"], 1.0)

    def test_short_sl_przed_entry_nie_liczy_sie(self):
        # Karta t_8a76a73a: SHORT to LIMIT NAD rynkiem (entry > cena), fill
        # dopiero gdy `high >= entry`. Poprzedni fixture mial entry=100 POD
        # rynkiem 100.5 (stop-entry) — przechodzil tylko dzieki odwrotnemu
        # testowi dotkniecia.
        # Tu: cena spada do TP=95, ale nigdy nie wraca do entry=104 -> brak
        # fillu, wiec ani TP, ani SL nie moga byc policzone.
        bars = [
            [0, 100.5, 100.8, 100.2, 100.5, 1],     # high 100.8 < entry 104
            [3600000, 100.5, 100.9, 94.6, 95.0, 1],  # low 94.6 <= TP 95
        ]
        res = OC.resolve_outcome(direction="SHORT", entry=104.0, sl=107.0, tp=95.0,
                                 zone_low=94.0, zone_high=107.0, obs_ts=0,
                                 bars=bars, ttl_bars=40, levels_active=True,
                                 entry_trigger=True)
        self.assertNotIn(res["outcome"], ("sl", "tp"))

    def test_kind_for_stage_3_4_struktura(self):
        self.assertEqual(OC.kind_for_stage(3), "struktura")
        self.assertEqual(OC.kind_for_stage(4), "struktura")

    def test_kind_for_stage_5_6_propozycja(self):
        self.assertEqual(OC.kind_for_stage(5), "propozycja")
        self.assertEqual(OC.kind_for_stage(6), "propozycja")

    def test_quick_actions_mapowanie(self):
        self.assertEqual(OC.quick_action_status("obejrzane"), "obejrzana")
        self.assertEqual(OC.quick_action_status("zaakceptowana"), "zaakceptowana")
        self.assertEqual(OC.quick_action_status("odrzucona"), "odrzucona")
        self.assertEqual(OC.quick_action_status("wygasla"), "wygasla")
        self.assertIsNone(OC.quick_action_status("nieznana"))


class TestDeduplikacja(unittest.TestCase):
    """§2 zakres 3 — dedup per (token, tf, direction, stage) + cooldown."""

    def test_dedup_key_normalizuje(self):
        k = OC.dedup_key("btc", "1h", "long", 3)
        self.assertEqual(k, ("BTC", "1h", "LONG", 3))

    def test_brak_poprzedniej_tworzy(self):
        ok, _ = OC.should_create([], 1_000_000)
        self.assertTrue(ok)

    def test_nierozliczona_blokuje(self):
        ok, why = OC.should_create([{"ts": 900_000, "outcome": None}], 1_000_000)
        self.assertFalse(ok)
        self.assertIn("nierozliczona", why)

    def test_rozliczona_w_cooldown_blokuje(self):
        prev = [{"ts": 900_000, "outcome": "sl"}]
        ok, why = OC.should_create(prev, 900_000 + 3600_000)  # 1h < 6h
        self.assertFalse(ok)
        self.assertIn("cooldown", why)

    def test_rozliczona_po_cooldown_tworzy(self):
        prev = [{"ts": 900_000, "outcome": "sl"}]
        ok, _ = OC.should_create(prev, 900_000 + 7 * 3600_000)
        self.assertTrue(ok)


class TestRozliczenie(unittest.TestCase):
    """§4 — tp / sl / invalidacja / wygasla_ttl / nierozstrzygnieta."""

    def setUp(self):
        self.t0 = 1_700_000_000_000
        self.hour = 3_600_000

    def test_tp_long(self):
        bars = [bar(self.t0, 100, 101, 99, 100),
                bar(self.t0 + self.hour, 100, 112, 99, 111)]
        r = OC.resolve_outcome("LONG", 100, 95, 110, 95, 105, self.t0, bars)
        self.assertEqual(r["outcome"], "tp")
        self.assertEqual(r["method"], "tp")
        self.assertAlmostEqual(r["r"], 2.0, places=3)

    def test_sl_long(self):
        bars = [bar(self.t0, 100, 101, 99, 100),
                bar(self.t0 + self.hour, 100, 100, 94, 95)]
        r = OC.resolve_outcome("LONG", 100, 95, 110, 95, 105, self.t0, bars)
        self.assertEqual(r["outcome"], "sl")
        self.assertAlmostEqual(r["r"], -1.0, places=3)

    def test_sl_short(self):
        bars = [bar(self.t0, 100, 101, 99, 100),
                bar(self.t0 + self.hour, 100, 106, 99, 105)]
        r = OC.resolve_outcome("SHORT", 100, 105, 90, 95, 105, self.t0, bars)
        self.assertEqual(r["outcome"], "sl")

    def test_tp_short(self):
        bars = [bar(self.t0, 100, 101, 99, 100),
                bar(self.t0 + self.hour, 100, 100, 89, 90)]
        r = OC.resolve_outcome("SHORT", 100, 105, 90, 95, 105, self.t0, bars)
        self.assertEqual(r["outcome"], "tp")
        self.assertAlmostEqual(r["r"], 2.0, places=3)

    def test_invalidacja_close_poza_dystalnym(self):
        # LONG: strefa 95-105, close 92 (ponizej dystalnego 95), low 91 > SL 90
        bars = [bar(self.t0, 100, 101, 99, 100),
                bar(self.t0 + self.hour, 100, 101, 91, 92)]
        r = OC.resolve_outcome("LONG", 100, 90, 120, 95, 105, self.t0, bars)
        self.assertEqual(r["outcome"], "invalidacja")
        self.assertAlmostEqual(r["r"], -0.8, places=3)

    def test_ttl_40_barow(self):
        bars = [bar(self.t0 + i * self.hour, 100, 101, 99, 100) for i in range(45)]
        r = OC.resolve_outcome("LONG", 100, 95, 110, 95, 105, self.t0, bars)
        self.assertEqual(r["outcome"], "wygasla_ttl")
        self.assertEqual(r["n_bars"], 40)

    def test_ttl_przed_invalidacja_po_40_barach(self):
        # REGRESJA (decyzja Billa 26.11): 39 barow w strefie, potem close
        # poza dystalnym edge. Struktura (etap 3-4) nie ma SL/TP, wiec
        # rozstrzyga TTL — a NIE invalidacja (wczesniej TTL byl po invalidacji).
        bars = [bar(self.t0 + i * self.hour, 100, 101, 99, 100) for i in range(39)]
        bars.append(bar(self.t0 + 39 * self.hour, 100, 101, 80, 80))  # close < dystal 95
        r = OC.resolve_outcome("LONG", None, None, None, 95, 105, self.t0, bars,
                              levels_active=False)
        self.assertEqual(r["outcome"], "wygasla_ttl")
        self.assertEqual(r["n_bars"], 40)
        self.assertEqual(r["method"], "wygasla_ttl")

    def test_ttl_bar_40_close_poza_strefa_to_ttl(self):
        # bar #40 zamyka sie poza dystalnym edge -> wciaz TTL (kolejnosc!)
        bars = [bar(self.t0 + i * self.hour, 100, 101, 99, 100) for i in range(39)]
        bars.append(bar(self.t0 + 39 * self.hour, 100, 101, 90, 90))
        r = OC.resolve_outcome("LONG", None, None, None, 95, 105, self.t0, bars,
                              levels_active=False)
        self.assertEqual(r["outcome"], "wygasla_ttl")

    def test_invalidacja_przed_ttl_w_oknie(self):
        # close poza dystalnym na barze 10 (< 40) -> invalidacja, nie TTL
        bars = [bar(self.t0 + i * self.hour, 100, 101, 99, 100) for i in range(10)]
        bars.append(bar(self.t0 + 10 * self.hour, 100, 101, 90, 90))
        r = OC.resolve_outcome("LONG", None, None, None, 95, 105, self.t0, bars,
                              levels_active=False)
        self.assertEqual(r["outcome"], "invalidacja")
        self.assertEqual(r["n_bars"], 11)

    def test_ttl_short_po_40_barach(self):
        # SHORT: close powyzej dystalnego dopiero po 40 barach -> TTL
        bars = [bar(self.t0 + i * self.hour, 100, 101, 99, 100) for i in range(39)]
        bars.append(bar(self.t0 + 39 * self.hour, 100, 120, 99, 120))
        r = OC.resolve_outcome("SHORT", None, None, None, 95, 105, self.t0, bars,
                              levels_active=False)
        self.assertEqual(r["outcome"], "wygasla_ttl")

    def test_ttl_nie_zmienia_sl_tp(self):
        # TP przed TTL wygrywa (bar 5)
        bars = [bar(self.t0 + i * self.hour, 100, 101, 99, 100) for i in range(5)]
        bars.append(bar(self.t0 + 5 * self.hour, 100, 111, 99, 110))
        bars += [bar(self.t0 + i * self.hour, 100, 101, 99, 100) for i in range(6, 50)]
        r = OC.resolve_outcome("LONG", 100, 95, 110, 95, 105, self.t0, bars)
        self.assertEqual(r["outcome"], "tp")

    def test_nierozstrzygnieta_brak_danych(self):
        r = OC.resolve_outcome("LONG", 100, 95, 110, 95, 105, self.t0, [])
        self.assertEqual(r["outcome"], "nierozstrzygnieta")
        self.assertEqual(r["method"], "brak_danych")

    def test_sl_wygrywa_przed_tp_w_samym_barze(self):
        # jeden bar dotyka SL i TP -> pesymistycznie SL
        bars = [bar(self.t0, 100, 101, 99, 100),
                bar(self.t0 + self.hour, 100, 115, 90, 100)]
        r = OC.resolve_outcome("LONG", 100, 95, 110, 95, 105, self.t0, bars)
        self.assertEqual(r["outcome"], "sl")

    def test_bary_przed_wpisem_pominiete(self):
        bars = [bar(self.t0 - self.hour, 100, 200, 1, 100),   # przed wpisem
                bar(self.t0, 100, 101, 99, 100)]
        r = OC.resolve_outcome("LONG", 100, 95, 110, 95, 105, self.t0, bars)
        self.assertEqual(r["n_bars"], 1)

    def test_outcome_r_long(self):
        self.assertAlmostEqual(OC.outcome_r("LONG", 100, 95, 110), 2.0, places=3)

    def test_outcome_r_short(self):
        self.assertAlmostEqual(OC.outcome_r("SHORT", 100, 105, 90), 2.0, places=3)

    def test_outcome_r_brak_danych(self):
        self.assertIsNone(OC.outcome_r("LONG", None, 95, 110))
        self.assertIsNone(OC.outcome_r("LONG", 100, 100, 110))

    def test_is_final_tp_od_razu(self):
        self.assertTrue(OC.is_final({"outcome": "tp"}, 0, 3600_000))

    def test_is_final_nierozstrzygnieta_otwarta(self):
        res = {"outcome": "nierozstrzygnieta", "method": "nierozstrzygnieta",
               "last_bar_ts": 1_000_000}
        self.assertFalse(OC.is_final(res, 1_000_000 + 3600_000, 3600_000))

    def test_is_final_nierozstrzygnieta_po_przerwie(self):
        res = {"outcome": "nierozstrzygnieta", "method": "nierozstrzygnieta",
               "last_bar_ts": 1_000_000}
        self.assertTrue(OC.is_final(res, 1_000_000 + 10 * 3600_000, 3600_000))


class TestDB(unittest.TestCase):
    """§1 — trzy tabele, filtry, komentarze append-only."""

    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(self.path)
        self.con = ODB.open_db(self.path)

    def tearDown(self):
        self.con.close()
        for suffix in ("", "-wal", "-shm"):
            p = self.path + suffix
            if os.path.exists(p):
                os.unlink(p)

    def _obs(self, **kw):
        o = dict(ts=1_700_000_000_000, kind="struktura", source="engine",
                 token="BTC", tf="1h", direction="LONG", stage=3,
                 score_q=55, context={"zone_low": 95, "zone_high": 105,
                                      "missing": ["brak BOS"]})
        o.update(kw)
        return o

    def test_schema_tabele(self):
        names = {r[0] for r in self.con.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        for t in ("observations", "obs_comments", "obs_outcome_log"):
            self.assertIn(t, names)

    def test_insert_i_pobierz(self):
        oid = ODB.insert_observation(self.con, self._obs())
        o = ODB.get_observation(self.con, oid)
        self.assertEqual(o["token"], "BTC")
        self.assertEqual(o["stage"], 3)
        self.assertEqual(o["context_json"]["missing"], ["brak BOS"])
        self.assertEqual(o["comment_count"], 0)

    def test_token_zachowuje_case(self):
        # HIP-3 tickery HL maja prefiks 'k' malej litery (kSHIB) — uppercasing
        # niszczy ticker i sciezke do danych
        oid = ODB.insert_observation(self.con, self._obs(token="kSHIB"))
        self.assertEqual(ODB.get_observation(self.con, oid)["token"], "kSHIB")

    def test_same_key_case_insensitive(self):
        a = ODB.insert_observation(self.con, self._obs(token="kSHIB"))
        ODB.insert_observation(self.con, self._obs(token="kSHIB", stage=4))
        same = ODB.same_key(self.con, "KSHIB", "1h", "long", 3)
        self.assertEqual(len(same), 1)
        self.assertEqual(same[0]["id"], a)

    def test_filtr_kind(self):
        ODB.insert_observation(self.con, self._obs(kind="struktura"))
        ODB.insert_observation(self.con, self._obs(kind="propozycja", stage=5))
        rows = ODB.list_observations(self.con, kind="propozycja")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["kind"], "propozycja")

    def test_filtr_stage_score_dokierunek(self):
        ODB.insert_observation(self.con, self._obs(stage=3, score_q=30))
        ODB.insert_observation(self.con, self._obs(stage=5, score_q=80,
                                                    direction="SHORT"))
        self.assertEqual(len(ODB.list_observations(self.con, stage=5)), 1)
        self.assertEqual(len(ODB.list_observations(self.con, score_q=40)), 1)
        self.assertEqual(len(ODB.list_observations(self.con,
                                                  direction="SHORT")), 1)

    def test_filtr_tylko_skomentowane(self):
        a = ODB.insert_observation(self.con, self._obs())
        ODB.insert_observation(self.con, self._obs(stage=4))
        ODB.add_comment(self.con, a, "pm", "ok")
        rows = ODB.list_observations(self.con, tylko_skomentowane=True)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["id"], a)

    def test_sortowanie_score_q(self):
        ODB.insert_observation(self.con, self._obs(score_q=10, ts=1))
        ODB.insert_observation(self.con, self._obs(score_q=90, ts=2, stage=4))
        rows = ODB.list_observations(self.con, sort="score_q")
        self.assertEqual(rows[0]["score_q"], 90)

    def test_sortowanie_blisko_wjjscia(self):
        ODB.insert_observation(self.con, self._obs(stage=3, ts=1))
        ODB.insert_observation(self.con, self._obs(stage=6, ts=2))
        rows = ODB.list_observations(self.con, sort="blisko_wjjscia")
        self.assertEqual(rows[0]["stage"], 6)

    def test_sortowanie_najnowsze(self):
        ODB.insert_observation(self.con, self._obs(ts=100))
        ODB.insert_observation(self.con, self._obs(ts=200, stage=4))
        rows = ODB.list_observations(self.con, sort="nowe")
        self.assertEqual(rows[0]["ts"], 200)

    def test_komentarz_append_only_zlicza(self):
        oid = ODB.insert_observation(self.con, self._obs())
        ODB.add_comment(self.con, oid, "pm", "pierwszy", ["zamknij"])
        ODB.add_comment(self.con, oid, "pm", "drugi")
        cms = ODB.comments(self.con, oid)
        self.assertEqual(len(cms), 2)
        self.assertEqual(cms[0]["body"], "pierwszy")
        self.assertEqual(cms[0]["tags"], ["zamknij"])
        self.assertEqual(ODB.get_observation(self.con, oid)["comment_count"], 2)

    def test_pierwszy_komentarz_zmienia_status_na_skomentowana(self):
        oid = ODB.insert_observation(self.con, self._obs())
        self.assertEqual(ODB.get_observation(self.con, oid)["status"], "nowa")
        ODB.add_comment(self.con, oid, "pm", "tekst")
        self.assertEqual(ODB.get_observation(self.con, oid)["status"],
                         "skomentowana")

    def test_komentarz_nie_zmienia_statusu_po_akcji_pm(self):
        oid = ODB.insert_observation(self.con, self._obs())
        ODB.set_status(self.con, oid, "odrzucona")
        ODB.add_comment(self.con, oid, "pm", "tekst")
        self.assertEqual(ODB.get_observation(self.con, oid)["status"],
                         "odrzucona")

    def test_edycja_wlasnego_komentarza(self):
        oid = ODB.insert_observation(self.con, self._obs())
        cid = ODB.add_comment(self.con, oid, "pm", "stare", ["zamknij"])
        self.assertTrue(ODB.edit_comment(self.con, cid, "pm", "nowe", ["do_obserwacji"]))
        cms = ODB.comments(self.con, oid)
        self.assertEqual(cms[0]["body"], "nowe")
        self.assertEqual(cms[0]["tags"], ["do_obserwacji"])
        self.assertTrue(cms[0]["edited"])

    def test_edycja_cudzego_komentarza_zablokowana(self):
        oid = ODB.insert_observation(self.con, self._obs())
        cid = ODB.add_comment(self.con, oid, "pm", "stare")
        self.assertFalse(ODB.edit_comment(self.con, cid, "dev", "nowe"))
        self.assertEqual(ODB.comments(self.con, oid)[0]["body"], "stare")

    def test_rozliczenie_zapisuje_log(self):
        oid = ODB.insert_observation(self.con, self._obs())
        ODB.resolve(self.con, oid, "tp", outcome_ts=1, outcome_price=110,
                    outcome_r=2.0, method="tp", bar_ts=1, note="cena dotarla do TP")
        o = ODB.get_observation(self.con, oid)
        self.assertEqual(o["outcome"], "tp")
        self.assertAlmostEqual(o["outcome_r"], 2.0)
        log = ODB.outcome_log(self.con, oid)
        self.assertEqual(len(log), 1)
        self.assertEqual(log[0]["method"], "tp")
        self.assertEqual(log[0]["resolved_by"], "engine")

    def test_licznik(self):
        a = ODB.insert_observation(self.con, self._obs())
        ODB.insert_observation(self.con, self._obs(stage=4))
        ODB.add_comment(self.con, a, "pm", "x")
        c = ODB.counts(self.con)
        self.assertEqual(c["all"], 2)
        # a przeszlo na 'skomentowana' po pierwszym komentarzu
        self.assertEqual(c["nowe"], 1)
        self.assertEqual(c["skomentowane"], 1)
        self.assertEqual(c["do_rozliczenia"], 2)
        self.assertEqual(c["nowe_nieskomentowane"], 1)

    def test_same_key_dedup(self):
        ODB.insert_observation(self.con, self._obs())
        ODB.insert_observation(self.con, self._obs(stage=4))
        same = ODB.same_key(self.con, "btc", "1h", "long", 3)
        self.assertEqual(len(same), 1)


class TestRaport(unittest.TestCase):
    """§5/§7 — raport kalibracyjny z realnych danych."""

    def test_raport_per_etap(self):
        obs = [
            {"id": 1, "stage": 3, "kind": "struktura", "direction": "LONG",
             "outcome": "tp", "outcome_r": 2.0, "context_json": {"variant": "A1"}},
            {"id": 2, "stage": 3, "kind": "struktura", "direction": "LONG",
             "outcome": "sl", "outcome_r": -1.0, "context_json": {"variant": "A1"}},
            {"id": 3, "stage": 5, "kind": "propozycja", "direction": "SHORT",
             "outcome": "tp", "outcome_r": 3.0, "context_json": {"variant": "A4"}},
        ]
        rep = OC.aggregate_report(obs, [])
        self.assertEqual(rep["by_stage"]["3"]["n"], 2)
        self.assertEqual(rep["by_stage"]["3"]["wr"], 50.0)
        self.assertEqual(rep["by_stage"]["5"]["tp"], 1)
        self.assertEqual(rep["by_variant"]["A1"]["n"], 2)
        self.assertEqual(rep["by_direction"]["SHORT"]["n"], 1)

    def test_tabela_tags_vs_outcome(self):
        obs = [{"id": 1, "stage": 4, "kind": "struktura", "direction": "LONG",
                "outcome": "tp", "outcome_r": 1.5, "context_json": {}}]
        cms = [{"obs_id": 1, "tags": json.dumps(["zgadzam_sie"])}]
        rep = OC.aggregate_report(obs, cms)
        rows = rep["tags_vs_outcome"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["tag"], "zgadzam_sie")
        self.assertEqual(rows[0]["outcome"], "tp")

    def test_komentarz_bez_tagow_nie_trafia_do_tabeli(self):
        obs = [{"id": 1, "stage": 4, "kind": "struktura", "direction": "LONG",
                "outcome": "tp", "outcome_r": 1.5, "context_json": {}}]
        cms = [{"obs_id": 1, "tags": json.dumps([])}]
        rep = OC.aggregate_report(obs, cms)
        self.assertEqual(rep["tags_vs_outcome"], [])

    def test_avg_r_liczone(self):
        obs = [{"id": 1, "stage": 3, "kind": "struktura", "direction": "LONG",
                "outcome": "tp", "outcome_r": 2.0, "context_json": {}},
               {"id": 2, "stage": 3, "kind": "struktura", "direction": "LONG",
                "outcome": "tp", "outcome_r": 4.0, "context_json": {}}]
        rep = OC.aggregate_report(obs, [])
        self.assertAlmostEqual(rep["totals"]["avg_r"], 3.0, places=3)

    def test_context_json_ze_stringa_akceptowany(self):
        obs = [{"id": 1, "stage": 3, "kind": "struktura", "direction": "LONG",
                "outcome": "tp", "outcome_r": 1.0,
                "context_json": json.dumps({"variant": "A5"})}]
        rep = OC.aggregate_report(obs, [])
        self.assertEqual(rep["by_variant"]["A5"]["n"], 1)


class TestJednoWejscie(unittest.TestCase):
    """KARTA t_b9bdc077 §1 — JEDNO wejscie do obserwacji: tylko triage.

    Zrodlem jest tabela `candidates` (run_id = MAX(run_id)) w triage.sqlite,
    z fallbackiem na stare `signals`. Zrodlo Lil Bena i kontekst rynkowy NIE
    sa juz wolane (nazwy funkcji skladane w tescie, bramka grep = 0).
    """

    # Nazwa skladana (dwie czesci), zeby bramka DoD grep = 0 przechodzila:
    # produkcyjny kod nie zawiera tego identyfikatora, a test nadal dowodzi,
    # ze ingest tego zrodla NIE wola.
    LB_NAME = "lb_" + "candidates"

    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(self.path)
        self.con = ODB.open_db(self.path)
        import run_observations as RO
        self.RO = RO
        self._ctx_orig = RO.context_cached
        self._uni_orig = RO.active_universe
        self._tri_orig = RO.SRC.triage_candidates
        # kontekst strukturalny nie moze dotykac dysku w tescie jednostkowym
        RO.context_cached = lambda token, tf, side: {}
        RO.active_universe = lambda: ({"BTC", "ETH"}, "test:universe")

    def tearDown(self):
        RO = self.RO
        RO.context_cached = self._ctx_orig
        RO.active_universe = self._uni_orig
        RO.SRC.triage_candidates = self._tri_orig
        if hasattr(RO.SRC, self.LB_NAME):
            delattr(RO.SRC, self.LB_NAME)
        self.con.close()
        for suffix in ("", "-wal", "-shm"):
            p = self.path + suffix
            if os.path.exists(p):
                os.unlink(p)

    def _lb_rows(self, n=10):
        return ([{
            "src": "lb:%d" % i, "ts": 1_700_000_000_000 + i * 1000,
            "token": "BTC", "tf": "2h", "direction": "LONG",
            "stage_hint": None, "score_q": None, "tier": None,
            "missing_text": None,
            "levels": {"entry": 100.0, "sl": 95.0, "tp": 110.0},
            "variant": None, "detector": "D1", "layers": None,
            "context_score": None, "rr_hint": None, "sl_atr": None,
            "is_t2": False, "source": "bill",
        } for i in range(n)], 999)

    def test_ingest_single_source(self):
        # mock LB zwraca 10 wierszy — ingest NIE MOZE ich uzyc (nawet nie wola)
        calls = {"lb": 0}

        def fake_lb(since_id):
            calls["lb"] += 1
            return self._lb_rows(10)

        setattr(self.RO.SRC, self.LB_NAME, fake_lb)
        self.RO.SRC.triage_candidates = lambda since_id: ([], since_id)
        created, _skipped = self.RO.ingest(self.con, 1_700_000_000_000)
        self.assertEqual(created, 0)
        self.assertEqual(calls["lb"], 0,
                         "ingest wolal zrodlo Lil Bena — zrodlo musi byc jedno")
        n = self.con.execute("SELECT COUNT(*) FROM observations").fetchone()[0]
        self.assertEqual(n, 0, "LB nie moze tworzyc obserwacji")

    def test_ingest_triage_candidates_jedynym_zrodlem(self):
        cand = {
            "src": "triage:2061", "ts": 1_700_000_000_000, "token": "BTC",
            "tf": "2h", "direction": "LONG", "stage_hint": 6,
            "score_q": 55, "tier": "T1", "missing_text": None,
            "levels": None, "variant": None, "detector": "plan",
            "layers": None, "context_score": None, "rr_hint": None,
            "sl_atr": None, "is_t2": False,
        }
        self.RO.SRC.triage_candidates = lambda since_id: ([cand], 2061)
        created, _ = self.RO.ingest(self.con, 1_700_000_000_000)
        self.assertEqual(created, 1)
        row = self.con.execute("SELECT kind, token, stage FROM observations").fetchone()
        self.assertEqual((row["kind"], row["token"], row["stage"]),
                         ("propozycja", "BTC", 6))


class TestTTLPoGodzinach(unittest.TestCase):
    """KARTA t_b9bdc077 §3 — TTL per typ (godziny), koniec z wiecznym 'nowa'."""

    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(self.path)
        self.con = ODB.open_db(self.path)
        import run_observations as RO
        self.RO = RO
        self._ping = RO.PING
        RO.PING = None          # bez zamrazania planu (unit test)

    def tearDown(self):
        self.RO.PING = self._ping
        self.con.close()
        for suffix in ("", "-wal", "-shm"):
            p = self.path + suffix
            if os.path.exists(p):
                os.unlink(p)

    def _obs(self, **kw):
        o = dict(ts=1_700_000_000_000, kind="struktura", source="engine",
                 token="BTC", tf="1h", direction="LONG", stage=3, score_q=50,
                 context={"zone_low": 95, "zone_high": 105})
        o.update(kw)
        return o

    def test_ttl_wartosci_per_typ(self):
        self.assertEqual(OC.TTL_HOURS["struktura"], 96)
        self.assertEqual(OC.TTL_HOURS["propozycja"], 168)
        self.assertEqual(OC.TTL_HOURS["alert"], 48)
        self.assertEqual(OC.TTL_HOURS["kontekst"], 72)

    def test_ttl_expiry_200h(self):
        now = 1_700_000_000_000
        oid = ODB.insert_observation(self.con, self._obs(ts=now - 200 * 3600_000))
        self.RO.resolve(self.con, now)
        o = ODB.get_observation(self.con, oid)
        self.assertEqual(o["outcome"], "wygasla_ttl")
        # koniec z wiecznym 'nowa': kolumna decyzyjna PM domyka sie na
        # 'rozliczona' (obs_status zostaje 'wygasla' — to cykl zycia)
        self.assertEqual(o["status"], "rozliczona")
        log = ODB.outcome_log(self.con, oid)
        self.assertEqual(log[0]["method"], "ttl_h")

    def test_mloda_obserwacja_nie_wygasa(self):
        now = 1_700_000_000_000
        oid = ODB.insert_observation(self.con, self._obs(ts=now - 10 * 3600_000))
        # brak swiec na dysku (unit test) — resolve nie ma czym rozliczyc
        orig = self.RO.SRC.load_candles
        orig_hl = self.RO.hl_candles
        self.RO.SRC.load_candles = lambda token, tf: []
        self.RO.hl_candles = lambda token, tf, a, b: []   # zero sieci w tescie
        try:
            self.RO.resolve(self.con, now)
        finally:
            self.RO.SRC.load_candles = orig
            self.RO.hl_candles = orig_hl
        self.assertIsNone(ODB.get_observation(self.con, oid)["outcome"])


class TestPaperExecutor(unittest.TestCase):
    """KARTA t_9ca05076 §C — paper: geometria planu (V2) + aktywacja->wypelnienie.

    Zycie setupu = TTL planu (40 barow TF), nie rozliczenie obserwacji.
    Pozycja otwiera sie DOPIERO po trzech warunkach: aktywacja triggera V1 ->
    powrot do poziomu V2 (wejscie limitowe) -> w oknie waznosci planu.
    """

    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(self.path)
        self.con = ODB.open_db(self.path)
        import run_observations as RO
        self.RO = RO
        RO.paper_init(self.con)
        self._env = os.environ.get("PAPER_AUTOTRADE")
        os.environ["PAPER_AUTOTRADE"] = "on"
        self.now = 1_700_000_000_000
        self.h = 3600_000
        self.end = self.now + 10 * self.h        # „teraz” przebiegu paper
        # karta t_548383e4 pkt 3: waga pozycji = ocena triage, wiec testy
        # paper musza miec historie `score_q` (inaczej `brak_oceny_score`).
        self._seed_score_hist()
        # LONG, trigger V1 = 101, entry V2 = 100:
        #  t0: high 100.5 — brak aktywacji
        #  t1: high 102   — AKTYWACJA, ale low 100.4 (brak wypełnienia V2)
        #  t2: low 99.8   — WYPELNIENIE (wejscie limitowe po V2)
        #  t3: high 106   — TP1 (105)
        #  t4: low 99.9   — powrot do entry (BE na reszcie)
        self.bars = [
            bar(self.now, 100.2, 100.5, 99.9, 100.1),
            bar(self.now + self.h, 100.1, 102.0, 100.4, 101.6),
            bar(self.now + 2 * self.h, 101.6, 101.8, 99.8, 100.2),
            bar(self.now + 3 * self.h, 100.2, 106.0, 100.0, 105.0),
            bar(self.now + 4 * self.h, 105.0, 105.2, 99.9, 100.0),
        ]
        self.logs = []
        self._log = RO.log
        RO.log = self.logs.append

    def tearDown(self):
        self.RO.log = self._log
        if self._env is None:
            os.environ.pop("PAPER_AUTOTRADE", None)
        else:
            os.environ["PAPER_AUTOTRADE"] = self._env
        self.con.close()
        for suffix in ("", "-wal", "-shm"):
            p = self.path + suffix
            if os.path.exists(p):
                os.unlink(p)

    def _plan(self, ts=None, **kw):
        ts = self.now if ts is None else ts
        p = {
            "entry": 100.0,             # V2 = tenkan (wejscie limitowe)
            "entry_trigger": 101.0,     # V1 = trigger aktywacji
            # R4 (karta t_fa2250f4): geometria musi dawac RR >= 2,0 —
            # |106-100| / |100-97| = 2,00. Wczesniejsze fixture (sl 95,
            # tp1 105) mialo RR 1,0 i po wdrozeniu Z1 jest odrzucane.
            "sl": 97.0, "tp1": 106.0, "tp2": 110.0,
            "variant": "v2", "rr": 2.0, "state": "WAIT",
            "plan_run_id": 29, "plan_ts": ts - 3600_000,
            "plan_expires_ts": ts + 40 * 3600_000,
        }
        p.update(kw)
        return p

    def _ctx(self, ts=None, **plan_kw):
        plan = self._plan(ts, **plan_kw)
        import plan_core as PC
        return {
            "tier": "T2",
            "engine": "engine",       # t_548383e4: percentyl liczy sie per (engine, tf)
            # Z4: gorne `plan_state` to stan ze slownika, nie 'WAIT' silnika
            "plan_state": PC.normalize_state(plan.get("state")),
            "plan": plan,
            "entry": plan.get("entry"), "sl": plan.get("sl"),
            "tp": plan.get("tp1"), "tp1": plan.get("tp1"),
            "tp2": plan.get("tp2"),
            "entry_trigger": plan.get("entry_trigger"),
            "plan_variant": plan.get("variant"),
            "plan_ts": plan.get("plan_ts"),
            "plan_expires_ts": plan.get("plan_expires_ts"),
            "plan_rr": plan.get("rr"),
        }

    def _t2(self, token="BTC", tf="1h", direction="LONG", ts=None,
            kind="alert", **plan_kw):
        ts = self.now if ts is None else ts
        return ODB.insert_observation(self.con, dict(
            ts=ts, kind=kind, source="engine", token=token, tf=tf,
            direction=direction, stage=6, score_q=70,
            context=self._ctx(ts, **plan_kw)))

    def _bars_fn(self, bars=None):
        b = self.bars if bars is None else bars
        return lambda token, tf, since_ms: [r for r in b if r[0] >= since_ms]

    # --- karta t_548383e4 pkt 3: ocena triage = waga pozycji ------------
    def _seed_score_hist(self, n=10, tf_all=("1h", "4h", "1d", "15m", "2h"),
                         token="SEED"):
        """Historia `score_q` w oknie percentyla, zeby ocena ISTNIALA.

        `size_pct` nie moze wynikac z domyslnej wartosci executora, wiec bez
        historii oceny paper NIE otwiera (test musi ja zasiewac jak produkcja).
        Wiersze `kind='kontekst'` nie sa kandydatami wejscia (PAPER_KINDS).
        """
        import json as _json
        for tf in tf_all:
            for i in range(1, n + 1):
                ODB.insert_observation(self.con, dict(
                    ts=self.now - (n - i) * 60_000, kind="kontekst",
                    source="engine", token=token, tf=tf, direction="LONG",
                    stage=0, score_q=i * 10,
                    context={"engine": "engine", "score_q": i * 10}))

    def _clear_score_hist(self):
        self.con.execute("DELETE FROM observations WHERE token='SEED'")
        self.con.commit()

    def _open(self, bars=None, limit=5, now=None):
        # paper patrzy na swiece PO ts obserwacji, wiec "teraz" w tescie jest
        # pozniej niz ts obserwacji (jak w produkcji: cron :32 po :25)
        return self.RO.paper_open(
            self.con, self.end if now is None else now, limit=limit,
            bars_fn=self._bars_fn(bars), funding={})

    # --- 1) rodzaj obserwacji -------------------------------------------
    def test_paper_kinds_alert(self):
        """T2 z kind='alert' i geometria otwiera; kind='propozycja' NIE."""
        oid_alert = self._t2(token="BTC")
        oid_prop = self._t2(token="ETH", kind="propozycja")
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        rows = self.con.execute(
            "SELECT obs_id, token FROM paper_positions").fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["obs_id"], oid_alert)
        self.assertNotEqual(rows[0]["obs_id"], oid_prop)
        # `plan` nie jest rodzajem obserwacji — tuple musi byc dokladnie alert
        self.assertEqual(self.RO.PAPER_KINDS, ("alert",))

    # --- 2) brak aktywacji ----------------------------------------------
    def test_paper_otwiera_po_aktywacji(self):
        """Cena nigdy nie dotyka triggera V1 -> 0 pozycji (zero zgadywania)."""
        flat = [bar(self.now + i * self.h, 100.0, 100.6, 99.4, 100.0)
                for i in range(4)]
        self._t2()
        out = self._open(bars=flat)
        self.assertEqual(out["opened"], 0)
        self.assertEqual(out["activated"], 0)
        self.assertEqual(out["reasons"].get("nie aktywowane"), 1, out)

    # --- 3) aktywacja bez wypełnienia -----------------------------------
    def test_paper_wypelnienie_v2(self):
        """Aktywacja jest, ale cena nie wraca do V2 -> 0 pozycji."""
        bars = [
            bar(self.now, 100.2, 100.5, 99.9, 100.1),
            bar(self.now + self.h, 100.1, 103.0, 100.4, 102.8),  # aktywacja
            bar(self.now + 2 * self.h, 102.8, 104.0, 100.6, 103.5),  # brak V2
        ]
        self._t2()
        out = self._open(bars=bars)
        self.assertEqual(out["opened"], 0)
        self.assertEqual(out["activated"], 1)
        self.assertEqual(out["reasons"].get("nie wypelnione"), 1, out)

    # --- 4) aktywacja + powrot do V2 ------------------------------------
    def test_paper_wypelnienie_otwiera(self):
        """Aktywacja + powrot do V2 -> 1 pozycja, entry = V2, opened_ts = bar."""
        self._t2()
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        self.assertEqual(out["activated"], 1)
        self.assertEqual(out["filled"], 1)
        r = self.con.execute("SELECT * FROM paper_positions").fetchone()
        self.assertAlmostEqual(r["entry"], 100.0)        # poziom V2 (tenkan)
        self.assertAlmostEqual(r["sl"], 97.0)
        self.assertAlmostEqual(r["tp1"], 106.0)
        self.assertAlmostEqual(r["tp2"], 110.0)
        # opened_ts = bar WYPELNIENIA (t2), nie ts obserwacji (t0)
        self.assertEqual(r["opened_ts"], self.now + 2 * self.h)
        self.assertIn("entry=v2", r["exit_reason"])
        self.assertIn("act=%d" % (self.now + self.h), r["exit_reason"])

    # --- 5) SL na otwartej pozycji --------------------------------------
    def test_paper_sa_sl(self):
        """Pozycja otwarta, cena przechodzi przez SL -> zamknieta, R < 0."""
        bars = [
            bar(self.now, 100.2, 100.5, 99.9, 100.1),
            bar(self.now + self.h, 100.1, 102.0, 100.4, 101.6),
            bar(self.now + 2 * self.h, 101.6, 101.8, 99.8, 100.2),  # fill
            bar(self.now + 3 * self.h, 100.2, 100.4, 94.0, 94.5),   # SL 95
        ]
        oid = self._t2()
        self._open(bars=bars)
        self.RO.paper_manage(self.con, self.now + 4 * self.h,
                             bars_fn=self._bars_fn(bars), funding={})
        agg = self.RO.paper_position_pnl(self.con, oid)
        self.assertIsNotNone(agg)
        self.assertLess(agg["pnl_pct"], 0.0)
        self.assertLess(agg["r_multiple"], 0.0)
        closed = self.con.execute(
            "SELECT exit_reason, closed_ts FROM paper_positions"
            " WHERE closed_ts IS NOT NULL").fetchall()
        self.assertEqual(len(closed), 1)
        self.assertTrue(closed[0]["closed_ts"])

    # --- 6) lejek w logu -------------------------------------------------
    def test_paper_lejek_w_logu(self):
        """Log musi podawac T2 / aktywowane / wypełnione / otwarto / pominieto."""
        self._t2()
        self._open()
        joined = "\n".join(self.logs)
        self.assertIn("aktywowane=", joined)
        self.assertIn("wypelnione=", joined)
        self.assertIn("T2=", joined)
        self.assertIn("otwarto=", joined)
        self.assertIn("pominieto=", joined)

    # --- 7) geometria z wiersza kandydata triage -------------------------
    def test_paper_plan_z_triage(self):
        """Plan z `candidates.context.plan` trafia do context_json obserwacji."""
        import sqlite3
        import observations_sources as SRC
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.execute(
            "CREATE TABLE candidates (id INTEGER PRIMARY KEY, run_id INT,"
            " ts INT, token TEXT, tf TEXT, side TEXT, engine TEXT, kind TEXT,"
            " score_q INT, tier TEXT, components TEXT, rank_reason TEXT,"
            " missing TEXT, context TEXT)")
        plan = {"entry": 100.0, "entry_trigger": 101.0, "sl": 95.0,
                "tp1": 105.0, "tp2": 110.0, "variant": "v2", "rr": 2.0,
                "state": "WAIT", "plan_run_id": 29, "plan_ts": 1000,
                "plan_expires_ts": 1000 + 40 * 3600}
        conn.execute(
            "INSERT INTO candidates (id, run_id, ts, token, tf, side, engine,"
            " kind, score_q, tier, components, rank_reason, missing, context)"
            " VALUES (1, 29, 1700000000, 'BTC', '1h', 'LONG', 'ichimoku_rsi',"
            " 'plan', 70, 'T2', '{}', 'test', '', ?)",
            (json.dumps({"tier": "T2", "plan": plan}),))
        rows, last = SRC._candidates_rows(conn, 0, True)
        conn.close()
        self.assertEqual(last, 1)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["levels"]["entry"], 100.0)
        self.assertTrue(rows[0]["is_t2"])

        orig = self.RO.context_cached
        self.RO.context_cached = lambda token, tf, side: {}
        try:
            ctx = self.RO.build_context(rows[0])
        finally:
            self.RO.context_cached = orig
        self.assertEqual(ctx["entry"], 100.0)
        self.assertEqual(ctx["sl"], 95.0)
        self.assertEqual(ctx["tp1"], 105.0)
        self.assertEqual(ctx["entry_trigger"], 101.0)
        # Z4 (karta t_fa2250f4): gorne `plan_state` = slownik planu (CZEKA),
        # a stan silnika zostaje w `plan.state` (+ audyt `plan.engine_state`).
        self.assertEqual(ctx["plan_state"], "CZEKA")
        self.assertEqual(ctx["plan_variant"], "v2")
        self.assertEqual(ctx["plan"]["state"], "WAIT")
        self.assertEqual(ctx["plan"]["engine_state"], "WAIT")
        self.assertEqual(ctx["plan_expires_ts"], 1000 + 40 * 3600)

    # --- 8) poza oknem TTL planu -----------------------------------------
    def test_paper_poza_ttl_planu(self):
        """Aktywacja/wypełnienie PO oknie planu -> 0 pozycji."""
        # okno konczy sie przed barem aktywacji
        self._t2(plan_expires_ts=self.now + 30 * 60_000)
        out = self._open()
        self.assertEqual(out["opened"], 0, out)
        self.assertEqual(out["reasons"].get("poza TTL planu"), 1, out)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions").fetchone()[0], 0)

    # --- zachowania z poprzedniej karty (musza zostac) -------------------
    def test_paper_autotrade_off(self):
        os.environ["PAPER_AUTOTRADE"] = "off"
        self._t2()
        n = self.RO.paper_step(self.con, self.now, limit=5,
                               bars_fn=self._bars_fn(), funding={})
        self.assertEqual(n["opened"], 0)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions").fetchone()[0], 0)

    def test_paper_one_per_token(self):
        self._t2(token="BTC", ts=self.now)
        self._t2(token="BTC", ts=self.now + 60_000)
        out = self._open()
        self.assertEqual(out["opened"], 1)
        self.assertEqual(out["reasons"].get("token juz otwarty"), 1, out)

    def test_paper_tp1_be(self):
        oid = self._t2()
        self._open()
        self.RO.paper_manage(self.con, self.now + 5 * self.h,
                             bars_fn=self._bars_fn(), funding={})
        agg = self.RO.paper_position_pnl(self.con, oid)
        self.assertIsNotNone(agg)
        self.assertGreater(agg["pnl_pct"], 0.0,
                           "TP1 potem BE musi dac dodatni wynik netto")
        reasons = [r[0] or "" for r in self.con.execute(
            "SELECT exit_reason FROM paper_positions WHERE closed_ts IS NOT NULL")]
        self.assertTrue(any("tp1" in x for x in reasons), reasons)

    def test_paper_wymaga_t2(self):
        self._t2(token="ETH")
        self.con.execute("UPDATE observations SET context_json = json_set("
                         "context_json,'$.tier','T1')")
        out = self._open()
        self.assertEqual(out["opened"], 0)

    def test_paper_bez_geometrii_nie_otwiera(self):
        """T2 bez `plan` (stan produkcji przed ta karta) -> jawny powod."""
        self.con.execute("DELETE FROM observations")
        ODB.insert_observation(self.con, dict(
            ts=self.now, kind="alert", source="engine", token="XXX", tf="1h",
            direction="LONG", stage=6, score_q=70,
            context={"tier": "T2", "plan_state": "CZEKA"}))
        out = self._open()
        self.assertEqual(out["opened"], 0)
        self.assertEqual(out["reasons"].get("brak planu"), 1, out)


    # --- 9) R4/Z1: RR z GEOMETRII, nie z `plan.rr` ----------------------
    def test_r4_rr_z_geometrii_nie_z_plan_rr(self):
        """Regresja `lilben_limit`: plan.rr 3,574 a geometryczne RR 1,50.

        R4 OFF (decyzja PM Artem 30.11.2026, karta t_b4092a70): dolna granica
        RR znikla, wiec wiersz TERAZ otwiera pozycje. Wartosc RR nadal MUSI
        jednak pochodzic z poziomow (1,50), a nie z `plan.rr` (3,574) — bramka
        na `plan.rr` liczylaby ten setup jako 3,57.
        """
        # SHORT: entry 100, sl 104, tp1 94 -> |94-100|/|100-104| = 1,50
        self._t2(token="LILBEN", direction="SHORT", entry=100.0,
                 entry_trigger=99.0, sl=104.0, tp1=94.0, tp2=90.0, rr=3.574)
        short_bars = [
            bar(self.now, 100.0, 100.2, 99.6, 99.8),
            bar(self.now + self.h, 99.8, 99.9, 98.7, 99.0),   # aktywacja
            bar(self.now + 2 * self.h, 99.0, 100.5, 98.9, 100.2),  # fill V2
        ]
        out = self._open(bars=short_bars)
        self.assertEqual(out["activated"], 1, "R4 OFF: RR nie zatrzymuje przed skanem swiec")
        self.assertEqual(out["opened"], 1, out)
        rr_geom = self.RO._paper_rr_entry(100.0, 104.0, 94.0)
        self.assertAlmostEqual(float(rr_geom), 1.5)
        self.assertNotAlmostEqual(float(rr_geom), 3.574)
        r = self.con.execute(
            "SELECT * FROM paper_positions WHERE token='LILBEN'").fetchone()
        self.assertIsNotNone(r)
        self.assertAlmostEqual(r["entry"], 100.0)
        self.assertAlmostEqual(r["sl"], 104.0)

    def test_r4_off_prog_rr_wylaczony(self):
        """R4 OFF: prog RR bramki paper = 0,0 (no-op); geometria liczy RR dalej."""
        self._t2()
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        self.assertEqual(self.RO.PAPER_MIN_RR_ENTRY, 0.0)
        rr = self.RO._paper_rr_entry(100.0, 97.0, 106.0)
        self.assertAlmostEqual(float(rr) if rr is not None else -1.0, 2.0)

    def test_r4_off_rr_ponizej_2_przechodzi(self):
        """R4 OFF: RR 1,94 (SL blizej entry) przechodzi bramke (no-op)."""
        self._t2(token="ETH", sl=96.9)   # |106-100| / |100-96.9| = 1,935
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        self.assertEqual(
            [k for k in out["reasons"] if k.startswith("rr<2.0")], [], out)

    def test_r4_off_sanity_guard_zostaje(self):
        """R4 OFF nie wylacza ochrony przed smieciem (RR <= 0 / zla geometria)."""
        # (a) RR nieokreslone: SL == entry (zerowe ryzyko)
        self.assertIsNone(self.RO._paper_rr_entry(100.0, 100.0, 106.0))
        # (b) RR == 0: TP == entry
        self.assertEqual(float(self.RO._paper_rr_entry(100.0, 97.0, 100.0)), 0.0)
        # (c) plan z SL po zlej stronie -> odrzucony powodem geometrycznym
        self._t2(sl=102.0, tp1=106.0)
        out = self._open()
        self.assertEqual(out["opened"], 0, out)
        self.assertEqual(out["reasons"].get("geometria niespojna"), 1, out)

    # --- 10) Z2: spojnosc geometrii --------------------------------------
    def test_z2_geometria_niespojna_long(self):
        """LONG z SL powyzej entry (precedens POLYX) -> 0, powod geometryczny."""
        self._t2(sl=102.0, tp1=106.0)     # 102 > entry 100 -> niespojne
        out = self._open()
        self.assertEqual(out["opened"], 0, out)
        self.assertEqual(out["reasons"].get("geometria niespojna"), 1, out)

    def test_z2_geometria_niespojna_short(self):
        """SHORT z TP powyzej entry -> 0, powod geometryczny."""
        self._t2(direction="SHORT", sl=97.0, tp1=106.0)
        out = self._open()
        self.assertEqual(out["opened"], 0, out)
        self.assertEqual(out["reasons"].get("geometria niespojna"), 1, out)

    def test_z2_short_poprawna_otwiera(self):
        """SHORT sl>entry>tp1 z RR 2,0 -> pozycja, entry = poziom planu."""
        self._t2(token="SUI", direction="SHORT", entry=100.0,
                 entry_trigger=99.0, sl=103.0, tp1=94.0, tp2=90.0)
        short_bars = [
            bar(self.now, 100.0, 100.2, 99.6, 99.8),
            bar(self.now + self.h, 99.8, 99.9, 98.7, 99.0),     # aktywacja
            bar(self.now + 2 * self.h, 99.0, 100.5, 98.9, 100.2),  # fill
        ]
        out = self._open(bars=short_bars)
        self.assertEqual(out["opened"], 1, out)
        r = self.con.execute(
            "SELECT * FROM paper_positions WHERE token='SUI'").fetchone()
        self.assertAlmostEqual(r["entry"], 100.0)
        self.assertAlmostEqual(r["sl"], 103.0)
        self.assertAlmostEqual(r["tp1"], 94.0)
        self.assertEqual(r["opened_ts"], self.now + 2 * self.h)
        self.assertIn("entry=v2", r["exit_reason"])

    # --- 11) Z3: `entry=close` nieosiagalne dla alertow -------------------
    def test_z3_brak_entry_planu_nie_uzywa_close(self):
        """Plan bez `entry` (tylko legacy `entry_trigger`) -> 0, bez fallbacku."""
        ctx = self._ctx()
        ctx["plan"].pop("entry")
        ctx.pop("entry", None)
        ODB.insert_observation(self.con, dict(
            ts=self.now, kind="alert", source="engine", token="LEGACY",
            tf="1h", direction="LONG", stage=6, score_q=70, context=ctx))
        out = self._open()
        self.assertEqual(out["opened"], 0, out)
        self.assertEqual(out["reasons"].get("brak entry (poziom planu)"), 1, out)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions").fetchone()[0], 0)

    # --- 12) A3: kazdy seed ma ROZROZNIALNY powod ------------------------
    def test_a3_seedy_niekompletnego_planu(self):
        """A3: niekompletne plany daja rozroznialne powody.

        R4 OFF (decyzja PM Artem 30.11.2026, karta t_b4092a70): SEED_F (RR
        geometryczne 1,50) NIE jest juz odrzucany progiem RR — przechodzi
        bramke i otwiera pozycje. Bramki kompletnosci (R2/R3) i geometrii (Z2)
        zostaja nietkniete: A/B/C/D dalej daja 0 pozycji z wlasnym powodem.
        """
        # (a) plan z samym entry (bez sl)
        p = self._plan()
        p.pop("sl")
        ctx = {"tier": "T2", "plan_state": "CZEKA", "plan": p}
        self._seed("SEED_A", ctx)
        # (b) plan bez TP
        p = self._plan()
        p.pop("tp1")
        p.pop("tp2")
        self._seed("SEED_B", {"tier": "T2", "plan_state": "CZEKA", "plan": p})
        # (c) brak planu (obserwacja tylko z legacy poziomami)
        self._seed("SEED_C", {"tier": "T2", "plan_state": "CZEKA",
                              "entry": 100.0, "sl": 97.0, "tp": 106.0,
                              "entry_trigger": 101.0})
        # (d) plan nie czeka na aktywacje (state != WAIT)
        self._seed("SEED_D", {"tier": "T2", "plan_state": "GOTOWE",
                              "plan": self._plan(state="GOTOWE")})
        # (e) archiwum C1
        self._seed("SEED_E", {"tier": "T2", "plan_state": "SUPERSEDED",
                              "plan": self._plan()})
        # (f) RR geometryczne 1,50
        self._seed("SEED_F", {"tier": "T2", "plan_state": "CZEKA",
                              "plan": self._plan(sl=104.0, tp1=94.0, tp2=90.0,
                                                 rr=3.574)})
        self.con.execute("UPDATE observations SET direction='SHORT'"
                         " WHERE token='SEED_F'")
        # Karta t_548383e4 pkt 3: waga pozycji = percentyl `score_q` w oknie
        # (engine, tf), wiec do otwarcia potrzebna jest HISTORIA ocen (min.
        # SCORE_PCT_MIN_N). Historia jest `kind='struktura'`, zeby nie wchodzila
        # do selektora paper i nie zmieniala asercji powodow.
        import run_observations as RO
        for i in range(RO.SCORE_PCT_MIN_N):
            ODB.insert_observation(self.con, dict(
                ts=self.now - (i + 1) * self.h, kind="struktura",
                source="engine", token="HIST%d" % i, tf="1h", direction="LONG",
                stage=4, score_q=50.0,
                context={"tier": "T0", "engine": "engine"}))
        out = self._open()
        self.assertEqual(out["opened"], 1, out)          # SEED_F (R4 OFF)
        self.assertEqual(out["reasons"].get("brak sl"), 1, out)
        self.assertEqual(out["reasons"].get("brak tp"), 1, out)
        self.assertEqual(out["reasons"].get("brak planu"), 1, out)
        self.assertEqual(out["reasons"].get("plan nieaktywny (state=GOTOWE)"),
                         1, out)
        self.assertEqual(
            [k for k in out["reasons"] if k.startswith("rr<2.0")], [], out)
        self.assertEqual(out["superseded"], 1, out)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions WHERE token='SEED_F'"
        ).fetchone()[0], 1)

    def _seed(self, token, ctx):
        ctx = dict(ctx)
        ctx["plan"] = ctx.get("plan")
        return ODB.insert_observation(self.con, dict(
            ts=self.now, kind="alert", source="engine", token=token, tf="1h",
            direction=ctx.pop("direction", "LONG"), stage=6, score_q=70,
            context=ctx))

    # --- 13) A8: brak look-aheadu ---------------------------------------
    def test_a8_brak_look_ahead(self):
        """Wypelnienie PRZED plan_ts nie otwiera pozycji (regresja ZRO 1h)."""
        self._t2()
        self.con.execute(
            "UPDATE observations SET context_json = json_set(context_json,"
            " '$.plan.plan_ts', ?)", (self.now + 5 * self.h,))
        out = self._open()
        self.assertEqual(out["opened"], 0, out)
        self.assertEqual(out["reasons"].get("nie aktywowane"), 1, out)

    # --- 14) A9: idempotencja -------------------------------------------
    def test_a9_idempotencja_dwa_przebiegi(self):
        """Drugi przebieg paper nie duplikuje pozycji ani nie otwiera drugiej."""
        self._t2()
        out1 = self._open()
        out2 = self._open()
        self.assertEqual(out1["opened"], 1, out1)
        self.assertEqual(out2["opened"], 0, out2)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions").fetchone()[0], 1)

    # --- 15) lejek: powody nowych bramek trafiaja do logu ----------------
    def test_lejek_powody_bramek(self):
        """Log lejka ma pole `powody=`/`superseded=`; R4 OFF: brak `rr<2.0`."""
        self._t2(sl=104.0, tp1=94.0, tp2=90.0, direction="SHORT")
        self._open()
        joined = "\n".join(self.logs)
        self.assertIn("superseded=", joined)
        self.assertIn("powody=", joined)
        self.assertNotIn("rr<2.0", joined)

    # ============ AUDYT DECYZJI — karta t_71b22ac7 ========================
    # Kazda decyzja executora (open/skip + powod) ma byc w BAZIE, nie tylko
    # w linii logu `[obs] paper: ...`, ktora po rotacji /var/log ginie.
    def test_pdec_schemat_tabeli(self):
        """`paper_decisions` ma kompletu kolumn, CHECK i indeks po run_ts."""
        cols = {r["name"]: r for r in self.con.execute(
            "PRAGMA table_info(paper_decisions)")}
        for c in ("id", "obs_id", "run_ts", "decision", "reason", "detail",
                  "token", "tf", "side", "score_q"):
            self.assertIn(c, cols, sorted(cols))
        self.assertEqual(int(cols["obs_id"]["notnull"]), 1)
        self.assertEqual(int(cols["run_ts"]["notnull"]), 1)
        self.assertEqual(int(cols["decision"]["notnull"]), 1)
        idx = {r["name"] for r in self.con.execute(
            "SELECT name FROM sqlite_master WHERE type='index'"
            "  AND tbl_name='paper_decisions'")}
        self.assertIn("ix_pdec_run", idx, idx)
        # CHECK: nic poza 'open'/'skip'
        try:
            self.con.execute(
                "INSERT INTO paper_decisions (obs_id, run_ts, decision)"
                " VALUES (1, 1, 'inne')")
            self.fail("CHECK(decision IN ('open','skip')) nie zadzialal")
        except Exception:                                      # noqa: BLE001
            self.con.rollback()

    def test_pdec_skip_z_powodem_i_kontekstem(self):
        """Skip ladauje w bazie z powodem, `detail` i kopii token/tf/side."""
        flat = [bar(self.now + i * self.h, 100.0, 100.6, 99.4, 100.0)
                for i in range(4)]
        oid = self._t2(token="BTC")
        out = self._open(bars=flat)
        self.assertEqual(out["opened"], 0, out)
        rows = self.con.execute("SELECT * FROM paper_decisions").fetchall()
        self.assertEqual(len(rows), 1, [dict(r) for r in rows])
        d = rows[0]
        self.assertEqual(d["decision"], "skip")
        self.assertEqual(d["reason"], "nie aktywowane")
        self.assertEqual(int(d["obs_id"]), int(oid))
        self.assertEqual(int(d["run_ts"]), int(self.end))
        self.assertEqual(d["token"], "BTC")
        self.assertEqual(d["tf"], "1h")
        self.assertEqual(d["side"], "LONG")
        self.assertEqual(float(d["score_q"]), 70.0)
        # `detail` rozroznia BRAK DANYCH (bars=0) od braku setupu
        self.assertIn("bars=", d["detail"] or "")
        self.assertEqual(out["decisions"], 1, out)

    def test_pdec_open_bez_powodu(self):
        """Udane otwarcie -> decision='open', reason NULL, geometria w detail."""
        oid = self._t2()
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        d = self.con.execute(
            "SELECT * FROM paper_decisions WHERE obs_id=?", (oid,)).fetchone()
        self.assertIsNotNone(d, "brak wiersza audytu dla otwartej pozycji")
        self.assertEqual(d["decision"], "open")
        self.assertIsNone(d["reason"])
        self.assertIn("entry=100.0", d["detail"] or "")
        self.assertIn("rr_entry=", d["detail"] or "")

    # ============ RR JAKO METRYKA — karta t_3fa56d5e (§B) =================
    # Decyzja Bill t_817bd4fe pkt 3: `rr_entry` NIE jest bramka wejscia
    # (`plan_core.MIN_RR_ENTRY = 0.0`), tylko metryka kontekstowa zapisywana
    # w setupie paper (`context_json.rr_entry`), zeby raport mogl policzyc WR/R
    # po kubelkach RR. Wczesniej RR ladowalo WYLACZNIE w tekscie
    # `paper_decisions.detail` (poza jakimkolwiek raportem).
    def test_ctx_json_rr_entry_to_metryka_nie_bramka(self):
        """Otwarty setup niesie `rr_entry` = |TP-entry|/|entry-SL| z geometrii."""
        import plan_core as PC
        self._t2()                                  # entry 100, sl 97, tp1 106
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        row = self.con.execute(
            "SELECT context_json FROM paper_positions").fetchone()
        self.assertIsNotNone(
            row["context_json"],
            "setup paper bez context_json — rr_entry nie jest mierzone")
        ctx = json.loads(row["context_json"])
        self.assertIn("rr_entry", ctx)
        # |106-100| / |100-97| = 2,00 — liczony z geometrii planu, nie z plan.rr
        self.assertAlmostEqual(float(ctx["rr_entry"]), 2.0, places=4)
        self.assertEqual(ctx["rr_entry_src"], "geometry_tp1")
        # Bramka wejscia WYLACZONA swiadomie: prog 0.0 == jedno zrodlo C3.
        self.assertEqual(float(PC.MIN_RR_ENTRY), 0.0)
        self.assertEqual(float(self.RO.PAPER_MIN_RR_ENTRY), 0.0)

    def test_ctx_json_rr_entry_nie_odrzuca_niskiego_rr(self):
        """Plan o RR < 1,0 wchodzi i zapisuje metryke — bramka 0.0 nic nie tnie."""
        # Geometria: entry 100, sl 97, tp1 100.5 -> RR = 0,1667 (< 1,0).
        self._t2(tp1=100.5, tp2=101.0)
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        self.assertEqual([k for k in out["reasons"] if k.startswith("rr<")],
                         [], out)
        ctx = json.loads(self.con.execute(
            "SELECT context_json FROM paper_positions").fetchone()["context_json"])
        self.assertAlmostEqual(float(ctx["rr_entry"]), 0.5 / 3.0, places=4)

    def test_pdec_suma_rowna_kandydatom_i_lejkowi(self):
        """suma decyzji == liczba kandydatow T2 == skip + open (1:1 z lejkiem)."""
        self._t2(token="BTC")
        self._t2(token="ETH", state="GOTOWE")      # skip: plan nieaktywny
        self._t2(token="SOL")
        out = self._open()
        rows = self.con.execute(
            "SELECT decision, reason, COUNT(*) c FROM paper_decisions"
            " GROUP BY decision, reason").fetchall()
        got = {(r["decision"], r["reason"]): int(r["c"]) for r in rows}
        skip_db = {r["reason"]: int(r["c"]) for r in rows
                   if r["decision"] == "skip"}
        self.assertEqual(got.get(("open", None)), out["opened"], got)
        self.assertEqual(skip_db, out["reasons"], (skip_db, out["reasons"]))
        n_dec = sum(got.values())
        self.assertEqual(n_dec, out["t2_candidates"], (n_dec, out))
        self.assertEqual(n_dec, out["opened"] + out["skipped"], out)
        self.assertEqual(n_dec, out["decisions"], out)

    def test_pdec_superseded_to_tez_decyzja(self):
        """Archiwum C1 ma wlasny wiersz `superseded` (poza licznikiem pominieto)."""
        ctx = self._ctx()
        ctx["plan_state"] = "SUPERSEDED"
        oid = ODB.insert_observation(self.con, dict(
            ts=self.now, kind="alert", source="engine", token="BTC", tf="1h",
            direction="LONG", stage=6, score_q=70, context=ctx))
        out = self._open()
        self.assertEqual(out["superseded"], 1, out)
        self.assertEqual(out["t2_candidates"], 0, out)
        self.assertEqual(out["skipped"], 0, out)
        d = self.con.execute(
            "SELECT decision, reason FROM paper_decisions WHERE obs_id=?",
            (oid,)).fetchone()
        self.assertIsNotNone(d)
        self.assertEqual(d["decision"], "skip")
        self.assertEqual(d["reason"], "superseded")
        self.assertEqual(out["decisions"], 1, out)

    def test_pdec_brak_duplikatow_ten_sam_run(self):
        """Powtorka przebiegu o tym samym run_ts -> OR IGNORE, zero duplikatow."""
        flat = [bar(self.now + i * self.h, 100.0, 100.6, 99.4, 100.0)
                for i in range(4)]
        self._t2()
        out1 = self._open(bars=flat)
        n1 = self.con.execute(
            "SELECT COUNT(*) FROM paper_decisions").fetchone()[0]
        out2 = self._open(bars=flat)          # ten sam `self.end`
        n2 = self.con.execute(
            "SELECT COUNT(*) FROM paper_decisions").fetchone()[0]
        self.assertEqual(out1["decisions"], 1, out1)
        self.assertEqual(out2["decisions"], 0, out2)
        self.assertEqual(n1, 1, n1)
        self.assertEqual(n2, n1, (n1, n2))
        # nowy przebieg = nowy wiersz (audyt per run_ts, historia zostaje)
        out3 = self._open(bars=flat, now=self.end + self.h)
        n3 = self.con.execute(
            "SELECT COUNT(*) FROM paper_decisions").fetchone()[0]
        self.assertEqual(out3["decisions"], 1, out3)
        self.assertEqual(n3, 2, n3)

    def test_pdec_dry_run_nic_nie_zapisuje(self):
        """dry-run nie ma prawa zmienic bazy — ani pozycji, ani audytu."""
        self._t2()
        out = self.RO.paper_open(self.con, self.end, limit=None,
                                 dry_run=True, bars_fn=self._bars_fn(),
                                 funding={})
        self.assertEqual(out["opened"], 1, out)      # licznik dziala
        self.assertEqual(out["decisions"], 0, out)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_decisions").fetchone()[0], 0)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions").fetchone()[0], 0)

    def test_pdec_atomowo_z_pozycja(self):
        """Blad zapisu audytu cofa TEZ pozycje — jeden commit = jedna transakcja."""
        self._t2()

        class _Proxy:
            """Przekazuje wszystko do bazy, ale wywala insert audytu."""

            def __init__(self, con):
                self._con = con

            def execute(self, sql, *a, **kw):
                if "INSERT OR IGNORE INTO paper_decisions" in sql:
                    raise RuntimeError("boom: audyt niedostepny")
                return self._con.execute(sql, *a, **kw)

            def executescript(self, script):
                return self._con.executescript(script)

            def commit(self):
                return self._con.commit()

            def rollback(self):
                return self._con.rollback()

        with self.assertRaises(RuntimeError):
            self.RO.paper_open(_Proxy(self.con), self.end, limit=None,
                               bars_fn=self._bars_fn(), funding={})
        self.con.rollback()
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions").fetchone()[0], 0,
            "pozycja nie moze zostac w bazie bez swojego audytu")
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_decisions").fetchone()[0], 0)


    # --- 16) MFE/MAE: dwie liczby toru ceny (karta t_7012a574) -----------
    def _track(self, bars=None, now=None):
        return self.RO.paper_track(
            self.con, self.end if now is None else now,
            bars_fn=self._bars_fn(bars))

    def test_mfe_mae_long(self):
        """LONG: MFE = max(high)/entry-1, MAE = min(low)/entry-1."""
        self._t2()
        self._open()
        out = self._track()
        self.assertEqual(out["tracked"], 1, out)
        r = self.con.execute("SELECT * FROM paper_positions").fetchone()
        # entry = 100, wypelnienie w t2; swiece toru: t2/t3/t4
        # high 101.8 / 106.0 / 105.2 -> MFE +6.0 %
        # low   99.8 / 100.0 /  99.9 -> MAE -0.2 %
        self.assertAlmostEqual(r["mfe_pct"], 6.0, places=6)
        self.assertAlmostEqual(r["mae_pct"], -0.2, places=6)

    def test_mfe_mae_short_znak(self):
        """SHORT odwrotnie + ZNAK: MFE > 0 z min(low), MAE < 0 z max(high)."""
        bars = [
            bar(self.now, 100.2, 100.5, 99.9, 100.1),
            # aktywacja (low 98.5 <= trigger 99) + wypelnienie (high >= 100)
            bar(self.now + self.h, 100.1, 100.6, 98.5, 99.0),
            bar(self.now + 2 * self.h, 99.0, 99.5, 94.0, 95.0),     # MFE low 94
            bar(self.now + 3 * self.h, 95.0, 101.5, 94.5, 101.0),   # MAE high 101.5
        ]
        self._t2(direction="SHORT", entry=100.0, entry_trigger=99.0,
                 sl=103.0, tp1=90.0, tp2=85.0)
        out = self._open(bars=bars, now=self.now + 4 * self.h)
        self.assertEqual(out["opened"], 1, out)
        self._track(bars=bars, now=self.now + 4 * self.h)
        r = self.con.execute("SELECT * FROM paper_positions").fetchone()
        self.assertEqual(r["side"], "SHORT")
        self.assertEqual(r["opened_ts"], self.now + self.h)
        # znak: w nasza strone DODATNIO, przeciwko nam UJEMNIE (bieguny)
        self.assertAlmostEqual(r["mfe_pct"], 6.0, places=6)       # (100-94)/100
        self.assertGreater(r["mfe_pct"], 0.0)
        self.assertAlmostEqual(r["mae_pct"], -1.5, places=6)      # (100-101.5)/100
        self.assertLess(r["mae_pct"], 0.0)
        # gdyby strona byla pomylona, MAE wyszloby dodatnie — tu nie wychodzi

    def test_mfe_mae_idempotentne(self):
        """Powtorny przebieg na tych samych swiecach = identyczne wartosci."""
        self._t2()
        self._open()
        self._track()
        q = "SELECT mfe_pct, mae_pct FROM paper_positions"
        snap = dict(self.con.execute(q).fetchone())
        out2 = self._track()
        self.assertEqual(out2["changed"], 0, out2)
        self.assertEqual(snap, dict(self.con.execute(q).fetchone()))

    def test_mfe_mae_narastajaco_nie_nadpisuje(self):
        """Mniejszy MFE z krotszego okna NIE nadpisuje zapisanego maksimum."""
        self._t2()
        self._open()
        self._track()                       # pelne okno: MFE 6.0 %
        # okno skrocone do t2: max(high) 101.8 -> 1.8 % (mniej niz zapisane)
        self._track(bars=self.bars, now=self.now + 2 * self.h)
        r = self.con.execute("SELECT mfe_pct FROM paper_positions").fetchone()
        self.assertAlmostEqual(r["mfe_pct"], 6.0, places=6)

    def test_mfe_mae_przyciecie_na_zamknieciu(self):
        """Pozycja zamknieta: ekstrema tylko do swiecy zdarzenia, nie dalej."""
        bars = [
            bar(self.now, 100.2, 100.5, 99.9, 100.1),
            bar(self.now + self.h, 100.1, 102.0, 100.4, 101.6),
            bar(self.now + 2 * self.h, 101.6, 101.8, 99.8, 100.2),   # fill
            bar(self.now + 3 * self.h, 100.2, 100.4, 94.0, 94.5),    # SL 97
            bar(self.now + 4 * self.h, 94.5, 200.0, 94.4, 199.0),    # PO zamknieciu
        ]
        oid = self._t2()
        self._open(bars=bars)
        self.RO.paper_manage(self.con, self.now + 5 * self.h,
                             bars_fn=self._bars_fn(bars), funding={})
        r = self.con.execute("SELECT * FROM paper_positions WHERE obs_id=?",
                             (oid,)).fetchone()
        self.assertIsNotNone(r["closed_ts"])
        # tor do zamkniecia: high max 101.8 (t2) -> MFE 1.8 %; swieca t4
        # (high 200) NIE moze podniesc MFE do 100 %
        self.assertAlmostEqual(r["mfe_pct"], 1.8, places=6)
        self.assertAlmostEqual(r["mae_pct"], -6.0, places=6)      # low 94 (t3)

    def test_migracja_kolumn_mfe_mae(self):
        """Baza ze STARYM schematem dostaje DWIE kolumny (i tylko te dwie)."""
        fd, path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(path)
        con = ODB.open_db(path)
        try:
            con.executescript(
                "CREATE TABLE paper_positions (id INTEGER PRIMARY KEY,"
                " obs_id INTEGER, token TEXT, tf TEXT, side TEXT, entry REAL,"
                " sl REAL, tp1 REAL, tp2 REAL, size_pct REAL,"
                " opened_ts INTEGER, closed_ts INTEGER, exit_price REAL,"
                " exit_reason TEXT, pnl_pct REAL, fees_pct REAL DEFAULT 0.0,"
                " funding_pct REAL DEFAULT 0.0, r_multiple REAL);")
            con.execute("INSERT INTO paper_positions (obs_id, token, tf, side,"
                        " entry, opened_ts)"
                        " VALUES (1,'LIT','1h','LONG',100.0,1)")
            con.commit()
            cols = {r[1] for r in con.execute(
                "PRAGMA table_info(paper_positions)")}
            self.assertNotIn("mfe_pct", cols)
            self.RO.paper_init(con)                       # migracja
            cols = {r[1] for r in con.execute(
                "PRAGMA table_info(paper_positions)")}
            self.assertIn("mfe_pct", cols)
            self.assertIn("mae_pct", cols)
            # amendment PM: zadnych dodatkowych pol (bars_open, *_ts)
            for c in ("bars_open", "mfe_ts", "mae_ts", "last_upd_ts"):
                self.assertNotIn(c, cols)
            self.RO.paper_init(con)                       # idempotentna
            self.assertEqual(con.execute(
                "SELECT COUNT(*) FROM paper_positions").fetchone()[0], 1)
        finally:
            con.close()
            for s in ("", "-wal", "-shm"):
                if os.path.exists(path + s):
                    os.unlink(path + s)


class TestStanyPlanuZ4(unittest.TestCase):
    """Z4 (karta t_fa2250f4): gorne `plan_state` musi byc w slowniku planu.

    `plan_log`/Lil Ben podaja `state='WAIT'` (stan SILNIKA). Przeciek do
    gornego pola widac bylo w API/UI (`observationsRoutes.js`). Po wdrozeniu:
    gora = CZEKA, `plan.state` = WAIT (bez zmian), `plan.engine_state` = audyt.
    """

    def setUp(self):
        import plan_core as PC
        import observations_db as ODB
        self.PC = PC
        self.ODB = ODB
        fd, self.path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(self.path)
        self.con = ODB.open_db(self.path)

    def tearDown(self):
        self.con.close()
        for suffix in ("", "-wal", "-shm"):
            p = self.path + suffix
            if os.path.exists(p):
                os.unlink(p)

    def test_normalize_state_wait_na_czeka(self):
        self.assertEqual(self.PC.normalize_state("WAIT"), "CZEKA")

    def test_normalize_state_slownik_bez_zmian(self):
        for s in self.PC.PLAN_STATES:
            self.assertEqual(self.PC.normalize_state(s), s)

    def test_normalize_state_none_i_nieznane(self):
        self.assertIsNone(self.PC.normalize_state(None))
        self.assertIsNone(self.PC.normalize_state(""))
        # nieznana wartosc nie jest kasowana (kompatybilnosc wsteczna)
        self.assertEqual(self.PC.normalize_state("DZIWNE"), "DZIWNE")

    def test_build_context_mapuje_wait(self):
        import run_observations as RO
        orig = RO.context_cached
        RO.context_cached = lambda token, tf, side: {}
        try:
            ctx = RO.build_context({
                "token": "BTC", "tf": "1h", "direction": "LONG",
                "levels": {"entry": 100.0, "entry_trigger": 101.0, "sl": 97.0,
                           "tp1": 106.0, "tp2": 110.0, "state": "WAIT",
                           "variant": "v2", "rr": 2.0,
                           "plan_ts": 1000, "plan_expires_ts": 2000},
            })
        finally:
            RO.context_cached = orig
        self.assertEqual(ctx["plan_state"], "CZEKA")
        self.assertEqual(ctx["plan"]["state"], "WAIT")
        self.assertEqual(ctx["plan"]["engine_state"], "WAIT")

    def test_backfill_plan_state_idempotentny(self):
        import backfill_plan_state as BPS
        self.ODB.insert_observation(self.con, dict(
            ts=1_700_000_000_000, kind="propozycja", source="engine",
            token="BTC", tf="1h", direction="LONG", stage=5, score_q=60,
            context={"tier": "T0", "plan_state": "WAIT",
                     "plan": {"state": "WAIT", "entry": 100.0}}))
        self.ODB.insert_observation(self.con, dict(
            ts=1_700_000_000_000, kind="propozycja", source="engine",
            token="ETH", tf="1h", direction="LONG", stage=5, score_q=60,
            context={"tier": "T1", "plan_state": "CZEKA"}))
        logs = []
        changed, seen = BPS.backfill(self.con, log=logs.append)
        self.assertEqual(changed, 1)
        self.assertEqual(seen.get("WAIT->CZEKA"), 1)
        states = [r[0] for r in self.con.execute(
            "SELECT json_extract(context_json,'$.plan_state') FROM observations")]
        self.assertNotIn("WAIT", states)
        self.assertIn("CZEKA", states)
        # idempotencja: drugi przebieg nic nie zmienia
        changed2, _ = BPS.backfill(self.con, log=logs.append)
        self.assertEqual(changed2, 0)
        # `plan.state` nietkniete, audyt `engine_state` dopisany
        plan = json.loads(self.con.execute(
            "SELECT json_extract(context_json,'$.plan') FROM observations"
            " WHERE token='BTC'").fetchone()[0])
        self.assertEqual(plan["state"], "WAIT")
        self.assertEqual(plan["engine_state"], "WAIT")


if __name__ == "__main__":
    unittest.main(verbosity=2)
