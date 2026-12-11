#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_obs_lifecycle.py — testy naprawy cyklu zycia obserwacji (P2).

Uruchomienie:  python3 test_obs_lifecycle.py
Wymaga >= 8/8 PASS. Testy dzialaja na TYMACZASOWEJ bazie w pamięci.
"""
import os
import sys
import tempfile
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import observations_db as ODB  # noqa: E402

RESULTS = []


def check(name, fn):
    try:
        fn()
        RESULTS.append((name, True, ""))
        print("PASS  %s" % name)
    except Exception as e:
        RESULTS.append((name, False, str(e)))
        print("FAIL  %s -> %s" % (name, e))
        traceback.print_exc()


def fresh_db():
    fd, path = tempfile.mkstemp(suffix=".sqlite")
    os.close(fd)
    os.unlink(path)
    con = ODB.open_db(path)
    return con, path


def mk_obs(con, **kw):
    d = {"ts": 1_700_000_000_000, "kind": "struktura", "token": "kTEST",
         "tf": "1h", "direction": "LONG", "stage": 3, "score_q": 45,
         "context": {"entry": 100.0, "sl": 95.0, "tp": 110.0}}
    d.update(kw)
    return ODB.insert_observation(con, d)


# ------------------------------------------------------------------ testy
def t1_schema_has_obs_status():
    con, p = fresh_db()
    cols = {r[1] for r in con.execute("PRAGMA table_info(observations)")}
    assert "obs_status" in cols, "brak kolumny obs_status"
    con.close()
    os.unlink(p)


def t2_resolve_sets_rozliczona():
    con, p = fresh_db()
    oid = mk_obs(con)
    assert ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    st = ODB.get_observation(con, oid)["obs_status"]
    assert st == "rozliczona", "obs_status=%s" % st
    con.close()
    os.unlink(p)


def t3_no_double_resolution():
    con, p = fresh_db()
    oid = mk_obs(con)
    assert ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    # drugie rozliczenie tym samym wynikiem — musi byc odrzucone
    assert not ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    n = con.execute("SELECT COUNT(*) FROM obs_outcome_log WHERE obs_id=?",
                    (oid,)).fetchone()[0]
    assert n == 1, "podwojne rozliczenie: %d wpisow w logu" % n
    con.close()
    os.unlink(p)


def t4_no_downgrade_of_stronger():
    con, p = fresh_db()
    oid = mk_obs(con)
    ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    # slabszy wynik nie moze nadpisac mocniejszego
    assert not ODB.resolve(con, oid, "nierozstrzygnieta", 1700000000000,
                           None, None, "nierozstrzygnieta")
    assert ODB.get_observation(con, oid)["outcome"] == "tp"
    con.close()
    os.unlink(p)


def t5_upgrade_weaker_to_stronger():
    con, p = fresh_db()
    oid = mk_obs(con)
    ODB.resolve(con, oid, "nierozstrzygnieta", 1700000000000, None, None,
                "nierozstrzygnieta")
    assert ODB.resolve(con, oid, "tp", 1700000001000, 110.0, 1.0, "tp")
    assert ODB.get_observation(con, oid)["outcome"] == "tp"
    con.close()
    os.unlink(p)


def t6_backfill_outcome_from_log():
    con, p = fresh_db()
    oid = mk_obs(con)
    ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    # symulacja rozbieznosci: kolumna wyzerowana przez rebuild
    con.execute("DROP TRIGGER IF EXISTS trg_obs_no_zero_outcome")
    con.execute("UPDATE observations SET outcome=NULL WHERE id=?", (oid,))
    fixed, before, no_log = ODB.backfill_outcome_from_log(con)
    assert fixed == 1, "fixed=%d" % fixed
    assert ODB.get_observation(con, oid)["outcome"] == "tp"
    con.close()
    os.unlink(p)


def t7_lifecycle_wygasla_after_60_bars():
    con, p = fresh_db()
    now = 1_700_000_000_000
    # 1h => 60 barow = 60h
    old_ts = now - 61 * 3600_000
    oid = mk_obs(con, ts=old_ts)
    cnt = ODB.sync_lifecycle_status(con, now)
    assert cnt["wygasla"] == 1, "cnt=%s" % cnt
    assert ODB.get_observation(con, oid)["obs_status"] == "wygasla"
    con.close()
    os.unlink(p)


def t8_lifecycle_do_rozliczenia_fresh():
    con, p = fresh_db()
    now = 1_700_000_000_000
    oid = mk_obs(con, ts=now - 10 * 3600_000)   # 10 barow
    cnt = ODB.sync_lifecycle_status(con, now)
    assert cnt["do_rozliczenia"] == 1, "cnt=%s" % cnt
    assert ODB.get_observation(con, oid)["obs_status"] == "do_rozliczenia"
    con.close()
    os.unlink(p)


def t9_lifecycle_rozliczona_after_resolve():
    con, p = fresh_db()
    now = 1_700_000_000_000
    oid = mk_obs(con, ts=now - 100 * 3600_000)
    ODB.resolve(con, oid, "sl", now, 95.0, -1.0, "sl")
    cnt = ODB.sync_lifecycle_status(con, now)
    assert cnt["rozliczona"] == 1, "cnt=%s" % cnt
    assert ODB.get_observation(con, oid)["obs_status"] == "rozliczona"
    con.close()
    os.unlink(p)


def t10_trigger_blocks_zeroing_history():
    con, p = fresh_db()
    oid = mk_obs(con)
    ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    blocked = False
    try:
        con.execute("UPDATE observations SET outcome=NULL WHERE id=?", (oid,))
    except Exception:
        blocked = True
    assert blocked, "trigger nie zablokowal wyzerowania outcome"
    assert ODB.get_observation(con, oid)["outcome"] == "tp"
    con.close()
    os.unlink(p)


def t11_trigger_blocks_delete_with_history():
    con, p = fresh_db()
    oid = mk_obs(con)
    ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    blocked = False
    try:
        con.execute("DELETE FROM observations WHERE id=?", (oid,))
    except Exception:
        blocked = True
    assert blocked, "trigger nie zablokowal usuniecia obserwacji z historia"
    con.close()
    os.unlink(p)


def t12_pm_status_not_touched():
    """Kolumna `status` (decyzja PM) nie moze byc nadpisana przez cykl zycia."""
    con, p = fresh_db()
    oid = mk_obs(con)
    ODB.set_status(con, oid, "zaakceptowana")
    ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    ODB.sync_lifecycle_status(con, 1_700_000_000_000)
    o = ODB.get_observation(con, oid)
    assert o["status"] == "zaakceptowana", "status=%s" % o["status"]
    assert o["obs_status"] == "rozliczona"
    con.close()
    os.unlink(p)


def t13_api_filter_lifecycle():
    """Filtr ?status=rozliczona|do_rozliczenia|wygasla -> obs_status."""
    js = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                      "..", "backend", "observationsRoutes.js")
    src = open(js, encoding="utf-8").read()
    assert "LIFECYCLE_STATUS" in src, "brak LIFECYCLE_STATUS w API"
    assert "obs_status IN" in src, "filtr nie uzywa obs_status"
    assert "n_rozliczona" in src and "n_wygasla" in src, "brak licznikow"
    con, p = fresh_db()
    now = 1_700_000_000_000
    a = mk_obs(con, ts=now - 100 * 3600_000)      # wygasla
    b = mk_obs(con, ts=now - 10 * 3600_000)       # do_rozliczenia
    c = mk_obs(con, ts=now - 100 * 3600_000)
    ODB.resolve(con, c, "tp", now, 110.0, 1.0, "tp")   # rozliczona
    ODB.sync_lifecycle_status(con, now)
    rows = {r["id"]: r["obs_status"] for r in
            con.execute("SELECT id, obs_status FROM observations")}
    assert rows[a] == "wygasla", rows
    assert rows[b] == "do_rozliczenia", rows
    assert rows[c] == "rozliczona", rows
    con.close()
    os.unlink(p)


def t14_list_observations_status_filter():
    con, p = fresh_db()
    now = 1_700_000_000_000
    a = mk_obs(con, ts=now - 100 * 3600_000)
    b = mk_obs(con, ts=now - 10 * 3600_000)
    ODB.sync_lifecycle_status(con, now)
    # filtr po kolumnie obs_status (jak w API)
    got = con.execute("SELECT id FROM observations WHERE obs_status=?",
                      ("wygasla",)).fetchall()
    assert [r[0] for r in got] == [a], got
    got = con.execute("SELECT id FROM observations WHERE obs_status=?",
                      ("do_rozliczenia",)).fetchall()
    assert [r[0] for r in got] == [b], got
    con.close()
    os.unlink(p)


def t15_backfill_log_reconstruction():
    """Kolumna z prawdziwym wynikiem bez sladu w logu -> log jest uzupelniany."""
    import backfill_obs
    con, p = fresh_db()
    oid = mk_obs(con)
    ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    # symulacja: log ma tylko slabszy wpis (jak po rebuildzie)
    con.execute("DELETE FROM obs_outcome_log WHERE obs_id=?", (oid,))
    con.execute("INSERT INTO obs_outcome_log (obs_id, resolved_by, method,"
                " bar_ts, note, ts) VALUES (?,?,?,?,?,?)",
                (oid, "engine", "nierozstrzygnieta", 1700000000000,
                 "stary wpis", 1700000000000))
    added, det = backfill_obs.rebuild_log(con)
    assert added == 1, "added=%d" % added
    cand = ODB.outcome_from_log(con, oid)
    assert cand["method"] == "tp", cand
    con.close()
    os.unlink(p)


def t16_log_is_append_only():
    """Po rekonstrukcji logu stary wpis NIE znika (append-only)."""
    import backfill_obs
    con, p = fresh_db()
    oid = mk_obs(con)
    ODB.resolve(con, oid, "tp", 1700000000000, 110.0, 1.0, "tp")
    con.execute("DELETE FROM obs_outcome_log WHERE obs_id=?", (oid,))
    con.execute("INSERT INTO obs_outcome_log (obs_id, resolved_by, method,"
                " bar_ts, note, ts) VALUES (?,?,?,?,?,?)",
                (oid, "engine", "nierozstrzygnieta", 1700000000000,
                 "stary wpis", 1700000000000))
    backfill_obs.rebuild_log(con)
    ms = [r[0] for r in con.execute(
        "SELECT method FROM obs_outcome_log WHERE obs_id=? ORDER BY ts", (oid,))]
    assert "nierozstrzygnieta" in ms, "stary wpis zniknal: %s" % ms
    assert "tp" in ms, ms
    con.close()
    os.unlink(p)


def t17_nierozstrzygnieta_is_not_rozliczona():
    """'nierozstrzygnieta' to brak rozstrzygniecia -> do_rozliczenia/wygasla."""
    con, p = fresh_db()
    now = 1_700_000_000_000
    oid = mk_obs(con, ts=now - 10 * 3600_000)
    ODB.resolve(con, oid, "nierozstrzygnieta", now, None, None,
                "nierozstrzygnieta")
    cnt = ODB.sync_lifecycle_status(con, now)
    assert cnt["do_rozliczenia"] == 1, "cnt=%s" % cnt
    assert ODB.get_observation(con, oid)["obs_status"] == "do_rozliczenia"
    con.close()
    os.unlink(p)


def t18_nowa_promoted_to_rozliczona():
    """Obserwacja z wynikiem i bez decyzji PM przestaje byc 'nowa'."""
    con, p = fresh_db()
    now = 1_700_000_000_000
    oid = mk_obs(con, ts=now - 10 * 3600_000)
    ODB.resolve(con, oid, "tp", now, 110.0, 1.0, "tp")
    ODB.sync_lifecycle_status(con, now)
    o = ODB.get_observation(con, oid) or {}
    assert o.get("status") == "rozliczona", "status=%s" % o.get("status")
    assert o.get("obs_status") == "rozliczona", o
    con.close()
    os.unlink(p)


def t19_wygasla_ttl_is_wygasla():
    con, p = fresh_db()
    now = 1_700_000_000_000
    oid = mk_obs(con, ts=now - 2 * 3600_000)
    ODB.resolve(con, oid, "wygasla_ttl", now, 100.0, 0.0, "wygasla_ttl")
    cnt = ODB.sync_lifecycle_status(con, now)
    assert cnt["wygasla"] == 1, "cnt=%s" % cnt
    assert ODB.get_observation(con, oid)["obs_status"] == "wygasla"
    con.close()
    os.unlink(p)


def t20_anulowana_jest_terminalna():
    """Karta t_d18c64a4: 'anulowana' (plan odrzucony) NIE jest cofana przez
    sync_lifecycle_status i NIE zmienia `status` (decyzja PM)."""
    con, p = fresh_db()
    now = 1_700_000_000_000
    oid = mk_obs(con, kind="alert", ts=now - 2 * 3600_000)
    con.execute("UPDATE observations SET obs_status='anulowana',"
                " outcome='plan_uniewazniony', outcome_ts=? WHERE id=?",
                (now, oid))
    cnt = ODB.sync_lifecycle_status(con, now)
    o = ODB.get_observation(con, oid) or {}
    assert cnt.get("anulowana") == 1, "cnt=%s" % cnt
    assert o.get("obs_status") == "anulowana", o
    assert o.get("status") == "nowa", "status PM ruszony: %s" % o.get("status")
    assert o.get("outcome") == "plan_uniewazniony", o
    con.close()
    os.unlink(p)


import re  # noqa: E402

TESTS = [v for k, v in globals().items()
         if re.fullmatch(r"t\d+_[a-z_0-9]+", k)]
TESTS.sort(key=lambda f: int(f.__name__[1:].split("_")[0]))

if __name__ == "__main__":
    for fn in TESTS:
        check(fn.__name__, fn)
    ok = sum(1 for _, o, _ in RESULTS if o)
    print("\n=== %d/%d PASS ===" % (ok, len(RESULTS)))
    for name, o, err in RESULTS:
        if not o:
            print("  FAIL %s: %s" % (name, err))
    sys.exit(0 if ok == len(RESULTS) and len(RESULTS) >= 8 else 1)
