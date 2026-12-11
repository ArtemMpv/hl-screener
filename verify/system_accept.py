#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
system_accept.py — narzędzie ODBIORU systemu HL Screener (24 bramki).

Zasady:
  * READ-ONLY wobec produkcji: żadnych zapisów do silników, server.js, dist/,
    baz ani data/*/perp/**. Bazy otwierane wyłącznie `mode=ro`.
  * Zapisuje wyłącznie do <REPO>/verify/:
        - <REPO>/verify/out/accept.json
        - <REPO>/verify/out/SYSTEM-ACCEPT-<YYYYMMDD-HHMM>.md
        - <REPO>/verify/baseline.md5        (tylko przy pierwszym uruchomieniu)
  * Kod wyjścia 0 TYLKO gdy wszystkie bramki = PASS (FAIL/SKIP ⇒ 1).
  * Każda bramka zwraca zmierzoną wartość w `evidence` (nie opis).

Bramki: A1-A3 (dane), B1-B3 (silniki), C1-C3 (scoring), D1-D3 (triage),
E1-E2 (obserwacje), F1-F2 (paper), G1-G2 (kontekst), H1-H2 (API),
I1-I3 (UI, tylko --with-ui), J1-J2 (rollback).

Użycie:
    python3 <REPO>/verify/system_accept.py              # tabela + raport + accept.json
    python3 <REPO>/verify/system_accept.py --json       # + blok JSON na stdout
    python3 <REPO>/verify/system_accept.py --with-ui    # bramki I1-I3 przez headless CDP
"""

import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import argparse
import base64
import glob
import gzip
import hashlib
import json
import os
import random
import re
import socket
import sqlite3
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

VERSION = "1.1.0"
API = os.environ.get("ACCEPT_API", "http://127.0.0.1:54450")
UI = os.environ.get("ACCEPT_UI", "http://127.0.0.1:3000")
ROOT = os.environ.get("ACCEPT_ROOT", ROOT_DIR)
DATA_DIR = os.path.join(ROOT, "data")
VERIFY_DIR = os.path.join(ROOT, "verify")
OUT_DIR = os.path.join(VERIFY_DIR, "out")
BASELINE = os.path.join(VERIFY_DIR, "baseline.md5")
HTTP_TIMEOUT = 10.0
TFS = [("15m", 15), ("1h", 60), ("3h", 180), ("1d", 1440)]
TF_MIN = dict(TFS)
UNIVERSE_N_EXPECTED = 179


# --------------------------------------------------------------------- pomoce
def now_ms():
    return int(time.time() * 1000)


def hget(headers, name):
    for k, v in (headers or {}).items():
        if k.lower() == name.lower():
            return v
    return None


def http_get(path, timeout=HTTP_TIMEOUT, base=None):
    """GET → (obj|None, meta). meta: code, elapsed, headers, size, error."""
    url = (base or API) + path
    req = urllib.request.Request(url, headers={
        "Accept": "application/json",
        "Accept-Encoding": "gzip",
        "User-Agent": "system-accept/" + VERSION,
    })
    t0 = time.perf_counter()
    code, headers, raw = None, {}, b""
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            code = r.getcode()
            headers = dict(r.headers)
            raw = r.read()
    except urllib.error.HTTPError as e:
        el = time.perf_counter() - t0
        try:
            body = e.read()[:300]
        except Exception:
            body = b""
        return None, {"code": e.code, "elapsed": el, "headers": dict(e.headers or {}),
                      "size": 0, "error": "HTTP %d: %s" % (e.code, body.decode("utf-8", "replace")[:200])}
    except Exception as e:
        el = time.perf_counter() - t0
        return None, {"code": None, "elapsed": el, "headers": {},
                      "size": 0, "error": "siec: %s: %s" % (type(e).__name__, e)}
    el = time.perf_counter() - t0
    if (hget(headers, "Content-Encoding") or "").lower() == "gzip":
        try:
            raw = gzip.decompress(raw)
        except Exception:
            pass
    try:
        obj = json.loads(raw.decode("utf-8"))
    except Exception as e:
        return None, {"code": code, "elapsed": el, "headers": headers, "size": len(raw),
                      "error": "JSON: %s" % e}
    return obj, {"code": code, "elapsed": el, "headers": headers, "size": len(raw), "error": None}


def gate(gid, name, status, evidence, note=None):
    return {"id": gid, "name": name, "status": status, "evidence": evidence,
            "note": note or ""}


def fmt_list(items, limit=6):
    items = list(items)
    if not items:
        return "0"
    s = ", ".join(str(x) for x in items[:limit])
    if len(items) > limit:
        s += " (+%d)" % (len(items) - limit)
    return s


def ro_sqlite(path):
    """Read-only sqlite (URI mode=ro — zero zapisów)."""
    return sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=5)


OBS_DB = os.environ.get("ACCEPT_OBS_DB", os.path.join(DATA_DIR, "observations", "obs.sqlite"))
ELIGIBLE_HOURS = 24


def obs_split(hours=ELIGIBLE_HOURS):
    """(ok, dict, err) — rozbicie tabeli observations po wieku i rozliczeniu.

    READ-ONLY. Wiek wpisu liczony od `ts` (ms) do teraz. Używane przez bramkę E2
    do metryki `resolved_pct_eligible` = rozliczone / (rozliczone + otwarte > N h).
    """
    if not os.path.exists(OBS_DB):
        return False, {}, "brak pliku %s" % OBS_DB
    try:
        con = ro_sqlite(OBS_DB)
        now = now_ms()
        win = int(hours) * 3600000
        row = con.execute(
            "SELECT COUNT(*) n_all,"
            " SUM(CASE WHEN outcome IS NOT NULL THEN 1 ELSE 0 END) n_res,"
            " SUM(CASE WHEN outcome IS NULL AND (? - ts) > ? THEN 1 ELSE 0 END) n_old,"
            " SUM(CASE WHEN outcome IS NULL AND (? - ts) <= ? THEN 1 ELSE 0 END) n_young"
            " FROM observations", (now, win, now, win)).fetchone()
        con.close()
    except Exception as e:
        return False, {}, "%s: %s" % (type(e).__name__, e)
    d = {"total": int(row[0] or 0), "resolved": int(row[1] or 0),
         "open_older": int(row[2] or 0), "open_younger": int(row[3] or 0),
         "window_h": int(hours), "db": OBS_DB}
    return True, d, None



def tail_entries(path, want=8, chunk=8192):
    """Ostatnie wpisy tablicy OHLCV bez parsowania całego pliku (data.json bywa 20k wpisów)."""
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        f.seek(max(0, size - chunk))
        tail = f.read().decode("utf-8", "replace")
    pat = r"\[\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)*)\s*\]"
    els = re.findall(pat, tail)
    out = []
    for e in els[-want:]:
        try:
            parts = [float(x) for x in e.split(",")]
        except ValueError:
            continue
        if len(parts) >= 7:
            out.append(parts)
    return out


def data_path(token, tf):
    return os.path.join(DATA_DIR, token, "perp", "hyperliquid", tf, "data.json")


def load_universe():
    p = os.path.join(DATA_DIR, "universe.json")
    with open(p, "r", encoding="utf-8") as f:
        d = json.load(f)
    if isinstance(d, dict):
        d = d.get("tokens") or d.get("universe") or []
    return [str(x) for x in d]


# ---------------------------------------------------------------- A. DANE
def gate_A1():
    """universe.json == GET /tokens == tokens_scanned każdego silnika."""
    uni = load_universe()
    toks, meta_t = http_get("/tokens")
    if toks is None:
        return gate("A1", "universe.json = /tokens = tokens_scanned silników", "FAIL",
                    "GET /tokens: %s" % meta_t.get("error"))
    state, meta_s = http_get("/api/v1/state?force=1")
    if state is None:
        return gate("A1", "universe.json = /tokens = tokens_scanned silników", "FAIL",
                    "GET /api/v1/state: %s" % meta_s.get("error"))
    engines = state.get("engines") or []
    reported, absent = {}, []
    for e in engines:
        name = e.get("name")
        val = e.get("tokens_scanned")
        if isinstance(val, int):
            reported[name] = val
            continue
        note = str(e.get("note") or "")
        m = re.search(r"\btokens\s*=\s*(\d+)", note)
        if m:
            reported[name + "(note)"] = int(m.group(1))
            continue
        m = re.search(r"universe\s*=\s*[^/]*/(\d+)", note)
        if m:
            reported[name + "(note)"] = int(m.group(1))
            continue
        absent.append(name)
    bad = {k: v for k, v in reported.items() if v != len(uni)}
    ok = (len(uni) == UNIVERSE_N_EXPECTED and len(toks) == len(uni) and not bad)
    ev = ("universe.json=%d · /tokens=%d · silniki: %s · bez pola tokens_scanned: %s"
          % (len(uni), len(toks),
             ", ".join("%s=%d" % (k, v) for k, v in sorted(reported.items())) or "brak",
             fmt_list(absent)))
    if bad:
        ev += " · NIEZGODNE: %s" % ", ".join("%s=%d" % (k, v) for k, v in bad.items())
    breadth = (state.get("breadth") or {})
    note = ("breadth.tokens_scanned=%s (pokrycie OHLCV 1d, nie lista silnika — poza bramką)"
            % breadth.get("tokens_scanned"))
    return gate("A1", "universe.json = /tokens = tokens_scanned silników",
                "PASS" if ok else "FAIL", ev, note)


