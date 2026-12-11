#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""observations_sources.py — adapter do wyników silników (READ-ONLY).

Nie modyfikuje żadnego silnika: czyta ich bazy SQLite i pliki świec.
Kontekst strukturalny liczy produkcyjnym modułem Billa
(<REPO>/research/lil_ben/pb/lb_context.py) oraz triage_core
(<REPO>/triage/triage_core.py) — te same funkcje, którymi silniki liczą
swoje poziomy. Zero zmian w logice silników (MD5 przed/po bez zmian).

Warstwa I/O — czysta logika jest w observations_core.py.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import os
import sqlite3
import sys
import time

# ------------------------------------------------------------------ sciezki
DATA_ROOT = os.environ.get("HL_DATA_ROOT", DATA_ROOT)
TRIAGE_DB = os.environ.get("HL_TRIAGE_DB", os.path.join(DATA_ROOT, "triage", "triage.sqlite"))
LB_CTX_DIR = os.path.join(ROOT_DIR, "research", "lil_ben", "pb")
TRIAGE_DIR = os.path.join(ROOT_DIR, "triage")

# TF, ktore da sie policzyc z danych na dysku (1h jest zrodlem; 2h/4h
# resample z 1h, 3h/1d/15m leza na dysku gotowe)
TF_DISK = ("15m", "1h", "2h", "3h", "4h", "1d")
TF_RESAMPLE = {"2h": 2, "4h": 4}

# 1w NIE ma katalogu na dysku — silnik liczy je z 1d (`resample_weekly` w
# <REPO>/ichimoku_rsi/engine.py: tygodnie ISO UTC, poniedzialek 00:00).
# Obserwacje robia to samo z TYCH SAMYCH swiec 1d, zeby rozliczanie 1w nie
# zalezalo od zapytan HL (limit 25 wywolan na przebieg jest dzielony z
# innymi TF). Karta t_e0044da5.
TF_WEEK = "1w"
WEEK_MS = 7 * 86_400_000
MONDAY_ANCHOR_MS = 4 * 86_400_000     # 1970-01-05 00:00 UTC = poniedzialek
WEEK_MIN_BARS = 8                     # minimum zamknietych tygodni do rozliczania

# ile swiec bierzemy do odczytu struktury
CTX_LOOKBACK = 700
CTX_MIN_BARS = 80


# --------------------------------------------------------------- swiece
_DIR_CACHE = {}


def _resolve_token_dir(token):
    """Znajduje katalog tokenu na dysku BEZ wrazliwosci na wielkosc liter.

    HIP-3 perpy HL maja ticker z prefiksem 'k' malej litery (kSHIB, kPEPE),
    a w bazie silnikow token jest zapisany w tej samej formie. Sciezka
    zlozona z upper() nie istnieje -> kontekst struktury bylby pusty.
    """
    t = str(token)
    if t in _DIR_CACHE:
        return _DIR_CACHE[t]
    base = DATA_ROOT
    cands = []
    direct = os.path.join(base, t)
    if os.path.isdir(direct):
        cands.append(direct)
    try:
        for d in os.listdir(base):
            if d.lower() == t.lower() and d != t:
                cands.append(os.path.join(base, d))
    except OSError:
        pass
    # preferuj katalog, w ktorym jest realnie dane 1h
    best = None
    for d in cands:
        if os.path.exists(os.path.join(d, "perp", "hyperliquid", "1h", "data.json")):
            best = d
            break
    if best is None and cands:
        best = cands[0]
    _DIR_CACHE[t] = best
    return best


def candle_path(token, tf):
    d = _resolve_token_dir(token)
    if not d:
        return ""
    return os.path.join(d, "perp", "hyperliquid", tf, "data.json")


def load_candles(token, tf):
    """Zwraca ndarray [ts_ms, o, h, l, c, v] albo None.

    TF 2h/4h nie istnieje na dysku (silniki buduja je z 1h) — resample 1h
    w kubelkach UTC, identycznie jak forward_lilben.agg.
    TF 1w nie istnieje na dysku — resample 1d w tygodniach ISO UTC,
    identycznie jak `resample_weekly` silnika ichimoku_rsi.
    """
    import numpy as np

    if tf == TF_WEEK:
        # 1d jest zrodlem (ten sam plik, ktory czyta silnik: ICHI_1D_SOURCE=data)
        daily = load_candles(token, "1d")
        wk = resample_weekly(daily)
        if wk is None or wk.shape[0] < WEEK_MIN_BARS:
            return None
        return wk
    if tf in TF_RESAMPLE:
        p = candle_path(token, "1h")
    else:
        p = candle_path(token, tf)
    if not os.path.exists(p):
        return None
    try:
        with open(p) as f:
            raw = json.load(f)
    except Exception:
        return None
    if not raw:
        return None
    a = np.array(raw, dtype=np.float64)
    if a.ndim != 2 or a.shape[0] < 60:
        return None
    # kolumna 6 (indeks 6) = flaga 'forming' — niedomkniety bar nie liczy sie
    # jako swieca (identycznie jak w silnikach: dropForming)
    if a.shape[1] >= 7:
        a = a[a[:, 6] != 1]
        if a.shape[0] < 60:
            return None
    if tf in TF_RESAMPLE:
        return resample(a, TF_RESAMPLE[tf])
    return a


