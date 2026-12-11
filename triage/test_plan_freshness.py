#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_plan_freshness.py — testy BRAMKI SWIEZOSCI PLANU (karta t_e86bd958).

Uruchomienie:  python3 test_plan_freshness.py
Bramka: kandydat, ktorego plan NIE jest juz WAIT w NAJNOWSZYM przebiegu
(zrodlo: ichimoku_rsi `plan_log` / forward_lilben `plans`), nie moze byc
T1/T2 — dostaje tier STALE z powodem, ale zachowuje score_q.

Testy uzywaja SYNTETYCZNYCH baz w katalogu tymczasowym: bramka przyjmuje
gotowe `states`/`lilben`, wiec nie dotykamy produkcyjnych sqlite.
"""
import json
import os
import sqlite3
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import triage_ingest as TI

TESTS = []


def t(fn):
    TESTS.append(fn)
    return fn


def eq(a, b, msg=""):
    assert a == b, "%s: %r != %r" % (msg, a, b)


def cand(token, tf, side, engine="ichimoku_rsi", score_q=64, tier="T2"):
    return {
        "token": token, "tf": tf, "side": side, "engine": engine,
        "kind": "plan", "score_q": score_q, "tier": tier,
        "stale_sources": [], "context": {},
    }


def plan_log_db(path, run_id, rows):
    """Miniatura plan_log: [(token, tf, up_state, dn_state, up_reason, dn_reason)]."""
    con = sqlite3.connect(path)
    con.execute(
        "CREATE TABLE plan_log (run_id INTEGER, ts INTEGER, token TEXT, tf TEXT,"
        " plan_up_state TEXT, plan_dn_state TEXT,"
        " plan_up_reason TEXT, plan_dn_reason TEXT)")
    now = int(time.time())
    for row in rows:
        con.execute("INSERT INTO plan_log VALUES (?,?,?,?,?,?,?,?)",
                    (run_id, now) + tuple(row))
    con.commit()
    con.close()


def lb_db(path, plans):
    """Miniatura `plans` Lil Bena: [(token, tf, side, stage, expires_ms)]."""
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE plans (id INTEGER PRIMARY KEY AUTOINCREMENT,"
                " ts INTEGER, token TEXT, tf TEXT, side TEXT, entry REAL,"
                " entry_trigger REAL, sl REAL, tp1 REAL, tp2 REAL, rr REAL,"
                " stage INTEGER, detector TEXT, context_json TEXT)")
    now_ms = int(time.time() * 1000)
    for tok, tf, side, stage, exp in plans:
        con.execute(
            "INSERT INTO plans (ts, token, tf, side, stage, context_json)"
            " VALUES (?,?,?,?,?,?)",
            (now_ms, tok, tf, side, stage, json.dumps({"expires_ms": exp})))
    con.commit()
    con.close()
    return now_ms


# --------------------------------------------------- MON: przyklad z zywego UI
@t
def test_mon_no_plan_odrzucony():
    """MON 1h SHORT: plan_log run 43 ma NO_PLAN + reason rr_v2 1.39 < 1.5."""
    d = tempfile.mkdtemp()
    db = os.path.join(d, "ichimoku.sqlite")
    plan_log_db(db, 43, [
        ("MON", "1h", "NO_PLAN", "NO_PLAN",
         "rr_v2 1.11 < 1.5 (tp1 0.009349)", "rr_v2 1.39 < 1.5 (tp1 0.00858)"),
    ])
    run, states = TI.read_plan_states(db)
    eq(run, 43, "run_id plan_log")
    c = cand("MON", "1h", "SHORT")
    stats = TI.plan_freshness_gate([c], states=states, plan_run=run, lilben=None)
    eq(stats["invalid"], 1, "MON musi byc uniewazniony")
    assert "rr_v2 1.39 < 1.5 (tp1 0.00858)" in c["plan_invalid_reason"], c
    assert "NO_PLAN" in c["plan_invalid_reason"], c
    eq(c["context"]["plan_freshness"]["state"], "INVALID", "kontrakt context")


@t
def test_wait_zostaje():
    """Plan nadal WAIT -> kandydat nietkniety."""
    d = tempfile.mkdtemp()
    db = os.path.join(d, "ichimoku.sqlite")
    plan_log_db(db, 43, [("MON", "1h", "NO_PLAN", "WAIT", "rr_v2 1.11 < 1.5", None)])
    run, states = TI.read_plan_states(db)
    c = cand("MON", "1h", "SHORT")
    stats = TI.plan_freshness_gate([c], states=states, plan_run=run, lilben=None)
    eq(stats["invalid"], 0, "WAIT nie moze byc uniewazniony")
    eq(c.get("plan_invalid_reason"), None, "brak powodu")


@t
def test_strona_liczy_sie_osobno():
    """WAIT po LONG nie ratuje SHORT-a (stan jest per strona)."""
    d = tempfile.mkdtemp()
    db = os.path.join(d, "ichimoku.sqlite")
    plan_log_db(db, 43, [("MON", "1h", "WAIT", "NO_PLAN", None, "brak magnesow")])
    run, states = TI.read_plan_states(db)
    short = cand("MON", "1h", "SHORT")
    long_ = cand("MON", "1h", "LONG")
    TI.plan_freshness_gate([short, long_], states=states, plan_run=run, lilben=None)
    eq(short["plan_invalid"], True, "SHORT (NO_PLAN) uniewazniony")
    eq(long_.get("plan_invalid"), None, "LONG (WAIT) zostaje")


@t
def test_brak_wiersza_w_najnowszym_runie():
    """Token/tf zniknal z najnowszego przebiegu -> STALE z powodem."""
    d = tempfile.mkdtemp()
    db = os.path.join(d, "ichimoku.sqlite")
    plan_log_db(db, 43, [("BTC", "1h", "WAIT", "WAIT", None, None)])
    run, states = TI.read_plan_states(db)
    c = cand("MON", "1h", "SHORT")
    TI.plan_freshness_gate([c], states=states, plan_run=run, lilben=None)
    assert "brak wiersza MON/1h" in c["plan_invalid_reason"], c


@t
def test_lilben_wygasly():
    """Plan Lil Bena z expires_ms < now -> STALE."""
    d = tempfile.mkdtemp()
    db = os.path.join(d, "lb.sqlite")
    now_ms = lb_db(db, [("MON", "2h", "SHORT", 3, int(time.time() * 1000) - 3600 * 1000)])
    live = TI.read_lilben_live(db, now_ms=now_ms)
    c = cand("MON", "2h", "SHORT", engine="forward_lilben")
    stats = TI.plan_freshness_gate([c], states={}, plan_run=None, lilben=live)
    eq(stats["invalid"], 1, "wygasly plan Lil Bena")
    assert "wygasl" in c["plan_invalid_reason"], c


@t
def test_lilben_zywy():
    d = tempfile.mkdtemp()
    db = os.path.join(d, "lb.sqlite")
    now_ms = lb_db(db, [("MON", "2h", "SHORT", 3, int(time.time() * 1000) + 3600 * 1000)])
    live = TI.read_lilben_live(db, now_ms=now_ms)
    c = cand("MON", "2h", "SHORT", engine="forward_lilben")
    stats = TI.plan_freshness_gate([c], states={}, plan_run=None, lilben=live)
    eq(stats["invalid"], 0, "zywy plan Lil Bena zostaje")


@t
def test_lilben_anulowany_stage0():
    """Anulowanie regula P1c = stage 0 (w lb.sqlite nie ma `cancelled_pen`)."""
    d = tempfile.mkdtemp()
    db = os.path.join(d, "lb.sqlite")
    now_ms = lb_db(db, [("MON", "2h", "SHORT", 0, int(time.time() * 1000) + 3600 * 1000)])
    live = TI.read_lilben_live(db, now_ms=now_ms)
    c = cand("MON", "2h", "SHORT", engine="forward_lilben")
    TI.plan_freshness_gate([c], states={}, plan_run=None, lilben=live)
    eq(c["plan_invalid"], True, "stage=0 = anulowany")
    assert "stage=0" in c["plan_invalid_reason"], c


@t
def test_kandydat_bez_planu_nietkniety():
    """Kandydat z samego BB (bez planu) nie jest przedmiotem bramki."""
    c = cand("MON", "1h", "SHORT", engine="bollinger_confirm", score_q=50, tier="T1")
    stats = TI.plan_freshness_gate([c], states={}, plan_run=None, lilben=None)
    eq(stats["invalid"], 0, "brak planu = brak werdyktu")
    eq(c.get("plan_invalid"), None, "nietkniety")


@t
def test_dwa_zrodla_jedno_zywe():
    """ichimoku martwy + lilben zywy -> kandydat zostaje (jest jeszcze plan)."""
    d = tempfile.mkdtemp()
    ichi = os.path.join(d, "ichimoku.sqlite")
    plan_log_db(ichi, 43, [("MON", "2h", "NO_PLAN", "NO_PLAN", "x", "y")])
    run, states = TI.read_plan_states(ichi)
    lb = os.path.join(d, "lb.sqlite")
    now_ms = lb_db(lb, [("MON", "2h", "SHORT", 3, int(time.time() * 1000) + 3600 * 1000)])
    live = TI.read_lilben_live(lb, now_ms=now_ms)
    c = cand("MON", "2h", "SHORT", engine="forward_lilben,ichimoku_rsi")
    stats = TI.plan_freshness_gate([c], states=states, plan_run=run, lilben=live)
    eq(stats["invalid"], 0, "jedno zywe zrodlo planu wystarcza")


@t
def test_fail_open_brak_zrodel():
    """Brak danych zrodlowych = NIE uniewazniamy (fail-open, zero zmyslonych werdyktow)."""
    # `{}` (nie None) = zrodlo odczytane, ale bez danych; None = "nie podano,
    # czytaj sam". Fail-open dotyczy ODCZYTANEGO zrodla bez danych.
    c = cand("MON", "1h", "SHORT")
    stats = TI.plan_freshness_gate([c], states={}, plan_run=None, lilben={})
    eq(stats["invalid"], 0, "fail-open")
    eq(stats["skipped"] is not None, True, "jawny marker skip")
    eq(c.get("plan_invalid"), None, "nietkniety")


@t
def test_fail_open_ichimoku_bez_danych():
    """plan_log nieczytelny, lilben dziala -> kandydat ichimoku NIE uniewazniany."""
    d = tempfile.mkdtemp()
    db = os.path.join(d, "lb.sqlite")
    now_ms = lb_db(db, [("BTC", "2h", "LONG", 3, int(time.time() * 1000) + 3600 * 1000)])
    live = TI.read_lilben_live(db, now_ms=now_ms)
    c = cand("MON", "1h", "SHORT")            # ichimoku, brak stanow -> fail-open
    stats = TI.plan_freshness_gate([c], states={}, plan_run=None, lilben=live)
    eq(stats["invalid"], 0, "brak danych plan_log nie jest dowodem smierci planu")
    eq(c.get("plan_invalid"), None, "nietkniety")


@t
def test_apply_tier_stale_zachowuje_score():
    """apply_plan_freshness: tier STALE, score_q ZOSTAJE, powod w tier_reason."""
    c = cand("MON", "1h", "SHORT", score_q=64, tier="T2")
    c["plan_invalid"] = True
    c["plan_invalid_reason"] = "1h SHORT NO_PLAN: rr_v2 1.39 < 1.5 (tp1 0.00858)"
    stats = {}
    n = TI.apply_plan_freshness([c], stats)
    eq(n, 1, "jeden kandydat")
    eq(c["tier"], "STALE", "tier")
    eq(c["score_q"], 64, "score_q zachowany (widac co setup byl wart)")
    assert c["tier_reason"].startswith("plan_unieważniony: "), c["tier_reason"]
    assert "plan_freshness" in c["stale_sources"], c["stale_sources"]
    eq(stats["plan_invalid_applied"], 1, "licznik w stats")
    # kandydat zdrowy nietkniety
    ok = cand("BTC", "1h", "LONG", tier="T1")
    TI.apply_plan_freshness([ok], stats)
    eq(ok["tier"], "T1", "zdrowy kandydat nietkniety")


@t
def test_brak_tabeli_plans_lilben():
    """Brak tabeli `plans` (silnik w trybie positions) -> None = fail-open."""
    d = tempfile.mkdtemp()
    db = os.path.join(d, "lb.sqlite")
    sqlite3.connect(db).close()
    eq(TI.read_lilben_live(db, now_ms=int(time.time() * 1000)), None, "brak tabeli")


def main():
    fails = 0
    for fn in TESTS:
        try:
            fn()
            print("PASS %s" % fn.__name__)
        except AssertionError as e:
            fails += 1
            print("FAIL %s: %s" % (fn.__name__, e))
        except Exception as e:                                       # noqa: BLE001
            fails += 1
            print("ERROR %s: %r" % (fn.__name__, e))
    print("\n%d/%d PASS" % (len(TESTS) - fails, len(TESTS)))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