HL_INFO = os.environ.get("ACCEPT_HL", "https://api.hyperliquid.xyz/info")
A2_HL_TF = {"15m": "15m", "1h": "1h", "3h": "1h", "1d": "1d"}   # HL nie ma 3h
A2_HL_MS = {"15m": 900000, "1h": 3600000, "1d": 86400000}


def hl_newer_after(token, tf, since_ms, timeout=8.0, tries=3):
    """(ok, newest_ts, vol_sum_newer) z API HL.

    ok=False   -> API nie odpowiedziało (429/inne) po `tries` próbach — NIE zgadujemy
    newest_ts  -> ts najnowszej domkniętej świecy (None gdy brak)
    vol_sum_newer -> suma wolumenu domkniętych świec NOWSZYCH niż since_ms
                     (0 => po naszej ostatniej świecy nie było transakcji)
    """
    tf_hl = A2_HL_TF.get(tf)
    if not tf_hl:
        return (False, None, 0.0)
    step = A2_HL_MS.get(tf_hl, 3600000)
    body = {"type": "candleSnapshot", "req": {
        "coin": token, "interval": tf_hl,
        "startTime": int(since_ms), "endTime": int(now_ms())}}
    arr = None
    for i in range(max(1, tries)):
        try:
            req = urllib.request.Request(HL_INFO, json.dumps(body).encode(),
                                         {"Content-Type": "application/json"})
            arr = json.loads(urllib.request.urlopen(req, timeout=timeout).read())
            break
        except Exception:
            arr = None
            if i + 1 < tries:
                time.sleep(1.2 * (i + 1))
    if not isinstance(arr, list):
        return (False, None, 0.0)
    now = now_ms()
    newest, vsum = None, 0.0
    for b in arr:
        try:
            t = int(b["t"])
        except Exception:
            continue
        if now - (t + step) < 0:          # świeca jeszcze niedomknięta
            continue
        if newest is None or t > newest:
            newest = t
        if t > int(since_ms):
            try:
                vsum += float(b.get("v") or 0.0)
            except Exception:
                pass
    return (True, newest, vsum)


def gate_A2():
    """Świeżość: 179 tokenów × TF, opóźnienie ≤ 1,5 × tf (forming==0).

    Wyjątek `no_new_trades` (karta t_4ec3ae6a §3): token bez transakcji nie może
    wywalać FAIL. Brak transakcji stwierdzamy DOWODEM na świecach, nie domysłem:
      (a) 3 ostatnie domknięte świece w pliku mają vol == 0, albo
      (b) API HL nie ma ANI JEDNEJ nowszej domkniętej świecy, albo
      (c) nowsze domknięte świece w API mają SUMĘ wolumenu == 0
          (kubły istnieją, ale nie było w nich transakcji).
    FAIL tylko wtedy, gdy świeca brakuje, a transakcje SĄ; brak odpowiedzi API
    (429) też jest FAIL — nie zamieniamy braku wiedzy na PASS.
    """
    uni = load_universe()
    now = now_ms() / 1000.0
    per_tf = {tf: {"max_lag": None, "worst": None, "stale": 0, "missing": [],
                   "noforming": [], "notrades": [], "apierr": []}
              for tf, _ in TFS}
    total = 0
    stale_all, missing_all, noform_all, notrades_all, apierr_all = [], [], [], [], []
    for tok in uni:
        for tf, tmin in TFS:
            total += 1
            p = data_path(tok, tf)
            if not os.path.exists(p):
                per_tf[tf]["missing"].append(tok)
                missing_all.append("%s/%s" % (tok, tf))
                continue
            ents = tail_entries(p, want=8)
            closed = [e for e in ents if int(e[6]) == 0]
            if not closed:  # rzadkie: ostatnia domknięta świeca głębiej niż 8 KB końcówki
                ents = tail_entries(p, want=200, chunk=65536)
                closed = [e for e in ents if int(e[6]) == 0]
            if not closed:
                per_tf[tf]["noforming"].append(tok)
                noform_all.append("%s/%s" % (tok, tf))
                continue
            last = max(int(e[0]) for e in closed) / 1000.0
            lag_min = (now - last) / 60.0 - tmin
            rec = per_tf[tf]
            if rec["max_lag"] is None or lag_min > rec["max_lag"]:
                rec["max_lag"] = lag_min
                rec["worst"] = tok
            if lag_min > 1.5 * tmin:
                last3 = sorted(closed, key=lambda x: int(x[0]))[-3:]
                vols = [float(e[5]) for e in last3]
                why = None
                if len(vols) >= 3 and all(v == 0 for v in vols):
                    why = "vol=0 w 3 ostatnich świecach"
                else:
                    ok_api, newest, vnew = hl_newer_after(tok, tf, int(last * 1000))
                    if not ok_api:
                        why = None          # nie wiemy -> FAIL (nie zgadujemy)
                        rec["apierr"].append(tok)
                        apierr_all.append("%s/%s" % (tok, tf))
                    elif newest is None or newest <= int(last * 1000):
                        why = "API HL: brak nowszych świec (brak transakcji)"
                    elif vnew == 0:
                        why = "API HL: nowsze świece vol=0 (brak transakcji)"
                if why:
                    rec["notrades"].append((tok, why))
                    notrades_all.append("%s/%s lag=%.0fmin (%s)"
                                        % (tok, tf, lag_min, why))
                else:
                    rec["stale"] += 1
                    stale_all.append("%s/%s lag=%.0fmin>%.0f"
                                     % (tok, tf, lag_min, 1.5 * tmin))
    ok = not stale_all and not missing_all and not noform_all
    ev = "; ".join("%s: max lag %.0f min (%s, limit %.0f) · stale %d · bez transakcji %d"
                   % (tf, per_tf[tf]["max_lag"] if per_tf[tf]["max_lag"] is not None else -1,
                      per_tf[tf]["worst"] or "-", 1.5 * TF_MIN[tf], per_tf[tf]["stale"],
                      len(per_tf[tf]["notrades"]))
                   for tf, _ in TFS)
    ev = "par %d · %s · brak plików %d · brak wpisu forming=0 %d" % (
        total, ev, len(missing_all), len(noform_all))
    if stale_all:
        ev += " · PRZEKROCZENIA: %s" % fmt_list(stale_all)
    if notrades_all:
        toks_nt = sorted({t for t, _ in sum([per_tf[tf]["notrades"] for tf, _ in TFS], [])})
        ev += " · no_new_trades (%d) [%s] — brak transakcji potwierdzony na świecach/API, NIE daje FAIL: %s" % (
            len(notrades_all), ", ".join(toks_nt), fmt_list(notrades_all, 40))
    if apierr_all:
        ev += " · API HL nieodpowiedziane (FAIL): %s" % fmt_list(apierr_all)
    if missing_all:
        ev += " · BRAK PLIKÓW: %s" % fmt_list(missing_all)
    if noform_all:
        ev += " · BEZ forming=0: %s" % fmt_list(noform_all)
    return gate("A2", "Świeżość OHLCV (179 × 4 TF, ≤1,5×TF od domknięcia)",
                "PASS" if ok else "FAIL", ev,
                ("wyjątek no_new_trades jest jawnie wyliczony w dowodzie (lista tokenów), nie ukryty; "
                 "kwalifikacja wymaga dowodu: 3 ostatnie świece vol=0, albo API HL bez nowszych świec, "
                 "albo nowsze świece w API z sumą vol=0 — 429 to nadal FAIL" if notrades_all else None))


