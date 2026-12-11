#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_paper_ladder.py — KARTA t_2a92cb29: drabinka 3 POZYCJI (L1/L2/L3).

Co sprawdzamy (i dlaczego):
  * T1  LADDER_N=1 (domyslne) = ZERO zmian: jedna pozycja, brak kolumn
        ladder_*, stary sizing i brak wierszy w rejestrze nog.
  * T2  LADDER_N=3 z jednego setupu robi TRZY OSOBNE wiersze pozycji:
        wlasne entry (plan / POI distal / 0.5*ATR_1d glebiej), ten sam SL
        strukturalny, malejace ryzyko 50/30/20 % budzetu setupu i notional
        liczony z risk_pct / |entry-SL|.
  * T3  guard „token juz otwarty" dziala na poziomie SETUPU: trzy nogi
        jednego setupu przechodza, drugi setup tego samego tokenu — nie.
  * T4  noga czekajaca glebiej wypelnia sie w pozniejszym przebiegu
        (`_ladder_fill_pass`), choc `obs_id` jest juz poza selektorem —
        a po oknie planu zostaje `unfilled` (fill rate ma sens).
  * T5  kazda noga zamyka sie NIEZALEZNIE, z wlasnym R liczonym z jej
        wlasnego entry; odnoga TP1 niesie ladder_id/ladder_leg/risk_pct.
  * T6  statystyki per noga (fill rate / win rate / avg R) z rejestru nog.
  * T7  indeks unikalny przy LADDER_N=1 nadal blokuje duplikat otwartej
        pozycji per token (ladder_leg NULL -> COALESCE 0).

