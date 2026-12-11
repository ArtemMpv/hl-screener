#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_paper_ttl_be.py — TDD dla trybu „TTL -> BREAK EVEN” (karta t_08dfd4d8).

Decyzja PM (Artem, 30.11.2026): zamiast zamykac pozycje po TTL — PRZESUNAC SL
NA ENTRY (break even) i zostawic pozycje otwarta.

Zakres:
  * stala `plan_core.BE_TIMEOUT_H` = 8.0 h (zmierzona: p75 hold_h zyskownych),
  * flaga `TTL_BE_MODE` — domyslnie OFF (po TTL zamyka jak dotad, `ttl`),
  * ON: pozycja bez TP1 starsza niz BE_TIMEOUT_H -> `sl=entry`,
    `be_timeout=1`, `be_ts=<ts swiecy>`, `closed_ts IS NULL`,
  * ON: powrot ceny do entry -> zamkniecie `be_timeout` (pnl = -koszty),
  * ON: dojscie do TP po BE -> normalne zamkniecie (`tp1`/`tp2`),
  * ON: TTL nie zamyka (fallback `ttl` tylko przy OFF).

Testy sa samowystarczalne: baza w katalogu tymczasowym, swiece wstrzykiwane
przez `bars_fn`, funding podany wprost (bez sieci). Uruchomienie:

    cd <OBS_DIR> && <VENV>/bin/python3 test_paper_ttl_be.py -v