def gate_A3():
    """Duplikaty (token, ts) w 3 losowych tokenach × 4 TF."""
    uni = load_universe()
    sample = random.sample(uni, 3)
    dups, checked, rows_total = [], 0, 0
    for tok in sample:
        for tf, _ in TFS:
            p = data_path(tok, tf)
            if not os.path.exists(p):
                dups.append("%s/%s BRAK PLIKU" % (tok, tf))
                continue
            try:
                with open(p, "r", encoding="utf-8") as f:
                    arr = json.load(f)
            except Exception as e:
                dups.append("%s/%s odczyt: %s" % (tok, tf, e))
                continue
            checked += 1
            rows_total += len(arr)
            ts = [x[0] for x in arr if isinstance(x, (list, tuple)) and x]
            d = len(ts) - len(set(ts))
            if d:
                dups.append("%s/%s dup=%d" % (tok, tf, d))
    ok = not dups
    ev = "losowe tokeny: %s · sprawdzone pliki %d · wpisów %d · duplikaty (token,ts): %d" % (
        ", ".join(sample), checked, rows_total, len(dups))
    if dups:
        ev += " · %s" % fmt_list(dups)
    return gate("A3", "Duplikaty (token, ts) — 3 tokeny × 4 TF", "PASS" if ok else "FAIL", ev)


# ------------------------------------------------------------- B. SILNIKI
def gate_B1():
    """engines[]: status ok, errors 0, age_min < 2 × interval_min (archived pomijane)."""
    state, meta = http_get("/api/v1/state?force=1")
    if state is None:
        return gate("B1", "Stan silników (status/errors/age)", "FAIL",
                    "GET /api/v1/state: %s" % meta.get("error"))
    engines = state.get("engines") or []
    rows, fails, archived = [], [], []
    for e in engines:
        name = e.get("name")
        st = e.get("status")
        if st == "archived":
            archived.append(name)
            continue
        errs = e.get("errors")
        age = e.get("age_min")
        ivl = e.get("interval_min")
        lim = 2 * ivl if isinstance(ivl, (int, float)) else None
        err_txt = "brak licznika" if errs is None else str(errs)
        rows.append("%s: %s/err=%s/age=%s<%s" % (name, st, err_txt, age, lim))
        if st != "ok":
            fails.append("%s status=%s" % (name, st))
        if errs not in (0, None):
            fails.append("%s errors=%s" % (name, errs))
        if not isinstance(age, (int, float)) or lim is None or age >= lim:
            fails.append("%s age=%s ≥ limit %s" % (name, age, lim))
    ok = not fails and bool(rows)
    ev = "%d silników aktywnych: %s · archived pominięte: %s" % (
        len(rows), " · ".join(rows), fmt_list(archived))
    if fails:
        ev += " · NARUSZENIA: %s" % fmt_list(fails)
    return gate("B1", "engines[]: status ok · errors 0 · age < 2×interval",
                "PASS" if ok else "FAIL", ev,
                "silniki bez licznika errors (null) traktowane jako n/a — wykazane w dowodzie")


def gate_B2():
    """bollinger_confirm: sygnały bez sl/tp1/tp2/rr/invalidation/size/position_id."""
    obj, meta = http_get("/api/v1/bollinger-confirm")
    if obj is None:
        return gate("B2", "bollinger_confirm bez pól zarządzania pozycją", "FAIL",
                    "GET /api/v1/bollinger-confirm: %s" % meta.get("error"))
    sigs = obj.get("signals") or []
    forbidden = ["sl", "tp1", "tp2", "rr", "invalidation", "size", "position_id"]
    hits = {}
    for s in sigs:
        for k in forbidden:
            if k in s:
                hits.setdefault(k, 0)
                hits[k] += 1
    api_flag = obj.get("forbidden_fields_present")
    keys = sorted(set().union(*[set(s.keys()) for s in sigs])) if sigs else []
    ok = not hits and bool(sigs)
    ev = "sygnałów %d · trafienia kluczy zakazanych: %s · pole API forbidden_fields_present=%s · klucze sygnału: %s" % (
        len(sigs), hits or 0, api_flag, fmt_list(keys, 10))
    return gate("B2", "bollinger_confirm: 0 pól sl/tp1/tp2/rr/invalidation/size/position_id",
                "PASS" if ok else "FAIL", ev)


def gate_B3():
    """ichimoku_rsi plans: komplet pól planu, rr nieujemne."""
    obj, meta = http_get("/api/v1/ichimoku-rsi", timeout=HTTP_TIMEOUT)
    if obj is None:
        return gate("B3", "ichimoku_rsi plans: komplet pól + rr ≥ 0", "FAIL",
                    "GET /api/v1/ichimoku-rsi: %s" % meta.get("error"))
    plans = obj.get("plans") or []
    req = ["trigger_up", "trigger_dn", "invalidation_up", "invalidation_dn",
           "tp1", "tp2", "rr_up", "rr_dn", "plan_score"]
    present = {k: sum(1 for r in plans if k in r) for k in req}
    missing_keys = [k for k, v in present.items() if v != len(plans)]
    rr_keys = sorted({k for r in plans for k in r if re.match(r"^rr", k)})
    negatives = {k: sum(1 for r in plans
                        if isinstance(r.get(k), (int, float)) and not isinstance(r.get(k), bool) and r[k] < 0)
                 for k in rr_keys}
    neg_total = sum(negatives.values())
    ok = bool(plans) and not missing_keys and neg_total == 0
    ev = "plans %d · brakujące klucze: %s · rr nieujemne: %d ujemnych w %d polach (%s)" % (
        len(plans), missing_keys or "brak", neg_total, len(rr_keys), fmt_list(rr_keys, 7))
    return gate("B3", "ichimoku_rsi plans: 9 pól planu + rr ≥ 0", "PASS" if ok else "FAIL", ev,
                "null w wierszach NO_PLAN jest legalny — sprawdzana obecność klucza i znak rr")


# ------------------------------------------------------------- C. SCORING
def gate_C1():
    """/api/v1/score/batch (40 tokenów): osie w [-100,100], rozstęp > 20."""
    toks, meta_t = http_get("/tokens")
    if toks is None:
        return gate("C1", "score/batch: osie w zakresie i rozstęp", "FAIL",
                    "GET /tokens: %s" % meta_t.get("error"))
    sel = toks[:40]
    obj, meta = http_get("/api/v1/score/batch?tokens=" + ",".join(sel))
    if obj is None:
        return gate("C1", "score/batch: osie w zakresie i rozstęp", "FAIL",
                    "GET /api/v1/score/batch: %s" % meta.get("error"))
    rows = obj.get("rows") or {}
    axes = ["trend", "extremity", "flow"]
    parts, bad = [], []
    for ax in axes:
        vals = [r.get(ax) for r in rows.values() if isinstance(r.get(ax), (int, float))]
        if not vals:
            bad.append("%s brak wartości" % ax)
            parts.append("%s: brak" % ax)
            continue
        out = [v for v in vals if v < -100.0 or v > 100.0]
        spread = max(vals) - min(vals)
        parts.append("%s [%.1f; %.1f] rozstęp %.1f, poza zakresem %d"
                     % (ax, min(vals), max(vals), spread, len(out)))
        if out:
            bad.append("%s poza [-100,100]: %d" % (ax, len(out)))
        if spread <= 20:
            bad.append("%s rozstęp %.1f ≤ 20" % (ax, spread))
    ok = len(rows) == len(sel) and not bad
    ev = "tokenów %d/%d · %s" % (len(rows), len(sel), " · ".join(parts))
    if bad:
        ev += " · NARUSZENIA: %s" % fmt_list(bad)
    return gate("C1", "score/batch: trend/extremity/flow ∈ [-100,100] i rozstęp > 20",
                "PASS" if ok else "FAIL", ev)


def gate_C2():
    """/api/v1/score/status: tokens == 179."""
    obj, meta = http_get("/api/v1/score/status")
    if obj is None:
        return gate("C2", "score/status: tokens == 179", "FAIL",
                    "GET /api/v1/score/status: %s" % meta.get("error"))
    n = obj.get("tokens")
    ok = n == UNIVERSE_N_EXPECTED
    ev = "tokens=%s (oczekiwane %d) · rows=%s · age_min=%s · last_computed=%s" % (
        n, UNIVERSE_N_EXPECTED, obj.get("rows"), obj.get("age_min"), obj.get("last_computed"))
    return gate("C2", "score/status: tokens == 179", "PASS" if ok else "FAIL", ev)


def gate_C3():
    """grep scalpScore|swingScore w <REPO>/backend/*.js == 0."""
    files = sorted(glob.glob(os.path.join(ROOT, "backend", "*.js")))
    per, total = {}, 0
    for f in files:
        try:
            with open(f, "r", encoding="utf-8", errors="replace") as fh:
                txt = fh.read()
        except Exception:
            continue
        n = txt.count("scalpScore") + txt.count("swingScore")
        if n:
            per[os.path.basename(f)] = n
            total += n
    ok = total == 0 and bool(files)
    ev = "pliki %d · trafień scalpScore|swingScore: %d%s" % (
        len(files), total, (" · " + ", ".join("%s=%d" % kv for kv in per.items())) if per else "")
    return gate("C3", "Brak scalpScore/swingScore w <REPO>/backend/*.js",
                "PASS" if ok else "FAIL", ev)