def resample(a, hours):
    """1h -> Nh w kubelkach UTC (pelne kubelki, bez przecieku)."""
    import numpy as np

    bucket = hours * 3600_000
    k = (a[:, 0] // bucket).astype(np.int64)
    brk = np.flatnonzero(np.diff(k) != 0) + 1
    starts = np.concatenate(([0], brk)).astype(np.int64)
    ends = np.concatenate((brk, [len(k)])).astype(np.int64)
    hi = np.maximum.reduceat(a[:, 2], starts)
    lo = np.minimum.reduceat(a[:, 3], starts)
    op = a[starts, 1]
    cl = a[ends - 1, 4]
    vo = np.add.reduceat(a[:, 5], starts)
    ts = (a[starts, 0] // bucket) * bucket
    return np.column_stack([ts, op, hi, lo, cl, vo])


def resample_weekly(a):
    """1d -> 1w w tygodniach ISO UTC (poniedzialek 00:00) — jak silnik.

    Zwraca tylko tygodnie PELNE (7 roznych dni danych). Biezacy, niezamkniety
    tydzien NIE jest swieca do rozliczenia — ta sama zasada co flaga
    'forming' dla pozostalych TF: niedomkniety bar nie liczy sie jako swieca.
    Kontrakt jak `resample`: ndarray [ts, o, h, l, c, v] albo None.
    """
    import numpy as np

    if a is None or len(a) == 0:
        return None
    a = np.asarray(a, dtype=np.float64)
    ts = a[:, 0].astype(np.int64)
    weeks = (ts - MONDAY_ANCHOR_MS) // WEEK_MS
    brk = np.flatnonzero(np.diff(weeks) != 0) + 1
    starts = np.concatenate(([0], brk)).astype(np.int64)
    ends = np.concatenate((brk, [len(weeks)])).astype(np.int64)
    # tydzien pelny = 7 roznych dni w kubelku (ten sam warunek co
    # week_complete w silniku)
    days = np.array([len(set(ts[s:e] // 86_400_000))
                     for s, e in zip(starts, ends)])
    keep = days >= 7
    if not keep.any():
        return None
    starts, ends = starts[keep], ends[keep]
    hi = np.maximum.reduceat(a[:, 2], starts)
    lo = np.minimum.reduceat(a[:, 3], starts)
    op = a[starts, 1]
    cl = a[ends - 1, 4]
    vo = np.add.reduceat(a[:, 5], starts)
    wk_ts = weeks[starts] * WEEK_MS + MONDAY_ANCHOR_MS
    return np.column_stack([wk_ts, op, hi, lo, cl, vo])


def bars_from(a):
    """ndarray -> lista [ts, o, h, l, c, v] (lekkie, do rdzenia)."""
    if a is None:
        return []
    return [[int(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4]),
             float(r[5])] for r in a]


def bars_from_ts(a, ts_ms):
    """Swiece o ts >= ts_ms (do rozliczania §4)."""
    if a is None:
        return []
    out = []
    for r in a:
        if int(r[0]) >= int(ts_ms):
            out.append([int(r[0]), float(r[1]), float(r[2]), float(r[3]),
                        float(r[4]), float(r[5])])
    return out


# --------------------------------------------------------- RSI / dywergencja
# Karta t_41159f34 (DEDUP D1, decyzja PM 30.11): RSI i dywergencja maja
# JEDNEGO wlasciciela — silnik `ichimoku_rsi`. W tym module (sciezka
# produkcyjna) NIE liczymy RSI ani dywergencji: lokalny detektor (Wilder RSI,
# pivoty, dywergencja regularna) zostal przeniesiony do `backfill_div.py`
# (tylko backfill/replay). Dywergencja do obserwacji przychodzi z triage
# (`candidates.context.divergence`), a NIE z przeliczenia swiec.

# ------------------------------------------------------------ kontekst
def _import_bill():
    if LB_CTX_DIR not in sys.path:
        sys.path.insert(0, LB_CTX_DIR)
    if TRIAGE_DIR not in sys.path:
        sys.path.insert(0, TRIAGE_DIR)
    import lb_context  # noqa: F401
    import triage_core  # noqa: F401
    return lb_context, triage_core


def context_for(token, tf, side, atr=None):
    """Odczyt struktury w jezyku Billa dla (token, tf, side) na ostatnim
    zamknietym barze. Zwraca dict albo None gdy brak danych.

    Pola kontekstu (wymagane przez SPEC §1):
      zone_low, zone_high, width_atr, unmitigated, sweep, retrace,
      bos_age, htf, sl, tp, rr, missing
    """
    lb_context, triage_core = _import_bill()
    a = load_candles(token, tf)
    if a is None:
        return None
    i = len(a) - 1
    try:
        ctx = lb_context.lb_context(a, i, side)
    except Exception:
        return None
    if not ctx or ctx.get("lb_disqualifier") == "brak_danych":
        return None

    lg = str(side).upper() == "LONG"
    prox, distal = ctx.get("prox"), ctx.get("distal")
    if prox is None or distal is None:
        zone_low = zone_high = None
    else:
        zone_low = float(min(prox, distal))
        zone_high = float(max(prox, distal))

    htf = _htf_bias(token)
    try:
        missing = list(triage_core.structure_missing(ctx))
    except Exception:
        missing = []
    try:
        stage = int(triage_core.stage_of(ctx))
    except Exception:
        stage = 0

    # dywergencja RSI: NIE liczymy lokalnie (D1, karta t_41159f34) — przychodzi
    # z triage w `candidates.context.divergence` i jest wstawiana wyzej.
    # (Poprzednio `**_div` rzucalo NameError i ZEROWALO caly kontekst
    # strukturalny obserwacji — has_structure=False dla wierszy od 26.11.)

    return {
        "zone_low": zone_low,
        "zone_high": zone_high,
        "distal": float(distal) if distal is not None else None,
        "proximal": float(prox) if prox is not None else None,
        "width_atr": ctx.get("zone_width_atr"),
        "unmitigated": bool(ctx.get("zone_fresh")),
        "sweep": bool(ctx.get("sweep_seen")),
        "reclaim": bool(ctx.get("reclaim_ok")),
        "retrace": ctx.get("retr_depth"),
        "bos_age": ctx.get("bars_since_bos"),
        "has_bos": bool(ctx.get("has_bos")),
        "htf": htf,
        "atr": ctx.get("atr"),
        "entry": ctx.get("entry"),
        "sl": ctx.get("sl_structural"),
        "tp": ctx.get("tp_structural"),
        "rr": ctx.get("rr_structural"),
        "stage": stage,
        "missing": missing,
        "entry_variant": ("post_sweep_reclaim" if (ctx.get("sweep_seen")
                                                   and ctx.get("reclaim_ok"))
                          else "limit_proximal"),
    }


def _htf_bias(token):
    """HTF 1d EMA200 — zgodny / niezgodny / brak danych."""
    try:
        import numpy as np
        p = candle_path(token, "1d")
        if not os.path.exists(p):
            return "brak_danych"
        with open(p) as f:
            a = np.array(json.load(f), dtype=np.float64)
        if a.shape[0] < 210:
            return "brak_danych"
        import triage_data
        return str(triage_data.ema200_bias(a))
    except Exception:
        return "brak_danych"


# ------------------------------------------------------- kandydaci (cursor)
def _rows(conn, sql, args=()):
    if conn is None:
        return []
    try:
        return [dict(r) for r in conn.execute(sql, args).fetchall()]
    except Exception:
        return []


def _ro(path):
    """Read-only polaczenie do bazy silnika (bez ryzyka zapisu)."""
    if not os.path.exists(path):
        return None
    try:
        conn = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=5.0)
        conn.row_factory = sqlite3.Row
        return conn
    except Exception:
        return None


def triage_mode():
    """Ktore zrodlo triage jest dostepne: 'candidates' (nowe) / 'signals'.

    Karta t_b9bdc077 §1: jedynym wejsciem jest tabela `candidates` z
    ostatniego przebiegu. Gdy jej brak albo jest pusta (starsze/przerwane
    przebiegi) — fallback na stare `signals`.
    """
    conn = _ro(TRIAGE_DB)
    if conn is None:
        return "signals"
    try:
        cols = {r[1] for r in conn.execute("PRAGMA table_info('candidates')")}
        if not cols:
            return "signals"
        n = conn.execute("SELECT COUNT(*) FROM candidates").fetchone()[0]
        return "candidates" if int(n or 0) > 0 else "signals"
    except Exception:
        return "signals"
    finally:
        try:
            conn.close()
        except Exception:
            pass


def triage_max_candidate_id():
    """MAX(candidates.id) — punkt startowy kursora nowego wejscia."""
    conn = _ro(TRIAGE_DB)
    if conn is None:
        return 0
    try:
        cols = {r[1] for r in conn.execute("PRAGMA table_info('candidates')")}
        if not cols:
            return 0
        return int(conn.execute("SELECT COALESCE(MAX(id),0) FROM candidates"
                                ).fetchone()[0] or 0)
    except Exception:
        return 0
    finally:
        try:
            conn.close()
        except Exception:
            pass


def triage_candidates(since_id, only_t2=False):
    """Kandydaci triage — JEDYNE wejscie do obserwacji (karta t_b9bdc077 §1).

    Zrodlo: tabela `candidates` w triage.sqlite, wzieta z ostatniego przebiegu
    (run_id = MAX(run_id)) — to finalny ranking kandydatow triage, a nie surowe
    sygnaly. Kursor czyta `candidates.id` (key 'triage_cand' w obs_cursor),
    nie `signals.id`.

    Fallback: gdy `candidates` jest pusta (starsze/przerwane przebiegi albo
    brak tabeli), czytamy stara tabele `signals` po `signals.id` (key
    'triage'), zeby ingest nie stanąl bez danych.

    Zwraca (lista kandydatow, ostatnie id).
    """
    conn = _ro(TRIAGE_DB)
    if conn is None:
        return [], since_id
    rows, last = _candidates_rows(conn, since_id, only_t2)
    conn.close()
    if rows is None:                     # brak tabeli candidates -> fallback
        conn = _ro(TRIAGE_DB)
        if conn is None:
            return [], since_id
        rows, last = _signals_rows(conn, since_id, only_t2)
        conn.close()
    return rows, last


def sector_flow_label(sector_z, explicit=None):
    """Etykieta przeplywu sektora: jawne pole albo wyliczone z `sector_z`.

    Triage zapisuje w `candidates.context` tylko `sector_z` (bez etykiety),
    a odbior systemu (bramka G2) i paper czytaja `sector_flow`. Progi
    1.0/-1.0 to ten sam podzial, ktorego uzywa punktacja przeplywu triage —
    nic tu nie zmieniamy, tylko nazywamy to, co silnik policzyl.
    """
    if explicit in ("inflow", "outflow", "neutral"):
        return explicit
    try:
        z = float(sector_z) if sector_z is not None else 0.0
    except (TypeError, ValueError):
        z = 0.0
    if z >= 1.0:
        return "inflow"
    if z <= -1.0:
        return "outflow"
    return "neutral"


def _candidates_rows(conn, since_id, only_t2):
    """Wiersze z tabeli `candidates` (nowe wejscie). None = brak tabeli."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info('candidates')")}
    if not cols:
        return None, since_id
    rows = _rows(conn,
                 "SELECT id, run_id, ts, token, tf, side, engine, kind,"
                 " score_q, tier, components, rank_reason, missing, context"
                 " FROM candidates WHERE id > ? ORDER BY id ASC LIMIT 2000",
                 (int(since_id),))
    if not rows:
        return [], since_id
    last = max(r["id"] for r in rows)
    out = []
    for r in rows:
        tier = str(r.get("tier") or "")
        is_t2 = (tier == "T2")
        if only_t2 and not is_t2:
            continue
        kind = str(r.get("kind") or "").strip()
        # `candidates.context` = JSON z triage (regime, sector_z, oi_aligned,
        # ret24h_pct, ...). Karta t_2b8f0392: bez przepisania `sector_z`
        # i `engine` do obserwacji nie dalo sie policzyc bramki G2.
        cctx = r.get("context")
        if isinstance(cctx, str):
            try:
                cctx = json.loads(cctx)
            except (ValueError, TypeError):
                cctx = {}
        cctx = cctx if isinstance(cctx, dict) else {}
        sec_z = cctx.get("sector_z")
        # Geometria planu (karta t_9ca05076 §B): triage przenosi poziomy
        # z `plan_log` w `candidates.context.plan`; tutaj trafiaja do
        # `levels`, z ktorych `build_context` robi pola planu obserwacji.
        plan = cctx.get("plan")
        if not isinstance(plan, dict):
            plan = {}
        # Poziomy z time_levels (D3, karta t_41159f34): triage przenosi je
        # w `candidates.context.levels`; observations NIE licza wlasnych
        # pivotow — tylko przenosza to, co przyszlo z kandydata.
        tl_levels = cctx.get("levels")
        if not isinstance(tl_levels, dict):
            tl_levels = {}
        # Dywergencja RSI z ichi-rsi (D1, karta t_41159f34): triage przenosi
        # `rsi_div_kind` w `candidates.context.divergence`; M1 czyta STAD.
        div = cctx.get("divergence")
        if not isinstance(div, dict):
            div = None
        div_by_tf = cctx.get("divergence_by_tf")
        if not isinstance(div_by_tf, dict):
            div_by_tf = None
        out.append({
            "src": "triage_cand:%d" % r["id"],
            "ts": int(r["ts"]) * 1000,          # candidates.ts w sekundach
            "token": r["token"],
            "tf": r["tf"],
            "direction": r.get("side"),
            "stage_hint": _stage_for_candidate(kind, tier),
            "score_q": r.get("score_q"),
            "tier": tier,
            "engine": r.get("engine"),
            "sector_z": sec_z,
            "sector_flow": sector_flow_label(sec_z, cctx.get("sector_flow")),
            "missing_text": r.get("missing") or "",
            "levels": plan,
            "triage_levels": tl_levels,
            "divergence": div,
            "divergence_by_tf": div_by_tf,
            "rsi_1d": cctx.get("rsi_1d"),
            "variant": plan.get("variant") or None,
            "detector": r.get("engine"),
            "layers": None,
            "context_score": None,
            "rr_hint": None,
            "sl_atr": None,
            "is_t2": is_t2,
            "cand_kind": kind,
            "rank_reason": r.get("rank_reason"),
        })
    return out, last


# Tabela `candidates` NIE ma kolumny `stage` (etap setupu 3-6 zyje w
# `signals`). Etap wyliczamy z rodzaju kandydata — bez zgadywania poziomow:
#   T2            -> 6 (alert/propozycja gotowa)
#   kind plan*    -> 5 (propozycja z planem)
#   lilben        -> 4 (setup ARMED, struktura potwierdzona)
#   bb            -> 3 (samo potwierdzenie Bollingera)
CAND_KIND_STAGE = {"plan": 5, "bb+plan": 5, "lilben": 4, "bb": 3}


def _stage_for_candidate(kind, tier):
    if str(tier or "") == "T2":
        return 6
    k = str(kind or "").strip().lower()
    if k in CAND_KIND_STAGE:
        return CAND_KIND_STAGE[k]
    if "plan" in k:
        return 5
    return 3


def _signals_rows(conn, since_id, only_t2):
    """FALLBACK: stara tabela `signals` (kursor po signals.id)."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info('signals')")}
    if not cols:
        return [], since_id
    rows = _rows(conn,
                 "SELECT id, ts, token, side, tf, stage, score_q, tier, missing,"
                 " rr, sl_atr, layers, context_score, detector, would_alert"
                 " FROM signals WHERE id > ? ORDER BY id ASC LIMIT 2000",
                 (int(since_id),))
    if not rows:
        return [], since_id
    last = max(r["id"] for r in rows)
    out = []
    for r in rows:
        stage = int(r.get("stage") or 0)
        tier = str(r.get("tier") or "")
        is_t2 = (tier == "T2")
        if only_t2 and not is_t2:
            continue
        if stage < 3 and not is_t2:
            continue
        out.append({
            "src": "triage:%d" % r["id"],
            "ts": int(r["ts"]) * 1000,
            "token": r["token"],
            "tf": r["tf"],
            "direction": r.get("side"),
            "stage_hint": stage,
            "score_q": r.get("score_q"),
            "tier": tier,
            "missing_text": r.get("missing") or "",
            "levels": None,
            "triage_levels": None,
            "divergence": None,
            "divergence_by_tf": None,
            "rsi_1d": None,
            "variant": None,
            "detector": r.get("detector"),
            "layers": r.get("layers"),
            "context_score": r.get("context_score"),
            "rr_hint": r.get("rr"),
            "sl_atr": r.get("sl_atr"),
            "is_t2": is_t2,
        })
    return out, last


