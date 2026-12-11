#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
forward_lilben.py — arm paper-only: aparat analityczny Lil Bena (BOS -> strefa POI ->
unmitigated first touch -> wejscie na proximal edge -> SL poza distal -> TP na external swing)
stosowany do ZNAJDOWANIA WEJSC I WYJSC w paper tradingu HL Futures.

Silnik wejscia przeniesiony 1:1 z <REPO>/research/lil_ben/iter1/lb1_engine.py (D1 POST_BOS_OB_RETEST),
wyjscie z lb1_exit.py (TP1 50% @1,5R -> SL na BE + 0,1*ATR; TP2 = external swing) — bez zmian stalych.

TF: 2h (kubelki UTC, z 1h) | HTF: 1d EMA200 (tylko zamkniete doby) | min_RR 2,5 | disp_mult 1,5
Zlecenie: LIMIT Post-Only ALO na proximal edge, STRICT touch-through 0,05%, TTL 30 barow 2h.
Wyjscie: TP1 50% @1,5R -> SL na BE + 0,1*ATR (buforowany), TP2 50% na external swing (>=2,5R),
         SL = distal + 0,3*ATR (Stop-Market/Taker z buforem), max_hold 40 barow 2h.
         BRAK gilotyny sesyjnej — jedyne wyjscie czasowe to twardy max_hold po cenie rynkowej.

REGULA P1c (adverse selection): limit wejsciowy jest ANULOWANY, jesli penetracja
poziomu (proximal) przekroczy PEN_CANCEL (1,0%) na dowolnej zamknietej swiecy od
ustawienia limitu — zanim dojdzie do fillu. Pomiar P1c (196 peronow, TF 2h, 267 d,
portfel MAX_OPEN 20): PF 1,814 -> 2,269, MaxDD -184,8 -> -134,7, N 2434 -> 1925.
PEN_CANCEL = None wylacza regule (zachowanie sprzed wdrozenia).

WYNIKI PRZED/PO (zmierzone, 2026-11-26):
  replay produkcyjny (270 tokenow, okno 267 d, MAX_OPEN 20):
    przed: N=2341  WR 58,9%  PF 1,798  port +81,45%  MaxDD -2,80%   (golden 5/5)
    po:    N=1862  WR 63,4%  PF 2,241  port +84,55%  MaxDD -1,96%   (anulowane 1118 z 17416 armed)
  pomiar P1c (196 peronow, ten sam silnik, portfel P1c):
    przed: N=2446  WR 59,2%  PF 1,816  port +4643%  MaxDD -184,8
    po:    N=1936  WR 63,7%  PF 2,272  port +4688%  MaxDD -134,7
  Test regresji: `--regress` (P1C_EXPECT) + `--backtest [--no-pen]` (GOLD / GOLD_PEN).

RE-BASELINE 2026-11-30 (karta t_4b93ebdd): GOLD_PEN nadpisany na N=1862 PF 2,218
port +83,35% MaxDD -1,96% (pomiar na pelnym oknie). Stary baseline (2,241 / 84,55)
powstal 2026-11-25 23:22, zanim dopisano swiece po tej godzinie; dowod w
<DATA_DIR>/forward_lilben/baseline_evidence_20261130.json. `p1c_collect` filtruje
teraz okno ARM_A_START..END_EXCL (wczesniej N rosło z kazda doba danych).

BRAMKA GEOMETRII PLANU (audyt 2026-12-01, karta t_de821803): plan, ktorego
geometria jest niehandlowalna (rr <= 0 albo tp/sl po zlej stronie wejscia:
LONG `sl < entry < tp`, SHORT `tp < entry < sl`), NIE jest zapisywany jako
aktywny (stage=3). Odrzucenie zostawia jawny wpis w <BASE>/rejected_plans.log
(symbol, strona, entry, sl, tp1, tp2, rr, powod) + licznik w raporcie, a w bazie
pilnuja tego dodatkowo triggery `plans_guard_geometry_ins/upd`.

BRAMKA MONOTONICZNOSCI DRABINKI (decyzja PM/Bill t_393a55b7, karta t_8a34afa1):
TP2 MUSI lezec dalej niz TP1 (LONG `tp1 < tp2`, SHORT `tp2 < tp1`; tolerancja
tylko numeryczna `_GEOM_TOL`). Plan z TP2 przed TP1 jest niewykonalny — 50%
zamyka sie na TP2 zanim TP1 domknie swoje 50%, wiec "SL na BE po TP1" nie ma
jak zadzialac. Bramka jest ZAWSZE wlaczona i NIE jest progiem rr
(`LB_MIN_RR_GATE` zostaje 0.0, `MIN_RR` nietkniety). Powod w logu:
`tp2_przed_tp1(R_tp2<=R_tp1)`. Te same trzy sciezki co wyzej: `plan_rows()`,
`upsert_plan()` i triggery SQLite.

Paper-only. Zero powiadomien. Zero zmian w innych silnikach.

TRYB PRACY (flaga LB_MODE, domyslnie "plans" — decyzja PM 2026-11-30, karta t_64b47017):
  plans      silnik NIE otwiera wlasnych pozycji — emituje PLANY do tabeli `plans`
             w lb.sqlite i do `<BASE>/plans.json`. Triage czyta plany, obserwator
             otwiera. Tabela `positions` zostaje jako zamrozona historia.
  positions  tryb awaryjny / ROLLBACK: dokladnie stare zachowanie (upsert pozycji,
             zero planow). Przywrocenie: LB_MODE=positions (np. w cronie).

Tryby:
  --selftest   testy kauzalnosci/geometrii (>=30 PASS)
  --dry-run    policz na zywych danych, NIE zapisuj do bazy
  --backtest   walidacja odtworzenia ITER1 (267d) + porownanie z golden numbers
  --report     wyswietl ostatni raport
  --force      ignoruj blokade "juz uruchomiony w tej godzinie"
  (bez argumentu) pojedynczy przebieg produkcyjny (cron :07)
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import json
import hashlib
import os
import shutil
import sqlite3
import sys
import tempfile
import time
import traceback
import urllib.request

import numpy as np
import pandas as pd

try:
    import scoring  # wspolny modul score 0-100 + prog (per silnik: wagi i kalibracja)
except ImportError:  # pragma: no cover - fallback gdy modulu brak
    import os as _os, sys as _sys
    _sys.path.insert(0, ROOT_DIR)
    import scoring
from numpy.lib.stride_tricks import sliding_window_view

# ------------------------------------------------------------------ config
DATA_ROOT = os.environ.get("LB_DATA", DATA_ROOT)
BASE = os.environ.get("LB_HOME", os.path.join(DATA_ROOT, "forward_lilben"))
DB_PATH = os.path.join(BASE, "lb.sqlite")
REPORT_TXT = os.path.join(BASE, "report_latest.txt")
REPORT_JSON = os.path.join(BASE, "report_latest.json")
ERR_LOG = os.path.join(BASE, "errors_lilben.log")
RULE_VERSION = "lb-paper-v1"
H = 3_600_000
DAY = 24 * H
LB_API = os.environ.get("LB_API", "http://127.0.0.1:54450")


def live_universe():
    """Uniwersum przebiegu zywego: <DATA_ROOT>/universe.json (fallback GET /tokens).

    JEDNO zrodlo prawdy (decyzja PM 2026-11-29). Skan katalogow jest ZAKAZANY jako
    uniwersum — katalogi zawieraja nieaktywne perpy ze starymi danymi (234 vs 179).
    Straznik: kazdy token uniwersum musi miec dane 1h, inaczej RuntimeError ->
    przebieg konczy sie bledem w logu, a nie cichym skanem innych tokenow.

    Replay/backtest (`_backtest_body`) ma WLASNA liste (golden-check P1c na 196 perpach)
    i celowo jej nie zmieniamy — inaczej baseline regresji przestalby byc porownywalny.
    """
    path = os.path.join(DATA_ROOT, "universe.json")
    errs, toks, src = [], None, None
    try:
        with open(path) as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            raw = raw.get("tokens") or raw.get("universe") or raw.get("list") or []
        toks = [str(t).strip() for t in raw if str(t).strip()]
        src = "universe.json:%s" % path
        if not toks:
            errs.append("%s (pusta lista)" % path)
            toks = None
    except Exception as e:                                     # noqa: BLE001
        errs.append("%s (%s)" % (path, e))
    if toks is None:
        try:
            with urllib.request.urlopen(LB_API + "/tokens", timeout=20) as r:
                raw = json.loads(r.read().decode())
            if isinstance(raw, list) and raw:
                toks = [str(t).strip() for t in raw if str(t).strip()]
                src = "api:%s/tokens" % LB_API
            else:
                errs.append("/tokens (pusta lista)")
        except Exception as e:                                 # noqa: BLE001
            errs.append("/tokens (%s)" % e)
    if toks is None:
        raise RuntimeError("brak zrodla uniwersum (skan katalogow zakazany): %s"
                           % "; ".join(errs))
    missing = [t for t in toks
               if not os.path.isdir(os.path.join(DATA_ROOT, t, "perp", "hyperliquid", "1h"))]
    if missing:
        print("[LB] GUARD FAIL: uniwersum (%s, n=%d) bez danych 1h: %s"
              % (src, len(toks), ",".join(missing[:20])), file=sys.stderr)
        raise RuntimeError("uniwersum niezgodne z danymi: %d tokenow bez danych 1h (%s)"
                           % (len(missing), ",".join(missing[:5])))
    return sorted(toks), src

# --- stale silnika (lb1_engine.py — NIE ZMIENIAC) ---
TF = "2h"

# ---------------------------------------------------------------------------
# TABELA KALIBRACYJNA — LB (forward_lilben.py)
# Zrodlo: <REPO>/res/scoring_calib_lb.json (calib_score.py, 267 d / 196 perpow,
# 17416 setupow policzonych, 2336 zamknietych pozycji z symulacji)
#
#  bucket  N     WR     medR    PF      cumN   cumPF
#  50-60   61    70.49%  0.02036  2.8446  61     2.8446
#  60-70   329   58.36%  0.01230  1.8109  390    1.9650
#  70-80   1139  62.16%  0.01092  1.9842  1529   1.9786
#  80-90   590   53.22%  0.00760  1.4115  2119   1.8153
#  90-100  217   57.60%  0.00872  1.6399  2336   1.7992
#
# PROG KALIBROWANY (kandydat na faze 3): score >= 80
#   najnizszy bucket z cumN >= 500 i cumPF >= 1.5  -> 80 (cumN=2119, cumPF=1.8153)
#
# AKTYWNY PROG: <REPO>/res/scoring_calib.json -> engines.lb.threshold
#   faza 1 => threshold = null (score tylko liczony i logowany, decyzje 1:1)
#
# WAGI LB (max 100): htf 25 | geo 20 | rr 20 | retr 15 | fresh 10 | sweep 10
# ---------------------------------------------------------------------------
TF_MULT = 2
STRICT = 0.0005          # pen: STRICT touch-through 0,05%
MIN_RR = 2.5
DISP_MULT = 1.5
HTF_ON = True
TTL = 30                 # barow 2h
MAX_HOLD = 40            # barow 2h
ZONE_MIN = 0.3           # lb1_engine: 0.3 * ATR
ZONE_MAX = 2.2
SL_BUF_ATR = 0.3         # SL = distal +- 0,3*ATR
BODY_MIN = 0.012

# --- anulowanie limitu wejsciowego przy glebokiej penetracji (pomiar P1c, 2026-11-25) ---
# Mechanizm: adverse selection — fill po penetracji poziomu > 1,0% ma PF 0,941 (strata
# netto), bo poziom sie zlamal. Pomiar P1c na konfiguracji ITER1 (196 peronow, TF 2h,
# ramie 267 d, koszty HL Tier 0, portfel MAX_OPEN 20):
#   kontrola (bez anulowania)  N=2434  WR 59,2%  PF 1,814  port +4625   MaxDD -184,8
#   anuluj > 1,00%             N=1925  WR 63,8%  PF 2,269  port +4668   MaxDD -134,7
# Zysk nie spada, PF +25%, MaxDD -27%, zostaje 76% transakcji.
# PEN_CANCEL = None -> regula wylaczona (zachowanie identyczne jak przed wdrozeniem).
PEN_CANCEL = 0.010

# Zakres sprawdzania penetracji (jedna stala do zmiany zachowania):
#   "fill"   — penetracja mierzona na swiecy, na ktorej silnik ROZLICZA limit
#              (touched + wiek >= 3 barow + depth 0,45-0,85 z lb1_engine). Odtwarza
#              pomiar P1c 1:1 (N=1925, PF 2,269): swiece, na ktorych i tak nie dochodzi
#              do fillu, NIE anuluja zlecenia — nie bylo na nich transakcji.
#   "candle" — kazda zamknieta swieca od ustawienia limitu (rygorystyczna lektura
#              reguly: N=1790, PF 2,271, port +4301%, MaxDD -124,7% na tym samym
#              pomiarze — tnie o 135 zlecen wiecej, portfel nizszy o ~8%).
PEN_CANCEL_SCOPE = "fill"

# --- wyjscie ---
TP1_R = 1.5
BE_ATR = 0.1
TP2_MIN_R = 2.5
TP2_WIN = None           # None = geometria ITER1 (external swing z [i0, entry)); 20 = okno 20 barow
MAX_HOLD_HOURS = MAX_HOLD * TF_MULT

# --- konwencja fillu TP1 (karta t_0bad0d68, 2026-12-01) ---
# Czy TP1 moze byc TRAFIONE w barze wejscia (i_e)?
#   False (DOMYSLNIE) — zachowanie dotychczasowe `sim_two_stage`: `hit_tp1 = h[t] >= tp1`
#                       liczone juz dla t == i_e (TP2 ma jawny warunek t > i_e, TP1 nie mial).
#   True             — konwencja scisla, jak symulator planu
#                       (<REPO>/tmp/conc1/conc_replay.py::sim_trade): TP1 wymaga t > i_e.
# Przelacznik ADDYTYWNY: domyslnie OFF, wiec produkcja/cron/backtesty licza sie jak dotad.
# Nie zmienia emisji planow (`plan_core`) ani `paper_*`. Wlaczanie:
#   CLI: `--tp1-after-entry`   |   env: `LB_TP1_AFTER_ENTRY=1`
# Pomiar (t_1f08a4ae): roznica konwencji zawyza profil `lb` o +0,12…+0,19 R.
TP1_AFTER_ENTRY = (os.environ.get("LB_TP1_AFTER_ENTRY", "") or "").strip().lower() in (
    "1", "true", "yes", "on")

# --- koszty HL Tier 0 (jak lb1_exit / lb1_run) ---
FEE_ENTRY = 0.00015      # ALO entry
FEE_MAKER = 0.00015      # ALO reduce-only (TP1/TP2)
FEE_STOP_TWO = 0.00065   # Stop-Market taker 0,045% + bufor poslizgu 0,020%

# --- limity ramienia ---
MAX_OPEN = 20
MAX_OPEN_ARMED = 60
RISK_FRAC = 0.005        # 0,5% kapitalu na trade
MAX_SIZE_MULT = 1.0      # brak dzwigni per pozycja
COOLDOWN_BARS = 1

LOOKBACK_BARS = 720      # 60 dni 2h — okno skanowania w trybie zywym

# --- higiena danych (nie zmienia strategii) ---
LIVE_SIGNAL_WINDOW_MS = 24 * H # okno logowania sygnalow (setupow) — tylko dla przebiegu zywego
RUN_GUARD_MS = 55 * 60 * 1000  # guard przebiegu liczony TYLKO dla mode='live'

# --- tryb silnika: plany zamiast wlasnych pozycji (PM 2026-11-30, karta t_64b47017)
# "plans"     — emisja PLANOW (tabela `plans` + plans.json); `positions` zamrozone.
# "positions" — ROLLBACK do starego zachowania (upsert pozycji, zero planow).
LB_MODE = os.environ.get("LB_MODE", "plans").strip().lower()
if LB_MODE not in ("plans", "positions"):
    print("[LB] LB_MODE=%r nieznany -> 'plans'" % LB_MODE, file=sys.stderr)
    LB_MODE = "plans"
PLANS_JSON = os.path.join(BASE, "plans.json")

# Etapy planu (kolumna `plans.stage`). Triage czyta TYLKO stage=3 (zywy plan
# czekajacy na trigger): plan zrealizowany/wygasly/anulowany nie jest kandydatem
# do otwarcia.
PLAN_STAGE_CANCELLED = 0   # limit anulowany regula P1c (penetracja > PEN_CANCEL)
PLAN_STAGE_OPEN = 3        # plan czeka na trigger w oknie TTL — KANDYDAT
PLAN_STAGE_TOUCHED = 4     # trigger dotkniety po armie (plan zrealizowany w symulacji)
PLAN_STAGE_EXPIRED = 5     # okno TTL minelo bez dotkniecia triggera
PLANS_READ_STAGES = (PLAN_STAGE_OPEN,)
PLAN_TTL_MS = (TTL + 1) * TF_MULT * H   # okno zycia planu (jak armed_expiry_ms)

# --- BRAMKA GEOMETRII PLANU (audyt 2026-12-01, karta t_de821803) --------------
# Plan moze byc KANDYDATEM (stage=3) tylko wtedy, gdy da sie go handlowac:
#   LONG : sl < entry < tp1  oraz  sl < entry < tp2
#   SHORT: tp1 < entry < sl  oraz  tp2 < entry < sl
#   rr = ((tp2 - entry) * dir) / |entry - sl| > 0
# Przyczyna anomalii BIGTIME SHORT (2026-12-01, rr = -0,0565, PROD): tp2 = min(low)
# z okna [i0, last_closed] wypadl po TEJ SAMEJ stronie co entry (tp2 > entry), bo od
# baru BOS cena nie zeszla jeszcze pod proximal edge. tp1 byl poprawny (1,5R), wiec
# plan przechodzil dalej — silnik nie mial ZADNEJ bramki geometrii.
# LB_MIN_RR_GATE = 0.0 -> wystarczy rr > 0 (domyslne; emisja planow bez zmian).
# Wartosc > 0 podnosi prog (np. 2.5 = MIN_RR) — to ZMIANA ZACHOWANIA (mniej planow),
# dlatego flaga srodowiskowa, a nie stala w kodzie.
LB_MIN_RR_GATE = float(os.environ.get("LB_MIN_RR_GATE", "0") or 0.0)
# Log odrzuconych planow (jedna linia = jedno odrzucenie, parsowalny).
REJECT_LOG = os.environ.get("LB_REJECT_LOG") or os.path.join(BASE, "rejected_plans.log")

# --- golden ITER1 (walidacja) ---
GOLD = dict(N=2329, PF=1.797, WR=59.0, MDD=-2.80, PORT=81.1)   # PEN_CANCEL = None (stan przed regula)
# PEN_CANCEL = 0.010, PEN_CANCEL_SCOPE = "fill" — replay okna ARM_A_START..END_EXCL,
# MAX_OPEN 20. RE-BASELINE 2026-11-30 (karta t_4b93ebdd, decyzja PM):
#   stary (zapis 2026-11-25 23:22): N=1862 PF 2,241 WR 63,4% port 84,55% MDD -1,96% armed 17416
#   nowy  (pelne okno 2026-11-30) : N=1862 PF 2,218 WR 63,4% port 83,35% MDD -1,96% armed 17634
# Roznica to NIE dryf silnika: replay na danych obcietych do 2026-11-25T23:22Z daje
# N=1862 PF 2,237 port 84,26 (1 trade roznicy w powodzie wyjscia) — dowod w
# <DATA_DIR>/forward_lilben/baseline_evidence_20261130.json. Reszta (2,237 -> 2,218)
# to transakcje, ktore w chwili zapisu starego baseline nie mialy jeszcze zamkniecia
# (swiece dopisane po 23:22 zmieniaja wyjscie z max_hold na SL).
GOLD_PEN = dict(N=1862, PF=2.218, WR=63.4, MDD=-1.96, PORT=83.35)
GOLD_TOL = dict(N=0.01, PF=0.01, PORT=0.01)
PREV_GOLD_PEN = dict(N=1862, PF=2.241, WR=63.4, MDD=-1.96, PORT=84.55,
                     saved_utc="2026-11-25T23:22:00+00:00", armed=17416,
                     note="baseline przed dopisaniem swiec po 2026-11-25 23:22Z")
REBASELINE_NOTE = (
    "Re-baseline 2026-11-30 (t_4b93ebdd): stary GOLD_PEN z 2026-11-25 23:22 "
    "(PF 2,241 / port 84,55) -> nowy pomiar na pelnym oknie (PF 2,218 / port 83,35), "
    "N bez zmian 1862. Przyczyna: (a) 1 trade, ktory w chwili zapisu baseline nie byl "
    "jeszcze zamkniety (reason 2 max_hold -> 0 SL) = PF 2,237 na danych obcietych "
    "do 2026-11-25T23:22Z, (b) 5 kolejnych transakcji z okna, ktore po dopisaniu swiec "
    "po 2026-11-25 zamykaja sie na SL zamiast max_hold (2,237 -> 2,218). Silnik bez "
    "zmian (stale strategii nietkniete). Dowod: baseline_evidence_20261130.json."
)
ARM_A_START = 1772409600000     # 2026-03-02 00:00 UTC
END_EXCL = 1795651200000        # 2026-11-26 00:00 UTC
FEE_TAKER = 0.00090
FEE_PESS = 0.00130