# -------------------------------------------------------------- D. TRIAGE
def gate_D1():
    """TRIAGE_MODE=ingest run_triage.py --dry → kandydaci ≥ 100, plan_run > 0."""
    script = os.path.join(ROOT, "triage", "run_triage.py")
    if not os.path.exists(script):
        return gate("D1", "triage ingest --dry: ≥100 kandydatów, plan_run > 0", "FAIL",
                    "brak pliku %s" % script)
    env = dict(os.environ, TRIAGE_MODE="ingest")
    t0 = time.perf_counter()
    try:
        cp = subprocess.run([os.path.join(ROOT_DIR, "venv_div", "bin", "python"), script, "--dry"],
                            capture_output=True, text=True, timeout=180, env=env,
                            cwd=os.path.join(ROOT, "triage"))
    except Exception as e:
        return gate("D1", "triage ingest --dry: ≥100 kandydatów, plan_run > 0", "FAIL",
                    "uruchomienie: %s: %s" % (type(e).__name__, e))
    el = time.perf_counter() - t0
    out = (cp.stdout or "") + "\n" + (cp.stderr or "")
    m_line = re.search(r"\[triage\]\s*tryb:\s*(\S+)\s*·(.*?)kandydaci\s+(\d+)", out, re.S)
    m_pr = re.search(r"plan_run\s+(-?\d+)", out)
    n_cands = int(m_line.group(3)) if m_line else None
    plan_run = int(m_pr.group(1)) if m_pr else None
    mode = m_line.group(1) if m_line else "?"
    ok = (cp.returncode == 0 and n_cands is not None and n_cands >= 100
          and plan_run is not None and plan_run > 0)
    ev = "exit=%d · tryb=%s · kandydaci=%s · plan_run=%s · czas %.1fs" % (
        cp.returncode, mode, n_cands, plan_run, el)
    if m_line:
        ev += " · linia: %s" % m_line.group(0).replace("\n", " ")[:160]
    if cp.returncode != 0:
        ev += " · stderr: %s" % (cp.stderr or "").strip()[:200]
    return gate("D1", "triage ingest --dry: kandydaci ≥ 100 i plan_run > 0",
                "PASS" if ok else "FAIL", ev)


def gate_D2():
    """Ścieżka ingest bez własnych wskaźników (rsi_wilder/atr14)."""
    p = os.path.join(ROOT, "triage", "run_triage.py")
    if not os.path.exists(p):
        return gate("D2", "triage ingest: brak własnych wskaźników", "FAIL",
                    "brak pliku %s" % p)
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        src = f.read()
    lines = src.splitlines()
    hits = [(i + 1, ln.strip()) for i, ln in enumerate(lines)
            if "rsi_wilder" in ln or "atr14" in ln]
    # granice funkcji top-level
    defs = [(i + 1, re.match(r"^def\s+(\w+)", ln).group(1))
            for i, ln in enumerate(lines) if re.match(r"^def\s+\w+", ln)]

    def enclosing(lineno):
        cur = "<top>"
        for ln_no, name in defs:
            if ln_no <= lineno:
                cur = name
            else:
                break
        return cur

    where = sorted({enclosing(n) for n, _ in hits})
    ingest_mode = 'MODE == "ingest"' in src and "return run_ingest(" in src
    # ciało run_ingest
    body_ok = True
    for i, (ln_no, name) in enumerate(defs):
        if name == "run_ingest":
            end = defs[i + 1][0] - 1 if i + 1 < len(defs) else len(lines)
            body = "\n".join(lines[ln_no - 1:end])
            body_ok = ("rsi_wilder" not in body) and ("atr14" not in body)
            break
    else:
        body_ok = False
    if not hits:
        return gate("D2", "triage ingest: brak własnych wskaźników", "PASS",
                    "grep rsi_wilder|atr14 w run_triage.py: 0 trafień")
    ok = ingest_mode and body_ok and "run_ingest" not in where
    ev = ("grep rsi_wilder|atr14: %d trafień w %s (linie %s) · ciało run_ingest czyste=%s · "
          "MODE=ingest → run_ingest przed ścieżką legacy=%s"
          % (len(hits), ", ".join(where), fmt_list([n for n, _ in hits]), body_ok, ingest_mode))
    note = ("PASS z uwagą: trafienia wyłącznie w gałęzi legacy `self` "
            "(funkcje: %s), nieosiągalnej przy TRIAGE_MODE=ingest" % ", ".join(where))
    return gate("D2", "triage ingest: brak własnych wskaźników",
                "PASS" if ok else "FAIL", ev, note if ok else None)


def gate_D3():
    """/api/v1/triage: sum(summary.by_tier) == summary.total oraz by_tier.T2 ≥ 1.

    Poprawka 30.11.2026 (karta t_b080df3f §1): API schema 1.0 zwraca liczniki
    tierów w `summary.by_tier` + `summary.total`. Lista `candidates` jest
    OBCIĘTA do 200 wierszy (`candidates_limit`), więc sumowanie tierów na
    podstawie `len(candidates)` dawało fałszywy FAIL (suma 0 vs 200 wierszy).
    `candidates` służy tu wyłącznie do sprawdzenia, że pole `tier` jest
    w każdym zwróconym wierszu.
    """
    name = "/api/v1/triage: spójność summary.by_tier i T2 ≥ 1"
    obj, meta = http_get("/api/v1/triage")
    if obj is None:
        if meta.get("code") == 404:
            return gate("D3", name, "SKIP",
                        "GET /api/v1/triage → HTTP 404 (endpoint nie istnieje — etap 2.7 nie wdrożony)")
        return gate("D3", name, "FAIL", "GET /api/v1/triage: %s" % meta.get("error"))
    cands = obj.get("candidates") or []
    summary = obj.get("summary") or {}
    by_tier = dict(summary.get("by_tier") or {})
    src = "summary.by_tier"
    if not by_tier:
        # zgodność ze starszymi kształtami odpowiedzi (tiers/counts/t2..)
        counts = obj.get("tiers") or obj.get("counts") or {}
        for k in ("T0", "T1", "T2", "STALE"):
            v = counts.get(k, obj.get(k.lower()))
            if isinstance(v, int) and not isinstance(v, bool):
                by_tier[k] = v
        src = "tiers/counts (fallback)"
    total = summary.get("total")
    if not isinstance(total, int) or isinstance(total, bool):
        total = obj.get("total")
    if not isinstance(total, int) or isinstance(total, bool):
        total = obj.get("rows_all")
    t2 = by_tier.get("T2", 0)
    t2 = t2 if isinstance(t2, int) and not isinstance(t2, bool) else None
    s = sum(v for v in by_tier.values() if isinstance(v, int) and not isinstance(v, bool))
    tier_field_present = bool(cands) and all("tier" in c for c in cands)
    ok = (isinstance(total, int) and s == total and isinstance(t2, int) and t2 >= 1)
    ev = ("summary.total=%s · %s=%s · suma_tierow=%d · candidates=%d (limit=%s — tylko kontrola pól, "
          "nie sumowanie tierów) · tier_field_present=%s · T2=%s (≥1)"
          % (total, src,
             "{" + ", ".join("%s:%s" % (k, by_tier[k]) for k in ("T0", "T1", "T2", "STALE") if k in by_tier)
             + "}", s, len(cands), obj.get("candidates_limit"), tier_field_present, t2))
    if isinstance(total, int) and s != total:
        ev += " · NARUSZENIE: suma tierów %d ≠ total %d" % (s, total)
    if not (isinstance(t2, int) and t2 >= 1):
        ev += " · NARUSZENIE: by_tier.T2=%s < 1" % t2
    if cands and not tier_field_present:
        ev += " · NARUSZENIE: nie każdy kandydat ma pole tier"
    return gate("D3", name, "PASS" if ok else "FAIL", ev,
                "candidates jest obcięte do %s wierszy — sumowanie tierów wyłącznie z %s"
                % (obj.get("candidates_limit"), src))



# --------------------------------------------------------- E. OBSERWACJE
def gate_E1():
    """grep lb_candidates w observations/run_observations.py == 0."""
    p = os.path.join(ROOT, "observations", "run_observations.py")
    name = "obserwacje: brak lb_candidates (etap 3)"
    if not os.path.exists(p):
        return gate("E1", name, "SKIP", "brak pliku %s" % p)
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        lines = f.read().splitlines()
    hits = [(i + 1, ln.strip()) for i, ln in enumerate(lines) if "lb_candidates" in ln]
    if not hits:
        return gate("E1", name, "PASS", "grep lb_candidates: 0 trafień")
    src_mod = os.path.join(ROOT, "observations", "observations_sources.py")
    where = "observations_sources.py" if os.path.exists(src_mod) else "?"
    ev = ("grep lb_candidates: %d trafień w run_observations.py (linie %s) · wywołanie: %s"
          % (len(hits), fmt_list([n for n, _ in hits]), hits[0][1][:90]))
    note = ("etap 3 nie wdrożony w pełni: obserwacje pobierają jeszcze źródło `lb_candidates` "
            "z %s (odczyt read-only cudzej bazy, nie własne wskaźniki)" % where)
    return gate("E1", name, "SKIP", ev, note)