# ---------------------------------------------------------------- dywergencja
# Wpiecie do produkcji (26.11): dywergencja liczona na TF planu i o 1 stopien
# wyzej. Regula PM: liczymy TYLKO dywergencje zgodna z kierunkiem setupu.
ABOVE_TF = {"15m": "1h", "1h": "3h", "2h": "3h", "3h": "4h", "4h": "1d", "1d": None}

# ATR% per token (mediana TR/close*100 na 3h, 200 barow) — wejscie do profilu
# zmiennosci detektora (PM 26.11: rozne tokeny zachowuja sie roznie).
_ATR_PCT_CACHE = {}


def atr_pct_3h(token):
    """ATR% tokenu na 3h (mediana TR/close*100 z 200 barow) albo None.

    Cache per token w obrebie procesu — cron `run_observations.py` to nowy
    proces co godzine, wiec wartosc jest swieza.
    """
    key = str(token).upper()
    if key in _ATR_PCT_CACHE:
        return _ATR_PCT_CACHE[key]
    import rsidiv as R
    val = None
    try:
        a = load_candles(token, "3h")
        if a is None or len(a) < 60:
            # awaryjnie: 1h -> 3h (ten sam kubelkowy resample co load_candles)
            a1 = load_candles(token, "1h")
            a = resample(a1, 3) if a1 is not None and len(a1) >= 180 else None
        if a is not None and len(a) >= 60:
            val = R.atr_pct_of(a[:, 2], a[:, 3], a[:, 4])
    except Exception:
        val = None
    _ATR_PCT_CACHE[key] = val
    return val