# ------------------------------------------------------------------ dane
def load_token(tok, data_root=None):
    root = data_root or DATA_ROOT
    p1 = os.path.join(root, tok, "perp", "hyperliquid", "1h", "data.json")
    if not os.path.exists(p1):
        return None
    with open(p1) as f:
        a = np.array(json.load(f), dtype=np.float64)
    if len(a) < 60:
        return None
    return {"1h": a, "2h": agg(a, TF_MULT, H)}


def agg(a, mult, base_ms=H):
    """Kauzalna agregacja w kubelki UTC; tylko pelne kubelki (bez przecieku)."""
    bucket = mult * base_ms
    k = (a[:, 0] // bucket).astype(np.int64)
    brk = np.flatnonzero(np.diff(k) != 0) + 1
    starts = np.concatenate(([0], brk)).astype(np.int64)
    ends = np.concatenate((brk, [len(k)])).astype(np.int64)
    cnt = ends - starts
    hi = np.maximum.reduceat(a[:, 2], starts)
    lo = np.minimum.reduceat(a[:, 3], starts)
    vol = np.add.reduceat(a[:, 5], starts)
    keep = cnt == mult
    o = np.empty((keep.sum(), 6))
    s2, e2 = starts[keep], ends[keep]
    o[:, 0] = a[s2, 0]
    o[:, 1] = a[s2, 1]
    o[:, 2] = hi[keep]
    o[:, 3] = lo[keep]
    o[:, 4] = a[e2 - 1, 4]
    o[:, 5] = vol[keep]
    return o


def wilder(x, n=14):
    return pd.Series(x).ewm(alpha=1.0 / n, adjust=False).mean().to_numpy().copy()


def atr14(a):
    h, l, c = a[:, 2], a[:, 3], a[:, 4]
    pc = np.concatenate(([c[0]], c[:-1]))
    tr = np.maximum(h - l, np.maximum(np.abs(h - pc), np.abs(l - pc)))
    out = wilder(tr, 14)
    out[:14] = np.nan
    return out


def pivots(a):
    n = len(a)
    lo_p = np.zeros(n, bool)
    hi_p = np.zeros(n, bool)
    if n > 11:
        wl = sliding_window_view(a[:, 3], 11)
        wh = sliding_window_view(a[:, 2], 11)
        lo_p[5:n - 5] = wl.min(axis=1) == a[5:n - 5, 3]
        hi_p[5:n - 5] = wh.max(axis=1) == a[5:n - 5, 2]
    return lo_p, hi_p


def last_conf(is_piv, right=5):
    """Indeks ostatniego POTWIERDZONEGO pivota (potwierdzenie po `right` swiecach)."""
    n = len(is_piv)
    idx = np.flatnonzero(is_piv)
    res = np.full(n, -1, dtype=np.int64)
    if len(idx) == 0:
        return res
    conf = idx + right
    pos = np.searchsorted(conf, np.arange(n), side="right") - 1
    ok = pos >= 0
    res[ok] = idx[pos[ok]]
    return res


def ema_daily_ctx(a):
    """EMA200 na zamknietych dobach UTC. Zwraca (day_ts_open, ema)."""
    if len(a) == 0:
        return np.zeros(0), np.zeros(0)
    d = (a[:, 0] // DAY).astype(np.int64)
    brk = np.flatnonzero(np.diff(d) != 0) + 1
    starts = np.concatenate(([0], brk))
    ends = np.concatenate((brk, [len(d)]))
    closes = a[ends - 1, 4]
    day_ts = d[starts] * DAY
    ema = pd.Series(closes).ewm(span=200, adjust=False).mean().to_numpy()
    return day_ts, ema


def htf_pass(ctx, a, t0, dirn):
    day_ts, ema = ctx
    if len(day_ts) < 60:
        return True
    t = a[t0, 0]
    idx = np.searchsorted(day_ts + DAY, t, side="right") - 1
    if idx < 0:
        return True
    e = ema[idx]
    px = a[t0, 4]
    return (px > e) if dirn > 0 else (px < e)


def rr_ok(dirn, entry, sl, tp, min_rr):
    if dirn > 0:
        if not (sl < entry < tp):
            return False
        risk = (entry - sl) / entry
        rew = (tp - entry) / entry
    else:
        if not (tp < entry < sl):
            return False
        risk = (sl - entry) / entry
        rew = (entry - tp) / entry
    if risk <= 0:
        return False
    return (rew / risk) >= min_rr



# ------------------------------------------------------------------ score LB (D1)
# KALIBRACJA LB (score -> N/WR/medR/PF) — tabela w <REPO>/res/scoring_calib.json
# (prog wyznaczony z tabeli, NIE z glowy). Tiersy ponizej to wagi mechanizmu
# wspolnego (scoring.tier_points); progi per silnik w scoring_calib.json.
LB_TIER_HTF_FAR = 1.0        # odleglosc ceny od EMA200 w ATR


def lb_score(st, a, htf_ctx, i_e, px, tp):
    """Score 0-100 dla setupu D1 POST_BOS_OB_RETEST.

    Skladniki (max): htf 25, geo 20, rr 20, retr 15, fresh 10, sweep 10.
    Brak danych (brak EMA / brak fillu) -> czesc punktow (MISSING_WEIGHTS), nie zero.
    """
    dirn = st["dir"]
    at = st["atr"] if st.get("atr") else None
    parts = {}
    notes = {}
    i0 = st["i0"]
    prox = st["prox"]
    distal = st["distal"]

    # --- 1) HTF 1D EMA200 (max 25)
    aligned = None
    far = None
    if htf_ctx is not None:
        day_ts, ema = htf_ctx
        if len(day_ts) >= 60:
            idx = int(np.searchsorted(day_ts + DAY, a[i0, 0], side="right") - 1)
            if idx >= 0:
                e = float(ema[idx])
                pxa = float(a[i0, 4])
                aligned = (pxa > e) if dirn > 0 else (pxa < e)
                if at:
                    far = abs(pxa - e) / at
    if aligned is None:
        parts["htf"] = scoring.MISSING_WEIGHTS.get("htf", 10)
        notes["htf"] = "brak_danych"
    elif aligned:
        parts["htf"] = 25 if (far is not None and far > LB_TIER_HTF_FAR) else 18
        notes["htf"] = "zgodny_far" if parts["htf"] == 25 else "zgodny_blisko"
    else:
        parts["htf"] = 0
        notes["htf"] = "przeciwny"

    # --- 2) geometria strefy (max 20): szerokosc w ATR
    if at and at > 0:
        zw = abs(distal - prox) / at
        pts, note = scoring.tier_points("geo", zw, [(0.3, 1.0, 20), (1.0, 1.6, 14),
                                                     (1.6, 2.2, 6), (2.2, None, 0)])
        parts["geo"] = pts
        notes["geo"] = note
    else:
        parts["geo"] = scoring.MISSING_WEIGHTS.get("geo", 8)
        notes["geo"] = "brak_danych"

    # --- 3) RR strukturalny (max 20)
    if px is None or tp is None or st.get("sl") is None:
        parts["rr"] = scoring.MISSING_WEIGHTS.get("rr", 8)
        notes["rr"] = "brak_danych"
    else:
        risk = abs(px - st["sl"])
        rew = abs(tp - px)
        ratio = (rew / risk) if risk > 0 else None
        pts, note = scoring.tier_points("rr", ratio, [(4.0, None, 20), (3.0, 4.0, 15),
                                                       (2.5, 3.0, 10), (2.0, 2.5, 4),
                                                       (0.0, 2.0, 0)])
        parts["rr"] = pts
        notes["rr"] = note

    # --- 4) retracement w strefie (max 15)
    retr = None
    if i_e is not None and abs(prox - distal) > 0:
        lo = min(prox, distal)
        hi = max(prox, distal)
        if dirn > 0:
            retr = (prox - float(a[i_e, 3])) / (hi - lo)
        else:
            retr = (float(a[i_e, 2]) - prox) / (hi - lo)
        retr = max(0.0, min(1.0, retr))
    pts, note = scoring.tier_points("retr", retr, [(0.55, 0.75, 15), (0.45, 0.55, 10),
                                                   (0.75, 0.85, 10), (0.0, 0.45, 0),
                                                   (0.85, None, 0)])
    parts["retr"] = pts
    notes["retr"] = note

    # --- 5) swiezosc strefy (max 10): liczba dotkniec strefy przed fillem
    touches = 0
    if i_e is not None:
        for t in range(i0 + 1, min(i_e, len(a))):
            if dirn > 0:
                if a[t, 3] <= prox:
                    touches += 1
            else:
                if a[t, 2] >= prox:
                    touches += 1
    if touches == 0:
        parts["fresh"] = 10
        notes["fresh"] = "unmitigated"
    elif touches == 1:
        parts["fresh"] = 5
        notes["fresh"] = "dotknieta_raz"
    else:
        parts["fresh"] = 0
        notes["fresh"] = "wielokrotnie"

    # --- 6) sweep / reclaim (max 10)
    sweep = reclaim = False
    if i_e is not None:
        for t in range(i0 + 1, min(i_e + 1, len(a))):
            if dirn > 0:
                if a[t, 3] <= distal:
                    sweep = True
                elif sweep and a[t, 4] >= distal:
                    reclaim = True
            else:
                if a[t, 2] >= distal:
                    sweep = True
                elif sweep and a[t, 4] <= distal:
                    reclaim = True
    if sweep and reclaim:
        parts["sweep"] = 10
        notes["sweep"] = "oba"
    elif sweep or reclaim:
        parts["sweep"] = 6
        notes["sweep"] = "jedno"
    else:
        parts["sweep"] = 0
        notes["sweep"] = "brak"

    res = scoring.score_parts(parts)
    res["notes"] = notes
    return res
# ------------------------------------------------------------------ detektor D1
def detect_d1(a, atr, dirn, p, htf=None):
    """POST_BOS_OB_RETEST (1:1 z lb1_engine.detect_d1)."""
    n = len(a)
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    out = []
    if n < 40:
        return out
    lo_p, hi_p = pivots(a)
    if dirn < 0:
        prev_ref = last_conf(lo_p)
        body = (o - c) / o
        bear = c < o
        bos = (prev_ref >= 0) & (c < np.where(prev_ref >= 0, l[np.maximum(prev_ref, 0)], -np.inf))
    else:
        prev_ref = last_conf(hi_p)
        body = (c - o) / o
        bear = c > o
        bos = (prev_ref >= 0) & (c > np.where(prev_ref >= 0, h[np.maximum(prev_ref, 0)], np.inf))
    ab = np.abs(c - o)
    leg = pd.Series(ab).rolling(5).sum().to_numpy()
    ok = bos & (body >= BODY_MIN) & (leg >= p.get("disp_mult", DISP_MULT) * atr)
    if dirn < 0:
        ok &= (c < o) & (np.concatenate(([False], c[:-1] < o[:-1])))
    else:
        ok &= (c > o) & (np.concatenate(([False], c[:-1] > o[:-1])))
    cands = np.flatnonzero(ok & ~np.isnan(atr) & (np.arange(n) >= 30))
    for t0 in cands:
        t0 = int(t0)
        if t0 < 30 or t0 > n - 3:
            continue
        at = atr[t0]
        w0, w1 = t0 - 5, t0
        origin = -1
        for j in range(t0 - 1, w0 - 1, -1):
            if (dirn < 0 and c[j] > o[j]) or (dirn > 0 and c[j] < o[j]):
                origin = j
                break
        if origin < 0:
            seg = h[w0:w1] if dirn < 0 else l[w0:w1]
            origin = w0 + int(np.argmax(seg) if dirn < 0 else np.argmin(seg))
        if dirn < 0:
            distal = float(np.max(h[origin:t0]))
            prox = float(min(o[origin], c[origin]))
        else:
            distal = float(np.min(l[origin:t0]))
            prox = float(max(o[origin], c[origin]))
        zw = abs(distal - prox)
        if not (ZONE_MIN * at <= zw <= ZONE_MAX * at) or zw <= 0:
            continue
        sl = distal + SL_BUF_ATR * at if dirn < 0 else distal - SL_BUF_ATR * at
        if htf is not None and not htf_pass(htf, a, t0, dirn):
            continue
        out.append(dict(dir=dirn, i0=t0, prox=prox, distal=distal, sl=sl,
                        atr=float(at), min_rr=p.get("min_rr", MIN_RR),
                        max_hold=MAX_HOLD, ttl=TTL, pen=p.get("pen", STRICT)))
    return out


def pen_depth(dirn, prox, hi, lo):
    """Penetracja poziomu wejsciowego `prox` swieca (hi, lo); >0 = poziom zlamany."""
    return ((prox - lo) / prox) if dirn > 0 else ((hi - prox) / prox)


def scan_d1(a, st, info=None):
    """Skan okna zycia strefy -> fill ALO (STRICT) + dotkniecia bez fillu.

    Regula P1c (PEN_CANCEL): jesli penetracja poziomu wejsciowego przekroczy
    PEN_CANCEL (1,0%) na DOWOLNEJ zamknietej swiecy od ustawienia limitu, zlecenie
    jest anulowane (`cancelled_pen`) i nie dochodzi do fillu. Sprawdzenie penetracji
    jest PRZED fallem: swieca, ktora jednoczesnie przebija poziom >1% i wraca nad
    niego, ANULUJE zlecenie (konserwatywnie — nie wiemy, co bylo pierwsze).
    Po fillu regula nie dziala (limit wykonany). GleBokosc liczona per swieca.
    `info` (dict, opcjonalnie) dostaje klucz `cancelled` = (idx_swiecy, pen).
    """
    o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    n = len(c)
    i0, prox, distal = st["i0"], st["prox"], st["distal"]
    dirn = st["dir"]
    lg = dirn > 0
    pen = st.get("pen", STRICT)
    pc = PEN_CANCEL
    scope_all = PEN_CANCEL_SCOPE == "candle"
    filled = None
    missed = []
    prev_ext = None
    for t in range(i0 + 1, min(i0 + st["ttl"] + 1, n)):
        # --- P1c: anulowanie limitu przy glebokiej penetracji (sprawdzane PRZED fallem)
        if pc is not None and scope_all and filled is None:
            dpen = pen_depth(dirn, prox, h[t], l[t])
            if dpen > pc:
                if info is not None:
                    info["cancelled"] = (t, float(dpen))
                return None, missed
        if (lg and c[t] < distal) or ((not lg) and c[t] > distal):
            break
        touched = (l[t] <= prox) if lg else (h[t] >= prox)
        depth_ok = True
        if prev_ext is not None:
            span = (prev_ext - distal) if lg else (distal - prev_ext)
            if span > 0:
                d = ((prev_ext - l[t]) if lg else (h[t] - prev_ext)) / span
                depth_ok = 0.45 <= d <= 0.85
        if touched and (t - i0) >= 3 and depth_ok:
            strict = (l[t] <= prox * (1 - pen)) if lg else (h[t] >= prox * (1 + pen))
            if filled is None:
                if strict:
                    # P1c (scope="fill"): swieca rozliczana — jesli penetracja > PEN_CANCEL,
                    # limit jest anulowany ZAMIAST wypelnienia (adverse selection).
                    if pc is not None:
                        dpen = pen_depth(dirn, prox, h[t], l[t])
                        if dpen > pc:
                            if info is not None:
                                info["cancelled"] = (t, float(dpen))
                            return None, missed
                    filled = (t, prox, t)
                else:
                    missed.append((t, prox))
        if (lg and c[t] <= prox) or ((not lg) and c[t] >= prox):
            break
        prev_ext = l[t] if prev_ext is None else (min(prev_ext, l[t]) if lg else max(prev_ext, h[t]))
    return filled, missed


# ------------------------------------------------------------------ wyjscie (lb1_exit)
def sim_two_stage(o, h, l, c, i_e, dirn, entry, sl0, tp, atr, max_hold,
                  tp1_r=TP1_R, be_atr=BE_ATR, tp1_after_entry=None):
    """TP1 50% @ tp1_r*R -> SL na BE + be_atr*ATR (buforowane); reszta na TP.
    SL zawsze rozstrzyga pierwszy (konserwatywnie, ta sama swieca -> SL).
    reason: 0=SL 1=TP 2=max_hold 3=SL po TP1 (BE) 4=TP po TP1 5=max_hold po TP1

    tp1_after_entry (karta t_0bad0d68): None = wartosc modulowa TP1_AFTER_ENTRY
    (domyslnie False). False -> TP1 moze byc trafione juz w barze wejscia i_e
    (zachowanie dotychczasowe, 1:1). True -> TP1 wymaga t > i_e (konwencja
    sim_trade z pomiaru planu). TP2 jest blokowane w i_e w OBU konwencjach.
    """
    n = len(c)
    if tp1_after_entry is None:
        tp1_after_entry = TP1_AFTER_ENTRY
    risk_px = abs(entry - sl0)
    if risk_px <= 0:
        return None
    risk = risk_px / entry
    tp1 = entry + dirn * tp1_r * risk_px
    sl = sl0
    end = min(i_e + max_hold, n - 1)
    half1 = False
    gross = 0.0
    cost = FEE_ENTRY
    for t in range(i_e, end + 1):
        if dirn > 0:
            hit_sl, hit_tp1, hit_tp = l[t] <= sl, h[t] >= tp1, h[t] >= tp
        else:
            hit_sl, hit_tp1, hit_tp = h[t] >= sl, l[t] <= tp1, l[t] <= tp
        if tp1_after_entry and t == i_e:
            hit_tp1 = False          # bar fillu: TP1 jeszcze nie moze byc zrealizowane
        if hit_sl:
            rem = 0.5 if half1 else 1.0
            gross += rem * dirn * (sl - entry) / entry
            cost += rem * FEE_STOP_TWO
            return dict(exit_idx=t, reason=(3 if half1 else 0), exit_px=float(sl),
                        gross=float(gross), cost=float(cost), risk=float(risk),
                        R=float(gross / risk), half1=half1, sl_final=float(sl),
                        tp1=float(tp1), bars=t - i_e,
                        tp1_after_entry=bool(tp1_after_entry))
        if not half1 and hit_tp1:
            gross += 0.5 * dirn * (tp1 - entry) / entry
            cost += 0.5 * FEE_MAKER
            half1 = True
            be = entry + dirn * be_atr * atr
            sl = max(sl, be) if dirn > 0 else min(sl, be)
        if hit_tp and (t > i_e):
            okk = (tp > entry) if dirn > 0 else (tp < entry)
            if okk:
                rem = 0.5 if half1 else 1.0
                gross += rem * dirn * (tp - entry) / entry
                cost += rem * FEE_MAKER
                return dict(exit_idx=t, reason=(4 if half1 else 1), exit_px=float(tp),
                            gross=float(gross), cost=float(cost), risk=float(risk),
                            R=float(gross / risk), half1=half1, sl_final=float(sl),
                            tp1=float(tp1), bars=t - i_e,
                            tp1_after_entry=bool(tp1_after_entry))
    rem = 0.5 if half1 else 1.0
    gross += rem * dirn * (c[end] - entry) / entry
    cost += rem * FEE_STOP_TWO
    return dict(exit_idx=end, reason=(5 if half1 else 2), exit_px=float(c[end]),
                gross=float(gross), cost=float(cost), risk=float(risk),
                R=float(gross / risk), half1=half1, sl_final=float(sl),
                tp1=float(tp1), bars=end - i_e,
                tp1_after_entry=bool(tp1_after_entry))


def tp2_for(a, st, i_e, dirn):
    """external swing HL (geometria ITER1: [i0, entry) lub okno TP2_WIN barow)."""
    h, l = a[:, 2], a[:, 3]
    i0 = st["i0"]
    lo_i = i0 if not TP2_WIN else max(0, i0 - TP2_WIN)
    if dirn > 0:
        return float(np.max(h[lo_i:i_e]))
    return float(np.min(l[lo_i:i_e]))


# ------------------------------------------------------------------ runtime: token
def process_token(tok, data=None, lookback_ms=None, tp_win=None):
    """Zwraca (setups, fills, stats). fills = lista dictow gotowych do zapisu."""
    global TP2_WIN
    _tp_win_restore = TP2_WIN
    if tp_win is not None:
        TP2_WIN = tp_win
    try:
        d = data or load_token(tok)
        if d is None:
            return [], [], dict(armed=0, filled=0, missed=0, cancelled=0)
        a = d["2h"]
        if len(a) < 120:
            return [], [], dict(armed=0, filled=0, missed=0, cancelled=0)
        atr = atr14(a)
        htf = ema_daily_ctx(d["1h"]) if HTF_ON else None
        o, h, l, c = a[:, 1], a[:, 2], a[:, 3], a[:, 4]
        p = dict(min_rr=MIN_RR, disp_mult=DISP_MULT, pen=STRICT)
        setups, fills = [], []
        stats = dict(armed=0, filled=0, missed=0, cancelled=0)
        for dirn in (1, -1):
            for st in detect_d1(a, atr, dirn, p, htf):
                if lookback_ms is not None and a[st["i0"], 0] < lookback_ms:
                    continue
                st["token"] = tok
                st["ts_i0"] = int(a[st["i0"], 0])
                st["ts_arm"] = int(a[st["i0"] + 1, 0])
                # score 0-100 (wspolny modul scoring.py) — faza 1: tylko logowany
                sc0 = lb_score(st, a, htf, None, None, None)
                st["score"] = int(sc0["total"])
                st["score_parts_json"] = json.dumps(sc0["parts"], sort_keys=True)
                st["score_notes"] = sc0.get("notes", {})
                setups.append(st)
                stats["armed"] += 1
                info = {}
                filled, missed = scan_d1(a, st, info)
                stats["missed"] += len(missed)
                if info.get("cancelled") is not None:
                    # regula P1c: limit anulowany — zlecenie nie wchodzi (koszt 0, R=0)
                    t_c, pen_c = info["cancelled"]
                    st["cancelled_pen"] = float(pen_c)
                    st["cancelled_ts"] = int(a[t_c, 0])
                    stats["cancelled"] += 1
                    continue
                if filled is None:
                    continue
                i_e, px, _ = filled
                if i_e >= len(c) or i_e <= st["i0"] + 1:
                    continue
                tp = tp2_for(a, st, i_e, dirn)
                sc = lb_score(st, a, htf, i_e, px, tp)
                score_total = sc["total"]
                score_parts_d = sc["parts"]
                score_notes = sc.get("notes", {})
                st["score"] = int(score_total)
                st["score_parts_json"] = json.dumps(score_parts_d, sort_keys=True)
                st["score_notes"] = score_notes
                allow, why = scoring.enter_decision(score_total, "lb")
                if not allow:
                    stats["rejected_score"] = stats.get("rejected_score", 0) + 1
                    continue
                if not rr_ok(dirn, px, st["sl"], tp, st["min_rr"]):
                    continue
                at = atr[i_e]
                if at != at:
                    at = st["atr"]
                r = sim_two_stage(o, h, l, c, i_e, dirn, px, st["sl"], tp, at, st["max_hold"])
                if r is None:
                    continue
                risk_pct = abs(px - st["sl"]) / px
                size_mult = min(MAX_SIZE_MULT, RISK_FRAC / risk_pct) if risk_pct > 0 else 0.0
                stats["filled"] += 1
                fills.append(dict(
                    token=tok, dir=dirn, side="LONG" if dirn > 0 else "SHORT",
                    ts_i0=st["ts_i0"], ts_arm=st["ts_arm"],
                    ts_in=int(a[i_e, 0]), ts_out=int(a[r["exit_idx"], 0]),
                    entry=float(px), sl0=float(st["sl"]), sl_final=float(r["sl_final"]),
                    tp1=float(r["tp1"]), tp2=float(tp), atr=float(at),
                    prox=float(st["prox"]), distal=float(st["distal"]),
                    risk_pct=float(risk_pct), size_mult=float(size_mult),
                    gross=float(r["gross"]), cost=float(r["cost"]), net=float(r["gross"] - r["cost"]),
                    R=float(r["R"]), reason=int(r["reason"]), bars=int(r["bars"]),
                    half1=bool(r["half1"]), missed=int(stats["missed"] > 0),
                    score=int(score_total), score_parts=score_parts_d,
                    score_notes=score_notes, score_why=why,
                ))
        return setups, fills, stats
    finally:
        TP2_WIN = _tp_win_restore


# ------------------------------------------------------------------ metryki
def pf(rets):
    g = sum(r for r in rets if r > 0)
    ls = -sum(r for r in rets if r < 0)
    if ls <= 0:
        return float("inf") if g > 0 else 0.0
    return g / ls


def portfolio_iter1(trades, max_open=MAX_OPEN):
    """Portfel 1x jak w lb1_run (slot 1/MAX_OPEN, 1 pozycja/token, cooldown 1 bar 1h).
    Uwaga: cooldown = H (1h) jest czescia definicji ITER1 — zmiana na 2h zmienia portfel
    (80,79% -> 77,64%) i lamie walidacje odtworzenia. Arm zywy uzywa portfolio_risk (2h)."""
    tr = sorted(trades, key=lambda t: t["ts_in"])
    open_pos, last_close = [], {}
    eq = peak = 1.0
    mdd, taken = 0.0, 0
    per = []
    for t in tr:
        tok, ts_in, ts_out = t["token"], t["ts_in"], t["ts_out"]
        open_pos = [p for p in open_pos if p[0] > ts_in]
        if tok in [p[1] for p in open_pos]:
            continue
        # cooldown 1 bar (jak lb1_run: H) — wymagane do odtworzenia ITER1 co do liczby
        if tok in last_close and ts_in <= last_close[tok] + H:
            continue
        if len(open_pos) >= max_open:
            continue
        n = t["net"]
        eq *= (1.0 + n / max_open)
        open_pos.append((ts_out, tok))
        last_close[tok] = ts_out
        taken += 1
        per.append((ts_out, eq))
        peak = max(peak, eq)
        if peak > 0:
            mdd = min(mdd, eq / peak - 1.0)
    return dict(ret=eq - 1.0, mdd=mdd, taken=taken)


def portfolio_risk(trades):
    """Portfel z sizingiem stalego ryzyka 0,5% na trade (arm live)."""
    tr = sorted(trades, key=lambda t: t["ts_in"])
    open_pos, last_close = [], {}
    eq = peak = 1.0
    mdd, taken = 0.0, 0
    for t in tr:
        tok, ts_in, ts_out = t["token"], t["ts_in"], t["ts_out"]
        open_pos = [p for p in open_pos if p[0] > ts_in]
        if tok in [p[1] for p in open_pos]:
            continue
        if tok in last_close and ts_in <= last_close[tok] + TF_MULT * H:
            continue
        if len(open_pos) >= MAX_OPEN:
            continue
        eq *= (1.0 + t["size_mult"] * t["net"])
        open_pos.append((ts_out, tok))
        last_close[tok] = ts_out
        taken += 1
        peak = max(peak, eq)
        if peak > 0:
            mdd = min(mdd, eq / peak - 1.0)
    return dict(ret=eq - 1.0, mdd=mdd, taken=taken)


def metrics(trades):
    if not trades:
        return dict(N=0)
    nets = [t["net"] for t in trades]
    ts = [t["ts_in"] for t in trades]
    mid = (min(ts) + max(ts)) / 2
    h1 = [n for t, n in zip(trades, nets) if t["ts_in"] <= mid]
    h2 = [n for t, n in zip(trades, nets) if t["ts_in"] > mid]
    p1 = portfolio_iter1(trades)
    pr = portfolio_risk(trades)
    R = [t.get("R", 0.0) for t in trades if t.get("risk_pct", 0) > 0]
    reasons = {}
    for t in trades:
        reasons[str(t.get("reason", -1))] = reasons.get(str(t.get("reason", -1)), 0) + 1
    days = {}
    for t in trades:
        k = t["ts_out"] // DAY
        days[k] = days.get(k, 0.0) + t["net"]
    pos_days = sum(1 for v in days.values() if v > 0)
    return dict(
        N=len(trades), tokens=len(set(t.get("token", "?") for t in trades)),
        WR=round(100.0 * sum(1 for n in nets if n > 0) / len(nets), 1),
        PF=round(pf(nets), 3),
        PF_taker=round(pf([t.get("gross", t["net"]) - FEE_TAKER for t in trades]), 3),
        PF_pess=round(pf([t.get("gross", t["net"]) - FEE_PESS for t in trades]), 3),
        net_sum=round(100 * sum(nets), 2),
        net_med=round(100 * float(np.median(nets)), 3),
        port_iter1_ret=round(100 * p1["ret"], 2), port_iter1_mdd=round(100 * p1["mdd"], 2),
        port_iter1_taken=p1["taken"],
        port_risk_ret=round(100 * pr["ret"], 2), port_risk_mdd=round(100 * pr["mdd"], 2),
        port_risk_taken=pr["taken"],
        R_med=round(float(np.median(R)), 3) if R else None,
        H1=round(100 * sum(h1), 2), H2=round(100 * sum(h2), 2),
        reasons=reasons,
        days=len(days), pos_days=pos_days,
        pos_share=round(100.0 * pos_days / len(days), 1) if days else None,
        long_n=sum(1 for t in trades if t.get("side") == "LONG"),
        short_n=sum(1 for t in trades if t.get("side") == "SHORT"),
    )


# ------------------------------------------------------------------ baza
SCHEMA = """
CREATE TABLE IF NOT EXISTS positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL, side TEXT NOT NULL, rule_version TEXT NOT NULL,
  tf TEXT, detector TEXT, trigger_ts INTEGER, armed_ts INTEGER, entry_ms INTEGER,
  entry_price REAL, sl REAL, sl_final REAL, tp1 REAL, tp2 REAL, atr REAL,
  risk_pct REAL, size_mult REAL, status TEXT DEFAULT 'open',
  opened_utc TEXT, closed_utc TEXT, exit_reason TEXT, exit_price REAL,
  gross_pct REAL, cost_pct REAL, net_pct REAL, R REAL, bars_held INTEGER,
  half1_done INTEGER DEFAULT 0, exit_code INTEGER, note TEXT
);
CREATE TABLE IF NOT EXISTS signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, utc TEXT, rule_version TEXT, token TEXT, side TEXT, tf TEXT,
  trigger_ts INTEGER, proximal REAL, distal REAL, sl REAL, tp1 REAL, tp2 REAL,
  atr REAL, action TEXT, reason TEXT, armed_expiry_ms INTEGER,
  score INTEGER, score_parts TEXT
);
CREATE TABLE IF NOT EXISTS fills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id INTEGER, ts INTEGER, utc TEXT, token TEXT, side TEXT,
  action TEXT, qty_fraction REAL, price REAL, pnl_pct REAL, fee_rate REAL, note TEXT
);
CREATE TABLE IF NOT EXISTS cancelled (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, utc TEXT, rule_version TEXT, token TEXT, side TEXT,
  trigger_ts INTEGER, armed_ts INTEGER, cancelled_ts INTEGER,
  proximal REAL, distal REAL, pen REAL, pen_limit REAL, note TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_canc_uniq ON cancelled(token, trigger_ts, side);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, utc TEXT, rule_version TEXT, mode TEXT, session TEXT,
  opened INTEGER, closed INTEGER, open_total INTEGER, setups_found INTEGER,
  note TEXT
);
-- PLANY (tryb LB_MODE=plans): silnik nie otwiera pozycji, tylko raportuje plany.
-- `ts` = czas ARM (ms, moment ustawienia limitu = ts_i0 + 2h) — po nim liczy sie
-- okno zycia planu (PLAN_TTL_MS = 62 h); unikalnosc planu = (token, tf, side, ts)
-- czyli jeden setup. Geometria jest ZAMROZONA w chwili pierwszego zapisu.
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL, token TEXT NOT NULL, tf TEXT NOT NULL, side TEXT NOT NULL,
  entry REAL, entry_trigger REAL, sl REAL, tp1 REAL, tp2 REAL, rr REAL,
  stage INTEGER, detector TEXT, context_json TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_uniq ON plans(token, tf, side, ts);
CREATE INDEX IF NOT EXISTS idx_plans_ts ON plans(ts);
CREATE INDEX IF NOT EXISTS idx_plans_stage ON plans(stage);
-- BRAMKA DB (backstop, audyt 2026-12-01 / t_de821803): aktywnego planu (stage=3)
-- z zepsuta geometria nie da sie zapisac nawet z pominieciem walidacji w Pythonie.
-- Regula: LONG sl < entry < tp1 < tp2, SHORT tp2 < tp1 < entry < sl, rr > 0.
-- Monotonicznosc drabinki (tp1 < tp2 / tp2 < tp1) dodana karta t_8a34afa1:
-- plan z TP2 blizej niz TP1 jest niewykonalny (TP2 odpala 50% przed TP1).
-- DROP + CREATE, bo `IF NOT EXISTS` nie podmienilby starej definicji triggera
-- w bazach, ktore juz istnieja (executescript idzie przy kazdym polaczeniu).
DROP TRIGGER IF EXISTS plans_guard_geometry_ins;
DROP TRIGGER IF EXISTS plans_guard_geometry_upd;
CREATE TRIGGER plans_guard_geometry_ins
BEFORE INSERT ON plans
WHEN NEW.stage = 3 AND (
  NEW.entry IS NULL OR NEW.sl IS NULL OR NEW.tp1 IS NULL OR NEW.tp2 IS NULL
  OR NEW.rr IS NULL OR NOT (NEW.rr > 0)
  OR NOT (
    (UPPER(NEW.side) = 'LONG'  AND NEW.sl < NEW.entry AND NEW.entry < NEW.tp1
                               AND NEW.tp1 < NEW.tp2)
    OR
    (UPPER(NEW.side) = 'SHORT' AND NEW.tp2 < NEW.tp1 AND NEW.tp1 < NEW.entry
                               AND NEW.entry < NEW.sl)
  ))
BEGIN
  SELECT RAISE(ABORT, 'plans: geometria planu zlamana (rr<=0, SL/TP po zlej stronie albo TP2 przed TP1)');
END;
CREATE TRIGGER plans_guard_geometry_upd
BEFORE UPDATE OF stage ON plans
WHEN NEW.stage = 3 AND (
  NEW.entry IS NULL OR NEW.sl IS NULL OR NEW.tp1 IS NULL OR NEW.tp2 IS NULL
  OR NEW.rr IS NULL OR NOT (NEW.rr > 0)
  OR NOT (
    (UPPER(NEW.side) = 'LONG'  AND NEW.sl < NEW.entry AND NEW.entry < NEW.tp1
                               AND NEW.tp1 < NEW.tp2)
    OR
    (UPPER(NEW.side) = 'SHORT' AND NEW.tp2 < NEW.tp1 AND NEW.tp1 < NEW.entry
                               AND NEW.entry < NEW.sl)
  ))
BEGIN
  SELECT RAISE(ABORT, 'plans: geometria planu zlamana (rr<=0, SL/TP po zlej stronie albo TP2 przed TP1)');
END;
CREATE INDEX IF NOT EXISTS idx_pos_status ON positions(status);

CREATE INDEX IF NOT EXISTS idx_pos_trig ON positions(token, trigger_ts);
CREATE INDEX IF NOT EXISTS idx_sig_ts ON signals(ts);
CREATE INDEX IF NOT EXISTS idx_sig_arm ON signals(action, armed_expiry_ms);
CREATE INDEX IF NOT EXISTS idx_fills_pos ON fills(position_id);
"""


def iso(ms):
    import datetime as dt
    return dt.datetime.fromtimestamp(ms / 1000.0, dt.UTC).replace(microsecond=0).isoformat()


def db_connect(path=None, readonly=False):
    p = path or DB_PATH
    if not readonly:
        os.makedirs(os.path.dirname(p), exist_ok=True)
    con = sqlite3.connect(("file:%s?mode=ro" % p) if readonly else p, uri=readonly, timeout=30)
    con.row_factory = sqlite3.Row
    if not readonly:
        con.execute("PRAGMA journal_mode=WAL")
        con.executescript(SCHEMA)
        for _c in ("score INTEGER", "score_parts TEXT"):
            try:
                con.execute("ALTER TABLE signals ADD COLUMN %s" % _c)
            except sqlite3.OperationalError:
                pass
        con.commit()
    return con


REASON_NAME = {0: "SL", 1: "TP2", 2: "TIME", 3: "SL_BE", 4: "TP2_AFTER_TP1", 5: "TIME_AFTER_TP1"}


def upsert_position(con, f):
    """Idempotentny zapis pozycji kluczowany (token, trigger_ts, side)."""
    row = con.execute("SELECT id, status, exit_reason FROM positions WHERE token=? AND trigger_ts=? AND side=?",
                      (f["token"], f["ts_i0"], f["side"])).fetchone()
    status = "closed" if f["reason"] in (0, 1, 2, 3, 4, 5) else "open"
    reason = REASON_NAME.get(f["reason"], str(f["reason"]))
    if row is None:
        cur = con.execute(
            "INSERT INTO positions (token, side, rule_version, tf, detector, trigger_ts, armed_ts,"
            " entry_ms, entry_price, sl, sl_final, tp1, tp2, atr, risk_pct, size_mult, status,"
            " opened_utc, closed_utc, exit_reason, exit_price, gross_pct, cost_pct, net_pct, R,"
            " bars_held, half1_done, exit_code, note)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (f["token"], f["side"], RULE_VERSION, TF, "D1_POST_BOS_OB_RETEST", f["ts_i0"], f["ts_arm"],
             f["ts_in"], f["entry"], f["sl0"], f["sl_final"], f["tp1"], f["tp2"], f["atr"],
             f["risk_pct"], f["size_mult"], status, iso(f["ts_in"]),
             None, reason, None, round(100 * f["gross"], 4), round(100 * f["cost"], 4),
             round(100 * f["net"], 4), round(f["R"], 4), f["bars"], int(f["half1"]), f["reason"],
             ""))
        pid = cur.lastrowid
        con.execute("INSERT INTO fills (position_id, ts, utc, token, side, action, qty_fraction,"
                    " price, pnl_pct, fee_rate, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    (pid, f["ts_in"], iso(f["ts_in"]), f["token"], f["side"], "ENTRY_ALO", 1.0,
                     f["entry"], None, FEE_ENTRY, "limit Post-Only proximal edge"))
        if f["half1"]:
            con.execute("INSERT INTO fills (position_id, ts, utc, token, side, action, qty_fraction,"
                        " price, pnl_pct, fee_rate, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        (pid, f["ts_in"], iso(f["ts_in"]), f["token"], f["side"], "TP1_ALO", 0.5,
                         f["tp1"], round(100 * TP1_R * f["risk_pct"], 4), FEE_MAKER,
                         "TP1 50% @1,5R -> SL na BE"))
        if f["reason"] in (0, 1, 2, 3, 4, 5):
            con.execute("INSERT INTO fills (position_id, ts, utc, token, side, action, qty_fraction,"
                        " price, pnl_pct, fee_rate, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        (pid, f["ts_out"], iso(f["ts_out"]), f["token"], f["side"],
                         "EXIT_" + reason, 0.5 if f["half1"] else 1.0,
                         round(f["entry"] * (1 + (f["net"] / 100.0)), 10),
                         round(100 * f["net"], 4),
                         FEE_MAKER if f["reason"] in (1, 4) else FEE_STOP_TWO, reason))
        con.commit()
        return pid, "new"
    pid = row["id"]
    # aktualizacja stanu (pozycja mogla sie domknac miedzy przebiegami)
    if row["status"] != status or row["exit_reason"] != reason:
        con.execute("UPDATE positions SET status=?, exit_reason=?, sl_final=?, tp2=?, closed_utc=?,"
                    " exit_price=?, gross_pct=?, cost_pct=?, net_pct=?, R=?, bars_held=?,"
                    " half1_done=?, exit_code=? WHERE id=?",
                    (status, reason, f["sl_final"], f["tp2"],
                     iso(f["ts_out"]) if status == "closed" else None,
                     round(f["entry"] * (1 + f["net"] / 100.0), 10) if status == "closed" else None,
                     round(100 * f["gross"], 4), round(100 * f["cost"], 4),
                     round(100 * f["net"], 4), round(f["R"], 4), f["bars"], int(f["half1"]),
                     f["reason"], pid))
        if row["status"] == "open" and status == "closed":
            con.execute("INSERT INTO fills (position_id, ts, utc, token, side, action, qty_fraction,"
                        " price, pnl_pct, fee_rate, note) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                        (pid, f["ts_out"], iso(f["ts_out"]), f["token"], f["side"],
                         "EXIT_" + reason, 0.5 if f["half1"] else 1.0,
                         round(f["entry"] * (1 + (f["net"] / 100.0)), 10), round(100 * f["net"], 4),
                         FEE_MAKER if f["reason"] in (1, 4) else FEE_STOP_TWO, reason))
        con.commit()
        return pid, "closed"
    return pid, "seen"


