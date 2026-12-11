#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_paper_tracks.py — KARTA t_c718addd: DWIE SCIEZKI PAPER TRADINGU.

Co sprawdzamy (i dlaczego):
  * T1  `paper_review_sync` kolejkuje propozycje T2 (PLAN/WAIT + geometria
        + rr>=2) jako `paper_orders.pending_review` i NIC NIE OTWIERA —
        brak wiersza w `paper_positions` dopoki PM nie zatwierdzi.
  * T2  Bramki propozycji sa TE SAME co w `paper_open`: brak planu, plan
        nieaktywny, rr<2, SUPERSEDED — z jawnym powodem, nie cichym skipem.
  * T3  POST-ONLY: zatwierdzenie z cena po zlej stronie limitu (LONG: entry
        >= cena) jest odrzucane jako `post_only_cross` — wejscie byloby
        takerem. Zlecenie NIE tworzy pozycji.
  * T4  Poprawne zatwierdzenie => `pending_fill`, a wypelnienie nastepuje na
        pierwszej DOMKNIETEJ swiecy, ktorej knot dotknie limitu. Powstaje
        `paper_positions` z `track='artem_reviewed'`, zlecenie -> `filled`
        z `position_id`, a `paper_decisions` niesie `track`.
  * T5  Obie sciezki zyja ROWNOLEGLE na tym samym tokenie (indeks uniq jest
        per `track`), a statystyki per sciezka licza sie osobno.
  * T6  Korekta PM (poziomy inne niz plan) jest respektowana: wypelnienie
        liczy sie z `entry` zlecenia, `risk_sl` = skorygowany SL.
  * T7  Po oknie planu (`expires_ts`) zlecenie bez fillu -> `expired`.