def divergence_for(token, tf, side, lookback=40):
    """Dywergencja RSI zgodna z kierunkiem setupu na TF planu i TF wyzej.

    Profil zmiennosci (SPOKOJNY/SREDNI/DZIKI) liczy sie raz z ATR% na 3h
    i jest podawany do OBU wywolan detektora (TF planu, TF wyzej).

    Zwraca dict z kluczami: score, kind, tf, gap, rsi1, rsi2,
    above_tf, above_score, above_kind, profile, atr_pct. Zawsze dict
    (nie None) — zeby ctx mial stabilny zestaw pol.
    """
    import rsidiv as R

    want = "bullish" if str(side).upper() == "LONG" else "bearish"
    ap = atr_pct_3h(token)
    prof = R.vol_profile(ap)

    def _scan(tf_x):
        if not tf_x:
            return None
        a = load_candles(token, tf_x)
        if a is None or len(a) < 60:
            return None
        try:
            divs = R.find_divergences(a[:, 2], a[:, 3], a[:, 4], atr_pct=ap)
        except Exception:
            return None
        i_last = len(a) - 1
        # dywergencja DZIALAJACA: prawy pivot nie starszy niz `lookback` barow
        recent = [d for d in divs if d["p2"] >= i_last - int(lookback)]
        match = [d for d in recent if want in d["kind"]]
        if not match:
            return None
        # najnowszy pivot wygrywa; przy remisie — wyzszy score
        return max(match, key=lambda x: (x["p2"], x["score"]))

    best = _scan(tf)
    tf_above = ABOVE_TF.get(str(tf).lower())
    best_above = _scan(tf_above)

    return {
        "div_score": best["score"] if best else 0,
        "div_kind": best["kind"] if best else None,
        "div_tf": tf if best else None,
        "div_gap": best["gap"] if best else None,
        "div_rsi1": round(best["rsi1"], 1) if best else None,
        "div_rsi2": round(best["rsi2"], 1) if best else None,
        "div_above_tf": tf_above,
        "div_above_score": best_above["score"] if best_above else 0,
        "div_above_kind": best_above["kind"] if best_above else None,
        "div_profile": prof,
        "div_atr_pct": round(ap, 3) if ap is not None else None,
    }