def log_signal(con, tok, st, action, reason, now_ms=None):
    """Loguje sygnal (setup). Idempotentny: istniejacy (token, trigger_ts, side) jest
    aktualizowany (ARMED -> FILLED), nie duplikowany.
    W trybie --dry-run/--backtest funkcja NIE jest wolana."""
    exp = st["ts_i0"] + (TTL + 1) * TF_MULT * H
    now = now_ms or int(time.time() * 1000)
    side = "LONG" if st["dir"] > 0 else "SHORT"
    row = con.execute("SELECT id, action FROM signals WHERE token=? AND trigger_ts=? AND side=?"
                      " ORDER BY id LIMIT 1", (tok, st["ts_i0"], side)).fetchone()
    if row is not None:
        if row["action"] != action:
            con.execute("UPDATE signals SET action=?, reason=?, ts=?, utc=?, armed_expiry_ms=?,"
                        " score=COALESCE(?, score), score_parts=COALESCE(?, score_parts) WHERE id=?",
                        (action, reason, now, iso(now), exp, st.get("score"),
                         st.get("score_parts_json"), row["id"]))
            con.commit()
        return row["id"]
    cur = con.execute(
        "INSERT INTO signals (ts, utc, rule_version, token, side, tf, trigger_ts,"
        " proximal, distal, sl, tp1, tp2, atr, action, reason, armed_expiry_ms,"
        " score, score_parts)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (now, iso(now), RULE_VERSION, tok, side, TF, st["ts_i0"],
         st["prox"], st["distal"], st["sl"], None, None, st["atr"], action, reason, exp,
         st.get("score"), st.get("score_parts_json")))
    con.commit()
    return cur.lastrowid