Uruchomienie: `cd observations && python3 -m pytest test_paper_ladder.py -v`
(bez pytest: `python3 test_paper_ladder.py -v`).
"""
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import observations_db as ODB          # noqa: E402
import run_observations as RO         # noqa: E402

H = 3600_000
T0 = 1_700_000_000_000


def bar(ts, o, h, l, c, v=1.0):
    return [int(ts), float(o), float(h), float(l), float(c), float(v)]


class LadderBase(unittest.TestCase):
    """Wspolny fixture: LONG BTC 1h z geometria planu i swiecami na zawolanie."""

    LADDER_N = "1"

    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(self.path)
        self.con = ODB.open_db(self.path)
        self.RO = RO
        RO.paper_init(self.con)
        self._env = {k: os.environ.get(k) for k in
                     ("PAPER_AUTOTRADE", "LADDER_N")}
        os.environ["PAPER_AUTOTRADE"] = "on"
        if self.LADDER_N:
            os.environ["LADDER_N"] = self.LADDER_N
        else:
            os.environ.pop("LADDER_N", None)
        self.now = T0
        self.end = self.now + 10 * H
        self.logs = []
        self._log = RO.log
        RO.log = self.logs.append
        # ATR_1d sterowany z testu (bez dotykania dysku)
        RO._ATR1D_CACHE["BTC"] = 2.0
        self.bars = []

    def tearDown(self):
        RO.log = self._log
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        RO._ATR1D_CACHE.clear()
        self.con.close()
        for suf in ("", "-wal", "-shm"):
            p = self.path + suf
            if os.path.exists(p):
                os.unlink(p)

    # ------------------------------------------------------------------ fixture
    def _plan(self, ts=None, **kw):
        ts = self.now if ts is None else ts
        p = {
            "entry": 100.0,          # V2 (dzisiejsze wejscie) = L1
            "entry_trigger": 101.0,  # V1 = aktywacja
            "sl": 97.0,              # struktura (wspolna dla wszystkich nog)
            "tp1": 106.0, "tp2": 110.0,
            "variant": "v2", "rr": 2.0, "state": "WAIT",
            "plan_run_id": 29, "plan_ts": ts - H,
            "plan_expires_ts": ts + 40 * H,
        }
        p.update(kw)
        return p

    def _ctx(self, ts=None, distal=99.0, **plan_kw):
        plan = self._plan(ts, **plan_kw)
        import plan_core as PC
        return {
            "tier": "T2", "plan_state": PC.normalize_state(plan.get("state")),
            "plan": plan,
            "entry": plan.get("entry"), "sl": plan.get("sl"),
            "tp": plan.get("tp1"), "tp1": plan.get("tp1"),
            "tp2": plan.get("tp2"), "entry_trigger": plan.get("entry_trigger"),
            "plan_variant": plan.get("variant"), "plan_ts": plan.get("plan_ts"),
            "plan_expires_ts": plan.get("plan_expires_ts"),
            "plan_rr": plan.get("rr"),
            # POI: krawedz dystalna strefy = kandydat L2 (karta)
            "distal": distal, "proximal": plan.get("entry"),
            "atr": 2.0,
        }

    def _t2(self, token="BTC", tf="1h", direction="LONG", ts=None, **kw):
        ts = self.now if ts is None else ts
        return ODB.insert_observation(self.con, dict(
            ts=ts, kind="alert", source="engine", token=token, tf=tf,
            direction=direction, stage=6, score_q=70,
            context=self._ctx(ts, **kw)))

    def _bars_fn(self, bars=None):
        b = self.bars if bars is None else bars
        return lambda token, tf, since_ms: [r for r in b if r[0] >= since_ms]

    def _open(self, bars=None, now=None, dry_run=False):
        return RO.paper_open(self.con, self.end if now is None else now,
                             limit=None, dry_run=dry_run,
                             bars_fn=self._bars_fn(bars), funding={})

    def _rows(self, obs_id=None):
        sql = "SELECT * FROM paper_positions"
        args = ()
        if obs_id is not None:
            sql += " WHERE obs_id=?"
            args = (obs_id,)
        return [dict(r) for r in self.con.execute(
            sql + " ORDER BY id", args).fetchall()]

    def _legs(self, ladder_id=None):
        sql = "SELECT * FROM paper_ladder_legs"
        args = ()
        if ladder_id is not None:
            sql += " WHERE ladder_id=?"
            args = (str(ladder_id),)
        return [dict(r) for r in self.con.execute(
            sql + " ORDER BY leg", args).fetchall()]

    # ---------------------------------------------------------------- swiece
    def _bars_all_three(self):
        """Wszystkie trzy nogi wypelniaja sie, kazda na innej swiecy.

        LONG: aktywacja `high >= 101`, fill `low <= entry`.
          b0: brak aktywacji,
          b1: high 102 (aktywacja) + low 99.6 -> fill L1 (100) i L2 (99),
          b2: low 97.9 -> fill L3 (98),
          b3: spokojna swieca (nic nie zamyka).
        """
        return [
            bar(self.now, 100.2, 100.5, 99.8, 100.1),
            bar(self.now + H, 100.1, 102.0, 98.9, 101.5),
            bar(self.now + 2 * H, 101.5, 101.8, 97.9, 98.5),
            bar(self.now + 3 * H, 98.5, 100.2, 98.4, 99.9),
        ]

    def _bars_l1_only(self):
        """Tylko L1 sie wypelnia (L2/L3 leza glebiej i nie zostaly dotkniete)."""
        return [
            bar(self.now, 100.2, 100.5, 99.8, 100.1),
            bar(self.now + H, 100.1, 102.0, 99.6, 101.5),
            bar(self.now + 2 * H, 101.5, 102.0, 99.3, 100.4),
        ]


class TestBezZmianPrzyLadderN1(LadderBase):
    """T1 — LADDER_N=1: zachowanie sprzed karty (zero zmian)."""

    LADDER_N = None

    def test_jedna_pozycja_bez_drabinki(self):
        oid = self._t2()
        self.bars = self._bars_all_three()
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        rows = self._rows(oid)
        self.assertEqual(len(rows), 1)
        p = rows[0]
        self.assertIsNone(p["ladder_id"])
        self.assertIsNone(p["ladder_leg"])
        self.assertIsNone(p["risk_pct"])
        self.assertAlmostEqual(float(p["entry"]), 100.0)
        # stary sizing: 2 % notional (PAPER_MAX_SIZE_PCT), bez risk_pct / dystansu
        self.assertAlmostEqual(float(p["size_pct"]), 2.0)
        self.assertEqual(self._legs(), [], "rejestr nog musi byc pusty")
        # log bez linii drabinki
        self.assertFalse([x for x in self.logs if "drabinka" in x], self.logs)

    def test_indeks_unikalny_dalej_blokuje_duplikat(self):
        """T7 — (token, COALESCE(ladder_leg,0)) dalej pilnuje 1 otwartej/token."""
        oid = self._t2()
        self.bars = self._bars_all_three()
        self._open()
        self.assertEqual(len(self._rows(oid)), 1)
        import sqlite3
        with self.assertRaises(sqlite3.IntegrityError):
            self.con.execute(
                "INSERT INTO paper_positions (obs_id, token, tf, side, entry,"
                " opened_ts) VALUES (1,'BTC','1h','LONG',100.0,?)", (T0,))


class TestDrabinka(LadderBase):
    """T2-T6 — LADDER_N=3: trzy osobne pozycje z jednego setupu."""

    LADDER_N = "3"

    def test_t2_trzy_nogi_wlasne_entry_ryzyko_notional(self):
        oid = self._t2()
        self.bars = self._bars_all_three()
        out = self._open()
        self.assertEqual(out["ladder_n"], 3, out)
        rows = self._rows(oid)
        self.assertEqual(len(rows), 3, rows)
        by_leg = {int(r["ladder_leg"]): r for r in rows}
        self.assertEqual(sorted(by_leg), [1, 2, 3])
        # jeden setup = jeden ladder_id
        self.assertEqual({r["ladder_id"] for r in rows}, {str(oid)})
        # wlasne poziomy: plan (100) / POI distal (99) / 0.5*ATR_1d glebiej (98)
        self.assertAlmostEqual(float(by_leg[1]["entry"]), 100.0)
        self.assertAlmostEqual(float(by_leg[2]["entry"]), 99.0)
        self.assertAlmostEqual(float(by_leg[3]["entry"]), 98.0)
        # TEN SAM SL strukturalny z planu
        self.assertEqual({float(r["sl"]) for r in rows}, {97.0})
        self.assertEqual({float(r["risk_sl"]) for r in rows}, {97.0})
        # malejace ryzyko: 50/30/20 % z 1.5 % budzetu setupu
        self.assertAlmostEqual(float(by_leg[1]["risk_pct"]), 0.75, places=4)
        self.assertAlmostEqual(float(by_leg[2]["risk_pct"]), 0.45, places=4)
        self.assertAlmostEqual(float(by_leg[3]["risk_pct"]), 0.30, places=4)
        self.assertAlmostEqual(sum(float(r["risk_pct"]) for r in rows), 1.5,
                               places=4)
        # notional per noga = risk_pct / |entry-SL| * 100
        for leg, r in by_leg.items():
            dist = abs(float(r["entry"]) - float(r["sl"])) / float(r["entry"]) * 100
            self.assertAlmostEqual(float(r["size_pct"]),
                                   float(r["risk_pct"]) / dist * 100, places=3,
                                   msg="notional nogi %d" % leg)
        # wlasny bar wypelnienia per noga (L1/L2 na b1, L3 na b2)
        self.assertEqual(int(by_leg[1]["opened_ts"]), self.now + H)
        self.assertEqual(int(by_leg[2]["opened_ts"]), self.now + H)
        self.assertEqual(int(by_leg[3]["opened_ts"]), self.now + 2 * H)
        # rejestr nog: wszystkie wypelnione, z RR liczonym z WLASNEGO entry
        legs = self._legs(oid)
        self.assertEqual([lg["leg"] for lg in legs], [1, 2, 3])
        self.assertEqual({lg["status"] for lg in legs}, {"filled"})
        rr1 = (106.0 - 100.0) / abs(100.0 - 97.0)
        rr3 = (106.0 - 98.0) / abs(98.0 - 97.0)
        self.assertAlmostEqual(float(legs[0]["rr"]), rr1, places=4)
        self.assertAlmostEqual(float(legs[2]["rr"]), rr3, places=4)
        self.assertGreater(float(legs[2]["rr"]), float(legs[0]["rr"]),
                           "glebsza noga ma lepszy RR przy tym samym SL")
        # log drabinki
        self.assertTrue([x for x in self.logs if "drabinka LADDER_N=3" in x],
                        self.logs)

    def test_t3_guard_na_poziomie_setupu(self):
        """Trzy nogi tego samego setupu przechodza, drugi setup tokenu — nie."""
        oid1 = self._t2()
        self.bars = self._bars_all_three()
        out1 = self._open()
        self.assertEqual(out1["opened"], 3, out1)
        # ta sama trojka T2 (inna obserwacja, ta sama geometria) — nie wchodzi
        oid2 = self._t2(ts=self.now + H)
        out2 = self._open(now=self.end + H)
        self.assertEqual(out2["opened"], 0, out2)
        self.assertEqual(out2["reasons"].get("token juz otwarty"), 1, out2)
        self.assertEqual(self._rows(oid2), [])
        # ...a trzy nogi pierwszego setupu nadal zyja (guard ich nie ubil)
        self.assertEqual(len([r for r in self._rows(oid1)
                              if r["closed_ts"] is None]), 3)
        dec = self.con.execute(
            "SELECT decision, reason FROM paper_decisions WHERE obs_id=?"
            " ORDER BY id DESC LIMIT 1", (oid2,)).fetchone()
        self.assertEqual(dec["decision"], "skip")
        self.assertEqual(dec["reason"], "token juz otwarty")

    def test_t4_noga_glebiej_w_pozniejszym_przebiegu(self):
        """L2 wypelnia sie PO wypelnieniu L1 (obs poza selektorem) — fill pass."""
        oid = self._t2()
        bars1 = self._bars_l1_only()
        out1 = self._open(bars=bars1)
        self.assertEqual(out1["opened"], 1, out1)
        rows = self._rows(oid)
        self.assertEqual([int(r["ladder_leg"]) for r in rows], [1])
        legs = {lg["leg"]: lg for lg in self._legs(oid)}
        self.assertEqual(legs[2]["status"], "pending")
        self.assertEqual(legs[3]["status"], "pending")
        # kolejny przebieg: cena doszla do L2 (99), L3 (98) jeszcze nie
        bars2 = bars1 + [bar(self.now + 3 * H, 100.4, 100.6, 98.9, 99.2)]
        out2 = self._open(bars=bars2, now=self.end + H)
        self.assertEqual(out2["opened"], 1, out2)
        legs = {lg["leg"]: lg for lg in self._legs(oid)}
        self.assertEqual(legs[2]["status"], "filled")
        self.assertEqual(legs[3]["status"], "pending")
        rows = self._rows(oid)
        self.assertEqual(sorted(int(r["ladder_leg"]) for r in rows), [1, 2])
        # po oknie planu L3 zostaje 'unfilled' z powodem
        out3 = self._open(bars=bars2, now=self.now + 60 * H)
        legs = {lg["leg"]: lg for lg in self._legs(oid)}
        self.assertEqual(legs[3]["status"], "unfilled")
        self.assertIn("TTL", str(legs[3]["reason"]))
        # fill rate per noga z rejestru: L1 1/1, L2 1/1, L3 0/1
        st = self.RO.paper_leg_stats(self.con)
        fr = {x["leg"]: x["fill_rate"] for x in st["legs"]}
        self.assertEqual(fr[1], 100.0)
        self.assertEqual(fr[2], 100.0)
        self.assertEqual(fr[3], 0.0)
        self.assertEqual(st["weights"], [0.5, 0.3, 0.2])

    def test_t5_niezalezne_zamkniecie_i_r_per_noga(self):
        oid = self._t2()
        bars = self._bars_all_three()
        self._open(bars=bars)
        # cena spada pod SL 97 — kazda noga zamyka sie wlasnym R
        bars2 = bars + [bar(self.now + 4 * H, 99.0, 99.2, 96.5, 96.8)]
        out = self.RO.paper_manage(self.con, self.end + H,
                                   bars_fn=self._bars_fn(bars2), funding={})
        self.assertEqual(out["closed"], 3, out)
        rows = self._rows(oid)
        self.assertEqual(len(rows), 3)
        rs = {}
        for r in rows:
            self.assertIsNotNone(r["closed_ts"], r)
            self.assertEqual(RO._exit_label(r["exit_reason"]), "sl")
            rs[int(r["ladder_leg"])] = float(r["r_multiple"])
        # R liczone z WLASNEGO entry -> rozne dla kazdej nogi, kazde ok. -1
        for leg, r in rs.items():
            self.assertAlmostEqual(r, -1.0, delta=0.15, msg="R nogi %d" % leg)
        self.assertNotAlmostEqual(rs[1], rs[3], places=3)

    def test_t5b_odnoga_tp1_niesie_ladder(self):
        """TP1 polowy close: wiersz odnogi musi znac swoja noge drabinki."""
        oid = self._t2()
        bars = self._bars_all_three()
        self._open(bars=bars)
        # cena dochodzi do TP1 (106) — kazda noga: 50 % na TP1 + reszta na BE
        bars2 = bars + [bar(self.now + 4 * H, 99.9, 106.5, 99.5, 106.0)]
        out = self.RO.paper_manage(self.con, self.end + H,
                                   bars_fn=self._bars_fn(bars2), funding={})
        self.assertEqual(out["partial"], 3, out)
        rows = self._rows(oid)
        self.assertEqual(len(rows), 6, "3 nogi x (tp1 + reszta)")
        tp1 = [r for r in rows if r["leg"] == "tp1"]
        self.assertEqual(sorted(int(r["ladder_leg"]) for r in tp1), [1, 2, 3])
        self.assertEqual({r["ladder_id"] for r in tp1}, {str(oid)})
        for r in tp1:
            self.assertIsNotNone(r["risk_pct"])
        # kazda reszta zyje dalej na BE z ta sama noga drabinki
        rest = [r for r in rows if r["leg"] == "rest"]
        self.assertEqual(sorted(int(r["ladder_leg"]) for r in rest), [1, 2, 3])

    def test_t6_statystyki_per_noga(self):
        oid = self._t2()
        bars = self._bars_all_three()
        self._open(bars=bars)
        bars2 = bars + [bar(self.now + 4 * H, 99.0, 99.2, 96.5, 96.8)]
        self.RO.paper_manage(self.con, self.end + H,
                             bars_fn=self._bars_fn(bars2), funding={})
        st = self.RO.paper_stats(self.con)
        self.assertIn("per_leg", st)
        per = st["per_leg"]
        self.assertTrue(per["enabled"])
        self.assertEqual(per["ladder_n"], 3)
        legs = {x["leg"]: x for x in per["legs"]}
        self.assertEqual(sorted(legs), [1, 2, 3])
        for leg in (1, 2, 3):
            self.assertEqual(legs[leg]["filled"], 1, legs[leg])
            self.assertEqual(legs[leg]["fill_rate"], 100.0)
            self.assertEqual(legs[leg]["closed"], 1)
            self.assertIsNotNone(legs[leg]["avg_r"])
            self.assertAlmostEqual(legs[leg]["avg_risk_pct"],
                                   {1: 0.75, 2: 0.45, 3: 0.30}[leg], places=4)

    def test_t8_noga_poza_sl_nie_powstaje(self):
        """0.5*ATR_1d potrafi wypasc ZA SL — wtedy noga jest 'invalid'."""
        RO = self.RO
        RO._ATR1D_CACHE["BTC"] = 10.0     # krok 5.0 -> L3 = 99 - 5 = 94 < SL 97
        oid = self._t2()
        self.bars = self._bars_all_three()
        self._open()
        legs = {lg["leg"]: lg for lg in self._legs(oid)}
        self.assertEqual(legs[1]["status"], "filled")
        self.assertEqual(legs[3]["status"], "invalid")
        self.assertIn("geometria", str(legs[3]["reason"]))
        self.assertEqual(sorted(int(r["ladder_leg"]) for r in self._rows(oid)),
                         [1, 2])

    def test_t10_atr_1d_czyta_tablice_numpy(self):
        """ATR_1d musi dzialac na tablicy numpy (load_candles), nie tylko liscie.

        Regresja: `if a:` na tablicy numpy rzuca
        `ValueError: truth value of an array ... is ambiguous` — na tym
        wywalil sie pierwszy raport geometrii na PROD.
        """
        try:
            import numpy as np
        except ImportError:
            self.skipTest("brak numpy w tym interpreterze")
        n = 40
        rows = []
        for i in range(n):
            o = 100.0 + i
            rows.append([T0 + i * 86400_000, o, o + 3.0, o - 3.0, o + 1.0, 1.0, 0])
        arr = np.array(rows, dtype=float)
        orig = self.RO.SRC.load_candles
        self.RO.SRC.load_candles = lambda token, tf: arr
        try:
            self.RO._ATR1D_CACHE.clear()
            atr = self.RO._atr_1d("BTC")
        finally:
            self.RO.SRC.load_candles = orig
        self.assertIsNotNone(atr)
        self.assertAlmostEqual(float(atr), 6.0, places=6)   # TR = high-low = 6

    def test_t9_dry_run_nic_nie_zapisuje(self):
        oid = self._t2()
        self.bars = self._bars_all_three()
        out = self._open(dry_run=True)
        self.assertEqual(out["ladder_setups"], 1, out)
        self.assertEqual(self._rows(), [])
        self.assertEqual(self._legs(), [])
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_decisions").fetchone()[0], 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