# ---------------------------------------------------------------- PLAN MIRROR
# Zwierciadlo TOP N rankingu planow z `plan_log` w tabeli `observations`
# (karta t_57cc50d2). Regula rankingu jest TA SAMA co Pulpit
# (src/components/PulpitView.jsx):
#     bestPlanByToken(plans) -> sort plan_score desc -> slice(0, N)
# gdzie bestPlanByToken = jeden plan na token: najpierw `actionable`, potem
# wyzszy `plan_score`. `actionable` liczy backend/ichimokuRsiRoutes.js:
#     strona `near_side` ma stan WAIT i rr_best (= max(rr_up, rr_dn)) >= 1.5
# Ten modul tylko CZYTA baze silnika (read-only) — zero zapisow do plan_log.
ICHI_DB = os.environ.get("HL_ICHI_DB",
                         os.path.join(DATA_ROOT, "ichimoku_rsi", "ichimoku_rsi.sqlite"))
PLAN_RR_MIN = 1.5            # == PLAN_RR_MIN w backend/ichimokuRsiRoutes.js
PLAN_STATE_WAIT = "WAIT"
PLAN_STATE_MAP = {"WAIT": "CZEKA"}      # == plan_core.ENGINE_STATE_MAP
PLAN_TFS = ("1h", "3h", "1d", "1w")

_PLAN_SIDE_COLS = {
    "UP": {"trigger": "trigger_up", "invalidation": "invalidation_up",
           "entry": "entry_v1_up", "entry_v2": "entry_v2_up",
           "tp1": "tp1_up", "tp2": "tp2_up",
           "rr": "rr_up", "rr_v1": "rr_v1_up", "rr_v2": "rr_v2_up",
           "state": "plan_up_state", "reason": "plan_up_reason"},
    "DN": {"trigger": "trigger_dn", "invalidation": "invalidation_dn",
           "entry": "entry_v1_dn", "entry_v2": "entry_v2_dn",
           "tp1": "tp1_dn", "tp2": "tp2_dn",
           "rr": "rr_dn", "rr_v1": "rr_v1_dn", "rr_v2": "rr_v2_dn",
           "state": "plan_dn_state", "reason": "plan_dn_reason"},
}
_PLAN_SIDE_DIR = {"UP": "LONG", "DN": "SHORT"}


def plan_mirror_mode():
    """Tryb mostu: top10 (domyslnie) | actionable | off (env OBS_PLAN_MIRROR)."""
    m = str(os.environ.get("OBS_PLAN_MIRROR", "top10") or "top10").strip().lower()
    return m if m in ("top10", "actionable", "off") else "top10"


def plan_mirror_top_n():
    try:
        n = int(os.environ.get("OBS_PLAN_TOP_N", "10") or 10)
    except (TypeError, ValueError):
        n = 10
    return max(1, n)