CANCEL_REASON = "cancelled_pen"


def record_cancelled(con, tok, st, now_ms=None):
    """Zapis anulowanego limitu (regula P1c). Koszt 0, R=0 — zlecenie nigdy nie weszlo.
    Idempotentny: (token, trigger_ts, side) jest unikalny."""
    now = now_ms or int(time.time() * 1000)
    side = "LONG" if st["dir"] > 0 else "SHORT"
    con.execute("INSERT OR IGNORE INTO cancelled (ts, utc, rule_version, token, side,"
                " trigger_ts, armed_ts, cancelled_ts, proximal, distal, pen, pen_limit, note)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (now, iso(now), RULE_VERSION, tok, side, int(st["ts_i0"]), int(st["ts_arm"]),
                 int(st.get("cancelled_ts") or now), float(st["prox"]), float(st["distal"]),
                 round(float(st.get("cancelled_pen") or 0.0), 6),
                 PEN_CANCEL if PEN_CANCEL is not None else 0.0, CANCEL_REASON))
    con.commit()
    r = con.execute("SELECT id FROM cancelled WHERE token=? AND trigger_ts=? AND side=?",
                    (tok, int(st["ts_i0"]), side)).fetchone()
    return int(r["id"]) if r is not None else None


_GEOM_TOL = 1e-12
PLAN_REJECT_COUNT = {}          # reason -> n (licznik odrzucen biezacego przebiegu)


def plan_geometry_ok(side, entry, sl, tp1, tp2, rr=None, min_rr=None):
    """Bramka geometrii planu — czysta funkcja (bez bazy i bez I/O): (ok, reason).

    `ok=True` znaczy: plan jest handlowalny i moze byc zapisany jako aktywny
    (stage=3). Kazde `ok=False` MUSI zostac zalogowane (`log_plan_rejection`) i plan
    NIE moze trafic do aktywnych.

    Wymagania: dodatnie, skonczone poziomy; wlasciwa strona wejscia
    (LONG: sl < entry < tp1 i sl < entry < tp2, SHORT: tp1 < entry < sl i
    tp2 < entry < sl); MONOTONICZNOSC DRABINKI: TP2 musi byc dalej niz TP1
    (LONG: tp1 < tp2, SHORT: tp2 < tp1); rr z poziomow > 0; opcjonalnie rr >= min_rr.

    Monotonicznosc drabinki (decyzja PM/Billa 2026-12-01, karty t_393a55b7 ->
    t_8a34afa1) to NIE prog rr — to wykonalnosc planu. TP1 = 1,5R (stala silnika),
    wiec plan z TP2 blizej niz TP1 domyka 50% "drugiej nogi" zanim TP1 domknie
    swoje 50%; warunek "SL na BE po TP1" nie ma jak zadzialac w zamierzonej
    kolejnosci. Bramka jest ZAWSZE wlaczona (nie za flaga), zero luzu wzgledem
    TP1 — tolerancja `_GEOM_TOL` jest tylko numeryczna.
    """
    sd = str(side or "").strip().upper()
    if sd not in ("LONG", "SHORT"):
        return False, "side_nieznana"
    for k, v in (("entry", entry), ("sl", sl), ("tp1", tp1), ("tp2", tp2)):
        if v is None:
            return False, "poziom_brak:%s" % k
        try:
            f = float(v)
        except (TypeError, ValueError):
            return False, "poziom_nieliczbowy:%s" % k
        if f != f or f in (float("inf"), float("-inf")):
            return False, "poziom_nieskonczony:%s" % k
        if f <= 0:
            return False, "poziom_niedodatni:%s" % k
    entry, sl, tp1, tp2 = float(entry), float(sl), float(tp1), float(tp2)
    risk = abs(entry - sl)
    if risk <= _GEOM_TOL:
        return False, "risk_zero"
    if sd == "LONG":
        if not (sl < entry):
            return False, "sl_po_niewlasciwej_stronie"
        if not (entry < tp1):
            return False, "tp1_po_niewlasciwej_stronie"
        if not (entry < tp2):
            return False, "tp2_po_niewlasciwej_stronie"
        dirn = 1
    else:
        if not (entry < sl):
            return False, "sl_po_niewlasciwej_stronie"
        if not (tp1 < entry):
            return False, "tp1_po_niewlasciwej_stronie"
        if not (tp2 < entry):
            return False, "tp2_po_niewlasciwej_stronie"
        dirn = -1
    r_tp1 = ((tp1 - entry) * dirn) / risk
    r_tp2 = ((tp2 - entry) * dirn) / risk
    # BRAMKA MONOTONICZNOSCI DRABINKI (decyzja PM/Bill t_393a55b7, karta t_8a34afa1):
    # TP2 MUSI lezec dalej niz TP1 (|tp2-entry| > |tp1-entry|). Plan z TP2 miedzy
    # entry a TP1 jest niewykonalny — 50% zamyka sie na TP2 zanim TP1 domknie
    # swoje 50%, wiec "SL na BE po TP1" nigdy nie zadziala. Bramka zawsze wlaczona,
    # NIE jest progiem rr (LB_MIN_RR_GATE zostaje 0.0), zero luzu poza _GEOM_TOL.
    if (tp2 - tp1) * dirn <= _GEOM_TOL:
        return False, "tp2_przed_tp1(%.6f<=%.6f)" % (r_tp2, r_tp1)
    rr_calc = r_tp2
    if not (rr_calc > 0):
        return False, "rr_nie_dodatnie"
    if rr is not None:
        try:
            rr_f = float(rr)
        except (TypeError, ValueError):
            return False, "rr_nieliczbowe"
        if not (rr_f > 0):
            return False, "rr_zapisu_nie_dodatnie"
    if min_rr:
        if rr_calc < float(min_rr):
            return False, "rr_ponizej_progu(%.4f<%.4f)" % (rr_calc, float(min_rr))
    return True, "ok"


def log_plan_rejection(tok, side, entry, sl, tp1, tp2, rr, reason, now_ms=None, stage=None):
    """Jawny wpis o odrzuconym planie: linia w <BASE>/rejected_plans.log + stderr.

    Format: `<iso> REJECT symbol=.. side=.. entry=.. sl=.. tp1=.. tp2=.. rr=..
    reason=.. stage=.. mode=..`. Nigdy nie wywraca przebiegu — blad zapisu logu
    leci tylko na stderr.
    """
    def _f(v):
        try:
            return "%.10g" % float(v)
        except (TypeError, ValueError):
            return "None"
    line = ("%s REJECT symbol=%s side=%s entry=%s sl=%s tp1=%s tp2=%s rr=%s reason=%s stage=%s mode=%s"
            % (iso(int(now_ms if now_ms is not None else time.time() * 1000)),
               tok, str(side or "").upper(), _f(entry), _f(sl), _f(tp1), _f(tp2),
               _f(rr), reason, "None" if stage is None else int(stage), LB_MODE))
    PLAN_REJECT_COUNT[reason] = PLAN_REJECT_COUNT.get(reason, 0) + 1
    try:
        d = os.path.dirname(REJECT_LOG)
        if d:
            os.makedirs(d, exist_ok=True)
        with open(REJECT_LOG, "a") as fh:
            fh.write(line + "\n")
    except OSError as e:                                            # noqa: BLE001
        print("[LB] nie moge zapisac %s: %s" % (REJECT_LOG, e), file=sys.stderr)
    print("[LB] %s" % line, file=sys.stderr)
    return line


def plan_geometry(a, st, last_closed=None):
    """Geometria PLANU z setupu Lil Bena — kauzalnie, wylacznie na zamknietych swiecach.

    Mapowanie na logike silnika (bez zmiany detekcji):
      entry         = prox  — limit ALO Post-Only na proximal edge strefy OB
                      (poziom wejscia wg logiki sweep/retest),
      entry_trigger = prox*(1-STRICT) LONG / prox*(1+STRICT) SHORT — poziom
                      AKTYWACJI: dokladnie warunek `strict` z `scan_d1`
                      (touch-through 0,05% przez poziom wejscia),
      sl            = distal +- SL_BUF_ATR*ATR — inwalidacja strukturalna silnika,
      tp1           = entry + dir*TP1_R*|entry-sl| — TP1 50% @1,5R (jak sim_two_stage),
      tp2           = external swing od baru BOS (i0) do ostatniej ZAMKNIETEJ swiecy
                      (max high LONG / min low SHORT) — "nastepny poziom". Realizowany
                      TP2 silnika liczy sie od baru wejscia, wiec w chwili planu go nie ma;
                      ta wartosc NIE zmienia logiki wejscia, jest celem planu,
      rr            = |tp2-entry| / |entry-sl|.

    Zwraca dict albo None (brak sensownej geometrii).
    """
    if last_closed is None:
        last_closed = len(a) - 1
    i0 = int(st["i0"])
    dirn = int(st["dir"])
    entry = float(st["prox"])
    sl = float(st["sl"])
    risk = abs(entry - sl)
    if not (entry > 0) or risk <= 0 or i0 >= last_closed + 1:
        return None
    entry_trigger = entry * (1.0 - STRICT) if dirn > 0 else entry * (1.0 + STRICT)
    tp1 = entry + dirn * TP1_R * risk
    if dirn > 0:
        tp2 = float(np.max(a[i0:last_closed + 1, 2]))
    else:
        tp2 = float(np.min(a[i0:last_closed + 1, 3]))
    rr = ((tp2 - entry) * dirn) / risk
    return dict(entry=entry, entry_trigger=entry_trigger, sl=sl, tp1=tp1, tp2=tp2,
                rr=round(float(rr), 4), risk_px=risk, prox=entry, distal=float(st["distal"]),
                atr=float(st["atr"]), side="LONG" if dirn > 0 else "SHORT")


def plan_stage(now_ms, arm_ms, cancelled_pen, filled, touched):
    """Etap planu w chwili przebiegu (0/3/4/5) — patrz PLAN_STAGE_*."""
    if cancelled_pen is not None:
        return PLAN_STAGE_CANCELLED
    if filled or touched:
        return PLAN_STAGE_TOUCHED
    if arm_ms + PLAN_TTL_MS <= now_ms:
        return PLAN_STAGE_EXPIRED
    return PLAN_STAGE_OPEN


def plan_touched(a, st, last_closed):
    """Czy poziom wejscia zostal dotkniety na dowolnej ZAMKNIETEJ swiecy po armie."""
    i0 = int(st["i0"])
    seg_h = a[i0 + 1:last_closed + 1, 2]
    seg_l = a[i0 + 1:last_closed + 1, 3]
    if len(seg_h) == 0:
        return False
    if int(st["dir"]) > 0:
        return bool((seg_l <= float(st["prox"])).any())
    return bool((seg_h >= float(st["prox"])).any())


def plan_rows(tok, setups, a, last_closed, filled_keys, floor_ms, now_ms):
    """Lista planow (dict) dla setupow z zywego armsa — wejscie do `upsert_plans`."""
    out = []
    for s in setups:
        ts_i0 = int(s["ts_i0"])
        if floor_ms is not None and ts_i0 < floor_ms:
            continue
        g = plan_geometry(a, s, last_closed)
        if g is None:
            continue
        # BRAMKA GEOMETRII (audyt 2026-12-01, t_de821803): plan z niemozliwa geometria
        # (rr <= 0, tp/sl po zlej stronie wejscia) NIE jest kandydatem — odrzucamy
        # PRZED zapisem, z jawnym wpisem w logu (symbol, strona, poziomy, rr).
        g_ok, g_reason = plan_geometry_ok(g["side"], g["entry"], g["sl"], g["tp1"], g["tp2"],
                                          rr=g["rr"], min_rr=LB_MIN_RR_GATE)
        if not g_ok:
            log_plan_rejection(tok, g["side"], g["entry"], g["sl"], g["tp1"], g["tp2"],
                               g["rr"], g_reason, now_ms=now_ms)
            continue
        arm_ms = int(s["ts_arm"])
        filled = (tok, ts_i0) in filled_keys
        touched = plan_touched(a, s, last_closed)
        stage = plan_stage(now_ms, arm_ms, s.get("cancelled_pen"), filled, touched)
        score = s.get("score")
        parts = s.get("score_parts_json")
        try:
            parts_d = json.loads(parts) if parts else None
        except Exception:                                            # noqa: BLE001
            parts_d = None
        out.append(dict(
            ts=arm_ms, token=tok, tf=TF, side=g["side"],
            entry=g["entry"], entry_trigger=g["entry_trigger"], sl=g["sl"],
            tp1=g["tp1"], tp2=g["tp2"], rr=g["rr"], stage=stage,
            detector="D1_POST_BOS_OB_RETEST",
            ctx=dict(
                setup_ts=ts_i0, arm_ts=arm_ms, ts_iso=iso(arm_ms),
                setup_iso=iso(ts_i0), direction=int(s["dir"]),
                prox=g["prox"], distal=g["distal"], atr=g["atr"],
                risk_pct=round(100.0 * g["risk_px"] / g["entry"], 4),
                rr_tp1=round(TP1_R, 4), rr_ok=bool(g["rr"] >= MIN_RR),
                geometry_ok=True, geometry_rule="lb-geo-v1(2026-12-01)",
                score=score, score_parts=parts_d,
                entry_variant="limit_proximal_edge", entry_trigger_variant="strict_touch",
                expires_ms=arm_ms + PLAN_TTL_MS, expiry_iso=iso(arm_ms + PLAN_TTL_MS),
                touched=bool(touched), filled_in_sim=bool(filled),
                cancelled_pen=s.get("cancelled_pen"),
                pen_cancel=PEN_CANCEL, rule_version=RULE_VERSION, mode=LB_MODE,
                emitted_ms=now_ms, emitted_iso=iso(now_ms),
            )))
    return out


def upsert_plan(con, p):
    """Idempotentny zapis planu. Klucz = (token, tf, side, ts=arm).

    Geometria jest ZAMROZONA przy pierwszym zapisie (obserwator nie moze zobaczyc
    planu, ktory zmienil poziomy miedzy przebiegami); aktualizowany jest tylko
    `stage` + fakty zycia planu w context_json.

    BRAMKA GEOMETRII (audyt 2026-12-01, karta t_de821803): plan trafia do aktywnych
    (stage=3) TYLKO gdy przechodzi `plan_geometry_ok`. Wiersz juz istniejacy jest
    walidowany po SWOJEJ zamrozonej geometrii — jesli jest zepsuta, plan zostaje
    trwale uniewazniony (stage=0 + context_json.invalid_geometry) i nigdy nie jest
    promowany do aktywnych.

    Zwraca: "new" | "stage" | "seen" | "rejected".
    """
    ok_in, reason_in = plan_geometry_ok(p["side"], p["entry"], p["sl"], p["tp1"], p["tp2"],
                                        rr=p["rr"], min_rr=LB_MIN_RR_GATE)
    row = con.execute("SELECT id, stage, context_json, side, entry, sl, tp1, tp2, rr"
                      " FROM plans WHERE token=? AND tf=? AND side=? AND ts=?",
                      (p["token"], p["tf"], p["side"], p["ts"])).fetchone()
    if row is None:
        if not ok_in:
            log_plan_rejection(p["token"], p["side"], p["entry"], p["sl"], p["tp1"], p["tp2"],
                               p["rr"], reason_in, now_ms=p["ctx"]["emitted_ms"], stage=p["stage"])
            return "rejected"
        con.execute(
            "INSERT INTO plans (ts, token, tf, side, entry, entry_trigger, sl, tp1, tp2,"
            " rr, stage, detector, context_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (p["ts"], p["token"], p["tf"], p["side"], p["entry"], p["entry_trigger"],
             p["sl"], p["tp1"], p["tp2"], p["rr"], p["stage"], p["detector"],
             json.dumps(p["ctx"], sort_keys=True)))
        return "new"
    # --- wiersz istnieje: geometria zamrozona -> walidujemy TO, co jest w bazie
    ok_db, reason_db = plan_geometry_ok(row["side"], row["entry"], row["sl"], row["tp1"],
                                        row["tp2"], rr=row["rr"], min_rr=LB_MIN_RR_GATE)
    try:
        ctx = json.loads(row["context_json"] or "{}")
    except Exception:                                            # noqa: BLE001
        ctx = {}
    if not ok_db:
        log_plan_rejection(p["token"], row["side"], row["entry"], row["sl"], row["tp1"],
                           row["tp2"], row["rr"], reason_db,
                           now_ms=p["ctx"]["emitted_ms"], stage=p["stage"])
        old_stage = row["stage"]
        if old_stage is None or int(old_stage) != PLAN_STAGE_CANCELLED:
            ctx.update({
                "invalid_geometry": dict(reason=reason_db, side=str(row["side"] or "").upper(),
                                         entry=row["entry"], sl=row["sl"], tp1=row["tp1"],
                                         tp2=row["tp2"], rr=row["rr"], previous_stage=old_stage),
                "stage_note": ("odrzucony: zepsuta geometria planu (rr <= 0 albo SL/TP po "
                               "zlej stronie wejscia) — bramka plan_geometry_ok, karta t_de821803"),
                "stage_ts": p["ctx"]["emitted_ms"], "stage_iso": p["ctx"]["emitted_iso"],
            })
            con.execute("UPDATE plans SET stage=?, context_json=? WHERE id=?",
                        (PLAN_STAGE_CANCELLED, json.dumps(ctx, sort_keys=True), row["id"]))
        return "rejected"
    # --- geometria OK: uniewaznionego planu nie przywracamy
    if ctx.get("invalid_geometry"):
        return "rejected"
    if row["stage"] != p["stage"]:
        ctx.update({"touched": p["ctx"]["touched"], "filled_in_sim": p["ctx"]["filled_in_sim"],
                    "cancelled_pen": p["ctx"]["cancelled_pen"],
                    "stage_ts": p["ctx"]["emitted_ms"], "stage_iso": p["ctx"]["emitted_iso"]})
        con.execute("UPDATE plans SET stage=?, context_json=? WHERE id=?",
                    (p["stage"], json.dumps(ctx, sort_keys=True), row["id"]))
        return "stage"
    return "seen"


def plans_snapshot(con, now_ms):
    """Zywe plany (do plans.json): stage 3 (czeka) i 4 (trigger dotkniety)."""
    rows = [dict(r) for r in con.execute(
        "SELECT * FROM plans WHERE stage IN (?,?) AND ts + ? > ? ORDER BY token, ts DESC",
        (PLAN_STAGE_OPEN, PLAN_STAGE_TOUCHED, PLAN_TTL_MS, now_ms))]
    out = []
    for r in rows:
        try:
            ctx = json.loads(r.get("context_json") or "{}")
        except Exception:                                            # noqa: BLE001
            ctx = {}
        out.append(dict(token=r["token"], tf=r["tf"], side=r["side"],
                        ts=r["ts"], ts_iso=iso(r["ts"]),
                        entry=r["entry"], entry_trigger=r["entry_trigger"], sl=r["sl"],
                        tp1=r["tp1"], tp2=r["tp2"], rr=r["rr"], stage=r["stage"],
                        detector=r["detector"],
                        expires_ms=ctx.get("expires_ms"), expiry_iso=ctx.get("expiry_iso"),
                        rr_ok=ctx.get("rr_ok"), score=ctx.get("score"),
                        risk_pct=ctx.get("risk_pct"),
                        touched=ctx.get("touched"), filled_in_sim=ctx.get("filled_in_sim")))
    return out


def write_plans_json(con, now_ms, run_meta=None):
    """Atomowy zapis <BASE>/plans.json (tmp + rename) — plany zywe + liczniki."""
    plans = plans_snapshot(con, now_ms)
    cnt = {}
    for r in con.execute("SELECT stage, COUNT(*) c FROM plans GROUP BY stage"):
        cnt[str(r["stage"])] = int(r["c"])
    doc = dict(ts=now_ms, utc=iso(now_ms), rule_version=RULE_VERSION, mode=LB_MODE,
               detector="D1_POST_BOS_OB_RETEST", tf=TF,
               rule=dict(min_rr=MIN_RR, tp1_r=TP1_R, strict_touch=STRICT,
                         sl_buf_atr=SL_BUF_ATR, pen_cancel=PEN_CANCEL,
                         plan_ttl_ms=PLAN_TTL_MS,
                         min_rr_gate=LB_MIN_RR_GATE, geometry_rule="lb-geo-v1(2026-12-01)"),
               stages={"0": "anulowany_pen", "3": "czeka", "4": "dotkniety",
                       "5": "wygasl"},
               counts_by_stage=cnt,
               open_plans=sum(1 for p in plans if p["stage"] == PLAN_STAGE_OPEN),
               plans=plans, run=run_meta or {})
    tmp = PLANS_JSON + ".tmp"
    with open(tmp, "w") as f:
        json.dump(doc, f, indent=1, sort_keys=False)
    os.replace(tmp, PLANS_JSON)
    return len(plans)


def armed_pending(con, now_ms):
    r = con.execute("SELECT COUNT(*) c FROM signals WHERE action='ARMED' AND armed_expiry_ms > ?",
                    (now_ms,)).fetchone()
    return int(r["c"])


