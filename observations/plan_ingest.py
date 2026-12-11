#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan_ingest.py — D2/B3 + C2: swieze planu dla obserwacji w bazie.

Po zapisaniu nowych obserwacji (run_observations.py --ingest) oraz przy
kazdym przebiegu przeliczamy pola planu (plan_state / entry_trigger /
entry_limit / invalidation / activation_cond / rr_at_trigger /
rr_entry / dist_to_trigger_pct / targets) i zapisujemy je w context_json.

C2 (zamrozenie po rozliczeniu):
  * `refresh_plans` POMIJA wiersze rozliczone (outcome IS NOT NULL albo
    obs_status='rozliczona') — plan rozliczonej obserwacji jest archiwum,
    nie zmienia sie pod biezaca cena;
  * `freeze_resolved` przelicza plan rozliczonych AS OF outcome_ts ( tylko
    swiece znane w momencie rozliczenia) i zapisuje plan_calc_ts=outcome_ts,
    wiec w bazie widac, ze plan nie jest nowszy niz rozliczenie;
  * `freeze_one` — to samo dla jednej obserwacji (wolane po ODB.resolve).

C1: wiersze z plan_state=SUPERSEDED sa archiwum — tez pomijane.

Ten sam mechanizm sluzy do backfillu (backfill_plan.py) — roznica to
zrodlo triggerow: swieczki (plan_ingest) vs. plik (plan_core).

ZERO zmian w silnikach tradingowych — zapisujemy wylacznie context_json
obserwacji (warstwa prezentacji/planu).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import plan_apply as PA  # noqa: E402

# kolumny niezbedne do decyzji C2 (zamrozenie)
_SQL = ("select id, token, tf, direction, stage, ts, context_json,"
        " outcome, obs_status, outcome_ts from observations")

FROZEN = "ZAMROZONE"


def _is_frozen(obs):
    """C2: czy plan tego wiersza jest archiwum (rozliczona / wygasla)."""
    if obs.get("outcome"):
        return True
    if str(obs.get("obs_status") or "") in ("rozliczona", "wygasla"):
        return True
    return False


def _superseded(ctx):
    """C1: czy wiersz zostal zastapiony nowsza obserwacja tej trojki."""
    return str((ctx or {}).get("plan_state") or "") == "SUPERSEDED"


def _plan_from_triage(ctx):
    """Czy geometria planu przyszla z triage (karta t_9ca05076).

    Takie wiersze maja poziomy z `plan_log` silnika ichimoku_rsi w
    `ctx["plan"]` — `refresh_plans` NIE MOZE ich nadpisac wlasnym planem
    z POI (`compute_plan` nie widzi distal/proximal/sl i zwrocilby
    `brak geometrii`, kasujac `plan_state`). Pierwszenstwo danych triage.

    Karta t_57cc50d2: wiersze `kind='plan'` (zwierciadlo TOP N planow,
    `cand_kind='plan'`) sa z DEFINICJI geometria silnika — nawet gdy brak
    TP (plan bez drabiny) nie wolno ich przeliczac z POI.
    """
    if str((ctx or {}).get("cand_kind") or "") == "plan":
        return True
    plan = (ctx or {}).get("plan")
    if not isinstance(plan, dict):
        return False
    if plan.get("entry") is None or plan.get("sl") is None:
        return False
    return plan.get("tp1") is not None or plan.get("tp2") is not None


def refresh_plans(con, only_missing=False, log=None):
    """Przelicza plan dla obserwacji AKTYWNYCH i zapisuje context_json.

    con      : sqlite3.Connection (otwarte przez observations_db.open_db)
    only_missing: True -> tylko obserwacje bez plan_state (szybki tryb
               po ingest); False -> wszystkie aktywne (odswiezanie stanow).
    Zwraca (updated, states) gdzie states to dict {stan: liczba}.

    C2: wiersze rozliczone/wygasle NIE sa przeliczane (plan zamrozony).
    C1: wiersze SUPERSEDED NIE sa przeliczane (archiwum).
    """
    rows = con.execute(_SQL).fetchall()
    states = {}
    upd = []
    frozen = 0
    for r in rows:
        obs = dict(r)
        ctx = PA._ctx_of(obs)
        if _is_frozen(obs):
            frozen += 1
            continue
        if _superseded(ctx):
            frozen += 1
            continue
        if _plan_from_triage(ctx):
            # karta t_9ca05076 §B: geometria z triage ma pierwszenstwo,
            # liczymy ja tylko jako stan (bez przeliczania)
            frozen += 1
            states[ctx.get("plan_state")] = states.get(
                ctx.get("plan_state"), 0) + 1
            continue
        if only_missing and ctx.get("plan_state"):
            states[ctx.get("plan_state")] = states.get(
                ctx.get("plan_state"), 0) + 1
            continue
        try:
            plan, state, reason = PA.compute_plan(obs, ctx)
        except Exception as e:      # plan nie moze wywrocic ingestu
            if log:
                log("plan blad id=%s: %s" % (obs.get("id"), e))
            continue
        if plan is None:
            # brak geometrii POI (np. obserwacje kontekstowe MARKET/MEGA) —
            # plan nie istnieje, ale zapisujemy powod, zeby UI mogl to pokazac
            states["BRAK_PLANU"] = states.get("BRAK_PLANU", 0) + 1
        else:
            states[state] = states.get(state, 0) + 1
        upd.append((json.dumps(_merge(ctx, plan, state, reason),
                               ensure_ascii=False, sort_keys=True),
                    obs["id"]))
    if upd:
        con.executemany("update observations set context_json = ? where id = ?",
                        upd)
        con.commit()
    if log:
        log("plan: zaktualizowano %d aktywnych %s (zamrozone/pominiete %d)"
            % (len(upd), states, frozen))
    return len(upd), states