def normalize_plan_state(state):
    """Silnik `WAIT` -> stan planu `CZEKA` (bez zmiany innych wartosci)."""
    if state is None:
        return None
    s = str(state).strip()
    if not s:
        return None
    return PLAN_STATE_MAP.get(s, s)


def _r2(x):
    if x is None:
        return None
    try:
        return round(float(x), 2)
    except (TypeError, ValueError):
        return None


def _r4(x):
    if x is None:
        return None
    try:
        return round(float(x) * 10000) / 10000
    except (TypeError, ValueError):
        return None


def _num(x):
    if x is None:
        return None
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def plan_log_latest():
    """(run_id, rows) z `plan_log` ostatniego przebiegu — TYLKO ODCZYT."""
    if not os.path.exists(ICHI_DB):
        return None, []
    conn = sqlite3.connect("file:%s?mode=ro" % ICHI_DB, uri=True, timeout=5.0)
    conn.row_factory = sqlite3.Row
    try:
        row = conn.execute("SELECT MAX(run_id) AS m FROM plan_log").fetchone()
        run_id = row["m"] if row is not None else None
        if run_id is None:
            return None, []
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM plan_log WHERE run_id=?"
            " ORDER BY plan_score DESC, token ASC, tf ASC", (run_id,)).fetchall()]
        return int(run_id), rows
    finally:
        conn.close()


def _plan_side_geometry(row, side):
    c = _PLAN_SIDE_COLS[side]
    return {
        "side": side,
        "entry": _num(row.get(c["entry"])),
        "entry_v2": _num(row.get(c["entry_v2"])),
        "trigger": _num(row.get(c["trigger"])),
        "tp1": _num(row.get(c["tp1"])),
        "tp2": _num(row.get(c["tp2"])),
        "invalidation": _num(row.get(c["invalidation"])),
        "rr": _r4(row.get(c["rr"])),
        "rr_v1": _r4(row.get(c["rr_v1"])),
        "rr_v2": _r4(row.get(c["rr_v2"])),
        "state": str(row.get(c["state"]) or "NO_PLAN"),
        "reason": row.get(c["reason"]),
    }


def _plan_ts_ms(ts):
    """`plan_log.ts` jest w SEKUNDACH; observations licza `ts` w ms."""
    try:
        v = int(ts)
    except (TypeError, ValueError):
        return None
    if v <= 0:
        return None
    return v * 1000 if v < 10 ** 12 else v


def plan_mirror_rows(now_ms=None):
    """Wiersze zwierciadla TOP N planow -> (lista wpisow, statystyki).

    Jeden wpis = plan (token x TF) wybrany regula Pulpitu + strona planu:
      * kandydaci = strony ze stanem WAIT,
      * jesli `near_side` jest wsrod kandydatow -> `near_side`,
      * inaczej strona z wyzszym RR,
      * brak strony WAIT -> wpis pominiety (licznik `skipped_no_wait`).
    Nic nie zapisuje — decyzje o INSERT/UPDATE podejmuje run_observations.py.
    """
    mode = plan_mirror_mode()
    stats = {"mode": mode, "run_id": None, "plan_ts": None, "rows": 0,
             "tokens": 0, "ranked": 0, "selected": 0,
             "skipped_no_wait": 0, "top_n": plan_mirror_top_n()}
    if mode == "off":
        return [], stats
    run_id, rows = plan_log_latest()
    stats["run_id"] = run_id
    stats["rows"] = len(rows)
    if not rows:
        return [], stats

    cands = []
    for r in rows:
        tok = str(r.get("token") or "").strip()
        tf = str(r.get("tf") or "").strip()
        if not tok or tf not in PLAN_TFS:
            continue
        g = {"UP": _plan_side_geometry(r, "UP"),
             "DN": _plan_side_geometry(r, "DN")}
        rr_best = max([x for x in (g["UP"]["rr"], g["DN"]["rr"])
                       if x is not None], default=None)
        near = str(r.get("near_side") or "").upper() or None
        near_state = (g[near]["state"] if near in g else None)
        actionable = bool(near_state == PLAN_STATE_WAIT
                          and rr_best is not None and rr_best >= PLAN_RR_MIN)
        cands.append({
            "token": tok, "tf": tf, "row": r, "sides": g,
            "rr_best": rr_best, "near_side": near,
            "near_state": near_state, "actionable": actionable,
            "plan_score": _r2(r.get("plan_score")),
            "plan_ts": _plan_ts_ms(r.get("ts")),
        })
    stats["tokens"] = len({c["token"] for c in cands})

    # --- bestPlanByToken (ta sama regula co Pulpit) -------------------------
    best = {}
    for c in cands:
        cur = best.get(c["token"])
        better = (cur is None
                  or (c["actionable"] and not cur["actionable"])
                  or (bool(c["actionable"]) == bool(cur["actionable"])
                      and (c["plan_score"] if c["plan_score"] is not None
                           else -1e9)
                      > (cur["plan_score"] if cur["plan_score"] is not None
                         else -1e9)))
        if better:
            best[c["token"]] = c
    ranked = [c for c in best.values() if c["plan_score"] is not None]
    ranked.sort(key=lambda c: (-(c["plan_score"] or 0), c["token"]))
    if mode == "actionable":
        ranked = [c for c in ranked if c["actionable"]]
    else:
        ranked = ranked[:plan_mirror_top_n()]
    stats["ranked"] = len(ranked)

    out = []
    for i, c in enumerate(ranked, 1):
        sides = c["sides"]
        wait_sides = [s for s in ("UP", "DN")
                      if sides[s]["state"] == PLAN_STATE_WAIT]
        if not wait_sides:
            stats["skipped_no_wait"] += 1
            continue
        if c["near_side"] in wait_sides:
            side = c["near_side"]
        else:
            side = max(wait_sides,
                       key=lambda s: (sides[s]["rr"] if sides[s]["rr"] is not None
                                      else -1e9))
        geo = dict(sides[side])
        geo.update({
            "tf": c["tf"],
            "plan_ts": c["plan_ts"],
            "price": _num(c["row"].get("price")),
            "atr": _num(c["row"].get("atr")),
            "variant": "v1",
        })
        labels = []
        try:
            raw = json.loads(c["row"].get("labels_json") or "[]")
            if isinstance(raw, list):
                labels = [str(x) for x in raw]
        except (ValueError, TypeError):
            labels = []
        out.append({
            "token": c["token"],
            "tf": c["tf"],
            "direction": _PLAN_SIDE_DIR[side],
            "side": side,
            "plan_ts": c["plan_ts"],
            "plan_ts_sec": (int(c["plan_ts"] / 1000) if c["plan_ts"] else None),
            "plan_run_id": run_id,
            "plan_score": c["plan_score"],
            "plan_score_raw": _r2(c["row"].get("plan_score_raw")),
            "score_q": (int(round(c["plan_score"]))
                        if c["plan_score"] is not None else None),
            "rank_position": i,
            "rr_best": c["rr_best"],
            "near_side": c["near_side"],
            "actionable": c["actionable"],
            "plan_state": normalize_plan_state(PLAN_STATE_WAIT),
            "plan": geo,
            "both_sides": sides,
            "labels": labels,
            "rank_reason": c["row"].get("rank_reason"),
            "regime": c["row"].get("regime"),
        })
    stats["selected"] = len(out)
    stats["plan_ts"] = out[0]["plan_ts"] if out else None
    return out, stats