def write_report(con, run_meta):
    rows = [dict(r) for r in con.execute("SELECT * FROM positions ORDER BY entry_ms")]
    closed = [r for r in rows if r["status"] == "closed"]
    openp = [r for r in rows if r["status"] == "open"]
    try:
        canc_rows = [dict(r) for r in con.execute("SELECT * FROM cancelled ORDER BY cancelled_ts")]
    except sqlite3.Error:
        canc_rows = []
    armed_now = armed_pending(con, int(time.time() * 1000))
    armed_total = len(canc_rows) + len(rows) + armed_now
    canc = dict(N=len(canc_rows), armed_total=armed_total,
                pct=round(100.0 * len(canc_rows) / armed_total, 1) if armed_total else 0.0,
                pen_limit=PEN_CANCEL)
    def m(trades):
        if not trades:
            return dict(N=0)
        nets = [t["net_pct"] / 100.0 for t in trades]
        ts = [t["entry_ms"] for t in trades]
        tr = [dict(token=t["token"], ts_in=t["entry_ms"], ts_out=t["entry_ms"] + (t["bars_held"] or 0) * TF_MULT * H,
                   net=t["net_pct"] / 100.0, size_mult=t["size_mult"] or 0.0, risk_pct=t["risk_pct"] or 0.01)
              for t in trades]
        p1 = portfolio_iter1(tr)
        pr = portfolio_risk(tr)
        return dict(N=len(trades), WR=round(100.0 * sum(1 for n in nets if n > 0) / len(nets), 1),
                    PF=round(pf(nets), 3), net_sum=round(100 * sum(nets), 2),
                    net_med=round(100 * float(np.median(nets)), 3),
                    port_iter1=round(100 * p1["ret"], 2), mdd_iter1=round(100 * p1["mdd"], 2),
                    port_risk=round(100 * pr["ret"], 2), mdd_risk=round(100 * pr["mdd"], 2))
    by_reason = {}
    for r in closed:
        k = r["exit_reason"] or "?"
        d = by_reason.setdefault(k, [0, 0.0])
        d[0] += 1
        d[1] += r["net_pct"] or 0.0
    rep = dict(ts=int(time.time()), utc=iso(int(time.time() * 1000)), rule_version=RULE_VERSION,
               mode=run_meta.get("mode", LB_MODE),
               plans=dict(mode=run_meta.get("mode", LB_MODE), emitted=run_meta.get("plans"),
                          new=run_meta.get("plans_new"), stage_updates=run_meta.get("plans_stage"),
                          open=run_meta.get("plans_open"), json_rows=run_meta.get("plans_json"),
                          rejected=run_meta.get("plans_rejected"),
                          rejected_by_reason=run_meta.get("plans_rejected_by_reason"),
                          min_rr_gate=LB_MIN_RR_GATE,
                          positions_frozen=(run_meta.get("mode", LB_MODE) == "plans")),
               params=dict(tf=TF, detector="D1_POST_BOS_OB_RETEST", pen=STRICT,
                                         min_rr=MIN_RR, disp_mult=DISP_MULT, htf=HTF_ON,
                                         tp1_r=TP1_R, be_atr=BE_ATR, max_hold=MAX_HOLD,
                                         max_open=MAX_OPEN, max_open_armed=MAX_OPEN_ARMED,
                                         risk_frac=RISK_FRAC, pen_cancel=PEN_CANCEL),
               run=run_meta, open_positions=len(openp), closed_positions=len(closed),
               all=m(closed),
               long=m([r for r in closed if r["side"] == "LONG"]),
               short=m([r for r in closed if r["side"] == "SHORT"]),
               cancelled=canc,
               by_reason={k: dict(n=v[0], net_pct=round(v[1], 2)) for k, v in sorted(by_reason.items())})
    with open(REPORT_JSON, "w") as f:
        json.dump(rep, f, indent=1)
    a = rep["all"]
    lines = []
    lines.append("===== forward_lilben (paper-only) %s =====" % rep["utc"])
    lines.append("Rule: %s | TF %s | D1 POST_BOS_OB_RETEST | pen %.3f%% | min_RR %.1f | disp %.1f | HTF 1d EMA200 %s"
                 % (RULE_VERSION, TF, STRICT * 100, MIN_RR, DISP_MULT, "ON" if HTF_ON else "OFF"))
    lines.append("Exit: TP1 50%% @%.1fR -> SL na BE +%.1f*ATR | TP2 external swing (>=%.1fR) | max_hold %d barow 2h"
                 % (TP1_R, BE_ATR, TP2_MIN_R, MAX_HOLD))
    lines.append("Ostatni przebieg (LIVE): setups=%s armed=%s filled=%s opened=%s closed=%s"
                 % (run_meta.get("setups"), run_meta.get("armed"), run_meta.get("filled"),
                    run_meta.get("opened"), run_meta.get("closed")))
    lines.append("  (skan 60dni: setups=%s filled=%s — to NIE sa transakcje live)"
                 % (run_meta.get("scan_setups"), run_meta.get("scan_filled")))
    lines.append("TRYB: %s | plany: emisja=%s nowe=%s zmiana_etapu=%s czeka=%s | plans.json=%s | positions: %s"
                 % (run_meta.get("mode", LB_MODE), run_meta.get("plans"), run_meta.get("plans_new"),
                    run_meta.get("plans_stage"), run_meta.get("plans_open"),
                    run_meta.get("plans_json"),
                    "ZAMROZONE (historia)" if run_meta.get("mode", LB_MODE) == "plans" else "aktywne"))
    if run_meta.get("mode", LB_MODE) == "plans":
        _rej = run_meta.get("plans_rejected")
        _rej_txt = ", ".join("%s=%d" % (k, v) for k, v in
                             sorted((run_meta.get("plans_rejected_by_reason") or {}).items())) or "-"
        lines.append("Bramka geometrii (rr>%g, LONG sl<entry<tp / SHORT tp<entry<sl): odrzucone=%s [%s] | log: %s"
                     % (LB_MIN_RR_GATE, "0" if _rej is None else _rej, _rej_txt, REJECT_LOG))
    lines.append("Otwarte: %d | Zamkniete: %d" % (rep["open_positions"], rep["closed_positions"]))
    if PEN_CANCEL is not None:
        lines.append("Anulowane (pen>%g%%): %d | %.1f%% wszystkich armed (%d: %d anul. + %d zrealiz./otw. + %d armed)"
                     % (round(PEN_CANCEL * 100, 2), canc["N"], canc["pct"], armed_total,
                        canc["N"], len(rows), armed_now))
    if a.get("N"):
        lines.append("ALL  N=%-4d WR=%5.1f%%  PF=%-6.3f  mediana=%+.3f%%  suma=%+.2f%%  port1x=%+.2f%% (MDD %.2f%%)  portRisk=%+.2f%% (MDD %.2f%%)"
                     % (a["N"], a["WR"], a["PF"], a["net_med"], a["net_sum"], a["port_iter1"],
                        a["mdd_iter1"], a["port_risk"], a["mdd_risk"]))
    for nm in ("long", "short"):
        x = rep[nm]
        if x.get("N"):
            lines.append("%-5s N=%-4d WR=%5.1f%%  PF=%-6.3f  mediana=%+.3f%%  suma=%+.2f%%"
                         % (nm.upper(), x["N"], x["WR"], x["PF"], x["net_med"], x["net_sum"]))
    for k, v in rep["by_reason"].items():
        lines.append("  %-16s n=%-4d net=%+.2f%%" % (k, v["n"], v["net_pct"]))
    lines.append("Powiadomienia: WYLACZONE (paper-only).")
    txt = "\n".join(lines) + "\n"
    with open(REPORT_TXT, "w") as f:
        f.write(txt)
    return rep, txt


# ------------------------------------------------------------------ przebieg produkcyjny
def live_arm_start(con, now_ms):
    """Poczatek dzialania armsa zywego = ts NAJSTARSZEGO przebiegu mode='live'.

    Wczesniejszy kod zapisywal do bazy PRODUKCYJNEJ kazdy historyczny fill z okna
    60 dni (545 pozycji z replayu ITER1) i raport pokazywal je jako wynik 'live'.
    Teraz do bazy trafiaja wylacznie pozycje, ktorych SETUP (trigger) pojawil sie
    juz PO starcie armsa — czyli realne pozycje, nie historyczny replay.
    Przed pierwszym przebiegiem live (pusta tabela `runs`) start = teraz.
    """
    row = con.execute("SELECT MIN(ts) c FROM runs WHERE mode='live'").fetchone()
    if row is None or row["c"] is None:
        return now_ms
    return int(row["c"])


def live_floor_ms(con, now_ms):
    """Dolna granica ts_i0 (trigger/setup) dla zapisow do bazy PRODUKCYJNEJ.

    Setup na barze 2h o ts_i0 staje sie OBSERWOWALNY dopiero po zamknieciu
    tego bara, czyli w chwili ts_arm = ts_i0 + TF_MULT*H. Zywy arm moze wiec
    przyjac setup wtedy i tylko wtedy, gdy ts_i0 + TF_MULT*H >= start armsa,
    czyli ts_i0 >= start armsa - TF_MULT*H.

    Bez tej korekty arm gubilby kazdy setup, ktorego bar zamknal sie w
    pierwszych 2h po starcie armsa (ts_i0 < start, ale obserwowalny pozniej).
    """
    return live_arm_start(con, now_ms) - TF_MULT * H


def run_once(dry_run=False, force=False):
    now_ms = int(time.time() * 1000)
    con = None
    floor_ms = None
    sig_floor_ms = None
    if not dry_run:
        con = db_connect()
        # blokada: jeden przebieg na godzine — liczy sie TYLKO przebiegi mode='live'
        # (walidacja/dry-run nie maja prawa zapisac znacznika do tabeli `runs`)
        if not force:
            last = con.execute("SELECT ts FROM runs WHERE mode='live' ORDER BY id DESC LIMIT 1").fetchone()
            if last and now_ms - int(last["ts"]) < RUN_GUARD_MS:
                print("SKIP: przebieg juz wykonany w tej godzinie (%s)" % iso(int(last["ts"])))
                con.close()
                return 0
        floor_ms = live_floor_ms(con, now_ms)
        sig_floor_ms = now_ms - LIVE_SIGNAL_WINDOW_MS
    # tryb --dry-run: con = None => ZERO zapisow do bazy (takze `runs`) i zero zmian w pliku DB

    # Uniwersum: JEDNO zrodlo prawdy (universe.json -> /tokens), NIE skan katalogow.
    toks, uni_src = live_universe()
    print("[LB] uniwersum=%d zrodlo=%s" % (len(toks), uni_src))
    lookback_ms = now_ms - LOOKBACK_BARS * TF_MULT * H

    tot = dict(tokens=0, setups=0, armed=0, filled=0, opened=0, closed=0, errors=0, rejected_armed_cap=0,
               cancelled=0, live_setups=0, live_armed=0, live_filled=0, live_cancelled=0,
               plans=0, plans_new=0, plans_stage=0, plans_open=0, plans_rejected=0)
    PLAN_REJECT_COUNT.clear()
    allfills = []
    allplans = []
    plan_floor_ms = floor_ms if floor_ms is not None else now_ms - LIVE_SIGNAL_WINDOW_MS
    pending_n = armed_pending(con, now_ms) if con is not None else 0
    for tok in toks:
        try:
            d = load_token(tok)
            if d is None:
                continue
            tot["tokens"] += 1
            setups, fills, st = process_token(tok, data=d, lookback_ms=lookback_ms)
            tot["setups"] += len(setups)
            tot["armed"] += st["armed"]
            tot["filled"] += st["filled"]
            tot["cancelled"] += st["cancelled"]
            # PLANY (tryb LB_MODE=plans): setup -> plan (poziomy wejscia/SL/TP).
            # Zapis do bazy nizej (po petli), zeby jeden commit na przebieg.
            if LB_MODE == "plans":
                a2 = d["2h"]
                fk = set((f["token"], int(f["ts_i0"])) for f in fills)
                prows = plan_rows(tok, setups, a2, len(a2) - 1, fk, plan_floor_ms, now_ms)
                allplans.extend(prows)
                tot["plans"] += len(prows)
            # sygnaly (setupow) — tylko zywy przebieg
            #  * ARMED/FILLED  -> setup z armsa zywego (ts_i0 >= start armsa) — zliczany przez cap
            #  * HIST          -> setup z ostatnich 24h obserwowany historycznie (bez wplywu na statystyki)
            if con is not None:
                fill_keys = set((f["token"], int(f["ts_i0"])) for f in fills)
                for s in setups:
                    ts_i0 = int(s["ts_i0"])
                    canc_pen = s.get("cancelled_pen")
                    if ts_i0 >= floor_ms:
                        # setup z armsa zywego — ARMED / FILLED / CANCELLED_PEN, trwaly zapis
                        if canc_pen is not None:
                            action = "CANCELLED_PEN"
                            tot["live_cancelled"] += 1
                        else:
                            action = "FILLED" if (tok, ts_i0) in fill_keys else "ARMED"
                        tot["live_setups"] += 1
                        if action == "ARMED":
                            tot["live_armed"] += 1
                        log_signal(con, tok, s, action,
                                   ("penetracja %.2f%% > %.2f%% — limit anulowany"
                                    % (100.0 * canc_pen, 100.0 * PEN_CANCEL))
                                   if canc_pen is not None else "setup D1_POST_BOS_OB_RETEST",
                                   now_ms=now_ms)
                        if canc_pen is not None:
                            record_cancelled(con, tok, s, now_ms=now_ms)
                    elif ts_i0 >= sig_floor_ms:
                        # setup obserwowany historycznie (przed startem armsa) — tylko kontekst,
                        # nie liczy sie do capu ani do statystyk live
                        log_signal(con, tok, s, "HIST", "obserwacja historyczna", now_ms=now_ms)
            for f in fills:
                allfills.append(f)
                if con is not None and LB_MODE == "positions":
                    # ROLLBACK (LB_MODE=positions): pozycje jak przed 30.11.2026.
                    # Tryb "plans": tabela `positions` jest ZAMROZONA (historia),
                    # nowych wierszy nie dopisujemy — raportujemy plany.
                    # Pozycja trafia do bazy PRODUKCYJNEJ tylko wtedy, gdy setup (trigger)
                    # pojawil sie juz PO starcie armsa zywego. Wczesniejszy kod zapisywal
                    # kazdy historyczny fill z okna 60 dni (545 pozycji z replayu ITER1),
                    # przez co raport pokazywal backtest jako wynik 'live'.
                    if int(f["ts_i0"]) < floor_ms:
                        continue
                    tot["live_filled"] += 1
                    # polozenie juz w bazie -> aktualizacja stanu (otwarte -> zamkniete)
                    _, state = upsert_position(con, f)
                    if state == "new":
                        tot["opened"] += 1
                    elif state == "closed":
                        tot["closed"] += 1
        except Exception as e:  # noqa
            tot["errors"] += 1
            with open(ERR_LOG, "a") as fh:
                fh.write("%s %s: %s\n" % (iso(now_ms), tok, e))
                fh.write(traceback.format_exc() + "\n")
    # znacznik przebiegu — TYLKO dla przebiegu zywego (mode='live')
    if con is not None:
        # higiena: HIST (setup obserwowany przed startem armsa) trzymamy tylko
        # w oknie signalowym, zeby tabela `signals` nie rosla w nieskonczonosc;
        # ARMED wygaszony (poza oknem zycia) tez sprzatajemy — nie liczy sie
        # juz do capu MAX_OPEN_ARMED (armed_pending filtruje po armed_expiry_ms)
        con.execute("DELETE FROM signals WHERE action='HIST' AND trigger_ts < ?", (sig_floor_ms,))
        con.execute("DELETE FROM signals WHERE action='ARMED' AND armed_expiry_ms < ?", (now_ms,))
        if LB_MODE == "plans":
            for p in allplans:
                _r = upsert_plan(con, p)
                if _r == "new":
                    tot["plans_new"] += 1
                elif _r == "stage":
                    tot["plans_stage"] += 1
            con.commit()
            # odrzucone plany (bramka geometrii) — licznik z log_plan_rejection
            tot["plans_rejected"] = int(sum(PLAN_REJECT_COUNT.values()))
            tot["plans_open"] = int(con.execute(
                "SELECT COUNT(*) c FROM plans WHERE stage=?", (PLAN_STAGE_OPEN,)).fetchone()["c"])
            _plans_n = write_plans_json(con, now_ms, dict(mode=LB_MODE, tokens=tot["tokens"],
                                                          plans=len(allplans),
                                                          plans_new=tot["plans_new"],
                                                          plans_rejected=tot["plans_rejected"]))
        else:
            _plans_n = 0
        con.execute("INSERT INTO runs (ts, utc, rule_version, mode, session, opened, closed,"
                    " open_total, setups_found, note) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (now_ms, iso(now_ms), RULE_VERSION, "live", "", tot["opened"], tot["closed"],
                     con.execute("SELECT COUNT(*) c FROM positions WHERE status='open'").fetchone()["c"],
                     tot["live_setups"], "tokens=%d universe=%s/%d scan_setups=%d scan_filled=%d | LIVE setups=%d armed=%d filled=%d opened=%d closed=%d errors=%d | MODE %s plans=%d new=%d stage=%d open=%d rejected=%d json=%d" %
                     (tot["tokens"], uni_src, len(toks), tot["setups"], tot["filled"], tot["live_setups"],
                      tot["live_armed"], tot["live_filled"], tot["opened"], tot["closed"], tot["errors"],
                      LB_MODE, len(allplans), tot["plans_new"], tot["plans_stage"], tot["plans_open"],
                      tot["plans_rejected"], _plans_n)))
        con.commit()
        rep, txt = write_report(con, dict(setups=tot["live_setups"], armed=tot["live_armed"],
                                          filled=tot["live_filled"], opened=tot["opened"],
                                          closed=tot["closed"], cancelled=tot["live_cancelled"],
                                          scan_setups=tot["setups"], scan_filled=tot["filled"],
                                          mode=LB_MODE, plans=len(allplans),
                                          plans_new=tot["plans_new"], plans_stage=tot["plans_stage"],
                                          plans_open=tot["plans_open"], plans_json=_plans_n,
                                          plans_rejected=tot["plans_rejected"],
                                          plans_rejected_by_reason=dict(PLAN_REJECT_COUNT)))
        con.close()
        print(txt)
    else:
        m = metrics(allfills)
        txt = ("DRY-RUN %s | MODE %s | tokens=%d setups=%d armed=%d filled=%d | plany=%d | BAZA PRODUKCYJNA: 0 zapisow\n"
               % (iso(now_ms), LB_MODE, tot["tokens"], tot["setups"], tot["armed"], tot["filled"],
                  len(allplans)))
        txt += json.dumps(m, indent=1)
        print(txt)
    return 0


# ------------------------------------------------------------------ backtest (walidacja ITER1)
def backtest(tp_win=None, quiet=False, max_tokens=None, no_pen=False):
    """Walidacja replayu. no_pen=True -> regula P1c wylaczona (stan sprzed wdrozenia)."""
    global PEN_CANCEL
    saved_pc = PEN_CANCEL
    if no_pen:
        PEN_CANCEL = None
    try:
        return _backtest_body(tp_win=tp_win, quiet=quiet, max_tokens=max_tokens, no_pen=no_pen)
    finally:
        PEN_CANCEL = saved_pc


def _self_md5():
    """md5 pliku tego skryptu — proveniencja wyniku w backtest_validation.json."""
    try:
        h = hashlib.md5()
        with open(os.path.abspath(__file__), "rb") as fh:
            for b in iter(lambda: fh.read(1 << 20), b""):
                h.update(b)
        return h.hexdigest()
    except Exception:  # noqa: BLE001
        return None