Uruchomienie: `cd observations && python3 -m pytest test_paper_tracks.py -v`
(bez pytest: `python3 test_paper_tracks.py -v`).
"""
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import observations_db as ODB          # noqa: E402
import plan_core as PC                 # noqa: E402
import run_observations as RO         # noqa: E402

H = 3600_000
T0 = 1_700_000_000_000


def bar(ts, o, h, l, c, v=1.0):
    return [int(ts), float(o), float(h), float(l), float(c), float(v)]


class TracksBase(unittest.TestCase):
    """Fixture: LONG BTC 1h z geometria planu, swiece podawane z reki."""

    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(self.path)
        self.con = ODB.open_db(self.path)
        RO.paper_init(self.con)
        self._env = {k: os.environ.get(k) for k in
                     ("PAPER_AUTOTRADE", "LADDER_N", "PAPER_REVIEW_QUEUE",
                      "PAPER_REVIEW_TRADE")}
        os.environ["PAPER_AUTOTRADE"] = "on"
        os.environ.pop("LADDER_N", None)
        os.environ.pop("PAPER_REVIEW_QUEUE", None)   # domyslnie ON
        # Karta t_4c158a63 §5: domyslnie tor 'artem_reviewed' NIE handluje.
        # Testy mechaniki tej sciezki (post-only, fill, korekta) swiadomie
        # wlaczaja go flagą, zeby nadal mierzyc to, co mierzyly — a stan
        # domyslny ma wlasny test (`test_tor_artem_reviewed_nie_handluje_...`).
        os.environ["PAPER_REVIEW_TRADE"] = "on"
        self.now = T0
        self.logs = []
        self._log = RO.log
        RO.log = self.logs.append
        self.bars = []

    def tearDown(self):
        RO.log = self._log
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.con.close()
        for suf in ("", "-wal", "-shm"):
            p = self.path + suf
            if os.path.exists(p):
                os.unlink(p)

    # ------------------------------------------------------------------ fixture
    def _plan(self, ts=None, **kw):
        ts = self.now if ts is None else ts
        p = {
            "entry": 100.0,          # V2 = wejscie limitowe
            "entry_trigger": 101.0,  # V1 = aktywacja
            "sl": 97.0,
            "tp1": 106.0, "tp2": 110.0,
            "variant": "v2", "rr": 2.0, "state": "WAIT",
            "plan_run_id": 29, "plan_ts": ts - H,
            "plan_expires_ts": ts + 40 * H,
        }
        p.update(kw)
        return p

    def _ctx(self, ts=None, **plan_kw):
        plan = self._plan(ts, **plan_kw)
        return {
            "tier": "T2", "plan_state": PC.normalize_state(plan.get("state")),
            "plan": plan,
            "entry": plan.get("entry"), "sl": plan.get("sl"),
            "tp1": plan.get("tp1"), "tp2": plan.get("tp2"),
            "entry_trigger": plan.get("entry_trigger"),
            "plan_variant": plan.get("variant"), "plan_ts": plan.get("plan_ts"),
            "plan_expires_ts": plan.get("plan_expires_ts"),
            "engine": "ichimoku_rsi",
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

    def _sync(self, now=None, dry_run=False):
        return RO.paper_review_sync(self.con, self.end if now is None else now,
                                    dry_run=dry_run)

    def _fill(self, now=None, bars=None, dry_run=False):
        return RO.paper_orders_fill(
            self.con, self.end if now is None else now,
            bars_fn=self._bars_fn(bars), funding={}, dry_run=dry_run)

    def _orders(self):
        return [dict(r) for r in self.con.execute(
            "SELECT * FROM paper_orders ORDER BY id").fetchall()]

    def _rows(self, track=None):
        sql = "SELECT * FROM paper_positions"
        args = ()
        if track:
            sql += " WHERE COALESCE(track,'auto')=?"
            args = (track,)
        return [dict(r) for r in self.con.execute(
            sql + " ORDER BY id", args).fetchall()]

    def _approve(self, order_id, entry, sl, tp1, tp2, ts=None, by="artem"):
        """To samo, co robi POST /api/v1/paper/review/:id (action=approve)."""
        ts = self.now if ts is None else ts
        self.con.execute(
            "UPDATE paper_orders SET status='approved', entry=?, sl=?, tp1=?,"
            " tp2=?, rr=?, reviewed_ts=?, reviewed_by=? WHERE id=?",
            (entry, sl, tp1, tp2, RO._paper_rr_entry(entry, sl, tp1), ts, by,
             int(order_id)))
        self.con.commit()

    def _pos(self, token="BTC", track="auto", obs_id=None, ts=None):
        """Otwarta pozycja w `paper_positions` (to samo, co robi executor)."""
        ts = self.now if ts is None else ts
        cur = self.con.execute(
            "INSERT INTO paper_positions (obs_id, token, tf, side, entry, sl,"
            " tp1, tp2, size_pct, opened_ts, exit_reason, risk_sl, leg, track,"
            " context_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (int(obs_id or 0), token, "1h", "LONG", 100.0, 97.0, 106.0, 110.0,
             0.1, int(ts), "OPEN:entry=auto;act=0", 97.0, "entry", track,
             "{}"))
        self.con.commit()
        return int(cur.lastrowid)

    def _queued(self, **kw):
        """Obserwacja T2 -> wpis w kolejce; zwraca id zlecenia."""
        self._t2(**kw)
        self._sync()
        return self._orders()[0]["id"]

    @property
    def end(self):
        return self.now + 6 * H


class TestKolejkaPrzegladu(TracksBase):
    """T1/T2 — kolejkowanie propozycji i bramki (nic nie otwiera)."""

    def test_kolejkuje_i_nie_otwiera(self):
        oid = self._t2()
        out = self._sync()
        self.assertEqual(out["queued"], 1, out)
        self.assertEqual(out["skipped"], 0, out)
        orders = self._orders()
        self.assertEqual(len(orders), 1)
        o = orders[0]
        self.assertEqual(o["status"], "pending_review")
        self.assertEqual(o["track"], "artem_reviewed")
        self.assertEqual(int(o["obs_id"]), int(oid))
        self.assertAlmostEqual(float(o["entry"]), 100.0)
        self.assertAlmostEqual(float(o["plan_entry"]), 100.0)
        self.assertAlmostEqual(float(o["sl"]), 97.0)
        self.assertAlmostEqual(float(o["tp1"]), 106.0)
        self.assertAlmostEqual(float(o["rr"]), 2.0)      # (106-100)/(100-97)
        self.assertEqual(o["engine"], "ichimoku_rsi")
        self.assertIsNotNone(o["expires_ts"])
        self.assertEqual(self._rows(), [],
                         "kolejka NIE moze otwierac pozycji bez decyzji PM")

    def test_idempotencja_i_jeden_wpis_na_token(self):
        self._t2()
        self._sync()
        # powtorka przebiegu nie dubluje wpisu (UNIQUE(obs_id))
        self.assertEqual(self._sync()["queued"], 0)
        self.assertEqual(len(self._orders()), 1)
        # druga obserwacja tego samego tokena nie tworzy drugiego wpisu
        self._t2(tf="3h")
        out = self._sync()
        self.assertEqual(out["queued"], 0, out)
        self.assertEqual(out["reasons"].get("token juz w kolejce"), 1, out)
        self.assertEqual(len(self._orders()), 1)

    def test_bramki_z_jawnym_powodem(self):
        self._t2(token="AAA")
        self._t2(token="BBB", state="NO_PLAN")
        # LONG ze SL NAD wejsciem = geometria niespojna (bramka Z2)
        self._t2(token="CCC", sl=101.0)
        out = self._sync()
        self.assertEqual(out["queued"], 1, out)
        self.assertEqual(out["skipped"], 2, out)
        self.assertIn("plan nieaktywny (state=NO_PLAN)", out["reasons"], out)
        self.assertIn(PC.GEOMETRY_BAD, out["reasons"], out)
        tokens = [o["token"] for o in self._orders()]
        self.assertEqual(tokens, ["AAA"])

    def test_flaga_wylacza_kolejke(self):
        os.environ["PAPER_REVIEW_QUEUE"] = "off"
        self._t2()
        out = self._sync()
        self.assertFalse(out["enabled"])
        self.assertEqual(out["queued"], 0)
        self.assertEqual(self._orders(), [])


class TestPostOnly(TracksBase):
    """T3/T4/T6/T7 — zlecenie limit post-only: przeciecie, fill, korekta, TTL."""

    def _queued(self, **kw):
        self._t2(**kw)
        self._sync()
        return self._orders()[0]["id"]

    def test_post_only_cross_odrzuca(self):
        oid = self._queued()
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)
        # cena W CHWILI DECYZJI (close ostatniej swiecy domknietej przed
        # reviewed_ts) = 99 => limit kupna 100 bylby powyzej rynku => taker,
        # wiec post-only musi odrzucic.
        bars = [bar(self.now - H, 100.2, 100.4, 98.8, 99.0),
                bar(self.now, 100.2, 100.4, 98.8, 99.0)]
        out = self._fill(now=self.now + H, bars=bars)
        self.assertEqual(out["post_only_cross"], 1, out)
        o = self._orders()[0]
        self.assertEqual(o["status"], "rejected")
        self.assertIn("post_only_cross", o["reason"])
        self.assertEqual(self._rows(), [])
        dec = [dict(r) for r in self.con.execute(
            "SELECT * FROM paper_decisions").fetchall()]
        self.assertTrue(any(d["reason"] == "post_only_cross" for d in dec), dec)
        self.assertTrue(all(d["track"] == "artem_reviewed" for d in dec), dec)

    def test_fill_maker_i_pozycja_w_sciezce(self):
        oid = self._queued()
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)
        # 1. przebieg: cena z chwili decyzji (100.5) NAD limitem 100
        # -> zlecenie staje jako maker (pending_fill), bez pozycji
        bars = [bar(self.now - H, 100.2, 100.6, 100.1, 100.5)]
        out = self._fill(now=self.now, bars=bars)
        self.assertEqual(out["waiting"], 1, out)
        self.assertEqual(self._orders()[0]["status"], "pending_fill")
        self.assertEqual(self._rows(), [], "post-only czeka na dotkniecie limitu")
        # 2. przebieg: kolejna swieca schodzi do 99.9 -> fill na limicie 100
        bars += [bar(self.now, 100.5, 100.7, 99.9, 100.2),
                 bar(self.now + H, 100.2, 101.0, 100.0, 100.8)]
        out = self._fill(now=self.now + 2 * H, bars=bars)
        self.assertEqual(out["filled"], 1, out)
        o = self._orders()[0]
        self.assertEqual(o["status"], "filled")
        self.assertIsNotNone(o["position_id"])
        self.assertEqual(int(o["filled_ts"]), self.now)
        rows = self._rows("artem_reviewed")
        self.assertEqual(len(rows), 1, rows)
        p = rows[0]
        self.assertEqual(p["track"], "artem_reviewed")
        self.assertAlmostEqual(float(p["entry"]), 100.0)
        self.assertAlmostEqual(float(p["sl"]), 97.0)
        self.assertAlmostEqual(float(p["risk_sl"]), 97.0)
        self.assertEqual(int(p["opened_ts"]), self.now)
        self.assertIn("pm_review", p["exit_reason"])
        self.assertEqual(p["closed_ts"], None)
        dec = [dict(r) for r in self.con.execute(
            "SELECT decision, track, detail FROM paper_decisions").fetchall()]
        self.assertTrue(any(d["decision"] == "open"
                            and d["track"] == "artem_reviewed" for d in dec), dec)

    def test_korekta_pm_jest_respektowana(self):
        oid = self._queued()
        # PM przesuwa entry glebiej (99.0) i zaweza SL (97.5), TP1 105
        self._approve(oid, 99.0, 97.5, 105.0, 110.0)
        bars = [bar(self.now - H, 100.2, 100.6, 99.8, 100.4),
                 bar(self.now, 100.4, 100.5, 100.0, 100.2)]
        self._fill(now=self.now, bars=bars)                     # tylko post-only
        # dopiero TA swieca schodzi do skorygowanego limitu 99.0
        bars += [bar(self.now + H, 100.2, 100.3, 98.9, 99.5)]
        out = self._fill(now=self.now + 2 * H, bars=bars)
        self.assertEqual(out["filled"], 1, out)
        p = self._rows("artem_reviewed")[0]
        self.assertAlmostEqual(float(p["entry"]), 99.0)
        self.assertAlmostEqual(float(p["sl"]), 97.5)
        self.assertAlmostEqual(float(p["tp1"]), 105.0)
        self.assertEqual(int(p["opened_ts"]), self.now + H)

    def test_expiry_po_oknie_planu(self):
        oid = self._queued(plan_expires_ts=None)   # wyliczone z plan_ts + 40 barow
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)
        o = self._orders()[0]
        bars = [bar(self.now - H, 100.2, 100.6, 100.1, 100.5)]
        out = self._fill(now=int(o["expires_ts"]) + H, bars=bars)
        self.assertEqual(out["expired"], 1, out)
        self.assertEqual(self._orders()[0]["status"], "expired")
        self.assertEqual(self._rows(), [])

    def test_sizing_w_obrębie_sciezki(self):
        oid = self._queued()
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)
        bars = [bar(self.now - H, 100.2, 100.6, 100.1, 100.5),
                 bar(self.now, 100.5, 100.6, 100.2, 100.4),
                 bar(self.now + H, 100.4, 100.5, 99.8, 100.1)]
        self._fill(now=self.now, bars=bars)
        self._fill(now=self.now + 2 * H, bars=bars)
        p = self._rows("artem_reviewed")[0]
        # pierwsza pozycja sciezki => 2.0 % notional (PAPER_MAX_SIZE_PCT)
        self.assertAlmostEqual(float(p["size_pct"]), 2.0, places=4)


class TestBugfixFillScan(TracksBase):
    """Karta t_77ecf736 — trzy defekty sciezki 'artem_reviewed'.

    B1  swieca domknieta PO decyzji PM wypelnia limit (stary kod ustawial
        `fill_scan_ts` na ostatnia swieca skanu i ta swieca wypadala z okna),
    B2  `fill_scan_ts` jest ustawiane przy uzbrojeniu (nie zostaje NULL),
    B3  `plan_state='SUPERSEDED'` obserwacji zrodlowej nie blokuje fillu,
    B4  luka przez SL przed wejsciem => zlecenie `cancelled` z czytelnym powodem,
    B5  post-only liczony z ceny PRZED decyzja: pozniejszy ruch przez limit to
        wypelnienie, nie `post_only_cross` (scenariusz order#59 ZEC).
    """

    def test_b1_fill_na_swiecy_domknietej_po_zatwierdzeniu(self):
        oid = self._queued()
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)      # reviewed_ts=now
        bars = [bar(self.now - H, 100.2, 100.5, 99.9, 100.4),   # cena przed decyzja
                bar(self.now, 100.4, 100.6, 99.5, 100.1)]       # domknieta po, dotyka 100
        out = self._fill(now=self.now + H, bars=bars)
        self.assertEqual(out["filled"], 1, out)
        o = self._orders()[0]
        self.assertEqual(o["status"], "filled")
        self.assertEqual(int(o["filled_ts"]), self.now)
        self.assertIsNotNone(o["position_id"])

    def test_b2_fill_scan_ts_przy_uzbrojeniu(self):
        oid = self._queued()
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)
        bars = [bar(self.now - H, 100.2, 100.5, 99.9, 100.4)]
        out = self._fill(now=self.now, bars=bars)
        self.assertEqual(out["filled"], 0, out)
        o = self._orders()[0]
        self.assertEqual(o["status"], "pending_fill")
        self.assertIsNotNone(o["fill_scan_ts"], "fill_scan_ts nie moze zostac NULL")
        self.assertEqual(int(o["fill_scan_ts"]), int(o["reviewed_ts"]))

    def test_b3_superseded_nie_blokuje_fillu(self):
        oid = self._t2()
        self._sync()
        order_id = self._orders()[0]["id"]
        # silnik wystawil nowsza obserwacje tego setupu -> SUPERSEDED
        row = self.con.execute(
            "SELECT context_json FROM observations WHERE id=?", (int(oid),)).fetchone()
        ctx = json.loads(row[0])
        ctx["plan_state"] = "SUPERSEDED"
        ctx["plan"]["state"] = "NO_PLAN"
        self.con.execute("UPDATE observations SET context_json=? WHERE id=?",
                         (json.dumps(ctx), int(oid)))
        self.con.commit()
        self._approve(order_id, 100.0, 97.0, 106.0, 110.0)
        bars = [bar(self.now - H, 100.2, 100.5, 99.9, 100.4),
                bar(self.now, 100.4, 100.6, 99.5, 100.1)]
        out = self._fill(now=self.now + H, bars=bars)
        self.assertEqual(out["filled"], 1, out)
        rows = self._rows("artem_reviewed")
        self.assertEqual(len(rows), 1, rows)
        self.assertEqual(int(rows[0]["obs_id"]), int(oid))

    def test_b4_luka_przez_sl_uniewaznia_zlecenie(self):
        oid = self._queued()
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)          # LONG
        bars = [bar(self.now - H, 100.2, 100.5, 99.9, 100.4),
                bar(self.now, 95.0, 95.2, 94.8, 95.1)]          # otwarcie PONIZEJ SL
        out = self._fill(now=self.now + H, bars=bars)
        self.assertEqual(out["invalidated"], 1, out)
        o = self._orders()[0]
        self.assertEqual(o["status"], "cancelled")
        self.assertIn("sl_przed_wejściem", o["reason"])
        self.assertIn("open=95", o["reason"])
        self.assertEqual(self._rows(), [])
        dec = [dict(r) for r in self.con.execute(
            "SELECT decision, reason FROM paper_decisions").fetchall()]
        self.assertTrue(any(d["reason"] == "sl_przed_wejściem" for d in dec), dec)

    def test_b5_post_only_z_ceny_przed_decyzja(self):
        # SHORT (scenariusz order#59 ZEC): limit 100 NAD rynkiem 99 = maker,
        # a pozniejszy wzrost ceny przez limit to WYPELNIENIE.
        self._t2(direction="SHORT", entry=100.0, entry_trigger=99.0,
                 sl=103.0, tp1=94.0, tp2=90.0)
        self._sync()
        order_id = self._orders()[0]["id"]
        self._approve(order_id, 100.0, 103.0, 94.0, 90.0)
        bars = [bar(self.now - H, 99.2, 99.5, 98.9, 99.0),      # cena przed decyzja
                bar(self.now, 99.5, 101.0, 99.4, 100.8)]        # szczyt 101 >= limit 100
        out = self._fill(now=self.now + H, bars=bars)
        self.assertEqual(out["post_only_cross"], 0, out)
        self.assertEqual(out["filled"], 1, out)
        p = self._rows("artem_reviewed")[0]
        self.assertAlmostEqual(float(p["entry"]), 100.0)
        self.assertEqual(int(p["opened_ts"]), self.now)



class TestObieSciezkiRowolegle(TracksBase):
    """T5 — wspolny silnik/schemat, osobne statystyki, JEDNA ekspozycja per token.

    Karta t_4c158a63 §2 zmienila regule: do 01.12.2026 ten test dowodzil, ze
    obie sciezki moga stac ROWNOLEGLE na tym samym tokenie (dwie ekspozycje na
    jeden setup). To bylo zrodlem dubletu z kolejki — teraz token moze miec
    TYLKO JEDNA otwarta pozycje w portfelu, niezaleznie od toru. Tor
    'artem_reviewed' nie jest drugim torem handlowym, wiec jego zlecenie na
    zajetym tokenie jest anulowane.
    """

    def test_auto_i_reviewed_nie_stoja_rownolegle_na_tym_samym_tokenie(self):
        oid = self._t2()
        self._sync()
        order_id = self._orders()[0]["id"]
        # sciezka 'auto' otwiera z TEJ SAMEJ obserwacji (aktywacja 101 -> fill 100)
        bars = [bar(self.now, 100.2, 100.5, 99.8, 100.1),
                bar(self.now + H, 100.1, 102.0, 98.9, 101.5)]
        auto = RO.paper_open(self.con, self.now + 2 * H, limit=None,
                             dry_run=False, bars_fn=self._bars_fn(bars),
                             funding={})
        self.assertEqual(auto["opened"], 1, auto)
        self.assertEqual(len(self._rows("auto")), 1)
        # ... a reviewed NIE wchodzi drugi raz na zajety token (hard-guard §2)
        self._approve(order_id, 100.0, 97.0, 106.0, 110.0)
        bars2 = [bar(self.now - H, 100.2, 100.5, 99.9, 100.4),   # cena przed decyzja
                 bar(self.now + 2 * H, 101.5, 101.8, 101.4, 101.6),
                 bar(self.now + 3 * H, 101.6, 101.8, 101.2, 101.4),
                 bar(self.now + 4 * H, 101.4, 101.5, 100.1, 100.2),
                 bar(self.now + 5 * H, 100.2, 100.3, 99.5, 99.8)]
        self._fill(now=self.now, bars=bars2)             # post-only -> pending_fill
        fill = self._fill(now=self.now + 6 * H, bars=bars2)   # guard zamiast fillu
        self.assertEqual(fill["filled"], 0, fill)
        self.assertGreaterEqual(fill["cancelled"], 1, fill)
        self.assertEqual(len(self._rows("artem_reviewed")), 0)
        self.assertEqual(len(self._rows()), 1,
                         "token = JEDNA ekspozycja, niezaleznie od toru")
        self.assertIn("pozycje auto",
                      str(self.con.execute(
                          "SELECT reason FROM paper_orders WHERE id=?",
                          (int(order_id),)).fetchone()[0]))
        st = RO.paper_track_stats(self.con)
        tracks = {t["track"]: t for t in st["tracks"]}
        # Karta t_5e1d1455: tor pomiarowy `pm_levels` jest ZAWSZE na
        # liscie (notional_virtual) — inaczej API i log mowia co innego.
        self.assertEqual(set(tracks),
                         {"auto", "artem_reviewed", "pm_levels"})
        self.assertTrue(tracks["pm_levels"]["notional_virtual"])
        self.assertFalse(tracks["auto"].get("notional_virtual"))
        self.assertEqual(tracks["auto"]["open"], 1)
        self.assertEqual(tracks["artem_reviewed"]["open"], 0)
        self.assertEqual(st["orders"].get("filled") or 0, 0)
        self.assertFalse(st["review_queue_enabled"] is None)

    def test_obie_sciezki_zyja_na_ROZNYCH_tokenach(self):
        """Silnik i statystyki per sciezka: dwa tory, dwa tokeny, osobne liczniki."""
        # Pozycje wklada sie tak samo, jak robi to executor (paper_open /
        # paper_orders_fill) — test pilnuje PODZIALU statystyk per tor, nie fillu.
        self._pos(token="AAA", track="auto")
        self._pos(token="BBB", track="artem_reviewed")
        self.assertEqual(len(self._rows("auto")), 1)
        self.assertEqual(len(self._rows("artem_reviewed")), 1)
        self.assertEqual({r["token"] for r in self._rows()}, {"AAA", "BBB"})
        st = RO.paper_track_stats(self.con)
        tracks = {t["track"]: t for t in st["tracks"]}
        self.assertEqual(tracks["auto"]["open"], 1)
        self.assertEqual(tracks["artem_reviewed"]["open"], 1)
        self.assertEqual(tracks["auto"]["total_rows"], 1)
        self.assertEqual(tracks["artem_reviewed"]["total_rows"], 1)

    def test_statystyki_pokazuja_sciezke_bez_danych(self):
        st = RO.paper_track_stats(self.con)
        tracks = {t["track"] for t in st["tracks"]}
        self.assertEqual(tracks, {"auto", "artem_reviewed", "pm_levels"})
        for t in st["tracks"]:
            self.assertEqual(t["closed"], 0)
            self.assertIsNone(t["win_rate"])
            self.assertEqual(t["pnl_sum_pct"], 0.0)


class TestPaperStatsParity(TracksBase):
    """`paper_stats` musi wystawiac ten sam blok `by_track` co API Node."""

    def test_by_track_w_paper_stats(self):
        self._t2()
        self._sync()
        st = RO.paper_stats(self.con)
        self.assertIn("by_track", st)
        tracks = {t["track"] for t in st["by_track"]["tracks"]}
        self.assertEqual(tracks, {"auto", "artem_reviewed", "pm_levels"})
        self.assertIn("correction_value", st)
        self.assertEqual(st["by_track"]["orders"].get("pending_review"), 1)


class TestKorektaPmNaTruieAuto(TracksBase):
    """KARTA t_ce1d64f5 — korekta poziomow PM obowiazuje na torze 'auto'.

    Decyzja PM (01.12.2026): jeden tor handlowy = auto, a jedyna dopuszczona
    ingerencja to KOREKTA geometrii. `context_json.levels_override` musial byc
    czytany przez executora (wczesniej: zero trafien `override` w kodzie
    sciezki auto => korekta dzialala tylko na torze 'artem_reviewed', bo tam
    przepisywal ja backend Node).
    """

    # bars: bar0 bez aktywacji (high 100.5 < trigger 101), bar1 aktywuje
    # (high 102 >= 101) i wypelnia limit (low 98.9 <= entry)
    BARS = None

    def setUp(self):
        super().setUp()
        self.BARS = [bar(self.now, 100.2, 100.5, 99.8, 100.1),
                     bar(self.now + H, 100.1, 102.0, 98.9, 101.5)]

    # ---------------------------------------------------------------- fixture
    def _t2_ovr(self, ovr, token="BTC", tf="1h", direction="LONG", ts=None,
                **plan_kw):
        """Obserwacja T2 z korekta PM w `context_json.levels_override`."""
        ts = self.now if ts is None else ts
        ctx = self._ctx(ts, **plan_kw)
        if ovr is not None:
            ctx["levels_override"] = ovr
            ctx["levels_override_ts"] = ovr.get("ts")
        return ODB.insert_observation(self.con, dict(
            ts=ts, kind="alert", source="engine", token=token, tf=tf,
            direction=direction, stage=6, score_q=70, context=ctx))

    def _ovr(self, entry=99.5, sl=97.0, tp1=106.0, tp2=110.0,
             source="chart_drag:entry", direction="LONG", ts=None):
        ts = self.now + H // 2 if ts is None else ts
        return {"entry": entry, "sl": sl, "tp1": tp1, "tp2": tp2,
                "rr_tp1": None, "rr_tp2": None, "ts": ts,
                "source": source, "direction": direction}

    def _open(self, now=None, bars=None, dry_run=False):
        return RO.paper_open(self.con, self.end if now is None else now,
                             limit=None, dry_run=dry_run,
                             bars_fn=self._bars_fn(bars or self.BARS),
                             funding={})

    def _levels_only(self, lv):
        return {k: lv.get(k) for k in ("entry", "entry_src", "trigger",
                                       "sl", "tp1", "tp2")}

    # ------------------------------------------------------------------ testy
    def test_k1_korekta_przed_otwarciem_pozycja_auto_ma_poziomy_pm(self):
        self._t2_ovr(self._ovr(entry=99.5, sl=97.0, tp1=106.0, tp2=110.0))
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        self.assertEqual(out["override_applied"], 1, out)
        rows = self._rows("auto")
        self.assertEqual(len(rows), 1)
        pos = rows[0]
        self.assertAlmostEqual(pos["entry"], 99.5)
        self.assertAlmostEqual(pos["sl"], 97.0)
        self.assertAlmostEqual(pos["tp1"], 106.0)
        self.assertAlmostEqual(pos["tp2"], 110.0)
        # SL startowy (1R) tez z korekty — inaczej r_multiple liczylby sie
        # z ryzykiem, ktorego PM nie zaakceptowal
        self.assertAlmostEqual(pos["risk_sl"], 97.0)
        self.assertIn("entry=override", str(pos["exit_reason"]))
        # aktywacja zostaje z planu (korekta zmienia geometrie, nie trigger)
        self.assertIn("act=%d" % int(self.now + H), str(pos["exit_reason"]))

    def test_k2_brak_korekty_poziomy_planu_bez_zmian(self):
        """REGRESJA: brak override => dokladnie poziomy planu (entry/sl/tp1)."""
        ctx = self._ctx()
        lv = RO._paper_levels(ctx, "LONG")
        self.assertEqual(lv["entry_src"], "v2")
        self.assertAlmostEqual(lv["entry"], 100.0)
        self.assertAlmostEqual(lv["sl"], 97.0)
        self.assertAlmostEqual(lv["tp1"], 106.0)
        self.assertAlmostEqual(lv["tp2"], 110.0)
        self.assertAlmostEqual(lv["trigger"], 101.0)
        self.assertEqual(lv["override"], {"status": "none"})
        self._t2_ovr(None)
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        self.assertEqual(out["override_applied"], 0, out)
        self.assertEqual(out["override_rejected"], 0, out)
        pos = self._rows("auto")[0]
        self.assertAlmostEqual(pos["entry"], 100.0)
        self.assertAlmostEqual(pos["sl"], 97.0)
        self.assertAlmostEqual(pos["tp1"], 106.0)
        self.assertIn("entry=v2", str(pos["exit_reason"]))

    def test_k3_geometria_niespojna_odrzucona_z_powodem_w_logu(self):
        # LONG, a SL po zlej stronie entry (97 -> 100.5) => korekta bez sensu
        self._t2_ovr(self._ovr(entry=100.0, sl=100.5, tp1=106.0))
        out = self._open()
        self.assertEqual(out["opened"], 1, out)
        self.assertEqual(out["override_rejected"], 1, out)
        self.assertEqual(out["override_applied"], 0, out)
        self.assertIn("geometria niespojna", str(out["override_reasons"]))
        # wpis w logu z powodem (DoD) — nie cichy fallback
        self.assertTrue(any("korekta PM ODRZUCONA" in s
                            and "geometria niespojna" in s for s in self.logs),
                        self.logs)
        # pozycja liczy sie z PLANU, nie z odrzuconej korekty
        pos = self._rows("auto")[0]
        self.assertAlmostEqual(pos["entry"], 100.0)
        self.assertAlmostEqual(pos["sl"], 97.0)
        self.assertIn("entry=v2", str(pos["exit_reason"]))

    def test_k4_kierunek_korekty_musi_zgadzac_sie_z_obserwacja(self):
        self._t2_ovr(self._ovr(entry=99.5, sl=97.0, tp1=106.0,
                               direction="SHORT"))
        out = self._open()
        self.assertEqual(out["override_rejected"], 1, out)
        self.assertIn("kierunek korekty SHORT", str(out["override_reasons"]))
        self.assertAlmostEqual(self._rows("auto")[0]["entry"], 100.0)

    def test_k5_korekta_starsza_od_planu_odrzucona(self):
        # plan_ts = now - H; korekta z jeszcze wczesniejszego momentu dotyczy
        # POPRZEDNIEGO planu (plan_mirror nadpisuje `plan` bez zmiany korekty)
        self._t2_ovr(self._ovr(ts=self.now - 3 * H))
        out = self._open()
        self.assertEqual(out["override_rejected"], 1, out)
        self.assertIn("starsza niz plan", str(out["override_reasons"]))
        self.assertAlmostEqual(self._rows("auto")[0]["sl"], 97.0)

    def test_k6_tp2_po_zlej_stronie_tp1_zdjety_reszta_korekty_zostaje(self):
        # drag TP2 ponizej TP1: entry/SL PM sa poprawne, wiec ich nie gubimy
        self._t2_ovr(self._ovr(entry=99.5, sl=97.0, tp1=106.0, tp2=104.0))
        out = self._open()
        self.assertEqual(out["override_applied"], 1, out)
        self.assertEqual(out["override_rejected"], 0, out)
        pos = self._rows("auto")[0]
        self.assertAlmostEqual(pos["entry"], 99.5)
        self.assertAlmostEqual(pos["sl"], 97.0)
        self.assertAlmostEqual(pos["tp1"], 106.0)
        self.assertIsNone(pos["tp2"])
        self.assertTrue(any("TP2 zdjety" in s for s in self.logs), self.logs)

    def test_k7_kolejka_przegladu_tez_czyta_korekte_plan_osobno(self):
        """Tor 'artem_reviewed': entry = korekta, kolumny `plan_*` = silnik."""
        self._t2_ovr(self._ovr(entry=99.5, sl=97.0, tp1=106.0, tp2=110.0))
        self._sync()
        o = self._orders()[0]
        self.assertAlmostEqual(o["entry"], 99.5)
        self.assertAlmostEqual(o["sl"], 97.0)
        # audyt: co DAL silnik, a co poprawil PM — dwie rozne pary liczb
        self.assertAlmostEqual(o["plan_entry"], 100.0)
        self.assertAlmostEqual(o["plan_sl"], 97.0)
        self.assertAlmostEqual(o["plan_tp1"], 106.0)

    def test_k8_short_korekta_symetrycznie(self):
        # SHORT: sl > entry > tp1
        self._t2_ovr(self._ovr(entry=102.0, sl=104.0, tp1=96.0, tp2=93.0,
                               direction="SHORT"),
                     direction="SHORT")
        bars = [bar(self.now, 101.0, 101.5, 100.5, 101.0),
                bar(self.now + H, 101.2, 102.6, 101.0, 101.7)]
        out = self._open(bars=bars)
        self.assertEqual(out["opened"], 1, out)
        pos = self._rows("auto")[0]
        self.assertAlmostEqual(pos["entry"], 102.0)
        self.assertAlmostEqual(pos["sl"], 104.0)
        self.assertAlmostEqual(pos["tp1"], 96.0)
        self.assertIn("entry=override", str(pos["exit_reason"]))


class TestKolejkaKorekty(TracksBase):
    """KARTA t_4c158a63 — kolejka przestaje byc bramka i drugim torem handlowym.

    DoD karty:
      * setup z otwarta pozycja `auto` -> BRAK wiersza w kolejce,
      * setup bez aktywnego planu -> BRAK wiersza w kolejce,
      * hard-guard: token z otwarta pozycja auto nie dostaje drugiej,
      * tor `artem_reviewed` nie handluje (zlecenia nie wypelniaja sie).
    """

    def _pos(self, token="BTC", track="auto", obs_id=None, ts=None):
        """Otwarta pozycja w `paper_positions` (to samo, co robi executor)."""
        ts = self.now if ts is None else ts
        cur = self.con.execute(
            "INSERT INTO paper_positions (obs_id, token, tf, side, entry, sl,"
            " tp1, tp2, size_pct, opened_ts, exit_reason, risk_sl, leg, track,"
            " context_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (int(obs_id or 0), token, "1h", "LONG", 100.0, 97.0, 106.0, 110.0,
             0.1, int(ts), "OPEN:entry=auto;act=0", 97.0, "entry", track,
             "{}"))
        self.con.commit()
        return int(cur.lastrowid)

    def test_auto_open_blokuje_wiersz_kolejki(self):
        """Setup z otwarta pozycja auto NIE trafia do kolejki (DoD §1)."""
        self._pos(token="BTC", track="auto")
        self._t2(token="BTC")
        out = self._sync()
        self.assertEqual(out["queued"], 0, out)
        self.assertIn("token ma otwarta pozycje auto", out["reasons"], out)
        self.assertEqual(self._orders(), [])

    def test_brak_planu_blokuje_wiersz_kolejki(self):
        """Setup bez aktywnego planu NIE trafia do kolejki (DoD §3)."""
        self._t2(token="AAA", state="NO_PLAN")
        out = self._sync()
        self.assertEqual(out["queued"], 0, out)
        self.assertIn("plan nieaktywny (state=NO_PLAN)", out["reasons"], out)

    def test_setup_rozliczony_nie_wchodzi_do_kolejki(self):
        oid = self._t2(token="BBB")
        self.con.execute("UPDATE observations SET outcome='tp' WHERE id=?",
                         (int(oid),))
        self.con.commit()
        out = self._sync()
        self.assertEqual(out["queued"], 0, out)
        self.assertIn("setup rozliczony (outcome=tp)", out["reasons"], out)

    def test_istniejacy_wiersz_wypada_z_zakresu(self):
        """Wiersz, ktorego token dostal pozycje auto, jest archiwizowany."""
        self._t2(token="BTC")
        self.assertEqual(self._sync()["queued"], 1)
        oid = self._orders()[0]["id"]
        self._pos(token="BTC", track="auto")
        out = RO.paper_review_expire(self.con, self.end)
        self.assertGreaterEqual(out["review_out_of_scope"], 1, out)
        o = [r for r in self._orders() if int(r["id"]) == int(oid)][0]
        self.assertEqual(o["status"], "expired")
        self.assertIn("poza zakresem kolejki korekty", str(o["reason"]))
        self.assertIn("pozycje auto", str(o["reason"]))

    def test_hard_guard_fill_nie_otwiera_drugiej_pozycji(self):
        """Token z pozycja auto nie dostaje drugiej przez kolejke (§2)."""
        os.environ["PAPER_REVIEW_TRADE"] = "on"   # tor handlowy chwilowo ON
        oid = self._t2(token="BTC")
        self._sync()
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)
        self._pos(token="BTC", track="auto")
        # rynek po wlasciwej stronie limitu (LONG: cena 101 >= entry 100)
        bars = [bar(self.now - H, 101.0, 101.5, 100.5, 101.0),
                bar(self.now, 101.0, 101.5, 99.5, 101.0)]
        out = self._fill(now=self.now + H, bars=bars)
        self.assertEqual(out["filled"], 0, out)
        self.assertGreaterEqual(out["cancelled"], 1, out)
        tracks = [r["track"] for r in self._rows()]
        self.assertEqual(tracks, ["auto"], "tylko pozycja auto, bez duplikatu")
        o = self._orders()[0]
        self.assertEqual(o["status"], "cancelled")
        self.assertIn("pozycje auto", str(o["reason"]))

    def test_tor_artem_reviewed_nie_handluje_domyslnie(self):
        """Bez PAPER_REVIEW_TRADE=on zlecenia sciezki nie wypelniaja sie (§5)."""
        os.environ.pop("PAPER_REVIEW_TRADE", None)   # stan DOMYSLNY na PROD
        oid = self._t2(token="BTC")
        self._sync()
        self._approve(oid, 100.0, 97.0, 106.0, 110.0)
        bars = [bar(self.now - H, 100.2, 100.4, 98.8, 100.0),
                bar(self.now, 100.1, 100.3, 99.0, 100.0)]
        out = self._fill(now=self.now + H, bars=bars)
        self.assertEqual(out["filled"], 0, out)
        self.assertEqual(out["cancelled"], 1, out)
        self.assertEqual(self._rows(), [], "tor wylaczony = zero pozycji")
        o = self._orders()[0]
        self.assertEqual(o["status"], "cancelled")
        self.assertIn("tor artem_reviewed wylaczony", str(o["reason"]))


if __name__ == "__main__":
    unittest.main(verbosity=2)