# ===================================================== snapshot M2 (karta t_a10b4edd)
# Moduł M2 (`soft_rules.exhaustion_after_expansion`) czyta z `context_json`
# wiersza obserwacji: `atr`, `levels`, `rsi_1d`, `divergence`,
# `divergence_by_tf`, `sweep`, `reclaim`. Wiersze `kind='plan'` (most
# `plan_log` -> observations) nie miały ŻADNEGO z tych pól, więc M2 zawsze
# widziało "brak danych" i zostawiało pełną karę -20.
#
# Decyzja PM (t_8656cd34): most dopisuje PRZYCIĘTY SNAPSHOT tych danych
# w chwili powstania planu. Twarde zasady:
#   * ZERO liczenia lokalnego `levels`/`divergence` (D1/D3, karta t_41159f34) —
#     wyłącznie transport z `triage.sqlite` `candidates.context`,
#   * `atr` = `plan_log.atr` z tego samego wiersza planu (med 0,991x ATR
#     strukturalnego TF setupu — zmierzone, 116/116 w 0,5-2,0x),
#   * `sweep`/`reclaim` z istniejącego `context_for(token, tf, side)` — ta sama
#     funkcja, której używają wiersze silnikowe,
#   * brak źródła / wiek > `OBS_PLAN_M2_MAX_AGE_H` -> pole None + wpis
#     w `prov["missing"]`. Cecha nienaliczalna = kara pełna, NIGDY
#     "domyślnie spełniona",
#   * snapshot jest ZAMROŻONY (żadnego backfillu starych wierszy, żadnego
#     przeliczania przy tym samym `plan_ts`) — inaczej `asof` kłamałoby.
M2_DIV_KEYS = ("bycza", "niedzwiedzia", "kind", "tf", "source")
M2_LEVEL_LAYERS = ("D", "W")            # == soft_rules.EXH_LAYERS
M2_LEVEL_KEYS = ("open", "high", "low", "close", "pos_in_range", "bucket_start")
M2_LEVEL_SCALARS = ("price", "atr14_1d", "source")
M2_MAX_CAND_ROWS = 50                    # ile kandydatów tokenu przeglądamy


def plan_m2_enabled():
    """OBS_PLAN_M2_INPUTS (domyślnie '1'). '0' = snapshot wyłączony (rollback
    bez deployu: wiersze planu wracają do stanu "brak danych M2")."""
    return str(os.environ.get("OBS_PLAN_M2_INPUTS", "1") or "1").strip().lower() \
        not in ("0", "false", "off", "no")


def plan_m2_max_age_h():
    """Maksymalny wiek kandydata triage użytego jako źródło snapshotu (h)."""
    try:
        v = float(os.environ.get("OBS_PLAN_M2_MAX_AGE_H", "2") or 2)
    except (TypeError, ValueError):
        v = 2.0
    return v if v > 0 else 2.0


def _m2_div_trim(d):
    """Dywergencja bez `detail` (tablice RSI) — 5 kluczy flag."""
    if not isinstance(d, dict):
        return None
    out = {k: d.get(k) for k in M2_DIV_KEYS if k in d}
    return out or None


def _m2_levels_trim(lv):
    """`levels` przycięte do tego, co czyta M2: price/atr14_1d/source + D i W
    (open/high/low/close/pos_in_range/bucket_start). Bez M/Q/Y, pivots,
    nearest, label, basis, n_* (zmierzone 2 557 B -> 379 B)."""
    if not isinstance(lv, dict):
        return None
    out = {}
    for k in M2_LEVEL_SCALARS:
        if k in lv:
            out[k] = lv.get(k)
    for name in M2_LEVEL_LAYERS:
        b = lv.get(name)
        if not isinstance(b, dict):
            continue
        tb = {k: b.get(k) for k in M2_LEVEL_KEYS if k in b}
        if tb:
            out[name] = tb
    return out or None