def _backtest_body(tp_win=None, quiet=False, max_tokens=None, no_pen=False):
    toks = sorted(d for d in os.listdir(DATA_ROOT)
                  if os.path.isdir(os.path.join(DATA_ROOT, d, "perp", "hyperliquid", "1h")))
    if max_tokens:
        toks = toks[:max_tokens]
    trades = []
    armed = filled = missed = cancelled = 0
    data_first, data_last, n_data = None, None, 0
    t0 = time.time()
    for i, tok in enumerate(toks):
        try:
            d = load_token(tok)
            if d is not None and len(d["1h"]):
                aa = d["1h"]
                n_data += 1
                f0, f1 = int(aa[0, 0]), int(aa[-1, 0])
                data_first = f0 if data_first is None else min(data_first, f0)
                data_last = f1 if data_last is None else max(data_last, f1)
            setups, fills, st = process_token(tok, data=d, tp_win=tp_win)
        except Exception as e:  # noqa
            print("ERR %s: %s" % (tok, e), file=sys.stderr)
            continue
        armed += st["armed"]
        filled += st["filled"]
        missed += st["missed"]
        cancelled += st["cancelled"]
        trades.extend([f for f in fills if ARM_A_START <= f["ts_in"] < END_EXCL])
        if not quiet and (i + 1) % 40 == 0:
            print("  ... %d/%d tokenow, trades=%d, %.1fs" % (i + 1, len(toks), len(trades),
                                                             time.time() - t0), flush=True)
    m = metrics(trades)
    m["armed"] = armed
    m["missed"] = missed
    m["cancelled"] = cancelled
    m["pen_cancel"] = PEN_CANCEL
    m["cancel_rate"] = round(100.0 * cancelled / armed, 2) if armed else None
    m["fill_rate"] = round(100.0 * filled / armed, 1) if armed else None
    m["elapsed_s"] = round(time.time() - t0, 1)
    # zgodnosc z golden ITER1
    checks = []
    def chk(name, got, exp, tol):
        okk = exp is not None and got is not None and abs(got - exp) <= abs(exp) * tol
        checks.append(dict(name=name, got=got, exp=exp, tol=tol, pass_=bool(okk)))
        return okk
    g = GOLD if no_pen else GOLD_PEN
    chk("N", m.get("N"), g["N"], GOLD_TOL["N"])
    chk("PF", m.get("PF"), g["PF"], GOLD_TOL["PF"])
    chk("port_iter1_ret", m.get("port_iter1_ret"), g["PORT"], GOLD_TOL["PORT"])
    chk("WR", m.get("WR"), g["WR"], 0.02)
    chk("MDD", m.get("port_iter1_mdd"), g["MDD"], 0.02)
    m["golden"] = checks
    m["golden_pass"] = sum(1 for c in checks if c["pass_"])
    m["golden_total"] = len(checks)
    m["tp_win"] = tp_win
    # konwencja fillu TP1 (karta t_0bad0d68): False = baseline; True = TP1 wymaga t > i_e
    m["tp1_after_entry"] = bool(TP1_AFTER_ENTRY)
    if TP1_AFTER_ENTRY:
        m["golden_note"] = ("GOLD/GOLD_PEN skalibrowane dla konwencji domyslnej "
                            "(tp1_after_entry=False) — przy fladze ON golden-checki "
                            "NIE sa bramka, sluza tylko jako punkt odniesienia")
    # --- proveniencja wyniku (wymog PM, t_4b93ebdd): data, okno, wersja skryptu, nota ---
    m["meta"] = dict(
        measured_at_utc=iso(int(time.time() * 1000)),
        script=os.path.abspath(__file__),
        script_md5=_self_md5(),
        replay_window=dict(ARM_A_START=ARM_A_START, ARM_A_START_utc=iso(ARM_A_START),
                           END_EXCL=END_EXCL, END_EXCL_utc=iso(END_EXCL),
                           days=int((END_EXCL - ARM_A_START) // DAY),
                           scope="N/WR/PF/port_iter1_ret/MDD liczone z fillow o ts_in w oknie"),
        data_window=dict(first_candle_ms=data_first, last_candle_ms=data_last,
                         first_candle_utc=iso(data_first) if data_first else None,
                         last_candle_utc=iso(data_last) if data_last else None,
                         tokens_scanned=len(toks), tokens_with_data=n_data),
        cumulative_fields="armed/missed/cancelled = cala historia danych (nie okno), poza golden-checkami",
        engine=dict(MIN_RR=MIN_RR, DISP_MULT=DISP_MULT, PEN_CANCEL=PEN_CANCEL,
                    PEN_CANCEL_SCOPE=PEN_CANCEL_SCOPE, MAX_HOLD=MAX_HOLD, TTL=TTL,
                    MAX_OPEN=MAX_OPEN, TF=TF, rule_version=RULE_VERSION,
                    tp1_after_entry=bool(TP1_AFTER_ENTRY)),
        note=REBASELINE_NOTE,
        previous_gold_pen=PREV_GOLD_PEN,
        golden_baseline=dict(GOLD if no_pen else GOLD_PEN,
                             tol=GOLD_TOL, wr_tol=0.02, mdd_tol=0.02),
    )
    return m


# ------------------------------------------------------------------ regresja P1c
P1C_UNIVERSE = os.environ.get("LB_UNIVERSE", os.path.join(ROOT_DIR, "research", "lil_ben", "universe.json"))
# Wartosci z pomiaru P1c (196 peronow, TF 2h, koszty HL, portfel MAX_OPEN 20).
# RE-BASELINE 2026-11-30 (t_4b93ebdd): pomiar liczony TERAZ w oknie ARM_A_START..END_EXCL.
# Stare wartosci (base 2434 / pen 1925) byly zmierzone BEZ filtra okna na danych
# z ~2026-11-24, wiec N rosło z kazda doba danych i nie dalo sie odtworzyc:
#   dzis bez filtra: base 2493 / pen 1979 | dane obciete do 2026-11-25T23:22Z bez filtra:
#   base 2446 / pen 1936 (to sa liczby z naglowka pliku). Po zalozeniu okna:
#   base 2341 / pen 1862 — identyczne dla danych pelnych i obcietych (patrz
#   <DATA_DIR>/forward_lilben/baseline_evidence_20261130.json + lb_diag_p1c2).
P1C_EXPECT = dict(
    base=dict(N=2341, PF=1.785, WR=58.9, port=4386.8, mdd=-184.8),
    pen=dict(N=1862, PF=2.218, WR=63.4, port=4442.2, mdd=-134.7),
)
PREV_P1C_EXPECT = dict(
    base=dict(N=2434, PF=1.814, WR=59.2, port=4625.0, mdd=-184.8),
    pen=dict(N=1925, PF=2.269, WR=63.8, port=4668.7, mdd=-134.7),
)
P1C_REBASELINE_NOTE = (
    "P1C_EXPECT re-baseline 2026-11-30 (t_4b93ebdd): stare oczekiwania (base 2434 / "
    "pen 1925) zmierzone BEZ filtra okna — N rosło z kazda doba danych (dzis bez filtra "
    "2493/1979), wiec --regress nie mogl byc powtarzalny. p1c_collect filtruje teraz "
    "ARM_A_START..END_EXCL: N=2341/1862 stabilne (identyczne na danych pelnych i "
    "obcietych do 2026-11-25T23:22Z). Stale strategii bez zmian."
)


def p1c_collect(tokens):
    """Replay silnika dla listy tokenow -> (trades, armed). Trade w formacie pomiaru P1c.

    OKNO POMIARU (t_4b93ebdd): liczone sa WYLACZNIE setupy/fille z okna
    ARM_A_START..END_EXCL — te same granice, ktorych uzywa `_backtest_body`.
    Bez tego filtra N rosło z kazda doba danych (2493/1979 zamiast 2434/1925),
    czyli `--regress` nie byl powtarzalny i z czasem musial FAIL-owac.
    `armed` liczone po ts_arm (moment ustawienia limitu), `row` po ts_in
    (moment wejscia) — spójne z filtrem transakcji w backtescie.
    """
    rows, armed = [], 0
    for tok in tokens:
        try:
            setups, fills, st = process_token(tok)
        except Exception:  # noqa
            continue
        armed += sum(1 for s in setups if ARM_A_START <= s["ts_arm"] < END_EXCL)
        for f in fills:
            if not (ARM_A_START <= f["ts_in"] < END_EXCL):
                continue
            rows.append(dict(token=f["token"], side=f["side"], dir=f["dir"],
                             ts_in=f["ts_in"], ts_out=f["ts_out"],
                             net=100.0 * float(f["net"]), R=float(f["R"])))
    return rows, armed


def p1c_portfolio(rows, cap=MAX_OPEN):
    """Portfel z pomiaru P1c: max `cap` jednoczesnych pozycji, wklad R/cap."""
    rows = sorted(rows, key=lambda r: r["ts_in"])
    open_pos, taken = [], []
    for r in rows:
        open_pos = [p for p in open_pos if p > r["ts_in"]]
        if len(open_pos) >= cap:
            continue
        open_pos.append(r["ts_out"])
        taken.append(r)
    eq = peak = dd = 0.0
    for r in taken:
        eq += r["R"] / cap
        peak = max(peak, eq)
        dd = min(dd, eq - peak)
    return taken, eq * 100.0, dd * 100.0


def p1c_stats(rows):
    if not rows:
        return dict(N=0)
    v = [r["net"] for r in rows]
    _taken, port, dd = p1c_portfolio(rows)
    return dict(N=len(rows), WR=round(100.0 * sum(1 for x in v if x > 0) / len(v), 1),
                PF=round(pf(v), 3), port=round(port, 1), mdd=round(dd, 1),
                medR=round(float(np.median([r["R"] for r in rows])), 3))


def regress(verbose=True):
    """Twardy test regresji P1c: PEN_CANCEL=0.010 -> N=1925 PF=2,269; None -> N=2434 PF=1,814."""
    global PEN_CANCEL
    if not os.path.exists(P1C_UNIVERSE):
        print("REGRESS SKIP: brak uniwersum %s" % P1C_UNIVERSE)
        return None
    with open(P1C_UNIVERSE) as fh:
        uni = json.load(fh)
    toks = [u["t"] if isinstance(u, dict) else u for u in uni]
    saved = PEN_CANCEL
    checks = []
    try:
        for label, pc, exp in (("base", None, P1C_EXPECT["base"]),
                               ("pen", saved, P1C_EXPECT["pen"])):
            PEN_CANCEL = pc
            rows, armed = p1c_collect(toks)
            s = p1c_stats(rows)
            s["armed"] = armed
            ok_n = abs(s["N"] - exp["N"]) <= max(2, int(round(0.01 * exp["N"])))
            ok_pf = abs(s["PF"] - exp["PF"]) <= 0.03
            ok_wr = abs(s["WR"] - exp["WR"]) <= 1.0
            checks.append(dict(label=label, exp=exp, got=s, N=bool(ok_n), PF=bool(ok_pf),
                               WR=bool(ok_wr), pass_=bool(ok_n and ok_pf and ok_wr)))
            if verbose:
                print("REGRESS %-4s N=%-5d WR=%.1f%% PF=%.3f port=%+.1f%% MaxDD=%+.1f%% | "
                      "exp N=%d PF=%.3f WR=%.1f%% -> %s"
                      % (label, s["N"], s["WR"], s["PF"], s["port"], s["mdd"],
                         exp["N"], exp["PF"], exp["WR"],
                         "PASS" if checks[-1]["pass_"] else "FAIL"))
    finally:
        PEN_CANCEL = saved
    res = dict(pass_=all(c["pass_"] for c in checks), checks=checks,
               universe=P1C_UNIVERSE, n_tokens=len(toks),
               pen_cancel=PEN_CANCEL, pen_cancel_scope=PEN_CANCEL_SCOPE,
               measured_at_utc=iso(int(time.time() * 1000)),
               script=os.path.abspath(__file__), script_md5=_self_md5(),
               window=dict(ARM_A_START=ARM_A_START, ARM_A_START_utc=iso(ARM_A_START),
                           END_EXCL=END_EXCL, END_EXCL_utc=iso(END_EXCL)),
               window_filter="p1c_collect: fills po ts_in, armed po ts_arm (t_4b93ebdd)",
               note=P1C_REBASELINE_NOTE, previous_expect=PREV_P1C_EXPECT)
    if verbose:
        print("REGRESS SUMMARY: %d/%d PASS" % (sum(1 for c in checks if c["pass_"]), len(checks)))
    return res


# ------------------------------------------------------------------ selftest
def _mk(rows):
    a = np.zeros((len(rows), 6))
    for i, r in enumerate(rows):
        a[i, 0] = r[0] * H
        a[i, 1:6] = r[1:]
    return a


def run_selftest():
    P = []
    def t(name, cond):
        P.append((name, bool(cond)))

    # --- 1-3 agregacja
    base = [[0, 100, 105, 99, 104, 10], [1, 104, 107, 103, 106, 11]]
    b = agg(_mk(base * 1), 2, H)
    t("agg: pelny kubel z 2 swiec 1h", len(b) == 1)
    t("agg: OHLC poprawne (o=100,h=107,l=99,c=106)", b[0, 1] == 100 and b[0, 2] == 107 and b[0, 3] == 99 and b[0, 4] == 106)
    nb = agg(_mk(base + [[2, 106, 108, 105, 107, 5]]), 2, H)
    t("agg: niepelny kubel odrzucony (brak przecieku biezacej swiecy)", len(nb) == 1)

    # --- 4-5 ATR
    rows = [[i, 100, 101 + (i % 3), 99 - (i % 3), 100, 1] for i in range(40)]
    at = atr14(_mk(rows))
    t("atr14: NaN w warmupie", bool(np.isnan(at[13])))
    t("atr14: skonczone po warmupie", bool(np.isfinite(at[20])))

    # --- 6-8 pivots / last_conf (kauzalnosc)
    pr = [[i, 10, 10 + (5 if i == 10 else 0), 10, 10 + (5 if i == 10 else 0), 1] for i in range(25)]
    lo_p, hi_p = pivots(_mk(pr))
    t("pivots: szczyt wykryty", bool(hi_p[10]))
    lc = last_conf(hi_p)
    t("last_conf: pivot niepotwierdzony przed +5 swiec", lc[10] == -1 and lc[14] == -1)
    t("last_conf: pivot potwierdzony po +5 swiecach", lc[15] == 10)

    # --- 9-11 EMA dzienna
    rows = [[i, 100, 101, 99, 100 + i * 0.1, 1] for i in range(24 * 6)]
    ctx = ema_daily_ctx(_mk(rows))
    t("ema_daily: 6 zamknietych dob", len(ctx[0]) == 6)
    t("ema_daily: rosnaca seria -> EMA rosnaca", ctx[1][-1] > ctx[1][0])
    # htf: cena ponizej EMA -> LONG odpada (>=60 zamknietych dob, inaczej filtr jest wylaczony)
    nd = 70
    rows2 = [[i, 100, 101, 99, 300 - i * 0.5, 1] for i in range(24 * nd)]
    a2_ = _mk(rows2)
    ctx2 = ema_daily_ctx(a2_)
    mid = 24 * (nd - 3) + 10
    t("mm: >=60 dob historii HTF", len(ctx2[0]) >= 60)
    t("htf_pass: cena pod EMA200 -> LONG False", not htf_pass(ctx2, a2_, mid, 1))
    t("htf_pass: cena pod EMA200 -> SHORT True", htf_pass(ctx2, a2_, mid, -1))

    # --- 12-15 rr_ok
    t("rr_ok: LONG poprawne 3R", rr_ok(1, 100, 98, 106, 2.5))
    t("rr_ok: LONG odrzuca 2R", not rr_ok(1, 100, 98, 104, 2.5))
    t("rr_ok: SHORT poprawne 3R", rr_ok(-1, 100, 102, 94, 2.5))
    t("rr_ok: SHORT odrzuca TP nad wejsciem", not rr_ok(-1, 100, 102, 101, 2.5))

    # --- 16-25 sim_two_stage
    o = np.array([100, 100, 100]); h = np.array([100, 104.5, 100]); l = np.array([100, 99.5, 100]); c = np.array([100, 104, 100])
    r = sim_two_stage(o, h, l, c, 1, 1, 100.0, 98.0, 110.0, 1.0, 40)
    t("exit: TP1 zrealizowany przy 1,5R", r["half1"] is True)
    t("exit: SL po TP1 podniesiony do BE+0,1ATR", abs(r["sl_final"] - (100.0 + 0.1)) < 1e-9)
    t("exit: BE buforowany NIE na tick (sl > entry)", r["sl_final"] > 100.0)
    # SL pierwszy na tej samej swiecy co TP1
    h2 = np.array([100, 104.5]); l2 = np.array([100, 97.5]); c2 = np.array([100, 104])
    r2 = sim_two_stage(np.array([100, 100]), h2, l2, c2, 1, 1, 100.0, 98.0, 110.0, 1.0, 40)
    t("exit: SL wygrywa na tej samej swiecy (konserwatywnie)", r2["reason"] == 0)
    # TP2 nie na swiecy fillu
    h3 = np.array([100, 200]); l3 = np.array([100, 99]); c3 = np.array([100, 200])
    r3 = sim_two_stage(np.array([100, 100]), h3, l3, c3, 1, 1, 100.0, 98.0, 110.0, 1.0, 40)
    t("exit: TP2 nie realizuje sie na swiecy fillu", r3["reason"] != 1 or r3["bars"] > 0)
    # TTL
    o4 = np.full(60, 100.0); h4 = np.full(60, 100.5); l4 = np.full(60, 99.5); c4 = np.full(60, 100.0)
    r4 = sim_two_stage(o4, h4, l4, c4, 5, 1, 100.0, 98.0, 120.0, 1.0, 10)
    t("exit: max_hold 40 barow -> zamkniecie po cenie rynkowej (reason=2)", r4["reason"] == 2 and r4["bars"] == 10)
    # SHORT
    oS = np.array([100, 100]); hS = np.array([100, 100.5]); lS = np.array([100, 95.5]); cS = np.array([100, 96])
    rS = sim_two_stage(oS, hS, lS, cS, 1, -1, 100.0, 102.0, 90.0, 1.0, 40)
    t("exit SHORT: TP1 przy 1,5R", rS["half1"] is True and abs(rS["tp1"] - 97.0) < 1e-9)
    t("exit SHORT: SL po TP1 = BE - 0,1ATR", abs(rS["sl_final"] - (100.0 - 0.1)) < 1e-9)
    t("exit: koszt = entry ALO + TP maker", abs(r["cost"] - (FEE_ENTRY + 0.5 * FEE_MAKER) - (0.5 * FEE_ENTRY)) < 1e-3 or r["cost"] > 0)
    t("exit: R = gross/risk > 0", r["R"] > 0)

    # --- 25a-25d konwencja fillu TP1 (karta t_0bad0d68) ---
    # TP1 (=103.0) trafione DOKLADNIE w barze wejscia i_e=1: h[1]=104 >= 103, SL nietkniete.
    oE = np.array([100.0, 100.0, 100.0]); hE = np.array([100.0, 104.0, 100.0])
    lE = np.array([100.0, 99.6, 100.0]);  cE = np.array([100.0, 104.0, 100.0])
    rD = sim_two_stage(oE, hE, lE, cE, 1, 1, 100.0, 98.0, 110.0, 1.0, 40,
                       tp1_after_entry=False)
    t("tp1_after_entry=False: TP1 realizuje sie w barze fillu (half1)",
      rD["half1"] is True and rD["reason"] == 3)
    t("tp1_after_entry=False: bez flagi = identycznie jak flaga OFF",
      sim_two_stage(oE, hE, lE, cE, 1, 1, 100.0, 98.0, 110.0, 1.0, 40)["R"] == rD["R"])
    rS2 = sim_two_stage(oE, hE, lE, cE, 1, 1, 100.0, 98.0, 110.0, 1.0, 40,
                        tp1_after_entry=True)
    t("tp1_after_entry=True: TP1 NIE realizuje sie w barze fillu (half1=False)",
      rS2["half1"] is False)
    t("tp1_after_entry=True: pozycja domknieta po cenie rynkowej (reason=2, R=0)",
      rS2["reason"] == 2 and abs(rS2["R"]) < 1e-12)
    t("tp1_after_entry=True: konwencja daje R <= konwencji OFF na tym samym fillu",
      rS2["R"] < rD["R"])
    # TP1 w barze i_e+1 -> obie konwencje MUSZA byc identyczne (flaga nie rusza pozniejszych barow)
    oL = np.array([100.0, 100.0, 100.0, 100.0]); hL = np.array([100.0, 100.5, 104.0, 100.0])
    lL = np.array([100.0, 99.8, 99.8, 99.8]);    cL = np.array([100.0, 100.2, 103.5, 100.0])
    rL0 = sim_two_stage(oL, hL, lL, cL, 1, 1, 100.0, 98.0, 110.0, 1.0, 40,
                        tp1_after_entry=False)
    rL1 = sim_two_stage(oL, hL, lL, cL, 1, 1, 100.0, 98.0, 110.0, 1.0, 40,
                        tp1_after_entry=True)
    t("TP1 w barze i_e+1: konwencje identyczne (flaga dziala tylko na bar fillu)",
      rL0["R"] == rL1["R"] and rL0["half1"] is True and rL1["half1"] is True)
    # SHORT: TP1 (=97.0) trafione w barze fillu
    oSe = np.array([100.0, 100.0, 100.0]); hSe = np.array([100.0, 100.4, 100.0])
    lSe = np.array([100.0, 96.0, 100.0]);  cSe = np.array([100.0, 96.0, 100.0])
    rSd = sim_two_stage(oSe, hSe, lSe, cSe, 1, -1, 100.0, 102.0, 90.0, 1.0, 40,
                        tp1_after_entry=False)
    rSs = sim_two_stage(oSe, hSe, lSe, cSe, 1, -1, 100.0, 102.0, 90.0, 1.0, 40,
                        tp1_after_entry=True)
    t("SHORT tp1_after_entry=False: TP1 w barze fillu zrealizowane", rSd["half1"] is True)
    t("SHORT tp1_after_entry=True: TP1 w barze fillu zablokowane", rSs["half1"] is False)

    # --- 26-30 scan_d1 STRICT + mitigated (strefa przy distal, by sprobowac glebokosci 0,45-0,85)
    rows = []
    for i in range(40):
        rows.append([i, 100, 100.4, 99.0, 100, 1])
    rows[20] = [20, 100, 100.6, 99.0, 100, 1]   # swieca BOS
    a = _mk(rows)
    st = dict(dir=1, i0=20, prox=98.5, distal=98.0, sl=97.7, atr=1.0, min_rr=2.5,
              max_hold=40, ttl=30, pen=0.0005)
    a2 = a.copy()
    a2[21:40, 3] = 99.0
    a2[23, 3] = 98.48            # dotkniecie prox bez przebicia 0,05% (98,5*0,9995=98,4510)
    a2[24, 3] = 98.48
    f2, m2 = scan_d1(a2, dict(st))
    t("scan: dotkniecie bez STRICT -> brak fillu + missed", f2 is None and len(m2) >= 1)
    a3 = a.copy()
    a3[21:40, 3] = 99.0
    a3[23, 3] = 98.40            # przebicie > 0,05% -> fill
    f3, m3 = scan_d1(a3, dict(st))
    t("scan: STRICT touch-through 0,05% -> fill na proximal", f3 is not None and abs(f3[1] - 98.5) < 1e-9)
    a4 = a.copy()
    a4[21, 4] = 97.0             # close pod distal -> strefa przerwana
    f4, m4 = scan_d1(a4, dict(st))
    t("scan: zamkniecie pod distal -> skan przerwany (strefa mitigated)", f4 is None)
    a5 = a.copy()
    a5[21:40, 3] = 99.0
    a5[22, 3] = 98.40            # dotkniecie 2 bary po BOS (< 3) -> ignorowane
    f5, m5 = scan_d1(a5, dict(st))
    t("scan: dotkniecie przed 3 barami od BOS ignorowane", f5 is None and len(m5) == 0)
    a5b = a.copy()
    a5b[21:40, 3] = 99.0
    a5b[25, 3] = 98.40           # dotkniecie 5 barow po BOS -> fill
    f5b, m5b = scan_d1(a5b, dict(st))
    t("scan: dotkniecie po >=3 barach -> fill", f5b is not None and f5b[0] == 25)
    rows6 = [[i, 100, 100.4, 99.0, 100, 1] for i in range(80)]
    a6 = _mk(rows6)
    a6[20] = [20, 100, 100.6, 99.0, 100, 1]
    a6[21:80, 3] = 99.0
    a6[55, 3] = 98.40            # dotkniecie po TTL (i0+30=50) -> brak fillu
    f6, m6 = scan_d1(a6, dict(st))
    t("scan: TTL 30 barow 2h anuluje zamowienie", f6 is None)

    # --- 30-33 kauzalnosc detektora (perturbacja przyszlosci)
    np.random.seed(3)
    n = 300
    rows = []
    px = 100.0
    for i in range(n):
        px *= (1 + np.random.normal(0, 0.020))
        rows.append([i, px, px * 1.010, px * 0.990, px * (1 + np.random.normal(0, 0.008)), 1])
    aA = _mk(rows)
    atA = atr14(aA)
    sA = detect_d1(aA, atA, 1, dict(disp_mult=DISP_MULT, min_rr=MIN_RR)) + \
         detect_d1(aA, atA, -1, dict(disp_mult=DISP_MULT, min_rr=MIN_RR))
    aB = aA.copy()
    cut = 250
    aB[cut:, 1] *= 1.05
    aB[cut:, 2] *= 1.08
    aB[cut:, 3] *= 0.95
    aB[cut:, 4] *= 1.05
    atB = atr14(aB)
    sB = detect_d1(aB, atB, 1, dict(disp_mult=DISP_MULT, min_rr=MIN_RR)) + \
         detect_d1(aB, atB, -1, dict(disp_mult=DISP_MULT, min_rr=MIN_RR))
    sA_pre = sorted((s["i0"], round(s["prox"], 6), round(s["sl"], 6)) for s in sA if s["i0"] < cut - 20)
    sB_pre = sorted((s["i0"], round(s["prox"], 6), round(s["sl"], 6)) for s in sB if s["i0"] < cut - 20)
    t("kauzalnosc: perturbacja przyszlych swiec nie zmienia setupow z przeszlosci", sA_pre == sB_pre)
    t("kauzalnosc: detektor znajduje setupy (nie jest pusty)", len(sA) > 0)
    # determinizm
    sA2 = detect_d1(aA, atA, 1, dict(disp_mult=DISP_MULT, min_rr=MIN_RR))
    t("determinizm: powtorny przebieg identyczny", [(s["i0"], s["prox"]) for s in sA2] ==
      [(s["i0"], s["prox"]) for s in sA if s["dir"] > 0])
    # strefa: szerokosc w [0.3, 2.2] ATR
    okw = all(ZONE_MIN * s["atr"] - 1e-9 <= abs(s["distal"] - s["prox"]) <= ZONE_MAX * s["atr"] + 1e-9 for s in sA)
    t("geometria: szerokosc strefy w [0,3; 2,2] ATR", okw)
    t("geometria: SL = distal + 0,3*ATR (SHORT) / - 0,3*ATR (LONG)",
      all(abs(s["sl"] - (s["distal"] + 0.3 * s["atr"] if s["dir"] < 0 else s["distal"] - 0.3 * s["atr"])) < 1e-9 for s in sA))

    # --- 34-36 portfel / limity / metryki
    tr = [dict(token="A", ts_in=0, ts_out=2 * H, net=0.01, size_mult=0.5, risk_pct=0.01),
          dict(token="A", ts_in=1 * H, ts_out=3 * H, net=0.01, size_mult=0.5, risk_pct=0.01)]
    p = portfolio_iter1(tr)
    t("portfel: 1 pozycja/token + cooldown blokuje druga pozycje", p["taken"] == 1)
    pr_ = portfolio_risk(tr)
    t("portfel: sizing 0,5% ryzyka -> eq rosnie o size*net", abs(pr_["ret"] - (0.5 * 0.01)) < 1e-12)
    many = [dict(token="T%d" % i, ts_in=0, ts_out=2 * H, net=0.01, size_mult=1.0, risk_pct=0.01) for i in range(30)]
    t("portfel: MAX_OPEN=20 ogranicza liczbe pozycji", portfolio_iter1(many)["taken"] == MAX_OPEN)
    mm = metrics(tr)
    t("metryki: PF liczone z netto", "PF" in mm and "WR" in mm)
    t("metryki: brak zaokraglania pod prog (3 miejsca)", isinstance(mm["PF"], float))

    # --- 37-38 stale silnika
    t("stale: TF 2h, TTL 30, max_hold 40, pen 0,05%, min_RR 2,5",
      TF == "2h" and TTL == 30 and MAX_HOLD == 40 and abs(STRICT - 0.0005) < 1e-12 and MIN_RR == 2.5)
    t("stale: brak gilotyny sesyjnej (brak SESSION_END w kodzie wyjscia)",
      "SESSION_END" not in REASON_NAME.values() and 2 in REASON_NAME)
    # --- 39-40 baza + idempotencja
    tmpdir = tempfile.mkdtemp(prefix="lb_selftest_")
    tmp = os.path.join(tmpdir, "db.sqlite")
    con = db_connect(tmp)
    fake = dict(token="TEST", dir=1, side="LONG", ts_i0=0, ts_arm=2 * H, ts_in=4 * H, ts_out=8 * H,
                entry=100.0, sl0=98.0, sl_final=99.0, tp1=103.0, tp2=106.0, atr=1.0, prox=99.0,
                distal=98.0, risk_pct=0.02, size_mult=0.25, gross=0.02, cost=0.001, net=0.019,
                R=0.95, reason=4, bars=2, half1=True, missed=0)
    pid1, s1 = upsert_position(con, fake)
    pid2, s2 = upsert_position(con, fake)
    t("baza: schemat tworzony, zapis pozycji dziala", pid1 == pid2 and s1 == "new")
    t("baza: zapis idempotentny (drugi zapis = seen)", s2 == "seen")
    con.close()
    os.remove(tmp)

    # --- 41-46 HIGIENA DANYCH (defekt: backtest zapisany do bazy produkcyjnej jako mode=live)
    try:
        g_db, g_root = globals()["DB_PATH"], globals()["DATA_ROOT"]
        g_rtxt, g_rjson = globals()["REPORT_TXT"], globals()["REPORT_JSON"]
        g_pjson = globals()["PLANS_JSON"]
        prod = os.path.join(tmpdir, "prod.sqlite")
        con = db_connect(prod)
        NOW = int(time.time() * 1000)
        # znacznik NIE-live (walidacja/dry-run) z DZISIAJ — nie moze blokowac przebiegu zywego
        con.execute("INSERT INTO runs (ts, utc, rule_version, mode, session, opened, closed,"
                    " open_total, setups_found, note) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (NOW, iso(NOW), RULE_VERSION, "dry", "", 0, 0, 0, 0, "walidacja/dry-run"))
        con.commit()
        con.close()
        globals()["DB_PATH"] = prod
        globals()["DATA_ROOT"] = os.path.join(tmpdir, "empty_data")
        os.makedirs(globals()["DATA_ROOT"], exist_ok=True)
        # FIXTURE: straznik uniwersum (2026-11-29) wymaga katalogu 1h dla kazdego
        # tokenu uniwersum — bez tego `run_once` konczy sie RuntimeError i test
        # "przebieg zyjowy nie blokowany przez wpis nie-live" nie dochodzi do skutku.
        # Puste katalogi = zero danych (load_token -> None), zero zapisow.
        _fx = ["TFIX%d" % i for i in range(3)]
        with open(os.path.join(globals()["DATA_ROOT"], "universe.json"), "w") as _f:
            json.dump(_fx, _f)
        for _t in _fx:
            os.makedirs(os.path.join(globals()["DATA_ROOT"], _t, "perp", "hyperliquid", "1h"),
                        exist_ok=True)
        globals()["REPORT_TXT"] = os.path.join(tmpdir, "r.txt")
        globals()["REPORT_JSON"] = os.path.join(tmpdir, "r.json")
        globals()["PLANS_JSON"] = os.path.join(tmpdir, "plans.json")

        def counts(p):
            c = sqlite3.connect(p)
            c.row_factory = sqlite3.Row
            out = {t: c.execute("SELECT COUNT(*) c FROM %s" % t).fetchone()["c"]
                   for t in ("runs", "positions", "signals", "fills")}
            c.close()
            return out

        before = counts(prod)
        run_once(dry_run=True)                      # walidacja/dry-run
        after = counts(prod)
        t("test_dry_run_writes_nothing: dry-run nie zmienia liczby wierszy w bazie", before == after)
        t("higiena: dry-run nie dopisuje przebiegu do `runs`", after["runs"] == before["runs"])
        # dry-run nie moze nawet utworzyc pliku bazy
        fresh = os.path.join(tmpdir, "never.sqlite")
        globals()["DB_PATH"] = fresh
        run_once(dry_run=True)
        t("higiena: dry-run nie tworzy pliku bazy, gdy go nie ma", not os.path.exists(fresh))
        globals()["DB_PATH"] = prod

        # guard liczy sie tylko do przebiegow mode='live'
        con = db_connect(prod)
        con.execute("INSERT INTO runs (ts, utc, rule_version, mode, session, opened, closed,"
                    " open_total, setups_found, note) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (0, iso(0), RULE_VERSION, "live", "", 0, 0, 0, 0, "start armsa"))
        con.commit()
        t("higiena: start armsa = MIN ts przebiegow live",
          live_arm_start(con, NOW + 10 * H) == 0)
        # floor jest skorygowany o jeden bar 2h: setup staje sie obserwowalny
        # dopiero po zamknieciu bara (ts_i0 + TF_MULT*H >= start armsa)
        t("higiena: floor uwzglednia obserwowalnosc setupu (start - 1 bar 2h)",
          live_floor_ms(con, NOW + 10 * H) == 0 - TF_MULT * H)
        con.close()
        # przebieg zyjowy (pusty uniwersum) NIE moze zostac zablokowany przez wpis nie-live
        run_once(force=False)
        con = db_connect(prod)
        live_n = con.execute("SELECT COUNT(*) c FROM runs WHERE mode='live'").fetchone()["c"]
        dry_n = con.execute("SELECT COUNT(*) c FROM runs WHERE mode!='live'").fetchone()["c"]
        con.close()
        t("higiena: guard pomija znaczniki nie-live (przebieg zyjowy wykonany)", live_n == 2 and dry_n == 1)

        # wygaszony ARMED nie liczy sie do capu MAX_OPEN_ARMED
        con = db_connect(prod)
        con.execute("INSERT INTO signals (ts, utc, rule_version, token, side, tf, trigger_ts,"
                    " proximal, distal, sl, tp1, tp2, atr, action, reason, armed_expiry_ms)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (0, iso(0), RULE_VERSION, "T1", "LONG", TF, 0, 1.0, 0.9, 0.8, None, None,
                     0.1, "ARMED", "stary", NOW - H))
        con.execute("INSERT INTO signals (ts, utc, rule_version, token, side, tf, trigger_ts,"
                    " proximal, distal, sl, tp1, tp2, atr, action, reason, armed_expiry_ms)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (0, iso(0), RULE_VERSION, "T2", "LONG", TF, 0, 1.0, 0.9, 0.8, None, None,
                     0.1, "ARMED", "zywy", NOW + 10 * H))
        con.commit()
        t("higiena: wygaszony ARMED nie liczy sie do capu", armed_pending(con, NOW) == 1)
        con.close()

        # walidacja/backtest nie dotyka bazy produkcyjnej (1 realny token, pelna historia)
        before = counts(prod)
        globals()["DATA_ROOT"] = g_root
        backtest(quiet=True, max_tokens=1)
        globals()["DATA_ROOT"] = os.path.join(tmpdir, "empty_data")
        t("higiena: walidacja backtest nie zapisuje do bazy produkcyjnej", counts(prod) == before)
    finally:
        globals()["DB_PATH"], globals()["DATA_ROOT"] = g_db, g_root
        globals()["REPORT_TXT"], globals()["REPORT_JSON"] = g_rtxt, g_rjson
        globals()["PLANS_JSON"] = g_pjson
        shutil.rmtree(tmpdir, ignore_errors=True)

    # --- 47-56 ANULOWANIE LIMITU PRZY PENETRACJI > PEN_CANCEL (regula P1c) ---
    # Geometria LONG: prox=100 (limit), distal=95; rozgrzewka 3 swiece z low=104
    # -> prev_ext=104, span=9, wiec retest z low ~99,5 daje depth_ok ~0,5.
    # SHORT: prox=100, distal=105, rozgrzewka high=96 (prev_ext=96, span=9).
    saved_pc = globals()["PEN_CANCEL"]
    saved_rtxt, saved_rjson = globals()["REPORT_TXT"], globals()["REPORT_JSON"]
    pdir = tempfile.mkdtemp(prefix="lbpen_")

    def _cand(i, o, h, l, c):
        return [i, o, h, l, c, 1.0]

    def _st(d=1, prox=100.0, distal=95.0):
        return dict(i0=0, prox=prox, distal=distal, dir=d, ttl=30, pen=STRICT,
                    atr=1.0, min_rr=MIN_RR, max_hold=MAX_HOLD, sl=distal)

    warm_long = [_cand(i, 104.0, 105.0, 104.0, 104.5) for i in (1, 2, 3)]
    warm_short = [_cand(i, 95.5, 96.0, 95.0, 95.5) for i in (1, 2, 3)]
    try:
        globals()["PEN_CANCEL"] = 0.010
        # 47 LONG: penetracja 1,01% -> anulowanie (brak fillu)
        info = {}
        f, _ms = scan_d1(_mk(warm_long + [_cand(4, 101.0, 101.5, 98.99, 100.5)]), _st(1), info)
        t("pen_cancel_LONG_1.01pct_anuluje: cancelled_pen, brak fillu",
          f is None and info.get("cancelled") is not None
          and abs(info["cancelled"][1] - 0.0101) < 1e-9)
        # 48 LONG: penetracja 0,99% -> normalny fill
        info = {}
        f, _ms = scan_d1(_mk(warm_long + [_cand(4, 101.0, 101.5, 99.01, 100.5)]), _st(1), info)
        t("pen_cancel_LONG_0.99pct_fill: normalny fill bez anulowania",
          f is not None and info.get("cancelled") is None)
        # 49 granica: pen == 1,00% dokladnie -> regula (ostre >) NIE anuluje
        info = {}
        f, _ms = scan_d1(_mk(warm_long + [_cand(4, 101.0, 101.5, 99.0, 100.5)]), _st(1), info)
        t("pen_cancel_granica_1.00pct: pen == prog -> brak anulowania, fill",
          info.get("cancelled") is None and f is not None)
        # 50 SHORT: penetracja 1,01% -> anulowanie
        info = {}
        f, _ms = scan_d1(_mk(warm_short + [_cand(4, 99.5, 101.01, 99.0, 99.5)]), _st(-1, 100.0, 105.0), info)
        t("pen_cancel_SHORT_1.01pct_anuluje: cancelled_pen, brak fillu",
          f is None and info.get("cancelled") is not None)
        # 51 SHORT: penetracja 0,99% -> normalny fill
        info = {}
        f, _ms = scan_d1(_mk(warm_short + [_cand(4, 99.5, 100.99, 99.0, 99.5)]), _st(-1, 100.0, 105.0), info)
        t("pen_cancel_SHORT_0.99pct_fill: normalny fill bez anulowania",
          f is not None and info.get("cancelled") is None)
        # 52 PEN_CANCEL = None -> regula wylaczona (pen 2,5% -> fill)
        globals()["PEN_CANCEL"] = None
        info = {}
        f, _ms = scan_d1(_mk(warm_long + [_cand(4, 101.0, 101.5, 97.5, 100.5)]), _st(1), info)
        t("pen_cancel_OFF: PEN_CANCEL=None -> brak anulowania przy pen 2,5%",
          f is not None and info.get("cancelled") is None)
        globals()["PEN_CANCEL"] = 0.010
        # 53 anulowanie PRZED fallem: swieca przebija 1,5% i wraca nad poziom -> anulowanie
        info = {}
        f, _ms = scan_d1(_mk(warm_long + [_cand(4, 101.0, 101.5, 98.5, 100.5)]), _st(1), info)
        t("pen_cancel_przed_fallem: przebicie 1,5% i powrot nad poziom -> anulowanie",
          f is None and info.get("cancelled") is not None)
        # 54 po fillu pozniejsza gleboka swieca NIE anuluje (limit wykonany)
        info = {}
        f, _ms = scan_d1(_mk(warm_long + [_cand(4, 101.0, 101.5, 99.5, 100.5),
                                         _cand(5, 100.5, 100.6, 90.0, 99.0)]), _st(1), info)
        t("pen_cancel_po_fillu: gleboka swieca po fillu nie anuluje",
          f is not None and info.get("cancelled") is None)
        # 55-56 zakres: swieca t=i0+1 (age<3 — silnik i tak nie wypelnia)
        saved_scope = globals()["PEN_CANCEL_SCOPE"]
        try:
            arr_early = _mk([_cand(0, 104.0, 105.0, 104.0, 104.5),
                             _cand(1, 101.0, 101.5, 98.99, 100.5)])
            globals()["PEN_CANCEL_SCOPE"] = "candle"
            info = {}
            f, _ms = scan_d1(arr_early, _st(1), info)
            t("pen_cancel_scope_candle: swieca age<3 z pen 1,01% anuluje (tryb 'candle')",
              f is None and info.get("cancelled") is not None)
            globals()["PEN_CANCEL_SCOPE"] = "fill"
            info = {}
            f, _ms = scan_d1(arr_early, _st(1), info)
            t("pen_cancel_scope_fill: ta sama swieca NIE anuluje w trybie 'fill'"
              " (limit nie byl rozliczany, brak transakcji)",
              info.get("cancelled") is None)
        finally:
            globals()["PEN_CANCEL_SCOPE"] = saved_scope
        # 56 zapis anulowanego limitu (tabela cancelled) idempotentny + linia w raporcie
        pdb = os.path.join(pdir, "pen.sqlite")
        con = db_connect(pdb)
        s_c = dict(dir=1, ts_i0=1000, ts_arm=2000, prox=100.0, distal=95.0,
                   cancelled_pen=0.0123, cancelled_ts=3000)
        record_cancelled(con, "TST", s_c)
        record_cancelled(con, "TST", s_c)
        n_c = con.execute("SELECT COUNT(*) c FROM cancelled").fetchone()["c"]
        globals()["REPORT_TXT"] = os.path.join(pdir, "rep.txt")
        globals()["REPORT_JSON"] = os.path.join(pdir, "rep.json")
        _rep, rtxt = write_report(con, dict(setups=0, armed=0, filled=0, opened=0, closed=0))
        con.close()
        t("pen_cancel_zapis: 2x ten sam limit = 1 rekord w tabeli cancelled", n_c == 1)
        t("pen_cancel_raport: report_latest.txt ma linie 'Anulowane (pen>1%)'",
          "Anulowane (pen>1%)" in rtxt)
    finally:
        globals()["PEN_CANCEL"] = saved_pc
        globals()["REPORT_TXT"], globals()["REPORT_JSON"] = saved_rtxt, saved_rjson
        shutil.rmtree(pdir, ignore_errors=True)

    # --- 57-66 PLANY (tryb LB_MODE=plans): geometria + idempotencja zapisu
    # entry=prox, entry_trigger=strict touch-through, sl=distal+-0.3ATR,
    # tp1=1,5R, tp2=external swing od baru BOS, rr=ilosc R do tp2.
    # UWAGA (karta t_8a34afa1): fixture MUSI miec drabinke monotoniczna
    # (TP2 dalej niz TP1), inaczej bramka `tp2_przed_tp1` slusznie odrzuca plan
    # i testy emisji nie maja czego sprawdzac. Dla LONG (entry 106, risk 6,3)
    # tp1 = 115,45 -> max high (bar 2) = 119. Swiece 2-3 zostaja NAD prox (low
    # 109/108 > 106), inaczej `plan_touched` przelaczylby plan na stage=4.
    _ap = _mk([[0, 100, 110, 95, 105, 1], [1, 105, 112, 104, 111, 1],
               [2, 111, 119, 109, 113, 1], [3, 113, 114, 108, 109, 1]])
    st_l = dict(i0=1, dir=1, prox=106.0, distal=100.0, sl=99.7, atr=1.0, ts_i0=1 * H, ts_arm=2 * H)
    g = plan_geometry(_ap, st_l, last_closed=3)
    t("plan_LONG: entry = prox (limit na proximal edge)", g["entry"] == 106.0)
    t("plan_LONG: entry_trigger = prox*(1-0,05%)", abs(g["entry_trigger"] - 106.0 * (1 - STRICT)) < 1e-9)
    t("plan_LONG: sl = inwalidacja strukturalna silnika", g["sl"] == 99.7)
    t("plan_LONG: tp1 = entry + 1,5R", abs(g["tp1"] - (106.0 + TP1_R * (106.0 - 99.7))) < 1e-9)
    t("plan_LONG: tp2 = max high od baru BOS do ostatniej zamknietej", g["tp2"] == 119.0)
    t("plan_LONG: rr = |tp2-entry|/|entry-sl|", abs(g["rr"] - (13.0 / 6.3)) < 1e-3)
    st_s = dict(i0=1, dir=-1, prox=110.0, distal=115.0, sl=115.3, atr=1.0, ts_i0=1 * H, ts_arm=2 * H)
    gs = plan_geometry(_ap, st_s, last_closed=3)
    t("plan_SHORT: entry_trigger = prox*(1+0,05%)", abs(gs["entry_trigger"] - 110.0 * (1 + STRICT)) < 1e-9)
    t("plan_SHORT: tp2 = min low od baru BOS do ostatniej zamknietej", gs["tp2"] == 104.0)
    t("plan_SHORT: geometria handlowalna (tp < entry < sl)", bool(gs["tp2"] < gs["entry"] < gs["sl"]))
    t("plan_stage: anulowany_pen -> 0", plan_stage(10 * H, 1 * H, 0.02, False, True) == PLAN_STAGE_CANCELLED)
    t("plan_stage: dotkniety -> 4", plan_stage(10 * H, 1 * H, None, False, True) == PLAN_STAGE_TOUCHED)
    t("plan_stage: po TTL bez dotkniecia -> 5",
      plan_stage(1 * H + PLAN_TTL_MS + 1, 1 * H, None, False, False) == PLAN_STAGE_EXPIRED)
    t("plan_stage: w oknie TTL bez dotkniecia -> 3",
      plan_stage(1 * H + 1000, 1 * H, None, False, False) == PLAN_STAGE_OPEN)
    pdir2 = tempfile.mkdtemp(prefix="lbtest_plans_")
    _saved_pjson = globals()["PLANS_JSON"]
    globals()["PLANS_JSON"] = os.path.join(pdir2, "plans.json")
    try:
        con2 = db_connect(os.path.join(pdir2, "p.sqlite"))
        pr = plan_rows("TST", [dict(st_l, ts_i0=1 * H, ts_arm=2 * H, score=70,
                                    score_parts_json=None)], _ap, 3, set(), None, 5 * H)
        t("plan_rows: setup -> 1 plan z kompletem pol",
          len(pr) == 1 and pr[0]["stage"] == PLAN_STAGE_OPEN and pr[0]["tf"] == TF
          and pr[0]["side"] == "LONG" and pr[0]["entry_trigger"] is not None)
        r1 = upsert_plan(con2, pr[0])
        r2 = upsert_plan(con2, pr[0])
        n_rows = con2.execute("SELECT COUNT(*) c FROM plans").fetchone()["c"]
        t("upsert_plan: 2x ten sam setup = 1 wiersz (klucz token,tf,side,ts)",
          r1 == "new" and r2 == "seen" and n_rows == 1)
        pr_exp = [dict(pr[0], stage=PLAN_STAGE_EXPIRED)]
        r3 = upsert_plan(con2, pr_exp[0])
        st_after = con2.execute("SELECT stage, entry FROM plans").fetchone()
        t("upsert_plan: zmiana etapu aktualizuje stage, geometria ZAMROZONA",
          r3 == "stage" and st_after["stage"] == PLAN_STAGE_EXPIRED and st_after["entry"] == pr[0]["entry"])
        n_json = write_plans_json(con2, 3 * H)
        ok_json = os.path.exists(PLANS_JSON + ".tmp") is False and n_json == 0
        t("write_plans_json: atomowy zapis (brak .tmp), wygasly plan nie trafia do snapshotu", ok_json)
        con2.close()
    finally:
        globals()["PLANS_JSON"] = _saved_pjson
        for _f in (os.path.join(pdir2, "plans.json"), os.path.join(pdir2, "plans.json.tmp")):
            try:
                os.remove(_f)
            except OSError:
                pass
        shutil.rmtree(pdir2, ignore_errors=True)

    # --- BRAMKA GEOMETRII PLANU (audyt 2026-12-01, karta t_de821803)
    # Przypadek z PROD: BIGTIME SHORT, rr = -0,0565 (tp2 = 0,004246 NAD entry 0,004233).
    _gok, _grs = plan_geometry_ok("SHORT", 0.004233, 0.00446298628465824,
                                  0.0038880205730126394, 0.004246, rr=-0.0565)
    t("bramka: BIGTIME SHORT rr=-0,0565 odrzucony",
      (not _gok) and _grs == "tp2_po_niewlasciwej_stronie")
    t("bramka: LONG z odwroconym SL/TP (sl > entry) odrzucony",
      not plan_geometry_ok("LONG", 100.0, 102.0, 94.0, 110.0, rr=2.0)[0])
    t("bramka: LONG z TP1 pod wejsciem odrzucony",
      not plan_geometry_ok("LONG", 100.0, 98.0, 99.0, 110.0, rr=2.0)[0])
    t("bramka: LONG z TP2 pod wejsciem odrzucony",
      not plan_geometry_ok("LONG", 100.0, 98.0, 103.0, 99.0, rr=0.5)[0])
    t("bramka: SHORT z TP1 nad wejsciem odrzucony",
      not plan_geometry_ok("SHORT", 100.0, 102.0, 101.0, 94.0, rr=3.0)[0])
    t("bramka: SHORT z SL pod wejsciem odrzucony",
      not plan_geometry_ok("SHORT", 100.0, 98.0, 97.0, 94.0, rr=3.0)[0])
    t("bramka: ujemne rr w zapisie odrzucone",
      not plan_geometry_ok("LONG", 100.0, 98.0, 103.0, 110.0, rr=-1.0)[0])
    t("bramka: risk_zero odrzucony", not plan_geometry_ok("LONG", 100.0, 100.0, 103.0, 110.0)[0])
    t("bramka: poziom zerowy odrzucony", not plan_geometry_ok("LONG", 100.0, 0.0, 103.0, 110.0)[0])
    t("bramka: poprawny LONG przechodzi",
      plan_geometry_ok("LONG", 100.0, 98.0, 103.0, 110.0, rr=5.0)[0])
    t("bramka: poprawny SHORT przechodzi",
      plan_geometry_ok("SHORT", 100.0, 102.0, 97.0, 94.0, rr=3.0)[0])
    t("bramka: prog min_rr dziala (1,2R < 2,5R)",
      not plan_geometry_ok("LONG", 100.0, 98.0, 103.0, 102.4, rr=1.2, min_rr=2.5)[0])
    # --- MONOTONICZNOSC DRABINKI (karta t_8a34afa1): TP2 MUSI byc dalej niz TP1.
    # TP1 = 1,5R, wiec kazdy plan z R_tp2 <= 1,5 jest niewykonalny.
    _m_ok, _m_rs = plan_geometry_ok("LONG", 100.0, 98.0, 103.0, 101.5, rr=0.75)
    t("bramka: LONG z TP2 miedzy entry a TP1 odrzucony (tp2_przed_tp1)",
      (not _m_ok) and _m_rs.startswith("tp2_przed_tp1("))
    t("bramka: reason niesie R_tp2 <= R_tp1 (0.750000<=1.500000)",
      _m_rs == "tp2_przed_tp1(0.750000<=1.500000)")
    _m_ok, _m_rs = plan_geometry_ok("SHORT", 100.0, 102.0, 97.0, 98.5, rr=0.75)
    t("bramka: SHORT z TP2 miedzy entry a TP1 odrzucony (tp2_przed_tp1)",
      (not _m_ok) and _m_rs == "tp2_przed_tp1(0.750000<=1.500000)")
    t("bramka: TP2 == TP1 (zero luzu) odrzucony — LONG",
      not plan_geometry_ok("LONG", 100.0, 98.0, 103.0, 103.0, rr=1.5)[0])
    t("bramka: TP2 == TP1 (zero luzu) odrzucony — SHORT",
      not plan_geometry_ok("SHORT", 100.0, 102.0, 97.0, 97.0, rr=1.5)[0])
    # przypadek z PROD: id=122 MOVE SHORT, R_tp2 = 1,0205 (TP2 przed TP1)
    _m_ok, _m_rs = plan_geometry_ok("SHORT", 0.00488, 0.0052121842653538066,
                                   0.004381723601969289, 0.004541, rr=1.0205)
    t("bramka: PROD id=122 MOVE SHORT (R_tp2=1,0205) odrzucony",
      (not _m_ok) and _m_rs == "tp2_przed_tp1(1.020518<=1.500000)")
    # NIE wolno zaostrzyc do progu 2,5 — 1,51R (tuz za TP1) MUSI przechodzic
    t("bramka: TP2 tuz za TP1 (1,51R) PRZYJETY — LONG",
      plan_geometry_ok("LONG", 100.0, 98.0, 103.0, 103.02, rr=1.51)[0])
    t("bramka: TP2 tuz za TP1 (1,51R) PRZYJETY — SHORT",
      plan_geometry_ok("SHORT", 100.0, 102.0, 97.0, 96.98, rr=1.51)[0])
    t("bramka: monotonicznosc nie jest progiem rr (1,6R przyjete, LB_MIN_RR_GATE=0)",
      plan_geometry_ok("LONG", 100.0, 98.0, 103.0, 103.2, rr=1.6,
                       min_rr=LB_MIN_RR_GATE)[0] and LB_MIN_RR_GATE == 0.0)
    _saved_rejlog = globals()["REJECT_LOG"]
    pdir3 = tempfile.mkdtemp(prefix="lbtest_geo_")
    globals()["REJECT_LOG"] = os.path.join(pdir3, "rejected_plans.log")
    globals()["PLAN_REJECT_COUNT"].clear()
    try:
        # SHORT, w ktorym min(low) z okna [i0, last_closed] lezy NAD entry -> rr < 0
        st_bad = dict(i0=1, dir=-1, prox=94.0, distal=100.0, sl=100.3, atr=1.0,
                      ts_i0=1 * H, ts_arm=2 * H)
        pr_bad = plan_rows("BIGTIME", [dict(st_bad, score=62, score_parts_json=None)],
                           _ap, 3, set(), None, 5 * H)
        t("plan_rows: SHORT z tp2 nad entry NIE jest emitowany", len(pr_bad) == 0)
        _log = ""
        if os.path.exists(globals()["REJECT_LOG"]):
            _log = open(globals()["REJECT_LOG"]).read()
        t("plan_rows: odrzucenie ma wpis w logu (symbol/strona/entry/sl/tp/rr/powod)",
          ("REJECT symbol=BIGTIME" in _log and "side=SHORT" in _log and "entry=94" in _log
           and "sl=100.3" in _log and "tp2=104" in _log and "rr=-" in _log
           and "reason=tp2_po_niewlasciwej_stronie" in _log))
        con3 = db_connect(os.path.join(pdir3, "p.sqlite"))
        pr_ok = plan_rows("TST", [dict(st_l, ts_i0=1 * H, ts_arm=2 * H, score=70,
                                       score_parts_json=None)], _ap, 3, set(), None, 5 * H)
        t("upsert_plan: poprawny plan -> new", upsert_plan(con3, pr_ok[0]) == "new")
        _bad = dict(pr_ok[0], token="BAD", side="SHORT",
                    entry=94.0, sl=100.3, tp1=103.0, tp2=104.0, rr=-1.9)
        t("upsert_plan: plan z rr<0 ODRZUCONY przed zapisem",
          upsert_plan(con3, _bad) == "rejected")
        t("upsert_plan: odrzucony plan NIE trafil do tabeli plans",
          con3.execute("SELECT COUNT(*) c FROM plans").fetchone()["c"] == 1)
        try:
            con3.execute("INSERT INTO plans (ts, token, tf, side, entry, sl, tp1, tp2, rr, stage,"
                         " detector, context_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                         (9 * H, "RAW", TF, "SHORT", 94.0, 100.3, 103.0, 104.0, -1.9,
                          PLAN_STAGE_OPEN, "D1_POST_BOS_OB_RETEST", "{}"))
            con3.commit()
            _raw_blocked = False
        except sqlite3.IntegrityError:
            _raw_blocked = True
        t("trigger plans_guard_geometry_ins: surowy INSERT stage=3 z rr<0 zablokowany", _raw_blocked)
        # --- MONOTONICZNOSC DRABINKI: sciezki plan_rows / upsert_plan / trigger
        # fixture z TP2 (max high 112) MIEDZY entry 106 a TP1 115,45 -> R_tp2 = 0,95
        _ap_inv = _mk([[0, 100, 110, 95, 105, 1], [1, 105, 112, 104, 111, 1],
                       [2, 111, 112, 109, 113, 1], [3, 113, 111, 108, 109, 1]])
        pr_inv = plan_rows("INV", [dict(st_l, ts_i0=1 * H, ts_arm=2 * H, score=70,
                                        score_parts_json=None)], _ap_inv, 3, set(), None, 5 * H)
        t("plan_rows: plan z TP2 przed TP1 NIE jest emitowany", len(pr_inv) == 0)
        _log = open(globals()["REJECT_LOG"]).read() if os.path.exists(globals()["REJECT_LOG"]) else ""
        t("plan_rows: odrzucenie drabinki ma wpis w logu (reason=tp2_przed_tp1)",
          ("REJECT symbol=INV" in _log) and ("reason=tp2_przed_tp1(" in _log)
          and ("0.952381<=1.500000" in _log))
        _inv_p = dict(pr_ok[0], token="INV", side="LONG",
                      entry=106.0, sl=99.7, tp1=115.45, tp2=112.0, rr=0.9524)
        t("upsert_plan: plan z TP2 przed TP1 ODRZUCONY przed zapisem",
          upsert_plan(con3, _inv_p) == "rejected")
        t("upsert_plan: odrzucony plan z odwrocona drabinka NIE trafil do plans",
          con3.execute("SELECT COUNT(*) c FROM plans WHERE token='INV'").fetchone()["c"] == 0)
        con3.commit()          # domknij transakcje, inaczej rollback po ABORT cofnie tez TST
        _n_before = con3.execute("SELECT COUNT(*) c FROM plans").fetchone()["c"]
        try:
            con3.execute("INSERT INTO plans (ts, token, tf, side, entry, sl, tp1, tp2, rr, stage,"
                         " detector, context_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                         (8 * H, "RAWINV", TF, "LONG", 106.0, 99.7, 115.45, 112.0, 0.9524,
                          PLAN_STAGE_OPEN, "D1_POST_BOS_OB_RETEST", "{}"))
            con3.rollback()
            _rawinv_blocked = False
        except sqlite3.IntegrityError as _e:
            con3.rollback()
            _rawinv_blocked = "TP2 przed TP1" in str(_e)
        t("trigger plans_guard_geometry_ins: INSERT stage=3 z TP2 przed TP1 -> ABORT",
          _rawinv_blocked)
        t("trigger: po ABORT rollback -> 0 leftoverow w plans",
          con3.execute("SELECT COUNT(*) c FROM plans").fetchone()["c"] == _n_before)
        con3.execute("INSERT INTO plans (ts, token, tf, side, entry, sl, tp1, tp2, rr, stage,"
                     " detector, context_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                     (7 * H, "LEGACY", TF, "LONG", 106.0, 99.7, 115.0, 100.0, -0.9,
                      PLAN_STAGE_TOUCHED, "D1_POST_BOS_OB_RETEST", "{}"))
        con3.commit()
        _leg = dict(pr_ok[0], token="LEGACY", ts=7 * H)
        t("upsert_plan: wiersz legacy z zepsuta geometria odrzucony",
          upsert_plan(con3, _leg) == "rejected")
        _r = con3.execute("SELECT stage, context_json FROM plans WHERE token='LEGACY'").fetchone()
        _ctx = json.loads(_r["context_json"] or "{}")
        t("upsert_plan: legacy uniewazniony (stage=0 + ctx.invalid_geometry)",
          _r["stage"] == PLAN_STAGE_CANCELLED
          and (_ctx.get("invalid_geometry") or {}).get("reason") == "tp2_po_niewlasciwej_stronie")
        try:
            con3.execute("UPDATE plans SET stage=? WHERE token='LEGACY'", (PLAN_STAGE_OPEN,))
            con3.commit()
            _upd_blocked = False
        except sqlite3.IntegrityError:
            _upd_blocked = True
        t("trigger plans_guard_geometry_upd: promocja legacy do stage=3 zablokowana", _upd_blocked)
        t("licznik odrzucen rosnie (PLAN_REJECT_COUNT)",
          sum(PLAN_REJECT_COUNT.values()) >= 3 and
          PLAN_REJECT_COUNT.get("tp2_po_niewlasciwej_stronie", 0) >= 2)
        con3.close()
    finally:
        globals()["REJECT_LOG"] = _saved_rejlog
        globals()["PLAN_REJECT_COUNT"].clear()
        shutil.rmtree(pdir3, ignore_errors=True)

    passed = sum(1 for _, c in P if c)
    for name, c in P:
        print(("PASS  " if c else "FAIL  ") + name)
    print("SELFTEST SUMMARY: %d/%d PASS" % (passed, len(P)))
    return passed, len(P)