def gate_E2():
    """observations/stats: resolved_pct_eligible > 60 oraz open_older_than_ttl == 0.

    Poprawka definicji 30.11.2026 (karta t_b080df3f §2): `resolved_pct` liczy
    mianownik ze WSZYSTKICH wpisów, także tych młodszych niż 24 h, których
    resolver nie mógł jeszcze rozliczyć (brak domkniętych barów) — karała więc
    bazę za świeży napływ. Nowa metryka `resolved_pct_eligible`:
        rozliczone / (rozliczone + otwarte starsze niż 24 h)
    W dowodzie podajemy OBIE liczby (stara i nowa), żeby było widać, że to
    poprawka definicji, a nie maskowanie FAIL.
    """
    name = "observations/stats: resolved_pct_eligible > 60, brak otwartych po TTL"
    obj, meta = http_get("/api/v1/observations/stats")
    if obj is None:
        if meta.get("code") == 404:
            return gate("E2", name, "SKIP",
                        "GET /api/v1/observations/stats → HTTP 404 (endpoint nie istnieje)")
        return gate("E2", name, "FAIL", "GET /api/v1/observations/stats: %s" % meta.get("error"))
    rp = obj.get("resolved_pct")
    old = obj.get("open_older_than_ttl")
    rp_el = obj.get("resolved_pct_eligible")
    src = "API (pole resolved_pct_eligible)"
    okdb, d, err = obs_split()
    if not isinstance(rp_el, (int, float)) and okdb:
        denom = d["resolved"] + d["open_older"]
        rp_el = round(100.0 * d["resolved"] / denom, 2) if denom else 0.0
        src = "baza %s (read-only)" % d["db"]
    ok = (isinstance(rp_el, (int, float)) and rp_el > 60 and old == 0)
    ev = ("resolved_pct=%s [stara, mianownik = wszystkie wpisy] · resolved_pct_eligible=%s (>60) "
          "[nowa, źródło: %s] · open_older_than_ttl=%s (==0)" % (rp, rp_el, src, old))
    if okdb:
        ev += (" · rozliczone=%d · otwarte>%dh=%d · otwarte<=%dh=%d · wpisów=%d"
               % (d["resolved"], d["window_h"], d["open_older"],
                  d["window_h"], d["open_younger"], d["total"]))
    else:
        ev += " · rozbicie wieku: NIEZMIERZONE (%s)" % err
    if not isinstance(rp_el, (int, float)):
        ev += " · NARUSZENIE: brak nowej metryki (API bez pola, baza niedostępna)"
    elif rp_el <= 60:
        ev += " · NARUSZENIE: resolved_pct_eligible %.2f ≤ 60" % rp_el
    if old != 0:
        ev += " · NARUSZENIE: %s wpisów otwartych po TTL" % old
    return gate("E2", name, "PASS" if ok else "FAIL", ev,
                "metryka zaostrzona definicyjnie: wpisy młodsze niż %dh nie wchodzą do mianownika "
                "(nie mogą być nierozliczone 'na minus'); stara liczba podana obok dla porównania"
                % (d.get("window_h") or ELIGIBLE_HOURS))



# ------------------------------------------------------------- F. PAPER
def paper_dbs():
    out = []
    for pat in (os.path.join(DATA_DIR, "forward_*", "*.sqlite"),
                os.path.join(DATA_DIR, "paper*", "*.sqlite"),
                os.path.join(DATA_DIR, "*", "paper.sqlite")):
        out.extend(glob.glob(pat))
    return sorted(set(out))


def gate_F1():
    """paper positions: 0 tokenów z > 1 otwartą pozycją (per silnik)."""
    dbs = paper_dbs()
    rows, fails, skipped = [], [], []
    for db in dbs:
        try:
            con = ro_sqlite(db)
            tabs = [r[0] for r in con.execute(
                "select name from sqlite_master where type='table'")]
            if "positions" not in tabs:
                skipped.append("%s (brak tabeli positions)" % os.path.basename(db))
                con.close()
                continue
            cols = [r[1] for r in con.execute("PRAGMA table_info(positions)")]
            if "status" not in cols:
                skipped.append("%s (brak kolumny status)" % os.path.basename(db))
                con.close()
                continue
            dup = con.execute(
                "select token, count(*) c from positions where lower(status)='open' "
                "group by token having c > 1").fetchall()
            open_n = con.execute(
                "select count(*) from positions where lower(status)='open'").fetchone()[0]
            con.close()
        except Exception as e:
            fails.append("%s: %s" % (os.path.basename(db), str(e)[:60]))
            continue
        rows.append("%s open=%d dup=%d" % (os.path.basename(db), open_n, len(dup)))
        for tok, c in dup:
            fails.append("%s: %s ×%d" % (os.path.basename(db), tok, c))
    ok = not fails and bool(rows)
    ev = "%d baz · %s%s" % (len(rows), " · ".join(rows) or "brak baz paper",
                            (" · pominięte: " + fmt_list(skipped)) if skipped else "")
    if fails:
        ev += " · NARUSZENIA: %s" % fmt_list(fails)
    return gate("F1", "paper: 0 tokenów z > 1 otwartą pozycją", "PASS" if ok else "FAIL", ev)


def gate_F2():
    """/api/v1/paper/stats vs suma pnl_pct zamkniętych (±0,01)."""
    name = "paper/stats: suma pnl_pct zamkniętych zgodna (±0,01)"
    obj, meta = http_get("/api/v1/paper/stats")
    if obj is None:
        if meta.get("code") == 404:
            return gate("F2", name, "SKIP",
                        "GET /api/v1/paper/stats → HTTP 404 (endpoint nie istnieje)")
        return gate("F2", name, "FAIL", "GET /api/v1/paper/stats: %s" % meta.get("error"))
    api_sum = None
    for k in ("pnl_pct", "total_pnl_pct", "sum_pnl_pct", "pnl", "pnl_sum", "net_pct_sum"):
        if isinstance(obj.get(k), (int, float)):
            api_sum = float(obj[k])
            break
    db_sum, n_closed, used = 0.0, 0, []
    for db in paper_dbs():
        try:
            con = ro_sqlite(db)
            tabs = [r[0] for r in con.execute(
                "select name from sqlite_master where type='table'")]
            if "positions" not in tabs:
                con.close()
                continue
            cols = [r[1] for r in con.execute("PRAGMA table_info(positions)")]
            col = next((c for c in ("pnl_pct", "net_pct", "gross_pct") if c in cols), None)
            if not col:
                con.close()
                continue
            v, n = con.execute(
                "select coalesce(sum(%s),0), count(*) from positions "
                "where lower(status)='closed'" % col).fetchone()
            con.close()
            db_sum += float(v or 0.0)
            n_closed += int(n or 0)
            used.append("%s(%s)" % (os.path.basename(db), col))
        except Exception:
            continue
    ok = api_sum is not None and abs(api_sum - db_sum) <= 0.01
    ev = "API: pnl=%s · closed=%s · (pola: %s) | bazy: suma=%.4f z %d zamkniętych (%s)" % (
        api_sum, obj.get("closed"), ",".join(sorted(obj.keys())[:8]),
        db_sum, n_closed, fmt_list(used))
    if api_sum is None:
        ev += " · NARUSZENIE: endpoint nie zwraca sumy pnl_pct — brak porównania"
    elif not ok:
        ev += " · NARUSZENIE: |%.4f − %.4f| = %.4f > 0,01" % (api_sum, db_sum, abs(api_sum - db_sum))
    return gate("F2", name, "PASS" if ok else "FAIL", ev)