def _merge(ctx, plan, state, reason):
    newctx = dict(ctx or {})
    if plan is None:
        newctx["plan_reason"] = reason
        newctx.pop("plan_state", None)
        return newctx
    newctx.update(plan)
    newctx["plan_state"] = state
    newctx["plan_reason"] = reason
    return newctx


def freeze_one(con, obs_id, log=None):
    """C2: zamraza plan JEDNEJ rozliczonej obserwacji (as of outcome_ts).

    Wolane po ODB.resolve — plan rozliczonego setupu to archiwum stanu
    z momentu rozliczenia, nie z dzisiejszej ceny.
    Zwraca (state, changed).
    """
    r = con.execute(_SQL + " where id=?", (int(obs_id),)).fetchone()
    if r is None:
        return None, False
    obs = dict(r)
    ctx = PA._ctx_of(obs)
    asof = int(obs.get("outcome_ts") or obs.get("ts") or 0)
    try:
        plan, state, reason = PA.compute_plan(obs, ctx, asof_ts=asof)
    except Exception as e:
        if log:
            log("freeze blad id=%s: %s" % (obs_id, e))
        return None, False
    if plan is None:
        newctx = dict(ctx)
        newctx["plan_reason"] = reason
        newctx.pop("plan_state", None)
    else:
        newctx = _merge(ctx, plan, state, reason)
        newctx["plan_calc_ts"] = asof
        newctx["plan_frozen"] = True
    con.execute("update observations set context_json=? where id=?",
                (json.dumps(newctx, ensure_ascii=False, sort_keys=True),
                 int(obs_id)))
    return state, True


def freeze_resolved(con, log=None, force=False):
    """C2 backfill: zamraza plan WSZYSTKICH rozliczonych obserwacji.

    Kazdy rozliczony wiersz dostaje plan policzony na swiecach do
    outcome_ts (cena z momentu rozliczenia), plan_calc_ts=outcome_ts
    i flage plan_frozen=1. Idempotentne: juz zamrozone (plan_calc_ts
    <= outcome_ts) sa pomijane, chyba ze force=True.

    Zwraca (zamrozone, stany) — stany to dict {plan_state: liczba}.
    """
    states = {}
    n = 0
    rows = con.execute(_SQL + " where outcome is not null").fetchall()
    upd = []
    for r in rows:
        obs = dict(r)
        ctx = PA._ctx_of(obs)
        asof = int(obs.get("outcome_ts") or obs.get("ts") or 0)
        try:
            calc = int(ctx.get("plan_calc_ts") or 0)
        except (TypeError, ValueError):
            calc = 0
        if not force and ctx.get("plan_frozen") and calc and calc <= asof:
            states[ctx.get("plan_state")] = states.get(
                ctx.get("plan_state"), 0) + 1
            continue
        if _plan_from_triage(ctx):
            # karta t_9ca05076: geometria triage jest archiwum sama w sobie —
            # nie przeliczamy jej z POI, tylko zamrazamy znacznikiem
            newctx = dict(ctx)
            newctx["plan_calc_ts"] = asof
            newctx["plan_frozen"] = True
            upd.append((json.dumps(newctx, ensure_ascii=False, sort_keys=True),
                        obs["id"]))
            n += 1
            states[ctx.get("plan_state")] = states.get(
                ctx.get("plan_state"), 0) + 1
            continue
        try:
            plan, state, reason = PA.compute_plan(obs, ctx, asof_ts=asof)
        except Exception as e:
            if log:
                log("freeze blad id=%s: %s" % (obs.get("id"), e))
            continue
        if plan is None:
            newctx = dict(ctx)
            newctx["plan_reason"] = reason
            newctx.pop("plan_state", None)
            newctx["plan_calc_ts"] = asof
            newctx["plan_frozen"] = True
            states["BRAK_PLANU"] = states.get("BRAK_PLANU", 0) + 1
        else:
            newctx = _merge(ctx, plan, state, reason)
            newctx["plan_calc_ts"] = asof
            newctx["plan_frozen"] = True
            states[state] = states.get(state, 0) + 1
        upd.append((json.dumps(newctx, ensure_ascii=False, sort_keys=True),
                    obs["id"]))
        n += 1
    if upd:
        con.executemany("update observations set context_json=? where id=?",
                        upd)
        con.commit()
    if log:
        log("freeze: zamrozono %d rozliczonych %s" % (n, states))
    return n, states


if __name__ == "__main__":
    import argparse
    import observations_db as ODB
    ap = argparse.ArgumentParser()
    ap.add_argument("--freeze", action="store_true",
                    help="zamroz plan rozliczonych (C2 backfill)")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    con = ODB.open_db()
    log = lambda m: print("[obs] %s" % m)   # noqa: E731
    if args.freeze:
        n, st = freeze_resolved(con, log=log, force=args.force)
        print("zamrozono %d, stany=%s" % (n, st))
    else:
        n, st = refresh_plans(con, only_missing=False, log=log)
        print("zaktualizowano %d, stany=%s" % (n, st))
    con.close()