"""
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
import plan_core as PC                # noqa: E402
import run_observations as RO         # noqa: E402

H = 3600_000
# Fixture = produkcyjna pozycja LIT 1h SHORT (paper_positions.id=1, obs 3050).
TOKEN, TF, SIDE = "LIT", "1h", "SHORT"
ENTRY, SL_PLAN, TP1, TP2 = 2.84975, 2.8904, 2.7655, 2.602275
OPENED = 1796036400000
RATE = -2.29462e-05          # LIT na /hl-funding (ujemna) -> SHORT placi
TTL_H = OC.ttl_hours("propozycja")
BE_H = float(PC.BE_TIMEOUT_H)
BE_LIMIT = OPENED + int(round(BE_H * H))


def bar(ts, o, h, l, c, v=1000.0):
    return [int(ts), float(o), float(h), float(l), float(c), float(v)]


def flat_bars(frm_ts, to_ts, price=2.845):
    """Plaskie swiece co godzine — nie dotykaja entry (2.84975), TP1 ani SL."""
    out, ts = [], int(frm_ts)
    while ts <= int(to_ts):
        out.append(bar(ts, price, price + 0.002, price - 0.002, price))
        ts += H
    return out


BAR_ENTRY = bar(OPENED, 2.85, 2.855, 2.84, 2.85)          # bar wejscia (fill)
BAR_TOUCH_ENTRY = bar(OPENED + 9 * H, 2.845, 2.8560, 2.8480, 2.850)  # high >= entry


class Bars:
    def __init__(self, bars=None):
        self.bars = list(bars or [])

    def __call__(self, token, tf, since_ms):
        return [b for b in self.bars if int(b[0]) >= int(since_ms)]


def cols(con):
    return [c[1] for c in con.execute("PRAGMA table_info(paper_positions)")]


def row(con, pid):
    cur = con.execute("SELECT * FROM paper_positions WHERE id=?", (int(pid),))
    names = [d[0] for d in cur.description]
    r = cur.fetchone()
    return dict(zip(names, r)) if r else None


class TtlBeBase(unittest.TestCase):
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
        self._env = {k: os.environ.get(k) for k in ("TTL_BE_MODE",
                                                    "BE_TIMEOUT_H")}

    def tearDown(self):
        RO.log = self._log
        self.con.close()
        for suf in ("", "-wal", "-shm"):
            p = self.path + suf
            if os.path.exists(p):
                os.unlink(p)
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def mode(self, on, be_h=None):
        os.environ["TTL_BE_MODE"] = "on" if on else "off"
        if be_h is None:
            os.environ.pop("BE_TIMEOUT_H", None)
        else:
            os.environ["BE_TIMEOUT_H"] = str(be_h)

    def open_pos(self, **extra):
        keys = dict(obs_id=1, token=TOKEN, tf=TF, side=SIDE, entry=ENTRY,
                    sl=SL_PLAN, tp1=TP1, tp2=TP2, size_pct=2.0,
                    opened_ts=OPENED, risk_sl=SL_PLAN, leg="entry",
                    exit_reason="OPEN:entry=v2;act=%d" % (OPENED - H))
        keys.update(extra)
        q = "INSERT INTO paper_positions (%s) VALUES (%s)" % (
            ",".join(keys), ",".join("?" for _ in keys))
        cur = self.con.execute(q, tuple(keys.values()))
        self.con.commit()
        return int(cur.lastrowid)

    def manage(self, now, bars):
        return RO.paper_manage(self.con, now, bars_fn=Bars(bars),
                               funding=self.funding)


class TestConstant(unittest.TestCase):
    def test_stala_zmierzona(self):
        """BE_TIMEOUT_H = p75 hold_h zyskownych tradow = 8 h (nie zgadnieta)."""
        self.assertEqual(8.0, float(PC.BE_TIMEOUT_H))

    def test_env_override(self):
        old = os.environ.get("BE_TIMEOUT_H")
        try:
            os.environ["BE_TIMEOUT_H"] = "3.5"
            self.assertEqual(3.5, RO.be_timeout_h())
            os.environ["BE_TIMEOUT_H"] = "bzdura"
            self.assertEqual(8.0, RO.be_timeout_h())
            os.environ.pop("BE_TIMEOUT_H")
            self.assertEqual(8.0, RO.be_timeout_h())
        finally:
            if old is None:
                os.environ.pop("BE_TIMEOUT_H", None)
            else:
                os.environ["BE_TIMEOUT_H"] = old

    def test_flaga_domyslnie_off(self):
        old = os.environ.pop("TTL_BE_MODE", None)
        try:
            self.assertFalse(RO.ttl_be_mode())
            os.environ["TTL_BE_MODE"] = "on"
            self.assertTrue(RO.ttl_be_mode())
            os.environ["TTL_BE_MODE"] = "off"
            self.assertFalse(RO.ttl_be_mode())
        finally:
            os.environ.pop("TTL_BE_MODE", None)
            if old is not None:
                os.environ["TTL_BE_MODE"] = old


class TestOffParity(TtlBeBase):
    """TTL_BE_MODE=off = zachowanie sprzed karty (fallback `ttl`)."""

    def test_off_zamyka_po_ttl(self):
        self.mode(False)
        pid = self.open_pos()
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, OPENED + 4 * H)
        out = self.manage(OPENED + int((TTL_H + 1) * H), bars)
        r = row(self.con, pid)
        self.assertEqual(1, out["closed"])
        self.assertFalse(out["be_mode"])
        self.assertEqual(0, out["be_armed"])
        self.assertTrue(str(r["exit_reason"]).startswith("ttl"))
        self.assertIsNotNone(r["closed_ts"])
        self.assertIsNone(r["be_timeout"])
        self.assertIsNone(r["be_ts"])
        self.assertAlmostEqual(SL_PLAN, float(r["sl"]))

    def test_off_nie_uzbraja_be(self):
        self.mode(False)
        pid = self.open_pos()
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, OPENED + 9 * H)
        out = self.manage(OPENED + 9 * H, bars)
        r = row(self.con, pid)
        self.assertEqual(0, out["be_armed"])
        self.assertEqual(0, out["closed"])
        self.assertIsNone(r["be_timeout"])
        self.assertIsNone(r["closed_ts"])
        self.assertAlmostEqual(SL_PLAN, float(r["sl"]))


class TestOnArm(TtlBeBase):
    """(a) pozycja > BE_TIMEOUT_H bez TP1 -> sl == entry, be_timeout=1, OPEN."""

    def test_uzbrojenie_be(self):
        self.mode(True)
        pid = self.open_pos()
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, BE_LIMIT)
        out = self.manage(OPENED + 9 * H, bars)
        r = row(self.con, pid)
        self.assertEqual(1, out["be_armed"])
        self.assertEqual(0, out["closed"])
        self.assertTrue(out["be_mode"])
        self.assertAlmostEqual(ENTRY, float(r["sl"]))
        self.assertEqual(1, int(r["be_timeout"]))
        self.assertEqual(BE_LIMIT, int(r["be_ts"]))       # pierwsza swieca >= prog
        self.assertIsNone(r["closed_ts"])
        self.assertAlmostEqual(SL_PLAN, float(r["risk_sl"]), msg="risk_sl niezmienny")

    def test_nie_uzbraja_przed_progiem(self):
        self.mode(True)
        pid = self.open_pos()
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, OPENED + 7 * H)
        out = self.manage(OPENED + int(BE_H * H) - H, bars)
        r = row(self.con, pid)
        self.assertEqual(0, out["be_armed"])
        self.assertIsNone(r["be_timeout"])
        self.assertAlmostEqual(SL_PLAN, float(r["sl"]))

    def test_idempotencja(self):
        self.mode(True)
        pid = self.open_pos()
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, BE_LIMIT)
        self.manage(OPENED + 9 * H, bars)
        first = row(self.con, pid)
        out2 = self.manage(OPENED + 9 * H, bars)
        second = row(self.con, pid)
        self.assertEqual(0, out2["be_armed"], msg="drugi przebieg nie uzbraja")
        self.assertEqual(first, second)

    def test_risk_sl_null_uzupelniany_przy_armowaniu(self):
        """Wiersz sprzed migracji D2b: po nadpisaniu sl nie ma skad wziac 1R."""
        self.mode(True)
        pid = self.open_pos(risk_sl=None)
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, BE_LIMIT)
        out = self.manage(OPENED + 9 * H, bars)
        r = row(self.con, pid)
        self.assertEqual(1, out["be_armed"])
        self.assertEqual(1, int(r["be_timeout"]))
        self.assertAlmostEqual(SL_PLAN, float(r["risk_sl"]),
                              msg="risk_sl uzupelniony z planu (nie entry)")
        # zamkniecie BE liczy R z risk_sl, wiec r_multiple != None
        bars2 = bars + [BAR_TOUCH_ENTRY]
        self.manage(OPENED + 9 * H, bars2)
        r2 = row(self.con, pid)
        self.assertTrue(str(r2["exit_reason"]).startswith("be_timeout"))
        self.assertIsNotNone(r2["r_multiple"])
        risk_pct = abs(ENTRY - SL_PLAN) / ENTRY * 100.0
        self.assertAlmostEqual(float(r2["pnl_pct"]) / risk_pct,
                              float(r2["r_multiple"]), delta=1e-3)

    def test_prog_z_env(self):
        self.mode(True, be_h=2)
        pid = self.open_pos()
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, OPENED + 3 * H)
        out = self.manage(OPENED + 3 * H, bars)
        r = row(self.con, pid)
        self.assertEqual(1, out["be_armed"])
        self.assertEqual(OPENED + 2 * H, int(r["be_ts"]))

    def test_bar_uzbrojenia_jeszcze_testuje_plan_sl(self):
        """BE dziala od `ts > be_ts` — bar `be_ts` nie zamyka na entry."""
        self.mode(True)
        pid = self.open_pos()
        # bar dokladnie w progu BE dotyka entry (dla SHORT: high >= entry)
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, BE_LIMIT - H) + [
            bar(BE_LIMIT, 2.845, 2.8560, 2.8460, 2.850)]
        out = self.manage(OPENED + 9 * H, bars)
        r = row(self.con, pid)
        self.assertEqual(0, out["closed"], msg="bar progu nie moze zamknac")
        self.assertEqual(1, out["be_armed"])
        self.assertIsNone(r["closed_ts"])


class TestOnClose(TtlBeBase):
    """(b) po BE cena wraca do entry -> closed `be_timeout`, pnl = -koszty."""

    def _armed(self):
        self.mode(True)
        pid = self.open_pos()
        self.manage(OPENED + 9 * H, [BAR_ENTRY] + flat_bars(OPENED + H, BE_LIMIT))
        return pid

    def test_powrot_do_entry(self):
        pid = self._armed()
        bars = ([BAR_ENTRY] + flat_bars(OPENED + H, BE_LIMIT)
                + [BAR_TOUCH_ENTRY])
        out = self.manage(OPENED + 9 * H, bars)
        r = row(self.con, pid)
        self.assertEqual(1, out["closed"])
        self.assertTrue(str(r["exit_reason"]).startswith("be_timeout"))
        self.assertAlmostEqual(ENTRY, float(r["exit_price"]))
        self.assertEqual(OPENED + 9 * H, int(r["closed_ts"]))
        # pnl = -prowizje - funding (gross = 0, wyjscie == wejscie)
        self.assertLess(float(r["pnl_pct"]), 0.0)
        exp = -(float(r["fees_pct"]) + float(r["funding_pct"]))
        self.assertAlmostEqual(exp, float(r["pnl_pct"]), delta=2e-4)
        self.assertEqual(1, int(r["funding_known"]))
        # R liczone z risk_sl (2.95 %), nie z entry -> nie NULL
        self.assertIsNotNone(r["r_multiple"])
        risk_pct = abs(ENTRY - SL_PLAN) / ENTRY * 100.0
        self.assertAlmostEqual(float(r["pnl_pct"]) / risk_pct,
                               float(r["r_multiple"]), delta=1e-3)
        self.assertAlmostEqual(ENTRY, float(r["sl"]))

    def test_po_be_dochodzi_do_tp1(self):
        """(4) po BE pojdzie do TP -> normalne zamkniecie tp1 + odnoga rest."""
        pid = self._armed()
        bars = ([BAR_ENTRY] + flat_bars(OPENED + H, BE_LIMIT)
                + [bar(OPENED + 9 * H, 2.845, 2.848, 2.76, 2.77)])  # low <= tp1
        out = self.manage(OPENED + 9 * H, bars)
        r = row(self.con, pid)
        self.assertEqual(1, out["partial"])
        rest = row(self.con, pid)
        self.assertEqual("rest", rest["leg"])
        self.assertAlmostEqual(ENTRY, float(rest["sl"]))
        self.assertIsNone(rest["tp1"])
        leg = [x for x in self.con.execute(
            "SELECT * FROM paper_positions WHERE leg='tp1'").fetchall()]
        self.assertEqual(1, len(leg))
        self.assertIsNone(r["closed_ts"])

    def test_po_be_ttl_nie_zamyka(self):
        """(6/f) w trybie ON TTL nie zamyka — fallback `ttl` tylko przy OFF."""
        pid = self._armed()
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, BE_LIMIT)
        out = self.manage(OPENED + int((TTL_H + 50) * H), bars)
        r = row(self.con, pid)
        self.assertEqual(0, out["closed"])
        self.assertIsNone(r["closed_ts"])
        self.assertFalse(str(r["exit_reason"]).startswith("ttl"))

    def test_sl_planu_przed_progiem_nie_udaje_be(self):
        """SL z planu padl PRZED `be_ts` (opozniony cron/replay): `sl`, nie BE."""
        self.mode(True)
        pid = self.open_pos()
        bars = [BAR_ENTRY] + flat_bars(OPENED + H, OPENED + 6 * H) + [
            bar(OPENED + 7 * H, 2.86, 2.90, 2.855, 2.89)]      # high >= SL
        out = self.manage(OPENED + 9 * H, bars)
        r = row(self.con, pid)
        self.assertEqual(1, out["closed"])
        self.assertEqual(0, out["be_armed"])
        self.assertTrue(str(r["exit_reason"]).startswith("sl"))
        self.assertAlmostEqual(SL_PLAN, float(r["sl"]),
                               msg="sl nie moze byc nadpisane entry")
        self.assertIsNone(r["be_timeout"])
        self.assertEqual(OPENED + 7 * H, int(r["closed_ts"]))


def _run_case(on, bars, clock, be_h=None):
    """Jeden przebieg paper_manage na SWIEZEJ bazie — zwraca (out, wiersze)."""
    fd, path = tempfile.mkstemp(suffix=".sqlite")
    os.close(fd)
    os.unlink(path)
    old_env = {k: os.environ.get(k) for k in ("TTL_BE_MODE", "BE_TIMEOUT_H")}
    con = ODB.open_db(path)
    try:
        RO.paper_init(con)
        os.environ["TTL_BE_MODE"] = "on" if on else "off"
        if be_h is None:
            os.environ.pop("BE_TIMEOUT_H", None)
        else:
            os.environ["BE_TIMEOUT_H"] = str(be_h)
        keys = dict(obs_id=1, token=TOKEN, tf=TF, side=SIDE, entry=ENTRY,
                    sl=SL_PLAN, tp1=TP1, tp2=TP2, size_pct=2.0,
                    opened_ts=OPENED, risk_sl=SL_PLAN, leg="entry",
                    exit_reason="OPEN:entry=v2;act=%d" % (OPENED - H))
        con.execute("INSERT INTO paper_positions (%s) VALUES (%s)"
                    % (",".join(keys), ",".join("?" for _ in keys)),
                    tuple(keys.values()))
        con.commit()
        out = RO.paper_manage(con, clock, bars_fn=Bars(bars),
                              funding={TOKEN: RATE})
        rows = [dict(x) for x in con.execute(
            "SELECT * FROM paper_positions ORDER BY id").fetchall()]
        return ({k: out[k] for k in ("closed", "partial", "be_armed")}, rows)
    finally:
        con.close()
        for suf in ("", "-wal", "-shm"):
            if os.path.exists(path + suf):
                os.unlink(path + suf)
        for k, v in old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


class TestTp1BeforeBe(unittest.TestCase):
    """(c) TP1 przed BE_TIMEOUT_H -> zachowanie bez zmian (identyczne wiersze)."""

    def test_tp1_przed_progiem_off_eq_on(self):
        bars = [BAR_ENTRY, bar(OPENED + 2 * H, 2.85, 2.852, 2.76, 2.77)]
        off = _run_case(False, bars, OPENED + 3 * H)
        on = _run_case(True, bars, OPENED + 3 * H)
        self.assertEqual(off, on)
        self.assertEqual(1, on[0]["partial"], msg="TP1 tworzy odnoge")
        self.assertEqual(0, on[0]["be_armed"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