# ------------------------------------------------------------ G. KONTEKST
def gate_G1():
    """/money-flow: 12 kategorii, suma coverage = 179, kosz INNE / licznik nieprzypisanych."""
    name = "money-flow: 12 kategorii, coverage=179, kosz INNE"
    obj, meta = http_get("/money-flow")
    if obj is None:
        return gate("G1", name, "FAIL", "GET /money-flow: %s" % meta.get("error"))
    cats = obj.get("categories") or {}
    if isinstance(cats, list):
        cats = {c.get("key") or c.get("name"): c for c in cats}
    total, parts = 0, []
    for k, v in cats.items():
        cov = v.get("coverage") if isinstance(v, dict) else None
        n = None
        if isinstance(cov, str) and "/" in cov:
            try:
                n = int(cov.split("/")[0])
            except ValueError:
                n = None
        elif isinstance(cov, (int, float)):
            n = int(cov)
        if n is None and isinstance(v, dict) and isinstance(v.get("tokens"), list):
            n = len(v["tokens"])
        total += n or 0
        parts.append("%s=%s" % (k, cov if cov is not None else n))
    unassigned_present = ("unassigned" in obj) or ("unassigned_count" in obj) \
        or any(str(k).upper() == "INNE" for k in cats)
    ok = len(cats) == 12 and total == UNIVERSE_N_EXPECTED and unassigned_present
    ev = "kategorii %d · suma coverage=%d (oczekiwane %d) · kosz INNE/licznik nieprzypisanych=%s (unassigned_count=%s) · %s" % (
        len(cats), total, UNIVERSE_N_EXPECTED, unassigned_present,
        obj.get("unassigned_count"), ", ".join(parts))
    return gate("G1", name, "PASS" if ok else "FAIL", ev)


def gate_G2():
    """triage context.sector_flow niepuste dla ≥ 50% kandydatów."""
    name = "triage: context.sector_flow w ≥ 50% kandydatów"
    obj, meta = http_get("/api/v1/triage")
    if obj is None:
        if meta.get("code") == 404:
            return gate("G2", name, "SKIP",
                        "GET /api/v1/triage → HTTP 404 (endpoint nie istnieje)")
        return gate("G2", name, "FAIL", "GET /api/v1/triage: %s" % meta.get("error"))
    cands = obj.get("candidates") or []
    if not cands:
        return gate("G2", name, "FAIL", "candidates=0")
    filled = 0
    for c in cands:
        ctx = c.get("context") or {}
        if ctx.get("sector_flow"):
            filled += 1
    pct = 100.0 * filled / len(cands)
    ok = pct >= 50.0
    ev = "kandydaci=%d · z sector_flow=%d (%.1f%%)" % (len(cands), filled, pct)
    return gate("G2", name, "PASS" if ok else "FAIL", ev)


# ---------------------------------------------------------------- H. API
H1_LIMITS = [
    ("/api/v1/state", 0.3),
    ("/metrics-bulk", 0.3),
    ("/money-flow", 0.3),
    ("/api/v1/oi/summary", 0.3),
    ("/api/v1/bollinger-confirm", 0.3),
    ("/api/v1/ichimoku-rsi", 0.5),
]


def gate_H1():
    """Czasy odpowiedzi: 5 × <0,3 s, ichimoku-rsi <0,5 s (min z 2 przebiegów)."""
    parts, fails = [], []
    for path, lim in H1_LIMITS:
        times = []
        for _ in range(2):
            _, meta = http_get(path)
            if meta.get("error"):
                fails.append("%s: %s" % (path, meta["error"]))
                times = []
                break
            times.append(meta["elapsed"])
        if not times:
            parts.append("%s=ERR" % path)
            continue
        best = min(times)
        parts.append("%s=%.3fs<%.1f" % (path, best, lim))
        if best >= lim:
            fails.append("%s %.3fs ≥ %.1fs" % (path, best, lim))
    ok = not fails
    ev = "min z 2 przebiegów: %s" % " · ".join(parts)
    if fails:
        ev += " · PRZEKROCZENIA: %s" % fmt_list(fails)
    return gate("H1", "Czasy API: 5× < 0,3 s · ichimoku-rsi < 0,5 s", "PASS" if ok else "FAIL", ev,
                "czasy mierzone na 127.0.0.1 dla ciepłego serwera (state/BB/ichimoku mają cache "
                "serwerowy) — to opóźnienie widziane przez UI")


def gate_H2():
    """Content-Encoding: gzip na /api/v1/ichimoku-rsi (GET, nie HEAD)."""
    name = "gzip na /api/v1/ichimoku-rsi"
    obj, meta = http_get("/api/v1/ichimoku-rsi")
    if obj is None:
        return gate("H2", name, "FAIL", "GET /api/v1/ichimoku-rsi: %s" % meta.get("error"))
    enc = hget(meta.get("headers"), "Content-Encoding")
    ok = (enc or "").lower() == "gzip"
    ev = "Content-Encoding=%s · rozmiar po dekompresji %d B · czas %.3fs" % (
        enc, meta.get("size") or 0, meta.get("elapsed") or 0)
    return gate("H2", name, "PASS" if ok else "FAIL", ev)