def _m2_div_by_tf_trim(m):
    """Mapa tf -> 5 kluczy flag, BEZ wpisów bez flagi (bycza/niedzwiedzia=false).

    ZMIERZONE (TOP10 planów, 2026-12-01): pełna mapa 4 TF = 403 B z 1 304 B
    snapshotu, przy czym 38/40 wpisów to `false/false`. `soft_rules._div_flags`
    OR-uje flagi po wszystkich TF, a M1 wybiera wyłącznie wpisy z flagą —
    usunięcie wpisów `false/false` nie zmienia ani M2, ani M1, a zwalnia
    ~380 B budżetu `context_json`. Pusta mapa `{}` = "sprawdzone, brak
    dywergencji na żadnym TF" (to NIE jest brak danych).
    """
    if not isinstance(m, dict) or not m:
        return None
    out = {}
    for k, v in m.items():
        tv = _m2_div_trim(v)
        if tv is None:
            continue
        if not (tv.get("bycza") or tv.get("niedzwiedzia")):
            continue
        out[str(k)] = tv
    return out


def _m2_candidate_rows(token, now_ms, max_age_h=None):
    """Kandydaci triage TEGO tokenu (dowolny TF) nie starsi niż `max_age_h`,
    od najnowszego. Zwraca [{id, ts_ms, ctx}] albo [] gdy brak. TYLKO ODCZYT."""
    tok = str(token or "").strip()
    if not tok:
        return []
    age_h = plan_m2_max_age_h() if max_age_h is None else float(max_age_h)
    try:
        now = int(now_ms)
    except (TypeError, ValueError):
        now = int(time.time() * 1000)
    min_ts_s = int((now - age_h * 3600.0 * 1000.0) / 1000.0)
    conn = _ro(TRIAGE_DB)
    if conn is None:
        return []
    try:
        cols = {r[1] for r in conn.execute("PRAGMA table_info('candidates')")}
        if not cols:
            return []
        rows = _rows(conn,
                     "SELECT id, ts, context FROM candidates"
                     " WHERE token = ? COLLATE NOCASE AND ts >= ?"
                     " ORDER BY ts DESC, id DESC LIMIT %d" % int(M2_MAX_CAND_ROWS),
                     (tok, min_ts_s))
    except Exception:
        return []
    finally:
        try:
            conn.close()
        except Exception:
            pass
    out = []
    for r in rows:
        cctx = r.get("context")
        if isinstance(cctx, str):
            try:
                cctx = json.loads(cctx)
            except (ValueError, TypeError):
                cctx = {}
        if not isinstance(cctx, dict):
            cctx = {}
        try:
            ts_ms = int(r["ts"]) * 1000        # candidates.ts w sekundach
        except (TypeError, ValueError, KeyError):
            ts_ms = None
        out.append({"id": int(r["id"]), "ts_ms": ts_ms, "ctx": cctx})
    return out


def plan_m2_inputs(token, tf, direction, atr_plan, now_ms=None):
    """Snapshot danych wejściowych modułu M2 dla wiersza planu.

    Zwraca `(inputs, prov)`:
      inputs: atr, levels, rsi_1d, divergence, divergence_by_tf, sweep, reclaim
              (None = brak źródła — cecha nienaliczalna, kara pełna)
      prov  : {asof:{...}, source:{...}, frozen_at_plan_ts, missing:[...]}

    Nic nie liczy lokalnie poza `sweep`/`reclaim`, które bierze z produkcyjnego
    `context_for` (struktura Billa, ta sama funkcja co wiersze silnikowe).
    """
    try:
        now = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    except (TypeError, ValueError):
        now = int(time.time() * 1000)
    rows = _m2_candidate_rows(token, now)

    missing = []
    asof = {}
    src = {}

    def _pick(getter):
        """(wartosc, kandydat) — najnowszy kandydat, który MA to pole."""
        for c in rows:
            v = getter(c["ctx"] or {})
            if v is not None:
                return v, c
        return None, None

    def _tag(field, cand):
        asof[field] = cand["ts_ms"] if cand else None
        src[field] = ("triage_cand:%d" % cand["id"]) if cand else None

    # --- atr: z tego samego wiersza plan_log (parametr), nie z triage ------
    atr = _num(atr_plan)
    if atr is None or atr <= 0:
        atr = None
        missing.append("atr")

    # --- levels (price/atr14_1d/source + D/W) ------------------------------
    levels, c_lv = _pick(lambda c: _m2_levels_trim(c.get("levels")))
    _tag("levels", c_lv)
    if levels is None:
        missing.append("levels")

    # --- rsi_1d (skalar) ---------------------------------------------------
    rsi_1d, c_rsi = _pick(lambda c: _num(c.get("rsi_1d")))
    _tag("rsi_1d", c_rsi)
    if rsi_1d is None:
        missing.append("rsi_1d")

    # --- divergence / divergence_by_tf (bez `detail`) ----------------------
    divergence, c_dv = _pick(lambda c: _m2_div_trim(c.get("divergence")))
    _tag("divergence", c_dv)
    if divergence is None:
        missing.append("divergence")

    div_by_tf = None
    for c in rows:
        trimmed = _m2_div_by_tf_trim((c["ctx"] or {}).get("divergence_by_tf"))
        if trimmed is not None:
            div_by_tf = trimmed
            break
    if div_by_tf is None:
        missing.append("divergence_by_tf")

    # --- sweep / reclaim: produkcyjny context_for (struktura Billa) --------
    sweep = reclaim = None
    st = None
    try:
        st = context_for(token, tf, direction)
    except Exception:
        st = None
    asof["structure"] = now if st is not None else None
    src["structure"] = "context_for"
    if st is not None:
        sweep = bool(st.get("sweep")) if st.get("sweep") is not None else None
        reclaim = bool(st.get("reclaim")) if st.get("reclaim") is not None else None
    if sweep is None and reclaim is None:
        missing.append("structure")

    inputs = {
        "atr": atr,
        "levels": levels,
        "rsi_1d": rsi_1d,
        "divergence": divergence,
        "divergence_by_tf": div_by_tf,
        "sweep": sweep,
        "reclaim": reclaim,
    }
    prov = {"asof": asof, "source": src, "frozen_at_plan_ts": None,
            "missing": missing}
    return inputs, prov
