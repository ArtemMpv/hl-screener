#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_paper_close_path.py — TDD dla sciezki ZAMYKANIA paper (karta t_bc2a2379).

Defekty z smoke testu t_63c30eda (raport RAPORT-smoke-close.md):

  D1  BE po TP1 zapisywane jako `sl` (odnoga po TP1 nie wie, ze TP1 bylo)
  D2  r_multiple odnogi po TP1 = NULL (risk_sl == entry -> risk_pct == 0)
  D2b oryginalny SL planu ginie z `paper_positions` (brak sladu do audytu R)
  D3  TTL zapisywany jako `timeout` zamiast `ttl`; `closed_ts = now_ms`
      zamiast ts ostatniej swiecy (zawyzone avg_hold_h)
  D4  plan z `tp1 IS NULL` + `tp2` NIGDY nie zamyka sie na TP2
  D5  `_costs()` bierze |rate|, wiec funding zawsze jest kosztem; brak
      flagi `funding_known` w wierszu (stawka 0 vs brak danych)

Testy sa samowystarczalne: baza w /tmp, swiece wstrzykiwane przez `bars_fn`,
funding podawany wprost (bez sieci). Uruchomienie:

    python3 test_paper_close_path.py -v
"""
import json
import os
import sqlite3
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import observations_core as OC        # noqa: E402
import observations_db as ODB         # noqa: E402
import run_observations as RO         # noqa: E402

H = 3600_000
# Fixture = produkcyjna pozycja LIT 1h SHORT (paper_positions.id=1, obs 3050).
TOKEN, TF, SIDE = "LIT", "1h", "SHORT"
ENTRY, SL_PLAN, TP1, TP2 = 2.84975, 2.8904, 2.7655, 2.602275
OPENED = 1796036400000
RATE = -2.29462e-05          # LIT na /hl-funding (ujemna) -> SHORT placi
TTL_H = OC.ttl_hours("propozycja")
RISK_PCT = abs(ENTRY - SL_PLAN) / ENTRY * 100.0


def bar(ts, o, h, l, c, v=1000.0):
    return [int(ts), float(o), float(h), float(l), float(c), float(v)]


class Bars:
    """Wstrzykiwane swiece — mozna podmienic miedzy przebiegami."""

    def __init__(self, bars=None):
        self.bars = list(bars or [])

    def __call__(self, token, tf, since_ms):
        return [b for b in self.bars if int(b[0]) >= int(since_ms)]


def cols(con):
    return [c[1] for c in con.execute("PRAGMA table_info(paper_positions)")]


def val(con, pid, name):
    """Wartosc kolumny, tolerancyjnie (kolumna moze jeszcze nie istniec)."""
    if name not in cols(con):
        return None
    r = con.execute("SELECT %s FROM paper_positions WHERE id=?" % name,
                    (int(pid),)).fetchone()
    return None if r is None else r[0]


def row(con, pid):
    cur = con.execute("SELECT * FROM paper_positions WHERE id=?", (int(pid),))
    names = [d[0] for d in cur.description]
    return dict(zip(names, cur.fetchone()))


class ClosePathBase(unittest.TestCase):
    def setUp(self):
        fd, self.path = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        os.unlink(self.path)
        self.con = ODB.open_db(self.path)
        RO.paper_init(self.con)
        self.funding = {TOKEN: RATE}
        self.logs = []
        self._log = RO.log
        RO.log = self.logs.append

    def tearDown(self):
        RO.log = self._log
        self.con.close()
        for suf in ("", "-wal", "-shm"):
            p = self.path + suf
            if os.path.exists(p):
                os.unlink(p)

    def open_pos(self, size=2.0, tp1=TP1, tp2=TP2, sl=SL_PLAN,
                 opened=OPENED, **extra):
        """Wiersz pozycji dokladnie tak, jak zapisuje go `paper_open()`."""
        keys = dict(obs_id=1, token=TOKEN, tf=TF, side=SIDE, entry=ENTRY,
                    sl=sl, tp1=tp1, tp2=tp2, size_pct=size, opened_ts=opened,
                    exit_reason="OPEN:entry=v2;act=%d" % (opened - H))
        keys.update(extra)
        q = "INSERT INTO paper_positions (%s) VALUES (%s)" % (
            ",".join(keys), ",".join("?" for _ in keys))
        cur = self.con.execute(q, tuple(keys.values()))
        self.con.commit()
        return int(cur.lastrowid)

    def manage(self, now, bars, funding=None):
        return RO.paper_manage(self.con, now, bars_fn=Bars(bars),
                               funding=self.funding if funding is None else funding)


class TestD1BreakevenLabel(ClosePathBase):
    """D1: wyjscie BE po TP1 MUSI byc `be`, nie `sl`."""

    BAR_TP1 = bar(OPENED + H, 2.85, 2.862, 2.76, 2.77)
    BAR_BE = bar(OPENED + 2 * H, 2.84, 2.86, 2.82, 2.85)

    def test_d1_be_label_po_tp1_w_kolejnym_przebiegu(self):
        pid = self.open_pos()
        out1 = self.manage(OPENED + H + H // 2, [self.BAR_TP1])
        self.assertEqual(out1["partial"], 1, out1)
        # 2. przebieg: cena wraca do entry -> BE na reszcie
        out2 = self.manage(OPENED + 2 * H + H // 2, [self.BAR_TP1, self.BAR_BE])
        self.assertEqual(out2["closed"], 1, out2)
        r = row(self.con, pid)
        self.assertIsNotNone(r["closed_ts"], r)
        label = str(r["exit_reason"] or "").split(";")[0]
        self.assertEqual(label, "be", "BE po TP1 zapisane jako %r" % (label,))
        self.assertAlmostEqual(float(r["exit_price"]), ENTRY, places=6)

    def test_d1_odnoga_po_tp1_ma_znacznik_tp1(self):
        pid = self.open_pos()
        self.manage(OPENED + H + H // 2, [self.BAR_TP1])
        r = row(self.con, pid)
        self.assertIsNone(r["tp1"], r)
        self.assertAlmostEqual(float(r["sl"]), ENTRY, places=6)
        self.assertIn("tp1=1", str(r["exit_reason"] or ""),
                      "odnoga po TP1 nie ma znacznika ;tp1=1 -> D1 nieosiagalny")
        self.assertEqual(val(self.con, pid, "leg"), "rest")

    def test_d1_be_w_tym_samym_przebiegu(self):
        """TP1 i powrot do entry w JEDNYM przebiegu -> tez `be`."""
        pid = self.open_pos()
        self.manage(OPENED + 2 * H + H // 2, [self.BAR_TP1, self.BAR_BE])
        r = row(self.con, pid)
        label = str(r["exit_reason"] or "").split(";")[0]
        self.assertEqual(label, "be", r)


class TestD2RMultiple(ClosePathBase):
    """D2/D2b: R odnogi po TP1 liczone z ORYGINALNEGO SL planu."""

    def test_d2_r_multiple_odnogi_be_nie_jest_null(self):
        pid = self.open_pos()
        self.manage(OPENED + 2 * H + H // 2,
                    [TestD1BreakevenLabel.BAR_TP1, TestD1BreakevenLabel.BAR_BE])
        r = row(self.con, pid)
        self.assertIsNotNone(r["r_multiple"],
                             "R odnogi po TP1 = NULL (risk_sl == entry)")
        hold = int(r["closed_ts"]) - OPENED
        gross = RO._gross_pct(SIDE, ENTRY, float(r["exit_price"]))
        net = gross - float(r["fees_pct"]) - float(r["funding_pct"])
        self.assertAlmostEqual(float(r["r_multiple"]), round(net / RISK_PCT, 4),
                               places=4)

    def test_d2b_oryginalny_sl_zachowany_w_wierszach(self):
        pid = self.open_pos()
        self.manage(OPENED + 2 * H + H // 2,
                    [TestD1BreakevenLabel.BAR_TP1, TestD1BreakevenLabel.BAR_BE])
        self.assertAlmostEqual(float(val(self.con, pid, "risk_sl") or 0.0),
                               SL_PLAN, places=6,
                               msg="po TP1 oryginalny SL ginie (D2b)")
        leg = self.con.execute(
            "SELECT id FROM paper_positions WHERE exit_reason LIKE 'tp1%'"
        ).fetchone()
        self.assertIsNotNone(leg, "brak wiersza odnogi TP1")
        self.assertAlmostEqual(float(val(self.con, leg[0], "risk_sl") or 0.0),
                               SL_PLAN, places=6)

    def test_d2_agregat_r_obejmuje_obie_odnogi(self):
        pid = self.open_pos()
        self.manage(OPENED + 2 * H + H // 2,
                    [TestD1BreakevenLabel.BAR_TP1, TestD1BreakevenLabel.BAR_BE])
        agg = RO.paper_position_pnl(self.con, 1)
        self.assertEqual(agg["legs"], 2, agg)
        self.assertIsNotNone(agg["r_multiple"])
        # srednia wazona R obu odnog: (R_tp1*1.0 + R_be*1.0)/2
        rs = [r[0] for r in self.con.execute(
            "SELECT r_multiple FROM paper_positions WHERE pnl_pct IS NOT NULL")]
        self.assertEqual(len(rs), 2, rs)
        self.assertTrue(all(x is not None for x in rs), rs)
        self.assertAlmostEqual(agg["r_multiple"],
                               round(sum(rs) / len(rs), 4), places=4)


class TestD3Ttl(ClosePathBase):
    """D3: TTL = etykieta `ttl` + closed_ts = ts ostatniej swiecy."""

    def _flat_bars(self, n):
        # 2.86 < sl 2.8904 (SHORT) i 2.78 > tp1 2.7655 -> nic nie dotkniete
        return [bar(OPENED + i * H, 2.85, 2.86, 2.78, 2.82) for i in range(n)]

    def test_d3_etykieta_ttl(self):
        pid = self.open_pos()
        bars = self._flat_bars(176)
        now = OPENED + 176 * H + H // 2
        out = self.manage(now, bars)
        self.assertEqual(out["closed"], 1, out)
        r = row(self.con, pid)
        label = str(r["exit_reason"] or "").split(";")[0]
        self.assertEqual(label, "ttl", "TTL zapisany jako %r (oczekiwane 'ttl')"
                         % (label,))

    def test_d3b_closed_ts_to_ts_ostatniej_swiecy(self):
        pid = self.open_pos()
        bars = self._flat_bars(176)
        now = OPENED + 200 * H          # „teraz” duzo dalej niz ostatnia swieca
        self.manage(now, bars)
        r = row(self.con, pid)
        self.assertEqual(int(r["closed_ts"]), int(bars[-1][0]),
                         "closed_ts != ts ostatniej swiecy (D3b)")
        self.assertLess(int(r["closed_ts"]), int(now))
        # avg_hold_h liczone z swiec, nie z „teraz”
        st = RO.paper_stats(self.con)
        self.assertAlmostEqual(st["avg_hold_h"], 175.0, places=2)
        self.assertAlmostEqual(float(r["exit_price"]),
                               float(bars[-1][4]), places=6)

    def test_d3_funding_hold_z_swiec(self):
        """Funding liczy sie za realny czas trzymania (175 h), nie za 200 h."""
        pid = self.open_pos()
        bars = self._flat_bars(176)          # ostatnia swieca = opened + 175 h
        self.manage(OPENED + 200 * H, bars)
        r = row(self.con, pid)
        expected = round(abs(RATE) * 175 * 100.0, 4)   # SHORT + rate ujemna
        self.assertAlmostEqual(float(r["funding_pct"]), expected, places=4)


class TestD4Tp2Only(ClosePathBase):
    """D4: plan z tp1 IS NULL i tp2 ustawionym MUSI zamykac na TP2."""

    def test_d4_tp2_only_zamyka_na_tp2(self):
        pid = self.open_pos(tp1=None)
        bars = [bar(OPENED + H, 2.77, 2.775, 2.595, 2.61)]
        out = self.manage(OPENED + H + H // 2, bars)
        self.assertEqual(out["closed"], 1, out)
        r = row(self.con, pid)
        self.assertAlmostEqual(float(r["exit_price"]), TP2, places=6)
        self.assertEqual(str(r["exit_reason"] or "").split(";")[0], "tp2")

    def test_d4_tp1_istnieje_nie_zamyka_od_razu_na_tp2(self):
        """Bez regresji: swieca dotykajaca tp1 i tp2 naraz = TP1 (50%), nie TP2.

        Geometria planu nie pozwala trafic tp2 bez tp1 (tp2 lezy dalej), wiec
        warunek D4 (`tp1 is None or tp1_hit`) nie moze przeskoczyc TP1: w tej
        samej swiecy tp1 wygrywa, a reszta zostaje otwarta.
        """
        self.open_pos()
        bars = [bar(OPENED + H, 2.77, 2.775, 2.595, 2.61)]
        out = self.manage(OPENED + H + H // 2, bars)
        self.assertEqual(out["partial"], 1, out)
        self.assertEqual(out["closed"], 0, out)
        leg = self.con.execute(
            "SELECT exit_reason FROM paper_positions WHERE pnl_pct IS NOT NULL"
        ).fetchone()
        self.assertEqual(str(leg[0]).split(";")[0], "tp1", leg)
        n_open = self.con.execute(
            "SELECT COUNT(*) FROM paper_positions WHERE closed_ts IS NULL"
        ).fetchone()[0]
        self.assertEqual(n_open, 1, "reszta pozycji zamknieta po TP1")


class TestD5Funding(ClosePathBase):
    """D5: znak fundingu zalezny od strony; flaga funding_known w wierszu."""

    # LONG: entry 2.80, sl 2.76, tp1 2.90 (S8 z raportu smoke)
    def open_long(self):
        keys = dict(obs_id=2, token=TOKEN, tf=TF, side="LONG", entry=2.80,
                    sl=2.76, tp1=2.90, tp2=None, size_pct=2.0,
                    opened_ts=OPENED, exit_reason="OPEN:entry=v2;act=%d"
                    % (OPENED - H))
        q = "INSERT INTO paper_positions (%s) VALUES (%s)" % (
            ",".join(keys), ",".join("?" for _ in keys))
        return int(self.con.execute(q, tuple(keys.values())).lastrowid)

    def last_closed(self):
        cur = self.con.execute(
            "SELECT * FROM paper_positions WHERE pnl_pct IS NOT NULL"
            " ORDER BY id DESC LIMIT 1")
        names = [d[0] for d in cur.description]
        r = cur.fetchone()
        return dict(zip(names, r)) if r else None

    def test_d5_long_dodatnia_stawka_to_koszt(self):
        self.open_long()
        bars = [bar(OPENED + 10 * H, 2.80, 2.905, 2.79, 2.90)]
        self.manage(OPENED + 10 * H + H // 2, bars,
                    funding={TOKEN: 0.0001})         # +0.0001/h
        r = self.last_closed()
        self.assertIsNotNone(r, "LONG nie zamknal sie na TP1")
        self.assertAlmostEqual(float(r["funding_pct"]), 0.1, places=4)  # koszt

    def test_d5_short_dodatnia_stawka_to_przychod(self):
        self.open_pos()
        bars = [bar(OPENED + 10 * H, 2.86, 2.87, 2.76, 2.77)]   # TP1
        self.manage(OPENED + 10 * H + H // 2, bars,
                    funding={TOKEN: 0.0001})
        r = self.last_closed()
        self.assertIsNotNone(r, "SHORT nie zamknal sie na TP1")
        # SHORT przy dodatniej stawce DOSTAJE funding -> koszt ujemny
        self.assertAlmostEqual(float(r["funding_pct"]), -0.1, places=4)
        gross = RO._gross_pct(SIDE, ENTRY, float(r["exit_price"]))
        self.assertAlmostEqual(float(r["pnl_pct"]),
                               round(gross - 0.09 - (-0.1), 4), places=4)

    def test_d5b_flaga_funding_known_w_wierszu(self):
        # 1) brak zrodla stawki -> funding_pct 0.0 + flaga 0 w wierszu
        pid = self.open_pos()
        bars = [bar(OPENED + H, 2.85, 2.90, 2.80, 2.89)]    # SL 2.8904
        self.manage(OPENED + H + H // 2, bars, funding={})
        self.assertEqual(val(self.con, pid, "funding_known"), 0,
                         "brak flagi: nie da sie odroznic 'stawka 0' od "
                         "'brak danych'")
        self.assertEqual(float(row(self.con, pid)["funding_pct"]), 0.0)

        # 2) stawka jest -> flaga 1
        pid2 = self.open_pos(obs_id=3, opened=OPENED + 5 * H)
        bars2 = [bar(OPENED + 6 * H, 2.85, 2.90, 2.80, 2.89)]
        self.manage(OPENED + 6 * H + H // 2, bars2, funding={TOKEN: RATE})
        self.assertEqual(val(self.con, pid2, "funding_known"), 1)


class TestMigration(ClosePathBase):
    """Migracja schematu: stare wiersze nietkniete, nowe kolumny dodane."""

    def test_migracja_dodaje_kolumny_bez_ruszania_danych(self):
        p2 = tempfile.mktemp(suffix=".sqlite")
        con = sqlite3.connect(p2)
        con.executescript(
            "CREATE TABLE paper_positions (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            " obs_id INTEGER NOT NULL, token TEXT NOT NULL, tf TEXT NOT NULL,"
            " side TEXT NOT NULL, entry REAL NOT NULL, sl REAL, tp1 REAL,"
            " tp2 REAL, size_pct REAL, opened_ts INTEGER NOT NULL,"
            " closed_ts INTEGER, exit_price REAL, exit_reason TEXT,"
            " pnl_pct REAL, fees_pct REAL DEFAULT 0.0,"
            " funding_pct REAL DEFAULT 0.0, r_multiple REAL);"
            "INSERT INTO paper_positions (obs_id,token,tf,side,entry,sl,tp1,tp2,"
            "size_pct,opened_ts,exit_price,exit_reason,pnl_pct,r_multiple)"
            " VALUES (1,'OLD','1h','SHORT',10.0,10.2,9.6,9.0,1.0,1000,9.6,"
            "'tp1;entry=v2',1.5,2.0);")
        con.commit()
        before = con.execute("SELECT * FROM paper_positions").fetchone()
        RO.paper_init(con)
        after = con.execute("SELECT * FROM paper_positions").fetchone()
        names = [c[1] for c in con.execute("PRAGMA table_info(paper_positions)")]
        for c in ("risk_sl", "leg", "funding_known", "mfe_pct", "mae_pct",
                  "tp1_ts"):
            self.assertIn(c, names, "brak kolumny %s po migracji" % c)
        self.assertEqual(before, after[:len(before)],
                         "migracja zmienila dane historyczne")
        con.close()
        os.unlink(p2)


class TestRegresjaSzescScenariuszy(ClosePathBase):
    """Regresja smoke t_63c30eda: TP1 / SL / TTL / TP1->TP2 / LONG."""

    def test_tp1_sl_ttl_tp2_suma_rozmiarow(self):
        pid = self.open_pos()
        self.manage(OPENED + 2 * H, [bar(OPENED + H, 2.85, 2.862, 2.76, 2.77),
                                     bar(OPENED + 2 * H, 2.77, 2.775, 2.595, 2.61)])
        rows = [row(self.con, r[0]) for r in self.con.execute(
            "SELECT id FROM paper_positions ORDER BY id")]
        self.assertEqual(sum(float(r["size_pct"]) for r in rows), 2.0,
                         "suma odnóg != rozmiar wejściowy")
        self.assertEqual(rows[0]["exit_reason"].split(";")[0], "tp2")
        self.assertEqual(rows[1]["exit_reason"].split(";")[0], "tp1")


# =====================================================================
# Karta t_ffe9b0de (F1) — odnoga rest po TP1 NIE MOZE zamknac sie na
# swiecy WEJSCIA. Fixture = PRAWDZIWE wiersze z produkcji:
#
#   paper_positions.id=4 (leg='tp1') / id=2 (leg='rest'), obs_id=3264,
#   XTEN 1h SHORT, entry 0.14668, sl planu 0.155, tp1 0.1312, tp2 NULL.
#
# Swiece XTEN 1h z <DATA_DIR>/XTEN/perp/hyperliquid/1h/data.json:
#   14:00 O 0.13254 H 0.14860 L 0.13170 C 0.13440  <- bar fill (high >= entry!)
#   15:00 O 0.13419 H 0.14340 L 0.10712 C 0.13542  <- TP1 (low <= 0.1312)
#   16:00 O 0.13543 H 0.15385 L 0.13496 C 0.14208  <- BE (high >= 0.14668)
#
# Objaw na PROD: `_simulate()` dla `leg='rest'` iterowal od `opened_ts`
# z `sl=entry`, wiec BE ladowalo na barze wejscia (closed_ts == opened_ts,
# hold=0), a runner nigdy nie dozywal TP2. Fix: ts TP1 zapisany w wierszu
# reszty (`tp1_ts` + marker `;tp1ts=<ms>`), SL/TP2 testowane dopiero od
# `ts > tp1_ts`.
# =====================================================================
XT_TOKEN, XT_TF, XT_SIDE = "XTEN", "1h", "SHORT"
XT_ENTRY, XT_SL, XT_TP1, XT_TP2 = 0.14668, 0.155, 0.1312, 0.1200
XT_OBS = 3264
XT_OPEN = 1796047200000          # 14:00 UTC — bar fill (opened_ts na PROD)
XT_TP1_TS = 1796050800000        # 15:00 UTC — TP1 (closed_ts odnogi tp1 na PROD)
XH = 3_600_000

XT_BAR_FILL = bar(XT_OPEN, 0.13254, 0.14860, 0.13170, 0.13440)
XT_BAR_TP1 = bar(XT_TP1_TS, 0.13419, 0.14340, 0.10712, 0.13542)
XT_BAR_BE = bar(XT_TP1_TS + XH, 0.13543, 0.15385, 0.13496, 0.14208)
# swieca bez dotkniecia entry i bez dotkniecia TP2 (high 0.142 < 0.14668)
XT_BAR_MID = bar(XT_TP1_TS + XH, 0.13500, 0.14200, 0.13300, 0.14000)
# powrot do entry DOPIERO 2 swiece po TP1 (17:00)
XT_BAR_BE_N = bar(XT_TP1_TS + 2 * XH, 0.14000, 0.15000, 0.13900, 0.14800)
# high 0.13800 < entry (wiec BE NIE dotkniete), low 0.11800 <= tp2 0.12
XT_BAR_TP2 = bar(XT_TP1_TS + XH, 0.13400, 0.13800, 0.11800, 0.11900)


class TestF1RestAfterTp1(ClosePathBase):
    """F1 (karta t_ffe9b0de): rest po TP1 startuje od swiecy PO TP1, nie od fill."""

    def setUp(self):
        super().setUp()
        self.funding = {XT_TOKEN: RATE}

    # --- helpers -----------------------------------------------------
    def open_xten(self, tp2=None, size=1.0):
        """Wiersz dokladnie taki, jak zapisuje go `paper_open` na PROD (id=4 przed TP1)."""
        return self.open_pos(obs_id=XT_OBS, token=XT_TOKEN, tf=XT_TF,
                             side=XT_SIDE, entry=XT_ENTRY, sl=XT_SL,
                             tp1=XT_TP1, tp2=tp2, size=size, opened=XT_OPEN,
                             exit_reason="OPEN:entry=v2;act=%d" % (XT_OPEN - XH))

    def rest(self):
        """Jedyny wiersz odnogi rest (dict)."""
        ids = [r[0] for r in self.con.execute(
            "SELECT id FROM paper_positions WHERE leg='rest' ORDER BY id")]
        self.assertEqual(len(ids), 1, "oczekiwany 1 wiersz leg='rest', jest %r"
                         % (ids,))
        return row(self.con, ids[0])

    def snapshot(self):
        rows = [row(self.con, r[0]) for r in self.con.execute(
            "SELECT id FROM paper_positions ORDER BY id")]
        return json.dumps(rows, sort_keys=True, default=str)

    def _tp1_run(self):
        """Przebieg, w ktorym pada TP1 (15:00) — powstaje odnoga rest."""
        out = self.manage(XT_TP1_TS + XH // 2, [XT_BAR_FILL, XT_BAR_TP1])
        self.assertEqual(out["partial"], 1, out)
        rest = self.rest()
        self.assertIsNone(rest["closed_ts"], "rest zamkniety w przebiegu TP1: %r"
                          % (rest,))
        return rest

    # --- 1) sedno defektu F1 -----------------------------------------
    def test_f1_swieca_wejscia_nie_zamyka_rest(self):
        """high bara fill >= entry (SHORT) i ZERO powrotu do entry po TP1 -> rest OTWARTY.

        To jest dokladny objaw z PROD: id=2 dostalo `be` z closed_ts = 14:00
        (bar wejscia), bo `_simulate` testowalo SL=entry juz na barze fill.
        """
        self.open_xten()
        # 1. przebieg: tylko bar fill — nic dotkniete (high 0.1486 < sl 0.155,
        # low 0.1317 > tp1 0.1312)
        out1 = self.manage(XT_TP1_TS + XH // 2, [XT_BAR_FILL])
        self.assertEqual((out1["partial"], out1["closed"]), (0, 0), out1)
        # 2. przebieg: TP1 na 15:00 -> powstaje odnoga rest
        self._tp1_run()
        # 3. przebieg: po TP1 zadna swieca nie wraca do entry (high 0.142 < 0.14668)
        out3 = self.manage(XT_TP1_TS + XH + XH // 2,
                           [XT_BAR_FILL, XT_BAR_TP1, XT_BAR_MID])
        self.assertEqual(out3["closed"], 0,
                         "F1: rest zamkniety BEZ powrotu do entry "
                         "(closed_ts=%r, exit_reason=%r)"
                         % (self.rest()["closed_ts"], self.rest()["exit_reason"]))
        self.assertIsNone(self.rest()["closed_ts"])

    def test_f1_be_na_swiecy_n_po_tp1(self):
        """Powrot do entry na swiecy N po TP1 -> `be` z ts tej swiecy i hold = N - open."""
        self.open_xten()
        self._tp1_run()
        # 16:00 bez dotkniecia entry, 17:00 (2. swieca po TP1) wraca do entry
        now = XT_TP1_TS + 3 * XH
        out = self.manage(now, [XT_BAR_FILL, XT_BAR_TP1, XT_BAR_MID,
                                XT_BAR_BE_N])
        self.assertEqual(out["closed"], 1, out)
        rest = self.rest()
        self.assertEqual(int(rest["closed_ts"]), XT_TP1_TS + 2 * XH,
                         "closed_ts=%r, oczekiwane ts swiecy N (17:00)"
                         % (rest["closed_ts"],))
        self.assertGreater(int(rest["closed_ts"]), XT_TP1_TS,
                           "rest zamkniety na swiecy TP1 lub wczesniej (F1)")
        self.assertEqual(str(rest["exit_reason"] or "").split(";")[0], "be")
        self.assertAlmostEqual(float(rest["exit_price"]), XT_ENTRY, places=6)
        # hold = 3 h (17:00 - 14:00), nie 0 h
        hold_h = (int(rest["closed_ts"]) - XT_OPEN) / float(XH)
        self.assertAlmostEqual(hold_h, 3.0, places=6)
        # funding liczony z REALNEGO czasu trzymania (D5: SHORT + rate<0 = koszt)
        expected_fund = round(-float(RATE) * 3.0 * 100.0, 4)
        self.assertNotEqual(expected_fund, 0.0)
        self.assertAlmostEqual(float(rest["funding_pct"]), expected_fund,
                               places=4,
                               msg="funding z hold=0 zamiast 3 h")

    def test_f1_rest_dozywa_tp2_zamiast_be(self):
        """Bez powrotu do entry rest MUSI dozyc TP2 (`tp2`), nie zamknac sie na BE."""
        self.open_xten(tp2=XT_TP2)
        self._tp1_run()
        out = self.manage(XT_TP1_TS + XH + XH // 2,
                          [XT_BAR_FILL, XT_BAR_TP1, XT_BAR_TP2])
        self.assertEqual(out["closed"], 1, out)
        rest = self.rest()
        self.assertEqual(str(rest["exit_reason"] or "").split(";")[0], "tp2",
                         "rest zamkniety jako %r zamiast 'tp2' (F1 blokuje TP2)"
                         % (rest["exit_reason"],))
        self.assertAlmostEqual(float(rest["exit_price"]), XT_TP2, places=6)
        # TP2 dopiero PO swiecy TP1 (bar 15:00 mial low ponizej tp2)
        self.assertEqual(int(rest["closed_ts"]), XT_TP1_TS + XH)

    def test_f1_idempotencja_dwoch_przebiegow(self):
        """Dwa kolejne `paper_manage()` nie zmieniaja wierszy (otwarty i zamkniety)."""
        self.open_xten()
        self._tp1_run()
        bars = [XT_BAR_FILL, XT_BAR_TP1, XT_BAR_MID]
        now = XT_TP1_TS + XH + XH // 2
        self.manage(now, bars)
        snap_a = self.snapshot()
        self.manage(now, bars)
        snap_b = self.snapshot()
        self.assertEqual(snap_a, snap_b, "drugi przebieg zmienil wiersze")
        # ...i po zamknieciu (BE na 17:00) przebieg nie rusza zapisanych wierszy
        closed_bars = bars + [XT_BAR_BE_N]
        self.manage(now + XH, closed_bars)
        snap_c = self.snapshot()
        self.assertIsNotNone(self.rest()["closed_ts"])
        self.manage(now + 5 * XH, closed_bars)
        self.assertEqual(snap_c, self.snapshot(),
                         "przebieg po zamknieciu zmienil zapisany wiersz")

    # --- 2) zapis ts TP1 w wierszu reszty ----------------------------
    def test_f1_tp1_ts_zapisany_w_wierszu_rest(self):
        """Wiersz reszty musi niesc ts TP1: kolumna `tp1_ts` + marker `;tp1ts=<ms>`."""
        self.open_xten()
        self._tp1_run()
        rest = self.rest()
        self.assertEqual(val(self.con, rest["id"], "tp1_ts"), XT_TP1_TS,
                         "brak kolumny/wartosci tp1_ts w wierszu reszty")
        reason = str(rest["exit_reason"] or "")
        self.assertIn("tp1ts=%d" % XT_TP1_TS, reason,
                      "brak markera ;tp1ts=<ms> w exit_reason: %r" % (reason,))
        self.assertIn("tp1=1", reason,
                      "marker ;tp1=1 zniknal (D1 regresja): %r" % (reason,))
        # odnoga tp1 zostaje nietknieta co do znaczen: leg='tp1', ts = TP1
        leg_tp1 = self.con.execute(
            "SELECT closed_ts, leg FROM paper_positions WHERE leg='tp1'").fetchone()
        self.assertIsNotNone(leg_tp1)
        self.assertEqual(int(leg_tp1[0]), XT_TP1_TS)

    def test_f1_fallback_dla_wiersza_bez_znacznika(self):
        """Wiersz rest sprzed fixu (tp1_ts NULL, brak markera) -> fallback z odnogi tp1."""
        self.open_xten()
        self._tp1_run()
        rest = self.rest()
        # stan wiersza sprzed wdrozenia F1: znacznik jest, ts nigdzie nie zapisany
        self.con.execute(
            "UPDATE paper_positions SET tp1_ts=NULL,"
            " exit_reason='OPEN:entry=v2;tp1=1' WHERE id=?", (rest["id"],))
        self.con.commit()
        out = self.manage(XT_TP1_TS + XH + XH // 2,
                          [XT_BAR_FILL, XT_BAR_TP1, XT_BAR_MID])
        self.assertEqual(out["closed"], 0,
                         "fallback nie zadzialal — rest zamkniety na barze fill "
                         "(closed_ts=%r)" % (self.rest()["closed_ts"],))
        self.assertIsNone(self.rest()["closed_ts"])
        # Wiersz jest OTWARTY, wiec rozwiazany ts TP1 zostaje utrwalony
        # (provenance dla kolejnych przebiegow i kontroli C10) — to nie backfill
        # historii: wiersze zamkniete (closed_ts NOT NULL) nie sa ruszane.
        self.assertEqual(val(self.con, rest["id"], "tp1_ts"), XT_TP1_TS,
                         "otwarty wiersz bez znacznika nie dostal ts TP1")
        # ...i po utrwaleniu BE dalej nie pada na barze wejscia
        out2 = self.manage(XT_TP1_TS + 2 * XH, [XT_BAR_FILL, XT_BAR_TP1,
                                                XT_BAR_MID])
        self.assertEqual(out2["closed"], 0, out2)

    def test_f1_stara_pozycja_entry_bez_regresji(self):
        """Pozycja PRZED TP1 (leg='entry') dalej zamyka sie na SL planu (bez zmian)."""
        pid = self.open_xten()
        # high 0.156 >= sl 0.155 (SHORT) na swiecy po wejsciu
        bars = [XT_BAR_FILL, bar(XT_TP1_TS, 0.13400, 0.15600, 0.13300, 0.15500)]
        out = self.manage(XT_TP1_TS + XH // 2, bars)
        self.assertEqual(out["closed"], 1, out)
        r = row(self.con, pid)
        self.assertEqual(str(r["exit_reason"] or "").split(";")[0], "sl")
        self.assertAlmostEqual(float(r["exit_price"]), XT_SL, places=6)


if __name__ == "__main__":
    unittest.main(verbosity=2)