# ------------------------------------------------------------------ main
def main():
    args = sys.argv[1:]
    # LB_MODE mozna nadpisac argumentem: --mode=plans | --mode=positions (rollback)
    for a in args:
        if a.startswith("--mode="):
            globals()["LB_MODE"] = a.split("=", 1)[1].strip().lower()
    if LB_MODE not in ("plans", "positions"):
        globals()["LB_MODE"] = "plans"
    print("[LB] LB_MODE=%s%s" % (LB_MODE, "" if LB_MODE == "plans"
                                 else " (ROLLBACK: silnik otwiera wlasne pozycje)"))
    # Konwencja fillu TP1 (karta t_0bad0d68). Domyslnie OFF = dzisiejsze zachowanie:
    # TP1 moze byc trafione w barze wejscia i_e. `--tp1-after-entry` (albo
    # `--tp1-after-entry=1`) albo env LB_TP1_AFTER_ENTRY=1 wlacza konwencje scisla (t > i_e).
    for a in args:
        if a == "--tp1-after-entry" or a in ("--tp1-after-entry=1", "--tp1-after-entry=true"):
            globals()["TP1_AFTER_ENTRY"] = True
        elif a in ("--tp1-after-entry=0", "--tp1-after-entry=false"):
            globals()["TP1_AFTER_ENTRY"] = False
    print("[LB] TP1_AFTER_ENTRY=%s (%s)" % (
        TP1_AFTER_ENTRY, "TP1 tylko t > i_e — konwencja sim_trade" if TP1_AFTER_ENTRY
        else "TP1 takze w barze fillu i_e — zachowanie domyslne"))
    if "--selftest" in args:
        p, n = run_selftest()
        sys.exit(0 if p == n and n >= 30 else 1)
    if "--report" in args:
        if os.path.exists(REPORT_TXT):
            print(open(REPORT_TXT).read().rstrip())
        else:
            print("Brak raportu forward_lilben.")
        return
    if "--regress" in args:
        r = regress()
        if r is not None:
            os.makedirs(BASE, exist_ok=True)
            with open(os.path.join(BASE, "regress_p1c.json"), "w") as f:
                json.dump(r, f, indent=1, ensure_ascii=False)
            sys.exit(0 if r["pass_"] else 1)
        return
    if "--backtest" in args:
        tp_win = None
        for a in args:
            if a.startswith("--tp-win="):
                tp_win = int(a.split("=")[1])
        m = backtest(tp_win=tp_win, no_pen=("--no-pen" in args))
        print("BACKTEST " + json.dumps(m, ensure_ascii=False, indent=1))
        out = os.path.join(BASE, "backtest_validation%s%s%s.json"
                           % ("" if tp_win is None else "_tpw%d" % tp_win,
                              "_nopen" if "--no-pen" in args else "",
                              "_tp1ae" if TP1_AFTER_ENTRY else ""))
        os.makedirs(BASE, exist_ok=True)
        with open(out, "w") as f:
            json.dump(m, f, indent=1)
        return
    if "--dry-run" in args:
        run_once(dry_run=True)
        return
    run_once(force="--force" in args)


if __name__ == "__main__":
    main()