# ----------------------------------------------------------------- UI (I)
class WS:
    """Minimalny klient WebSocket (RFC6455) do CDP — bez bibliotek zewnętrznych."""

    def __init__(self, url, timeout=15):
        m = re.match(r"ws://([^/:]+):(\d+)(/.*)$", url)
        if not m:
            raise RuntimeError("zły URL WS: %s" % url)
        host, port, path = m.group(1), int(m.group(2)), m.group(3)
        self.sock = socket.create_connection((host, port), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        req = ("GET %s HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\n"
               "Connection: Upgrade\r\nSec-WebSocket-Key: %s\r\n"
               "Sec-WebSocket-Version: 13\r\n\r\n" % (path, host, port, key))
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("handshake WS: puste")
            buf += chunk
        head, _, self.buf = buf.partition(b"\r\n\r\n")
        if b"101" not in head.split(b"\r\n")[0]:
            raise RuntimeError("handshake WS: %s" % head.split(b"\r\n")[0].decode("latin1"))
        self.mid = 0

    def send(self, obj):
        data = json.dumps(obj).encode()
        n = len(data)
        hdr = bytearray([0x81])
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr += struct.pack(">H", n)
        else:
            hdr.append(0x80 | 127)
            hdr += struct.pack(">Q", n)
        mask = os.urandom(4)
        hdr += mask
        self.sock.sendall(bytes(hdr) + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("WS zamknięty")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv(self, timeout=20):
        self.sock.settimeout(timeout)
        msg = b""
        while True:
            b1, b2 = self._read(2)
            opcode = b1 & 0x0F
            ln = b2 & 0x7F
            if ln == 126:
                ln = struct.unpack(">H", self._read(2))[0]
            elif ln == 127:
                ln = struct.unpack(">Q", self._read(8))[0]
            payload = self._read(ln)
            if opcode == 0x8:
                raise RuntimeError("WS close")
            if opcode == 0x9:  # ping
                continue
            msg += payload
            if b1 & 0x80:
                return msg.decode("utf-8", "replace")

    def call(self, method, params=None, timeout=20):
        self.mid += 1
        mid = self.mid
        self.send({"id": mid, "method": method, "params": params or {}})
        t0 = time.time()
        while time.time() - t0 < timeout:
            m = json.loads(self.recv(timeout=timeout))
            if m.get("id") == mid:
                return m
        raise RuntimeError("timeout CDP: %s" % method)

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


CHROME_CANDIDATES = ["chromium", "chromium-browser", "google-chrome",
                     "google-chrome-stable", "brave-browser", "brave"]


def find_browser():
    for c in CHROME_CANDIDATES:
        p = None
        for d in (os.environ.get("PATH", "").split(":") + ["/usr/bin", "/usr/local/bin", "/snap/bin"]):
            cand = os.path.join(d, c) if d else c
            if os.access(cand, os.X_OK) and os.path.isfile(cand):
                p = cand
                break
        if p:
            return p
    return None


def ui_probe(url, timeout=45):
    """Headless CDP: zwraca (info, console_errors) albo rzuca wyjątek z powodem."""
    browser = find_browser()
    if not browser:
        raise RuntimeError("brak headless na VPS (nie znaleziono: %s)"
                           % ", ".join(CHROME_CANDIDATES))
    port = 9223
    tmp = os.path.join(OUT_DIR, ".chrome-profile")
    os.makedirs(tmp, exist_ok=True)
    proc = subprocess.Popen(
        [browser, "--headless=new", "--disable-gpu", "--no-sandbox",
         "--remote-debugging-port=%d" % port, "--user-data-dir=" + tmp,
         "--window-size=1600,1200", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        ver = None
        for _ in range(60):
            try:
                with urllib.request.urlopen("http://127.0.0.1:%d/json/version" % port, timeout=2) as r:
                    ver = json.loads(r.read().decode())
                break
            except Exception:
                time.sleep(0.5)
        if not ver:
            raise RuntimeError("CDP nie wystartował na porcie %d" % port)
        with urllib.request.urlopen("http://127.0.0.1:%d/json/list" % port, timeout=5) as r:
            tabs = json.loads(r.read().decode())
        ws_url = next((t.get("webSocketDebuggerUrl") for t in tabs if t.get("type") == "page"), None)
        if not ws_url:
            raise RuntimeError("brak karty page w CDP")
        ws = WS(ws_url)
        console_errors = []
        try:
            ws.call("Runtime.enable")
            ws.call("Log.enable")
            ws.call("Page.enable")
            ws.call("Page.navigate", {"url": url})
            t0 = time.time()
            loaded = False
            while time.time() - t0 < timeout:
                try:
                    m = json.loads(ws.recv(timeout=3))
                except socket.timeout:
                    continue
                except Exception:
                    break
                meth = m.get("method")
                if meth == "Page.loadEventFired":
                    loaded = True
                elif meth == "Runtime.exceptionThrown":
                    d = m.get("params", {}).get("exceptionDetails", {})
                    console_errors.append(str(d.get("text") or d.get("exception", {}).get("description"))[:160])
                elif meth == "Runtime.consoleAPICalled" and m.get("params", {}).get("type") == "error":
                    args = m["params"].get("args") or []
                    console_errors.append(" ".join(str(a.get("value", a.get("description", "")))
                                                   for a in args)[:160])
                elif meth == "Log.entryAdded":
                    e = m.get("params", {}).get("entry", {})
                    if e.get("level") == "error":
                        console_errors.append(str(e.get("text"))[:160])
                # czekaj chwilę na dociągnięcie danych tabeli
                if loaded and time.time() - t0 > 6:
                    break
            time.sleep(3)  # czas na fetch tokenów
            js = """(() => {
              const tables = [...document.querySelectorAll('table')].map(t => ({
                rows: t.querySelectorAll('tbody tr').length,
                cols: t.querySelectorAll('thead th').length,
                hasError: /blad|błąd/i.test(t.textContent.slice(0,200))
              }));
              const navSel = 'nav a, nav button, [role="tab"], header a, aside a, aside button, [data-nav] a, [data-nav] button';
              let nav = [...document.querySelectorAll(navSel)].map(e => e.textContent.trim())
                          .filter(t => t && t.length < 40);
              nav = nav.filter((v,i,a) => a.indexOf(v) === i);
              return JSON.stringify({url: location.href, ready: document.readyState,
                                     tables: tables, nav: nav,
                                     title: document.title});
            })()"""
            res = ws.call("Runtime.evaluate", {"expression": js, "returnByValue": True})
            info = json.loads(res["result"]["result"]["value"])
        finally:
            ws.close()
        return info, console_errors
    finally:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def gate_I(with_ui, cache):
    """I1-I3 — zależne od --with-ui (jeden wspólny przebieg headless)."""
    ids = [("I1", "UI: dokładnie 1 tabela z 179 wierszami tokenów"),
           ("I2", "UI: 5 pozycji nawigacji (+ Model)"),
           ("I3", "UI: 0 błędów w konsoli JS")]
    if not with_ui:
        return [gate(i, n, "SKIP",
                     "część UI pominięta — uruchom z --with-ui (headless CDP)")
                for i, n in ids]
    if "ui" not in cache:
        try:
            cache["ui"] = ("ok", ui_probe(UI))
        except Exception as e:
            cache["ui"] = ("err", "%s: %s" % (type(e).__name__, e))
    st, payload = cache["ui"]
    if st == "err":
        return [gate(i, n, "SKIP", "headless niedostępny: %s" % payload) for i, n in ids]
    info, errors = payload
    tables = info.get("tables") or []
    with179 = [t for t in tables if t.get("rows") == 179]
    ok1 = len(with179) == 1
    ev1 = "tabele=%d %s · tabel z 179 wierszami=%d · url=%s" % (
        len(tables), [t.get("rows") for t in tables], len(with179), info.get("url"))
    nav = info.get("nav") or []
    model = [n for n in nav if re.search(r"model", n, re.I)]
    ok2 = len(nav) in (5, 6) and bool(model)
    ev2 = "pozycje=%d %s · Model=%s" % (len(nav), nav[:8], bool(model))
    ok3 = not errors
    ev3 = "błędy konsoli=%d%s" % (len(errors), (": " + fmt_list(errors, 3)) if errors else "")
    return [gate(ids[0][0], ids[0][1], "PASS" if ok1 else "FAIL", ev1),
            gate(ids[1][0], ids[1][1], "PASS" if ok2 else "FAIL", ev2),
            gate(ids[2][0], ids[2][1], "PASS" if ok3 else "FAIL", ev3)]


# ------------------------------------------------------------ J. ROLLBACK
def gate_J1():
    """≥1 świeży <REPO>/backups/server.js.* i ≥1 <REPO>/dist_backups/dist_* (7 dni)."""
    week = 7 * 86400
    t = time.time()
    srv = []
    for p in glob.glob(os.path.join(ROOT, "backups", "server.js.*")):
        if os.path.isfile(p) and t - os.path.getmtime(p) <= week:
            srv.append(p)
    pattern_alt = []
    for p in glob.glob(os.path.join(ROOT, "backups", "server-*", "server.js")):
        if os.path.isfile(p) and t - os.path.getmtime(p) <= week:
            pattern_alt.append(p)
    dist = [p for p in glob.glob(os.path.join(ROOT, "dist_backups", "dist_*"))
            if t - os.path.getmtime(p) <= week]
    ok = bool(dist) and bool(srv or pattern_alt)
    ev = "server.js.* (7 dni)=%d · server-*/server.js (7 dni)=%d%s · dist_* (7 dni)=%d%s" % (
        len(srv), len(pattern_alt),
        (" [" + ", ".join(os.path.basename(x) for x in sorted(pattern_alt)[-2:]) + "]") if pattern_alt else "",
        len(dist),
        (" [" + ", ".join(os.path.basename(x) for x in sorted(dist)[-2:]) + "]") if dist else "")
    note = None
    if ok and not srv and pattern_alt:
        note = ("kopia rollbacku w konwencji katalogowej server-<opis>-<TS>/server.js "
                "(wzorzec `server.js.*` z karty nie występuje w ostatnich 7 dniach)")
    return gate("J1", "Rollback: świeża kopia server.js + dist (7 dni)", "PASS" if ok else "FAIL", ev, note)


BASELINE_FILES = ["ichimoku_rsi/engine.py", "bollinger_confirm/engine.py", "server.js"]


def md5_file(p):
    h = hashlib.md5()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def gate_J2():
    """baseline.md5: ichimoku_rsi/engine.py, bollinger_confirm/engine.py, server.js."""
    name = "Rollback: baseline.md5 zgodny (3 pliki silników/serwer)"
    cur = {}
    for rel in BASELINE_FILES:
        p = os.path.join(ROOT, rel)
        if os.path.exists(p):
            cur[rel] = md5_file(p)
    if not cur:
        return gate("J2", name, "FAIL", "brak plików baseline: %s" % ", ".join(BASELINE_FILES))
    if not os.path.exists(BASELINE):
        os.makedirs(os.path.dirname(BASELINE), exist_ok=True)
        with open(BASELINE, "w", encoding="utf-8") as f:
            for rel in BASELINE_FILES:
                if rel in cur:
                    f.write("%s  %s\n" % (cur[rel], rel))
        return gate("J2", name, "PASS",
                    "baseline utworzony: %s · %s" % (
                        BASELINE, ", ".join("%s=%s" % (r, cur[r][:8]) for r in cur)),
                    "PASS z uwagą „baseline utworzony” — pierwsze uruchomienie")
    base = {}
    with open(BASELINE, "r", encoding="utf-8") as f:
        for line in f:
            parts = line.split()
            if len(parts) == 2:
                base[parts[1]] = parts[0]
    diffs = [r for r in cur if r in base and base[r] != cur[r]]
    newf = [r for r in cur if r not in base]
    ok = not diffs and not newf and bool(base)
    ev = "baseline %d wpisów · zgodne %d/%d%s%s" % (
        len(base), len(cur) - len(diffs) - len(newf), len(cur),
        (" · ZMIENIONE: " + ", ".join(diffs)) if diffs else "",
        (" · NOWE bez wpisu: " + ", ".join(newf)) if newf else "")
    return gate("J2", name, "PASS" if ok else "FAIL", ev)


# ---------------------------------------------------------------- raporty
ORDER = ["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3", "D1", "D2", "D3",
         "E1", "E2", "F1", "F2", "G1", "G2", "H1", "H2", "I1", "I2", "I3", "J1", "J2"]

NAMES = {
    "A1": "universe = /tokens = tokens_scanned silników",
    "A2": "Świeżość OHLCV 179×4TF",
    "A3": "Duplikaty (token, ts)",
    "B1": "Silniki: ok / errors 0 / age < 2×interval",
    "B2": "BB bez pól pozycji",
    "B3": "Ichimoku plans: komplet + rr ≥ 0",
    "C1": "score/batch: zakres + rozstęp",
    "C2": "score/status: tokens 179",
    "C3": "Brak scalpScore/swingScore",
    "D1": "triage ingest --dry ≥100 / plan_run>0",
    "D2": "triage ingest bez własnych wskaźników",
    "D3": "triage: summary.by_tier spójne, T2 ≥ 1",
    "E1": "obserwacje bez lb_candidates",
    "E2": "observations/stats resolved_pct_eligible/TTL",
    "F1": "paper: 0 tokenów z >1 otwartą",
    "F2": "paper/stats == suma pnl_pct",
    "G1": "money-flow 12 kat., coverage 179",
    "G2": "triage sector_flow ≥ 50%",
    "H1": "Czasy API",
    "H2": "gzip ichimoku-rsi",
    "I1": "UI: 1 tabela × 179 wierszy",
    "I2": "UI: 5 pozycji nawigacji (+Model)",
    "I3": "UI: 0 błędów konsoli",
    "J1": "Rollback: świeży server.js + dist",
    "J2": "Rollback: baseline.md5",
}


def print_table(gates, duration):
    print("")
    print("=" * 108)
    print("SYSTEM ACCEPTANCE — HL Screener · %s · %d bramek · %.1f s" %
          (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), len(gates), duration))
    print("=" * 108)
    print("%-4s %-46s %-6s %s" % ("ID", "BRAMKA", "WYNIK", "DOWÓD (zmierzony)"))
    print("-" * 108)
    for g in gates:
        ev = g["evidence"]
        print("%-4s %-46s %-6s %s" % (g["id"], NAMES.get(g["id"], g["name"])[:46],
                                      g["status"], ev[:150] + ("..." if len(ev) > 150 else "")))
        if len(ev) > 150:
            for i in range(150, len(ev), 150):
                print("%-4s %-46s %-6s %s" % ("", "", "", ev[i:i + 150]))
    print("-" * 108)
    s = summary(gates)
    print("PASS %d / FAIL %d / SKIP %d  →  %s" %
          (s["pass"], s["fail"], s["skip"],
           "ODBIÓR OK (exit 0)" if s["fail"] == 0 and s["skip"] == 0 else "ODBIÓR NIEKOMPLETNY (exit 1)"))
    fails = [g for g in gates if g["status"] == "FAIL"]
    if fails:
        print("FAIL: %s" % ", ".join("%s (%s)" % (g["id"], NAMES.get(g["id"], "")[:28]) for g in fails))
    skips = [g for g in gates if g["status"] == "SKIP"]
    if skips:
        print("SKIP: %s" % ", ".join("%s (%s)" % (g["id"], NAMES.get(g["id"], "")[:28]) for g in skips))
    print("=" * 108)


def summary(gates):
    return {"pass": sum(1 for g in gates if g["status"] == "PASS"),
            "fail": sum(1 for g in gates if g["status"] == "FAIL"),
            "skip": sum(1 for g in gates if g["status"] == "SKIP")}


def write_report(gates, started_at, duration, path):
    s = summary(gates)
    L = []
    L.append("# SYSTEM ACCEPTANCE — HL Screener")
    L.append("")
    L.append("- **data:** %s" % started_at.strftime("%Y-%m-%d %H:%M:%S %Z"))
    L.append("- **narzędzie:** system_accept.py %s" % VERSION)
    L.append("- **host:** %s" % socket.gethostname())
    L.append("- **czas przebiegu:** %.1f s" % duration)
    L.append("- **bramki:** %d (karta wymienia bramki A1…J2 — 25 identyfikatorów przy nagłówku „24 bramki”;"
             " narzędzie realizuje wszystkie wymienione)" % len(gates))
    L.append("- **wynik:** PASS %d · FAIL %d · SKIP %d → **%s**" % (
        s["pass"], s["fail"], s["skip"],
        "ODBIÓR OK" if s["fail"] == 0 and s["skip"] == 0 else "ODBIÓR NIEKOMPLETNY"))
    L.append("")
    L.append("| ID | bramka | wynik | dowód |")
    L.append("|---|---|---|---|")
    for g in gates:
        ev = g["evidence"].replace("|", "\\|")
        L.append("| **%s** | %s | `%s` | %s |" % (g["id"], NAMES.get(g["id"], g["name"]), g["status"], ev))
    L.append("")
    fails = [g for g in gates if g["status"] == "FAIL"]
    L.append("## FAIL (%d)" % len(fails))
    L.append("")
    if not fails:
        L.append("_brak_")
    for g in fails:
        L.append("### %s — %s" % (g["id"], NAMES.get(g["id"], g["name"])))
        L.append("")
        L.append("**Dowód:** %s" % g["evidence"])
        if g.get("note"):
            L.append("")
            L.append("**Uwaga:** %s" % g["note"])
        L.append("")
    skips = [g for g in gates if g["status"] == "SKIP"]
    L.append("## SKIP (%d)" % len(skips))
    L.append("")
    if not skips:
        L.append("_brak_")
    for g in skips:
        L.append("- **%s** %s — %s%s" % (g["id"], NAMES.get(g["id"], g["name"]), g["evidence"],
                                         (" · " + g["note"]) if g.get("note") else ""))
    L.append("")
    noted = [g for g in gates if g.get("note") and g["status"] != "FAIL"]
    if noted:
        L.append("## Uwagi do PASS/SKIP")
        L.append("")
        for g in noted:
            L.append("- **%s**: %s" % (g["id"], g["note"]))
        L.append("")
    L.append("## Zapisane pliki")
    L.append("")
    L.append("- accept.json (ta sama zawartość co sekcja JSON)")
    L.append("- raport: %s" % os.path.basename(path))
    L.append("- baseline: %s" % BASELINE)
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(L) + "\n")


# ------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description="Odbiór systemu HL Screener — 24 bramki (read-only).")
    ap.add_argument("--json", action="store_true", help="wypisz accept.json także na stdout")
    ap.add_argument("--with-ui", action="store_true", help="uruchom bramki UI (headless CDP)")
    ap.add_argument("--only", default=None, help="uruchom tylko wybrane bramki, np. A1,B2,H1")
    args = ap.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    started_at = datetime.now(timezone.utc)
    t_start = time.perf_counter()

    runners = [
        ("A1", gate_A1), ("A2", gate_A2), ("A3", gate_A3),
        ("B1", gate_B1), ("B2", gate_B2), ("B3", gate_B3),
        ("C1", gate_C1), ("C2", gate_C2), ("C3", gate_C3),
        ("D1", gate_D1), ("D2", gate_D2), ("D3", gate_D3),
        ("E1", gate_E1), ("E2", gate_E2),
        ("F1", gate_F1), ("F2", gate_F2),
        ("G1", gate_G1), ("G2", gate_G2),
        ("H1", gate_H1), ("H2", gate_H2),
        ("J1", gate_J1), ("J2", gate_J2),
    ]
    only = set(x.strip().upper() for x in args.only.split(",")) if args.only else None

    gates = []
    for gid, fn in runners:
        if only and gid not in only:
            continue
        t0 = time.perf_counter()
        try:
            g = fn()
        except Exception as e:
            g = gate(gid, NAMES.get(gid, gid), "FAIL",
                     "wyjątek bramki: %s: %s" % (type(e).__name__, e))
        g["duration_s"] = round(time.perf_counter() - t0, 2)
        gates.append(g)

    ui_cache = {}
    if not only or any(x.startswith("I") for x in only):
        t_ui = time.perf_counter()
        ui_gates = gate_I(args.with_ui, ui_cache)
        for g in ui_gates:
            g["duration_s"] = round(time.perf_counter() - t_ui, 2)
        gates.extend(ui_gates)

    order = {k: i for i, k in enumerate(ORDER)}
    gates.sort(key=lambda g: order.get(g["id"], 99))

    duration = time.perf_counter() - t_start
    result = {
        "ts": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "tool": "system_accept.py",
        "version": VERSION,
        "host": socket.gethostname(),
        "duration_s": round(duration, 2),
        "summary": summary(gates),
        "gates": gates,
        "exit_code": 0 if summary(gates)["fail"] == 0 and summary(gates)["skip"] == 0 else 1,
    }

    accept_path = os.path.join(OUT_DIR, "accept-partial.json" if only else "accept.json")
    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    report_path = os.path.join(OUT_DIR, "SYSTEM-ACCEPT-%s%s.md"
                               % (stamp, "-partial" if only else ""))
    result["outputs"] = [accept_path, report_path]
    result["writes_only_under"] = VERIFY_DIR
    with open(accept_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    write_report(gates, started_at, duration, report_path)

    print_table(gates, duration)
    print("accept.json:   %s" % accept_path)
    print("raport:        %s" % report_path)
    if args.json:
        print(json.dumps({"ts": result["ts"], "summary": result["summary"],
                          "exit_code": result["exit_code"]}, ensure_ascii=False))
    return result["exit_code"]


if __name__ == "__main__":
    sys.exit(main())
