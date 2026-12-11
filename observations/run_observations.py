#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run_observations.py — JOB sekcji OBSERWACJE (SPEC-OBSERWACJE-FEED §1-§4).

Przebieg:
  1) INGEST — JEDNO wejscie: tabela `candidates` triage (run_id = MAX(run_id)),
     fallback na stare `signals`. Zrodlo Lil Bena i kontekst rynkowy NIE sa
     osobnymi wejsciami (karta t_b9bdc077 §1). Z kazdego kandydata powstaje obserwacja:
        etap 3-4 -> kind='struktura',  etap 5-6 -> kind='propozycja',
        alert T2  -> kind='alert'.
     Dedup per (token, tf, direction, stage) + cooldown (§2 zakres 3).
  2) RESOLVE — automatyczne rozliczenie (§4): tp / sl / invalidacja /
     wygasla_ttl (TTL w GODZINACH per typ) / nierozstrzygnieta.
     Zapis w obs_outcome_log (czym rozliczono).
  3) PAPER (--paper) — paper executor: obserwacje T2 otwieraja i prowadza
     pozycje w tabeli `paper_positions` (schema_paper.sql). Domyslnie
     WYLACZONY: PAPER_AUTOTRADE=off.

ZERO zmian w silnikach — tylko odczyt ich baz. ZERO alertow Telegram.
Uzycie:
  python3 run_observations.py --ingest      # tylko nowe obserwacje
  python3 run_observations.py --resolve     # tylko rozliczanie
  python3 run_observations.py --paper       # tylko paper executor
  python3 run_observations.py               # ingest + resolve
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import observations_core as OC
import observations_db as ODB
import observations_sources as SRC
import plan_core as PC
try:                      # karta t_377b1b37: wlasciciel decyzji PO otwarciu
    import position_manager as PM
except Exception:                                        # noqa: BLE001
    PM = None

try:                       # C2: zamrazanie planu rozliczonych
    import plan_ingest as PING
except Exception:          # pragma: no cover
    PING = None

HL_INFO = "https://api.hyperliquid.xyz/info"

TF_MS = {"15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "2h": 7_200_000,
         "3h": 10_800_000, "4h": 14_400_000, "8h": 28_800_000,
         # karta t_e0044da5: silnik ichimoku_rsi skanuje 1w (CONFIG tfs:
         # 1w/1d/3h/1h) i triage oddaje kandydatow 1w. Brak tego wpisu
         # wyrzucal CALY TF 1w w `ingest` (tf not in TF_MS) i blokowal jego
         # rozliczanie w `resolve`. 1w = 7 dni = 168 h.
         "1d": 86_400_000, "1w": 604_800_000}

LOOKBACK_H = 72          # jak daleko siegamy w historie silnikow
COOLDOWN_H = OC.COOLDOWN_H
# Limit okna rozliczania swiecami. ZMIERZONE 30.11.2026: przy 400 "czolo"
# kolejki (ORDER BY ts ASC) zapychalo sie wierszami, ktore LEGALNIE czekaja
# (n_bars < TTL_BARS i dane biezace -> is_final=False), wiec wiersze z dalej
# w kolejce nigdy nie byly odwiedzane: 140 obserwacji majacych juz 40 barow
# wisialo jako 'nowa' tygodniami. Pelny skan 1213 wierszy = 3,5 s (swiece z
# dysku, cache per (token,tf)); limit zostaje jako bezpiecznik pamieci.
MAX_RESOLVE = 5000       # okno na przebieg (swiece z dysku; HL osobno limitowany)
HL_MAX_CALLS = 25        # max zapytan HL na przebieg (limity rate)
HL_MIN_INTERVAL = 0.9    # minimalny odstep miedzy zapytaniami HL (s)

# HL candleSnapshot obsluguje tylko czestotliwosci: 1m 3m 5m 15m 30m 1h
# 2h 4h 8h 12h 1d 3d 1w 1M. Reszta (np. 3h) mapujemy na 1h i resamplujemy.
HL_TF_MAP = {"3h": "1h", "4h": "4h", "2h": "2h"}
HL_TF_BUCKET_H = {"3h": 3, "2h": 2, "4h": 4}


def log(msg):
    print("[obs] %s" % msg, flush=True)


# ------------------------------------------------------------------ uniwersum
UNIVERSE_PATH = os.environ.get("HL_UNIVERSE", os.path.join(DATA_ROOT, "universe.json"))
# Karta t_92d2092f: metadane per token (max_leverage, min_notional, isolated).
# Zrodlo: <DATA_DIR>/universe_meta.json (server.js refreshUniverse, 1 h).
UNIVERSE_META_PATH = os.environ.get("HL_UNIVERSE_META", os.path.join(DATA_ROOT, "universe_meta.json"))
_UNI_META_CACHE = {"mt": None, "data": None}


def universe_meta():
    """Metadane HL per token: {TOKEN: {max_leverage, min_notional, ...}}.

    Plik generuje server.js (refreshUniverse) z API HL. Brak pliku => pusty
    dict (obserwacje leca dalej, brak limity w kontekście zamiast awarii).
    """
    try:
        mt = os.path.getmtime(UNIVERSE_META_PATH)
    except Exception:
        return {}
    if _UNI_META_CACHE["data"] is not None and _UNI_META_CACHE["mt"] == mt:
        return _UNI_META_CACHE["data"]
    try:
        with open(UNIVERSE_META_PATH) as f:
            raw = json.load(f)
        data = raw.get("tokens") if isinstance(raw, dict) else None
        data = data if isinstance(data, dict) else {}
    except Exception:
        data = {}
    _UNI_META_CACHE["mt"] = mt
    _UNI_META_CACHE["data"] = data
    return data


def universe_token_meta(tok):
    """Metadane jednego tokenu ({} gdy brak)."""
    v = universe_meta().get(str(tok or ""))
    return v if isinstance(v, dict) else {}
API_BASE = os.environ.get("HL_API_BASE", "http://127.0.0.1:54450")


def active_universe():
    """Aktywne uniwersum: universe.json -> GET /tokens (JEDNO zrodlo prawdy).

    Straznik warstwy obserwacji (decyzja PM 2026-11-29): kandydaci z tokenow spoza
    aktywnego uniwersum nie sa przyjmowani. Brak obu zrodel = RuntimeError —
    zadnego cichego skanu katalogow jako uniwersum.
    """
    errs = []
    try:
        with open(UNIVERSE_PATH) as f:
            raw = json.load(f)
        if isinstance(raw, dict):
            raw = raw.get("tokens") or raw.get("universe") or raw.get("list") or []
        toks = {str(t).strip() for t in raw if str(t).strip()}
        if toks:
            return toks, "universe.json:%s" % UNIVERSE_PATH
        errs.append("%s (pusta lista)" % UNIVERSE_PATH)
    except Exception as e:                                     # noqa: BLE001
        errs.append("%s (%s)" % (UNIVERSE_PATH, e))
    try:
        with urllib.request.urlopen(API_BASE + "/tokens", timeout=20) as r:
            raw = json.loads(r.read().decode())
        toks = {str(t).strip() for t in raw if str(t).strip()} if isinstance(raw, list) else set()
        if toks:
            return toks, "api:%s/tokens" % API_BASE
        errs.append("/tokens (pusta lista)")
    except Exception as e:                                     # noqa: BLE001
        errs.append("/tokens (%s)" % e)
    raise RuntimeError("brak zrodla uniwersum (skan katalogow zakazany): %s" % "; ".join(errs))


# ------------------------------------------------------------------ candles
def http_json(url, timeout=45, retries=3, post_body=None):
    last = None
    for attempt in range(retries):
        try:
            if post_body is None:
                raw = urllib.request.urlopen(url, timeout=timeout).read()
            else:
                req = urllib.request.Request(
                    url, data=json.dumps(post_body).encode(),
                    headers={"Content-Type": "application/json"})
                raw = urllib.request.urlopen(req, timeout=timeout).read()
            return json.loads(raw.decode())
        except urllib.error.HTTPError as e:
            last = e
            # 422 = zly request (np. interwal 3h) — powtarzanie nie pomoże
            if e.code in (400, 422):
                break
            time.sleep(0.6 * (2 ** attempt))
        except Exception as e:
            last = e
            time.sleep(0.6 * (2 ** attempt))
    log("http %s: %s" % (url.split("?")[0], last))
    return None


def hl_candles(token, tf, start_ms, end_ms):
    """Swiece HL w formacie [ts, o, h, l, c, v] (ms) od start_ms.

    HL candleSnapshot wymaga interwału z jego własnej listy (3h nie istnieje →
    mapujemy na 1h i resamplujemy lokalnie). Zwraca listę pustą przy błędzie.
    """
    src_tf = HL_TF_MAP.get(tf, tf)
    d = http_json(HL_INFO, timeout=45, post_body={
        "type": "candleSnapshot",
        "req": {"coin": token, "interval": src_tf,
                "startTime": int(start_ms), "endTime": int(end_ms)}})
    if not isinstance(d, list):
        return []
    out = []
    for x in d:
        try:
            out.append([int(x["t"]), float(x["o"]), float(x["h"]),
                        float(x["l"]), float(x["c"]), float(x.get("v") or 0)])
        except (KeyError, TypeError, ValueError):
            continue
    out.sort(key=lambda r: r[0])
    bucket_h = HL_TF_BUCKET_H.get(tf)
    if bucket_h and bucket_h != 1:
        out = _resample_bars(out, bucket_h)
    return out


def _resample_bars(bars, hours):
    """Swiece 1h -> Nh w kubelkach UTC (pelne kubelki, bez przecieku)."""
    import numpy as np
    if not bars:
        return []
    a = np.array(bars, dtype=np.float64)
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
    return [[int(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4]),
             float(r[5])] for r in np.column_stack([ts, op, hi, lo, cl, vo])]


# --------------------------------------------------------------- struktura
_CTX_CACHE = {}


def context_cached(token, tf, side):
    """Cache kontekstu strukturalnego per (token, tf, side) — kontekst liczony
    z 700 swiec jest kosztowny, a w jednym przebiegu liczymy ten sam token
    wielokrotnie (etap 3/4/5/6 tego samego setupu)."""
    k = (str(token).upper(), tf, str(side).upper())
    if k not in _CTX_CACHE:
        try:
            _CTX_CACHE[k] = SRC.context_for(token, tf, side) or {}
        except Exception:
            _CTX_CACHE[k] = {}
    return _CTX_CACHE[k]


# Karta t_548383e4 pkt 2: TRIAGE OCENIA, NIE HANDLUJE.
# Kontekst, ktory dostaje ocena triage'a, nie moze zawierac geometrii trade'u
# (`plan.entry/sl/tp1/tp2`) — inaczej triage jest rozliczany jak pozycja
# (zmierzone 03.12: `plan.sl` w 2641 obserwacjach, w tym PLAN/T0/T1).
# Geometria NIE jest kasowana bezpowrotnie: przenosimy ja do `eval_geom`,
# bo `resolve()` (kalibracja) liczy z niej outcome. Roznica jest semantyczna
# i widoczna w danych: `plan.*` = decyzja handlowa (tylko T2), `eval_geom` =
# material pomiarowy oceny, a `nie_trade=True` mowi wprost, ze wiersz nie
# jest pozycja. Bramka wejscia paper i tak stoi na `$.tier`, wiec T0/T1 nie
# otworza pozycji — to zabezpieczenie przed "drugim zyciem" geometrii.
TRADE_GEOM_KEYS = ("entry", "sl", "tp1", "tp2", "tp", "entry_trigger", "rr")


def _strip_trade_geom(ctx, tier=None):
    """Zdejmuje geometrie trade'u z kontekstu oceny (wiersze poza T2).

    Idempotentna: drugie wywolanie nic nie zmienia. Zwraca TEN SAM dict
    (modyfikacja w miejscu), zeby nie gubic referencji w petli ingestu.
    """
    if not isinstance(ctx, dict):
        return ctx
    t = str(tier if tier is not None else ctx.get("tier") or "").strip().upper()
    if t == PAPER_TIER:
        # T2 to JEDYNY wiersz, ktory jest decyzja handlowa. `build_context()`
        # wola strip ZANIM zna tier kandydata, wiec geometria moze juz siedziec
        # w `eval_geom` — dla T2 PRZYWRACAMY ja do `plan` (inaczej paper nie
        # mialby z czego otworzyc pozycji: `_paper_levels` czyta `ctx["plan"]`).
        ev = ctx.get("eval_geom")
        if isinstance(ev, dict) and ev:
            plan = ctx.get("plan")
            if not isinstance(plan, dict):
                plan = {}
            for k, v in ev.items():
                plan.setdefault(k, v)
            ctx["plan"] = plan
        ctx.pop("nie_trade", None)
        ctx.pop("eval_geom", None)
        return ctx
    ev = ctx.get("eval_geom")
    if not isinstance(ev, dict):
        ev = {}
    plan = ctx.get("plan")
    if isinstance(plan, dict) and plan:
        for k in TRADE_GEOM_KEYS:
            if k in plan:
                ev[k] = plan.pop(k)
    if ev:
        ctx["eval_geom"] = ev
    ctx["nie_trade"] = True
    return ctx


def build_context(cand):
    """Buduje context_json (§1) z kontekstu strukturalnego + danych zrodla."""
    tok = cand.get("token")
    tf = cand.get("tf")
    side = cand.get("direction") or "LONG"
    ctx = context_cached(tok, tf, side) if tf in TF_MS else None
    ctx = ctx or {}
    lv = cand.get("levels") or {}
    if not isinstance(lv, dict):
        lv = {}

    # Geometria planu z triage (karta t_9ca05076 §B): poziomy z `plan_log`
    # maja PIERWSZENSTWO przed geometria POI (distal/proximal) — dla T2 to
    # jedyne zrodlo poziomow. `entry` = poziom wariantu zaakceptowanego
    # (V2 = tenkan), `entry_trigger` = trigger aktywacji V1 (kijun / min low 9).
    plan = lv if lv.get("state") or lv.get("entry") else {}
    # Z4 (decyzja PAPER-T2 30.11.2026): `plan.state` z silnika ('WAIT') NIE
    # jest stanem planu ze slownika PLAN_STATES. Do gornego `plan_state`
    # (czytane przez API/UI: observationsRoutes.js) idzie wartosc zmapowana
    # (WAIT->CZEKA); surowy stan silnika zostaje w `plan.state` (tej sciezki
    # uzywa selekcja paper: json_extract(...,'$.plan.state')='WAIT') oraz
    # w `plan.engine_state` (audyt). Kopia, zeby nie zmieniac danych zrodla.
    engine_state = plan.get("state") if isinstance(plan, dict) else None
    if isinstance(plan, dict) and plan:
        plan = dict(plan)
        plan["engine_state"] = engine_state
    entry = lv.get("entry") or ctx.get("entry")
    sl = lv.get("sl") or ctx.get("sl")
    tp = lv.get("tp") or lv.get("tp1") or ctx.get("tp")
    rr = lv.get("rr") or ctx.get("rr")
    if rr is None and entry and sl and tp:
        try:
            risk = abs(float(entry) - float(sl))
            if risk > 0:
                d = 1.0 if str(side).upper() == "LONG" else -1.0
                rr = round(abs(float(tp) - float(entry)) * d / risk, 3)
        except (TypeError, ValueError):
            rr = None

    missing = list(ctx.get("missing") or [])
    if not missing and cand.get("missing_text"):
        missing = [m.strip() for m in str(cand["missing_text"]).split("|")
                   if m.strip()]

    # Karta t_92d2092f: limity instrumentu w kontekście obserwacji
    # (max_leverage do sizingu, min_notional — order ponizej = odrzucony).
    umeta = universe_token_meta(tok)
    out = {
        "max_leverage": umeta.get("max_leverage"),
        "min_notional": umeta.get("min_notional"),
        "zone_low": ctx.get("zone_low"),
        "zone_high": ctx.get("zone_high"),
        "width_atr": ctx.get("width_atr"),
        "unmitigated": ctx.get("unmitigated"),
        "sweep": ctx.get("sweep"),
        "reclaim": ctx.get("reclaim"),
        "retrace": ctx.get("retrace"),
        "bos_age": ctx.get("bos_age"),
        "has_bos": ctx.get("has_bos"),
        "htf": ctx.get("htf"),
        "entry": entry,
        "sl": sl,
        "tp": tp,
        "rr": rr,
        # --- pola planu z triage (karta t_9ca05076 §B) ---
        # `plan` = komplet geometrii (entry V2, entry_trigger V1, sl, tp1, tp2,
        # variant, rr, state, plan_ts, plan_expires_ts). Paper czyta wejscie
        # z `plan.entry`, a aktywacje z `plan.entry_trigger`.
        "plan": plan or None,
        "entry_trigger": lv.get("entry_trigger"),
        "tp1": lv.get("tp1") or tp,
        "tp2": lv.get("tp2"),
        "plan_state": PC.normalize_state(engine_state),
        "plan_variant": lv.get("variant"),
        "plan_ts": lv.get("plan_ts"),
        "plan_expires_ts": lv.get("plan_expires_ts"),
        "plan_rr": lv.get("rr"),
        "plan_run_id": lv.get("plan_run_id"),
        # --- warstwy OPISOWE z triage (D1+D3, karta t_41159f34) ---
        # `levels` = poziomy/pivoty z time_levels (przeniesione przez triage),
        # `divergence` = dywergencja RSI z ichi-rsi (rsi_div_kind).
        # Zero liczenia lokalnego — to sa dane wejsciowe, nie wynik.
        "levels": cand.get("triage_levels") or None,
        "divergence": cand.get("divergence"),
        "divergence_by_tf": cand.get("divergence_by_tf"),
        "rsi_1d": cand.get("rsi_1d"),
        "missing": missing,
        "variant": cand.get("variant"),
        "entry_variant": ctx.get("entry_variant"),
        "detector": cand.get("detector"),
        "engine": cand.get("engine") or cand.get("src", "").split(":")[0],
        "cand_kind": cand.get("cand_kind"),
        "tier": cand.get("tier"),
        # Pola triage przenoszone do kontekstu obserwacji (karta t_2b8f0392):
        # `score_q`/`sector_z`/`sector_flow` z `candidates.context`.
        "score_q": cand.get("score_q"),
        "sector_z": cand.get("sector_z"),
        "sector_flow": cand.get("sector_flow"),
        "layers": cand.get("layers"),
        "context_score": cand.get("context_score"),
        "sl_atr": cand.get("sl_atr"),
        "atr": ctx.get("atr"),
        "distal": ctx.get("distal"),
        "proximal": ctx.get("proximal"),
        "has_structure": bool(ctx),
    }
    if cand.get("market"):
        out["market"] = cand["market"]
    # --- sanity geometrii TP/SL (karta t_75f566f6) ---------------------
    # TP dalej niz MAX_TP_MULT*ATR(tf) jest PRZYTNIANY do limitu (warning
    # "TP przyciete (ATR)"), SL szerszy niz MAX_SL_PCT -> warning "SL za
    # szeroki" (SL nie jest przycinany). RR liczony PO sanity.
    try:
        import geometry_sanity as GS
        GS.apply_to_observation_context(out, {"tf": tf, "direction": side})
    except Exception as e:      # sanity NIE moze wywrocic zapisu obserwacji
        print("[obs] sanity geometrii pominieta (%s %s): %s"
              % (tok, tf, e), file=sys.stderr)
    # Karta t_548383e4 pkt 2: poza T2 kontekst NIE niesie geometrii trade'u.
    # Tier moze byc jeszcze nieustawiony (ingest nadpisze go z kandydata) —
    # wtedy traktujemy wiersz jak "nie-T2" i stripujemy; petla ingestu wola
    # funkcje JESZCZE RAZ po `enforce_geom_tier()` (degradacja T2->T0).
    _strip_trade_geom(out, out.get("tier"))
    return out


# ------------------------------------------------------------------- ingest
# Kursor nowego wejscia (tabela `candidates`), osobny od starego kursora
# `triage` (signals.id). Dwa rozne liczniki NIE moga dzielic jednego klucza.
CURSOR_CAND = "triage_cand"
CURSOR_SIGNALS = "triage"


def _triage_cursor(con):
    """(klucz kursora, wartosc) dla aktualnego trybu zrodla triage.

    Tryb 'candidates' (nowe wejscie): kursor po `candidates.id`. Pierwsze
    uruchomienie ustawia baseline na MAX(candidates.id) — inaczej ingest
    wciagnalby 500+ historycznych kandydatow naraz.
    Tryb 'signals' (fallback): stary kursor po `signals.id`.
    """
    mode = SRC.triage_mode()
    if mode != "candidates":
        return CURSOR_SIGNALS, int(ODB.get_cursor(con, CURSOR_SIGNALS) or 0)
    cur = int(ODB.get_cursor(con, CURSOR_CAND) or 0)
    if cur <= 0:
        base = int(SRC.triage_max_candidate_id() or 0)
        if base > 0:
            ODB.set_cursor(con, CURSOR_CAND, base)
            log("ingest: baseline kursora %s=%d (historia kandydatow nie jest "
                "wciagana)" % (CURSOR_CAND, base))
        cur = base
    return CURSOR_CAND, cur


def ingest(con, now_ms):
    """JEDNO wejscie: triage_candidates (tabela `candidates`).

    Zrodla Lil Bena i kontekstu rynkowego zostaly usuniete z tego joba —
    obserwacje maja jedno wejscie (karta t_b9bdc077 §1). Martwy kod zrodel
    (czytniki Ichimoku/RSI, Lil Ben, kontekst rynkowy) nie istnieje juz w
    observations_sources.py — bramka DoD to grep po tych nazwach = 0.
    """
    created, skipped = 0, 0
    skipped_universe = 0
    skipped_isolated = 0
    # Karta t_e0044da5: kandydat odpada na bramce TF — liczymy to PER TF i
    # logujemy. Wczesniej "pominieto 401" nie mowilo, ze w tej liczbie
    # siedzial CALY TF 1w (silnik skanuje 1w, a mapa TF go nie znala).
    skipped_tf = {}
    uni, uni_src = active_universe()
    # kursor zapisywany jest PO przetworzeniu (przerwanie w trakcie nie moze
    # zgubic obserwacji — kursor bylby wtedy za daleko)
    cur_key, cur = _triage_cursor(con)
    sources, last = SRC.triage_candidates(cur)
    log("ingest: zrodlo triage (%s), kursor=%d, kandydatow=%d"
        % (cur_key, cur, len(sources)))

    for cand in sources:
        # token z silnika ma byc zachowany 1:1 (HIP-3: kSHIB, nie KSHIB)
        tok = str(cand.get("token") or "").strip()
        tf = cand.get("tf") or "1h"
        side = str(cand.get("direction") or "LONG").upper()
        if not tok or tf not in TF_MS:
            skipped += 1
            skipped_tf[tf or "?"] = skipped_tf.get(tf or "?", 0) + 1
            continue
        if tok.upper() == "MARKET":
            tok = "MARKET"
        elif tok not in uni:
            # Straznik uniwersum: token spoza universe.json nie wchodzi do obserwacji.
            skipped_universe += 1
            print("[obs] GUARD: pominiety kandydat spoza uniwersum: %s (%s, zrodlo %s)"
                  % (tok, cand.get("source") or "engine", uni_src), file=sys.stderr)
            continue
        elif universe_token_meta(tok).get("only_isolated"):
            # Token strictIsolated: inna formula marginesu (tylko isolated) —
            # sizing cross-marginowy nie moze go obsluzyc (karta t_92d2092f).
            skipped_isolated += 1
            print("[obs] GUARD: pominiety token isolated-only: %s (%s)"
                  % (tok, cand.get("source") or "engine"), file=sys.stderr)
            continue
        ctx = build_context(cand)
        # etap struktury w chwili wpisu = etap z odczytu kontekstu (tego
        # samego co pokazujemy w wierszu: poziomy, brakuje). stage_hint
        # z silnika jest tylko zastepczy, gdy kontekstu nie udalo sie odczytac.
        stage = ctx.get("stage") or cand.get("stage_hint") or 0
        try:
            stage = int(stage)
        except (TypeError, ValueError):
            stage = 0
        if cand.get("is_t2"):
            kind = "alert"
        elif tok.upper() == "MARKET":
            kind = "kontekst"
            stage = 0
        else:
            kind = OC.kind_for_stage(stage)
        if kind in ("struktura", "propozycja", "alert") and stage < 3:
            skipped += 1
            continue
        # --- Pola triage w kontekscie obserwacji (karta t_2b8f0392) ----------
        # `paper_open()` czyta `$.tier`, a odbior systemu (bramka G2) czyta
        # `$.sector_flow`. Triage liczy `sector_z`, ale NIE zapisuje etykiety
        # przeplywu — bez tego przepisania paper widzial 0 kandydatow, a G2
        # raportowala `sector_flow` 0 %. Zero zmian progow: tylko przepis.
        ctx["tier"] = cand.get("tier")
        # karta t_75f566f6: slaba geometria (RR_tp1 < 1.0 PO sanity) -> tier
        # T0 + etykieta "slaba geometria". Setup nie jest alertem (paper go
        # nie otwiera), ale NIE jest odrzucany.
        # UWAGA: tier z kandydata NADPISUJE ten ustawiony przez sanity w
        # `build_context()`, wiec degradacje wymuszamy JESZCZE RAZ tutaj
        # (albo slaba geometria / zla strona triggera wracalyby do bramki
        # paper jako zwykly setup).
        try:
            import geometry_sanity as GS
            GS.enforce_geom_tier(ctx)
        except Exception as e:
            print("[obs] degradacja geometrii pominieta (%s %s): %s"
                  % (tok, tf, e), file=sys.stderr)
        # Karta t_548383e4 pkt 2: strip PO degradacji tieru — wiersz zdegradowany
        # z T2 do T0 tez nie moze nieść geometrii trade'u do oceny triage'a.
        _strip_trade_geom(ctx, ctx.get("tier"))
        ctx["score_q"] = cand.get("score_q")
        ctx["engine"] = cand.get("engine") or ctx.get("engine")
        ctx["sector_z"] = cand.get("sector_z")
        ctx["sector_flow"] = (cand.get("sector_flow")
                              or SRC.sector_flow_label(cand.get("sector_z")))
        ctx["kind"] = kind
        prev = ODB.same_setup(con, tok, tf, side)
        if cand.get("is_t2"):
            # Karta t_e0044da5: wiersz `kind='plan'` to PODGLAD TOP 10
            # (plan_mirror, stage 6, nierozliczany) — to nie jest setup.
            # Gdy podglad byl najnowszym wierszem trojki, dedup zjadal ALERT
            # (T2): kandydat T2 nie wchodzil do obserwacji, wiec paper nie
            # mial czego otworzyc. Zmierzone 01.12 na runie 71: 1 alert/run
            # (PAXG 1w — jedyny alert 1w w przebiegu). Podglad nie moze
            # blokowac sygnalu, ktory handluje; blokowanie kandydatow T0/T1
            # zostaje bez zmian.
            prev = [p for p in prev if str(p.get("kind") or "") != "plan"]
        ok, why = OC.should_create_setup(prev, now_ms, stage, COOLDOWN_H)
        if not ok:
            skipped += 1
            continue
        ts = int(cand.get("ts") or now_ms)
        if ts > now_ms:
            ts = now_ms
        new_id = ODB.insert_observation(con, {
            "ts": ts,
            "kind": kind,
            "source": cand.get("source") or "engine",
            "token": tok,
            "tf": tf,
            "direction": side,
            "stage": stage,
            "score_q": cand.get("score_q"),
            "context": ctx,
        })
        # C1: nowa obserwacja zastepuje starsze NIEROZLICZONE tej samej
        # trojki (token, tf, direction). Stare wiersze zostaja w bazie —
        # dostaja tylko plan_state=SUPERSEDED + superseded_by=<new_id>.
        if new_id:
            ODB.supersede_older(con, tok, tf, side, new_id)
        created += 1
    # kursor przesuwamy dopiero po przetworzeniu wszystkich kandydatow
    if last > cur:
        ODB.set_cursor(con, cur_key, last)
    if skipped_universe:
        log("ingest: pominieto %d kandydatow spoza uniwersum (%s)"
            % (skipped_universe, uni_src))
    if skipped_tf:
        log("ingest: POMINIETY TF (bramka TF_MS): %s"
            % ", ".join("%s=%d" % (k, v) for k, v in sorted(skipped_tf.items())))
    return created, skipped


# ------------------------------------------------------------- PLAN MIRROR
# Zwierciadlo TOP N rankingu planow z `plan_log` silnika ichimoku_rsi
# (karta t_57cc50d2): to, co widac w TOP 10 na Pulpicie (np. SAGA 72,73),
# jest ocenialne w Obserwacjach ta sama sciezka (komentarz/etykieta/status).
# Wiersz `kind='plan'`:
#   * source='plan_log', stage=6, obs_status='podglad', context.tier='PLAN'
#     (NIGDY 'T2' — inaczej paper/triage pomylilyby podglad z kandydatem;
#     druga blokada: PAPER_KINDS zostaje ('alert',)),
#   * NIE jest rozliczany (resolve/ttl_sweep pomijaja kind='plan'; po TTL 24 h
#     obs_status='wygasla' + plan_state='NIEAKTUALNE', outcome zostaje NULL),
#   * idempotencja: (token, tf, direction, plan_ts) — ten sam `plan_ts` to
#     UPDATE samego context_json (status/comment_count PM nietkniete), nowy
#     `plan_ts` to INSERT + supersede_older,
#   * wyjscie z TOP N -> plan_state='SUPERSEDED' (wyjatek: decyzja PM —
#     status zaakceptowana/odrzucona albo komentarz PM zostaja widoczne),
#   * kolizja z otwartym `alert` (T2) tej samej trojki: zwierciadlo jest 1:1
#     z TOP 10, wiec wiersz planu POWSTAJE (warunek zamkniecia karty: te same
#     10 par token+TF co TOP10 Pulpitu). Alert zostaje nietkniety — supersede
#     mostu dziala tylko na `kind='plan'` (kind_only='plan'), inaczej ukrylby
#     alert z paperem. Stare zachowanie (pomijanie) wraca przez
#     `OBS_PLAN_SKIP_ALERT=1`.
def _plan_m2_fields(ctx, entry):
    """Snapshot danych wejściowych M2 + proweniencja w `context_json` planu.

    Karta t_a10b4edd (decyzja PM t_8656cd34): wiersz planu dostaje PRZYCIĘTY
    snapshot tego, co czyta `soft_rules.exhaustion_after_expansion` —
    `atr` (z `plan_log.atr`), `levels` (tylko price/atr14_1d/source + D/W
    z `candidates.context`), `rsi_1d`, `divergence`, `divergence_by_tf`
    (bez `detail`) oraz `sweep`/`reclaim` z `context_for`. Wszystko ZAMROŻONE
    w chwili planu: wołane wyłącznie przy INSERT nowego `plan_ts`
    (`with_m2=True`), nigdy przy UPDATE tego samego planu ani z `refresh_plans`.

    Pola idą na GÓRNY poziom `context_json` (moduł czyta je przez `ctx.get`),
    obok geometrii. Geometria planu nie jest nadpisywana.
    """
    if not SRC.plan_m2_enabled():
        return ctx
    geo = entry.get("plan") or {}
    try:
        inputs, prov = SRC.plan_m2_inputs(
            entry.get("token"), entry.get("tf"), entry.get("direction"),
            geo.get("atr"))
    except Exception as e:              # snapshot nie może wywrócić mostu
        log("plan_m2: snapshot pominiety dla %s %s: %s"
            % (entry.get("token"), entry.get("tf"), e))
        return ctx
    prov = dict(prov or {})
    prov["frozen_at_plan_ts"] = ctx.get("plan_ts")
    asof = dict(prov.get("asof") or {})
    asof["plan"] = ctx.get("plan_ts")
    prov["asof"] = asof
    for k, v in (inputs or {}).items():
        ctx[k] = v
    ctx["m2_inputs"] = prov
    return ctx


def _plan_ctx(entry, with_m2=True):
    """context_json wiersza `kind='plan'` (klucze geometrii na GORNYM poziomie,
    tak jak wiersze `alert` — karta wiersza w UI renderuje je bez nowego kodu).

    `with_m2` (karta t_a10b4edd): dobuduj snapshot danych wejściowych M2.
    Wolane tylko przy INSERT nowego `plan_ts`; dla istniejącego wiersza
    (UPDATE tego samego planu) snapshotu NIE przeliczamy i NIE nadpisujemy.
    """
    geo = dict(entry.get("plan") or {})
    plan_ts = entry.get("plan_ts")
    ctx = {
        "kind": "plan",
        "engine": "ichimoku_rsi",
        "cand_kind": "plan",
        "tier": "PLAN",
        "plan_state": entry.get("plan_state") or "CZEKA",
        "plan_ts": plan_ts,
        "plan_ts_sec": entry.get("plan_ts_sec"),
        "plan_run_id": entry.get("plan_run_id"),
        "plan_score": entry.get("plan_score"),
        "plan_score_raw": entry.get("plan_score_raw"),
        "score_q": entry.get("score_q"),
        "rank_position": entry.get("rank_position"),
        "rr_best": entry.get("rr_best"),
        "near_side": entry.get("near_side"),
        "plan_side": entry.get("side"),
        "both_sides": entry.get("both_sides") or {},
        "plan": geo,
        "labels": entry.get("labels") or [],
        "regime": entry.get("regime"),
        # --- klucze dla UI (jak wiersze `alert`): geometria wybranej strony
        "entry": geo.get("entry"),
        "sl": geo.get("invalidation"),
        "tp": geo.get("tp1"),
        "tp1": geo.get("tp1"),
        "tp2": geo.get("tp2"),
        "rr": geo.get("rr"),
        "entry_trigger": geo.get("trigger"),
        "entry_limit": geo.get("entry"),
        "rr_at_trigger": geo.get("rr"),
        "plan_reason": ("TOP %s plan_log (rank %s, score %s, %s %s)"
                        % (entry.get("rank_position"),
                           entry.get("rank_position"),
                           entry.get("plan_score"),
                           entry.get("direction"), entry.get("tf"))),
    }
    # Karta t_92d2092f: limity instrumentu (max_leverage / min_notional)
    # takze w wierszu kind=plan (TOP 10 Pulpitu) - plan to tez obserwacja.
    umeta = universe_token_meta(entry.get("token"))
    ctx["max_leverage"] = umeta.get("max_leverage")
    ctx["min_notional"] = umeta.get("min_notional")
    if with_m2:
        _plan_m2_fields(ctx, entry)
    return ctx


def _plan_existing(con, token, tf, direction, plan_ts):
    """Wiersz tego samego planu (token, tf, direction, plan_ts) — albo None."""
    if plan_ts is None:
        return None
    return con.execute(
        "SELECT id, context_json, status, comment_count FROM observations"
        " WHERE kind='plan' AND token = ? COLLATE NOCASE AND tf=?"
        "   AND direction=? AND json_extract(context_json,'$.plan_ts') = ?"
        " ORDER BY id DESC LIMIT 1",
        (str(token).strip(), tf, str(direction).upper(),
         int(plan_ts))).fetchone()


def _open_alert_id(con, token, tf, direction):
    """Otwarty `alert` (T2) tej trojki — nadzbior planu (karta §2 pkt 5)."""
    r = con.execute(
        "SELECT id FROM observations WHERE kind='alert' AND outcome IS NULL"
        " AND token = ? COLLATE NOCASE AND tf=? AND direction=?"
        " ORDER BY ts DESC LIMIT 1",
        (str(token).strip(), tf, str(direction).upper())).fetchone()
    return int(r["id"]) if r else None


def plan_skip_alert():
    """OBS_PLAN_SKIP_ALERT=1 -> pomijaj plany przykryte otwartym alertem T2.

    Domyslnie '0': zwierciadlo ma byc 1:1 z TOP 10 (warunek zamkniecia karty
    t_57cc50d2), a alert i plan tej samej trojki zyja obok siebie.
    """
    return str(os.environ.get("OBS_PLAN_SKIP_ALERT", "0") or "0").strip().lower() \
        in ("1", "true", "on", "yes")


def plan_mirror(con, now_ms):
    """Most `plan_log` -> `observations` (TOP N). Zwraca liczniki przebiegu."""
    st = {"mode": SRC.plan_mirror_mode(), "run_id": None, "selected": 0,
          "inserted": 0, "updated": 0, "superseded_exit": 0,
          "skipped_no_wait": 0, "skipped_alert": 0, "collision_alert": 0,
          "skipped_pm": 0, "m2_filled": 0, "m2_missing": 0}
    if st["mode"] == "off":
        log("plan_mirror: OFF (OBS_PLAN_MIRROR=off) — most nie pisze")
        return st
    skip_alert = plan_skip_alert()
    entries, meta = SRC.plan_mirror_rows(now_ms)
    st["run_id"] = meta.get("run_id")
    st["selected"] = meta.get("selected", 0)
    st["skipped_no_wait"] = meta.get("skipped_no_wait", 0)
    keep_ids, live, hidden = set(), set(), {}
    for e in entries:
        tok, tf, side = str(e["token"]), str(e["tf"]), str(e["direction"])
        akey = (tok.upper(), tf, side)
        alert_id = _open_alert_id(con, tok, tf, side)
        if alert_id and skip_alert:
            st["skipped_alert"] += 1
            hidden[akey] = "alert T2 #%d" % alert_id
            continue
        if alert_id:
            # informacyjnie: ten setup ma tez alert T2 (paper + rozliczanie);
            # wiersz planu i tak powstaje (zwierciadlo 1:1)
            st["collision_alert"] += 1
        prev = _plan_existing(con, tok, tf, side, e.get("plan_ts"))
        # Snapshot M2 (karta t_a10b4edd) TYLKO przy INSERT nowego `plan_ts`.
        # `_plan_ctx` nie zna pól M2, więc przy UPDATE `merged.update(ctx)`
        # zachowuje snapshot zapisany przy tworzeniu planu — dla tego samego
        # planu nic nie przeliczamy (dane są zamrożone w chwili planu).
        ctx = _plan_ctx(e, with_m2=(prev is None))
        # karta t_75f566f6: sanity geometrii planu (TP/SL) — podglad TOP N
        # tez musi pokazywac realne odleglosci, nie RR 100.
        try:
            import geometry_sanity as GS
            GS.apply_to_observation_context(ctx, {"tf": tf, "direction": side})
        except Exception as e:
            print("[obs] sanity planu pominieta (%s %s): %s" % (tok, tf, e),
                  file=sys.stderr)
        if prev is not None:
            try:
                old = json.loads(prev["context_json"] or "{}")
            except (ValueError, TypeError):
                old = {}
            if not isinstance(old, dict):
                old = {}
            merged = dict(old)
            merged.update(ctx)
            con.execute(
                "UPDATE observations SET context_json=?, score_q=? WHERE id=?",
                (json.dumps(merged, ensure_ascii=False, sort_keys=True),
                 e.get("score_q"), int(prev["id"])))
            keep_ids.add(int(prev["id"]))
            st["updated"] += 1
        else:
            new_id = ODB.insert_observation(con, {
                "ts": int(e["plan_ts"] or now_ms),
                "kind": "plan",
                "source": "plan_log",
                "token": tok,
                "tf": tf,
                "direction": side,
                "stage": 6,
                "score_q": e.get("score_q"),
                "context": ctx,
                "status": "nowa",
                "obs_status": "podglad",
            })
            keep_ids.add(int(new_id))
            ODB.supersede_older(
                con, tok, tf, side, new_id, protect_pm=True,
                kind_only="plan",
                reason="nowy plan plan_ts=%s" % e.get("plan_ts"))
            st["inserted"] += 1
            # karta t_a10b4edd: ile nowych planow dostalo komplet danych M2
            if ((ctx.get("m2_inputs") or {}).get("missing") or []):
                st["m2_missing"] += 1
            elif "m2_inputs" in ctx:
                st["m2_filled"] += 1
        live.add(akey)
    # --- wyjscie z TOP N (i wiersze przykryte alertem) ----------------------
    for r in con.execute(
            "SELECT id, token, tf, direction, context_json, status, comment_count"
            "  FROM observations WHERE kind='plan' AND outcome IS NULL").fetchall():
        rid = int(r["id"])
        if rid in keep_ids:
            continue
        key = (str(r["token"]).upper(), r["tf"], r["direction"])
        if key in live:
            continue
        try:
            ctx = json.loads(r["context_json"] or "{}")
        except (ValueError, TypeError):
            ctx = {}
        if not isinstance(ctx, dict):
            ctx = {}
        if str(ctx.get("plan_state") or "").upper() == "SUPERSEDED":
            continue
        if str(r["status"] or "") in ("zaakceptowana", "odrzucona") \
                or int(r["comment_count"] or 0) > 0:
            # decyzja PM wazniejsza niz ranking — wiersz dogasi TTL
            st["skipped_pm"] += 1
            continue
        ctx["plan_state"] = "SUPERSEDED"
        ctx["superseded_ts"] = int(now_ms)
        if key in hidden:
            ctx["superseded_reason"] = "alert_t2"
            ctx["plan_reason"] = "przykryty przez %s" % hidden[key]
        else:
            ctx["superseded_reason"] = "exit_top10"
            ctx["plan_reason"] = ("poza TOP %d rankingu planow"
                                  % SRC.plan_mirror_top_n())
        con.execute("UPDATE observations SET context_json=? WHERE id=?",
                    (json.dumps(ctx, ensure_ascii=False, sort_keys=True), rid))
        st["superseded_exit"] += 1
    return st


# ------------------------------------------------------------------ resolve
def ttl_sweep(con, now_ms):
    """Domkniecie TTL w GODZINACH dla CALEGO backlogu (karta t_4ec3ae6a §1).

    Petla swiecowa w resolve() chodzi w oknie MAX_RESOLVE po `ts ASC`, wiec
    wiersze z konca kolejki nie byly nigdy odwiedzane i obserwacja po TTL
    zostawala 'nowa' (zmierzone: ACE #2120 alert 49,4 h przy TTL 48 h).
    Ten przebieg nie potrzebuje SWIEC (ani jednego zapytania HL): czyta tylko
    (id, kind, ts) i domyka kazdy wpis po TTL jako
    status='rozliczona', outcome='wygasla_ttl', outcome_price=NULL.
    """
    rows = con.execute("SELECT id, kind, ts, tf FROM observations"
                       " WHERE outcome IS NULL AND kind <> 'plan'").fetchall()
    closed = 0
    for r in rows:
        if not OC.ttl_expired(r["kind"], r["ts"], now_ms, r["tf"]):
            continue
        if ODB.resolve(con, r["id"], "wygasla_ttl", now_ms, None, None,
                       "ttl_h", bar_ts=None,
                       note="TTL %s = %gh przekroczony bez rozliczenia"
                            % (r["kind"], OC.ttl_hours(r["kind"], r["tf"])),
                       resolved_by="engine"):
            closed += 1
            if PING is not None:
                try:
                    PING.freeze_one(con, r["id"], log=log)
                except Exception as e:
                    log("freeze: pominiety dla #%s (%s)" % (r["id"], e))
    return closed


def resolve(con, now_ms):
    """Rozliczenie automatyczne (§4).

    Kolejnosc zrodel:
      1) DYSK  — <DATA_DIR>/<token>/perp/hyperliquid/<tf>/data.json
         (bezplatne, bez limitow, zrodlo tych samych swiec co silniki)
      2) HL    — tylko gdy dysk nie pokrywa okna (fallback, throttlowany)

    Dysk jest 1h opozniony, ale do rozliczenia (entry/SL/TP z chwili wpisu)
    to wystarczy — a HL sluzy do dowedzenia najswiezszych barow.
    """
    resolved, pending, expired = 0, 0, 0
    cache = {}
    hl_calls = 0
    last_hl = 0.0
    # 0) TTL w GODZINACH dla CALEGO backlogu — bez swiec, bez limitu okna.
    #    Wiersz po TTL MUSI zostac domkniety takze wtedy, gdy nie ma dla niego
    #    zadnych danych cenowych (outcome_price=NULL) — inaczej wisi jako 'nowa'
    #    w nieskonczonosc (karta t_4ec3ae6a §1).
    expired += ttl_sweep(con, now_ms)
    for o in ODB.unresolved(con, limit=MAX_RESOLVE):
        if o is None:
            continue
        ctx = o.get("context_json") or {}
        tf = o.get("tf")
        tok = o.get("token")
        obs_id = o.get("id")
        if obs_id is None:
            pending += 1
            continue
        start = int(o.get("ts") or now_ms)
        kind = o.get("kind") or ""
        # Karta t_57cc50d2: `kind='plan'` (zwierciadlo TOP 10 z plan_log) to
        # PODGLAD — trigger moze nie wystapic, wiec tp/sl bylyby fikcja.
        # Nie rozliczamy go ani barami, ani TTL (TTL obsluguje
        # sync_lifecycle_status: obs_status='wygasla' + plan_state NIEAKTUALNE).
        if kind == "plan":
            pending += 1
            continue
        # --- TTL PER TYP (karta t_b9bdc077 §3) --------------------------------
        # TTL_BARS liczy sie w barach TF (dla 1d = 40 dni), wiec obserwacje
        # wisialy jako 'nowa' tygodniami. TTL w godzinach jest jawny i liczony
        # od ts — sprawdzamy go PIERWSZY: job resolve chodzi co 15 min, wiec
        # cokolwiek dozyje TTL, naprawde nie zostalo rozliczone (backlog,
        # brak swiec, TF bez danych). Wtedy outcome='wygasla_ttl'.
        if OC.ttl_expired(kind, start, now_ms, tf):
            if ODB.resolve(con, obs_id, "wygasla_ttl", now_ms, None, None,
                           "ttl_h", bar_ts=None,
                           note="TTL %s = %gh (TF %s) przekroczony bez rozliczenia"
                                % (kind, OC.ttl_hours(kind, tf), tf),
                           resolved_by="engine"):
                expired += 1
                if PING is not None:
                    try:
                        PING.freeze_one(con, obs_id, log=log)
                    except Exception as e:
                        log("freeze: pominiety dla #%s (%s)" % (obs_id, e))
            else:
                pending += 1
            continue
        if tf not in TF_MS or tok == "MARKET":
            pending += 1
            continue
        ck = (tok, tf)
        if ck not in cache:
            bars = []
            # 1) dysk
            a = SRC.load_candles(tok, tf)
            bars = SRC.bars_from_ts(a, start)
            # 2) HL fallback — tylko gdy dysk nie pokrywa ostatniego okresu
            need_hl = (not bars) or (bars[-1][0] < now_ms - 3 * TF_MS[tf])
            if need_hl and hl_calls < HL_MAX_CALLS:
                dt = time.time() - last_hl
                if dt < HL_MIN_INTERVAL:
                    time.sleep(HL_MIN_INTERVAL - dt)
                last_hl = time.time()
                hl_calls += 1
                hb = hl_candles(tok, tf, start, now_ms + TF_MS[tf])
                if hb:
                    seen = {r[0] for r in bars}
                    bars = bars + [r for r in hb if r[0] not in seen]
                    bars.sort(key=lambda r: r[0])
            cache[ck] = bars
        bars = cache[ck]
        if not bars:
            pending += 1
            continue
        # SPEC §4: obserwacja etapu 3-4 to struktura (nie ma wejscia) ->
        # liczymy tylko invalidacje + TTL. Propozycja (5-6) ma poziomy ->
        # liczymy TP/SL od entry, w R.
        is_prop = (o.get("kind") or "") == "propozycja" or int(o.get("stage") or 0) >= 5
        # Karta t_548383e4 pkt 2: wiersze poza T2 trzymaja geometrie w
        # `eval_geom` (z `plan.*` zdjetym). Rozliczenie kalibracyjne czyta
        # fallback — to POMIAR oceny, nie pozycja (`nie_trade=True`).
        _ev = (ctx or {}).get("eval_geom")
        _ev = _ev if isinstance(_ev, dict) else {}
        if not isinstance(ctx, dict):
            ctx = {}
        res = OC.resolve_outcome(
            direction=o.get("direction"),
            entry=ctx.get("entry") or _ev.get("entry"),
            sl=ctx.get("sl") or _ev.get("sl"),
            tp=ctx.get("tp") or _ev.get("tp1") or _ev.get("tp"),
            zone_low=ctx.get("zone_low"), zone_high=ctx.get("zone_high"),
            obs_ts=start, bars=bars, ttl_bars=OC.TTL_BARS,
            levels_active=is_prop, entry_trigger=is_prop)
        if not res or not OC.is_final(res, now_ms, TF_MS[tf]):
            pending += 1
            continue
        outcome = res["outcome"]
        # (obs_id sprawdzony wyzej — potrzebny juz przy TTL)
        # ODB.resolve() odpuszcza ponowne rozliczenie juz rozliczonej obserwacji
        # (brak podwojnego rozliczenia) — licznik liczy faktyczne zapisy.
        if ODB.resolve(con, obs_id, outcome,
                       res.get("bar_ts") or now_ms,
                       res.get("price"), res.get("r"), res.get("method"),
                       bar_ts=res.get("bar_ts"), note=res.get("note"),
                       resolved_by="engine"):
            resolved += 1
            # C2: plan rozliczonej obserwacji ZAMROZONY na moment rozliczenia
            # (swiece do outcome_ts, plan_frozen=1, plan_calc_ts=outcome_ts).
            if PING is not None:
                try:
                    PING.freeze_one(con, obs_id, log=log)
                except Exception as e:
                    log("freeze: pominiety dla #%s (%s)" % (obs_id, e))
        else:
            pending += 1
    # Statusy cyklu zycia: rozliczona / do_rozliczenia / wygasla
    ODB.sync_lifecycle_status(con, now_ms)
    log("resolve: zapytania HL=%d, wygaslo TTL=%d" % (hl_calls, expired))
    return resolved, pending


# -------------------------------------------------------------------- paper
# Paper executor (karta t_b9bdc077 §4): obserwacja T2 otwiera pozycje,
# pozycja jest prowadzona do TP1/TP2/SL/timeoutu. ZERO handlu realnego.
PAPER_SCHEMA = os.path.join(HERE, "schema_paper.sql")
PAPER_RISK_BUDGET = 0.02       # 2 % depozytu ryzyka na pozycje
PAPER_MAX_SIZE_PCT = 2.0
PAPER_MIN_SIZE_PCT = 0.1
TAKER_FEE_PCT = 0.045          # jedna strona, % (taker)
# Karta t_9ca05076 §C: jedyny rodzaj obserwacji, z ktorego paper otwiera
# pozycje, to `alert` (ingest robi z kandydata T2 `kind='alert'`).
# `"plan"` usuniety — to nie jest rodzaj obserwacji (VALID_KIND go nie zna),
# wiec byl martwym elementem tuple.
PAPER_KINDS = ("alert",)
# Karta t_548383e4 (ROZDZIAL ROL): tier jest JEDYNA bramka wejscia, `kind`
# tylko transportem. Ingest robi z T2 `kind='alert'`, ale selekcja NIE moze
# stac na `kind` — inaczej alert T0/T1 albo wiersz `plan`/`struktura`
# kiedys znow otworzy pozycje. Warunek czytamy z `context_json` i sprawdzamy
# DWA razy: w SQL (wydajnosc) i w Pythonie (`_paper_tier_gate`).
PAPER_TIER = "T2"
# Karta t_548383e4 pkt 3: waga pozycji = ocena triage'a (percentyl score_q
# w module i TF), nie domyslna wartosc executora. Brak oceny = brak wejscia.
SCORE_PCT_WINDOW_DAYS = 30     # okno percentyla
SCORE_PCT_MIN_N = 8            # minimum obserwacji w oknie, inaczej "brak oceny"
SIZE_WEIGHT_MIN = 0.25         # percentyl 0   -> 25 % budzetu
SIZE_WEIGHT_MAX = 1.0          # percentyl 100 -> 100 % budzetu
# R4 (karta t_fa2250f4): minimalne RR liczone z GEOMETRII planu, zeby alert
# otworzyl pozycje. Jedno zrodlo progu: `plan_core.MIN_RR_ENTRY` (C3 —
# ta sama regula, ktora decyduje o stanie GOTOWE w warstwie planu).
PAPER_MIN_RR_ENTRY = PC.MIN_RR_ENTRY
# --- BRAMKA FILLU: dwie warstwy (karta t_8d2dfbce, decyzja Bill t_817bd4fe D2) --
# Pomiar 01.12.2026 na zywej bazie (tor 'auto', 44 pozycje): mediana otwarcia
# 9,58 h po alercie (max 30,11 h), 28/44 = 64 % filli po rozliczeniu obserwacji.
#
# Warstwa 1 — DEADLINE OD ALERTU (wszystkie TF): fill nie pozniej niz
#   `obs_ts + clamp(plan_expires_ts - plan_ts, 2 h, 48 h)`. Okno liczone od
#   chwili alertu (bez look-aheadu: plan_ts <= obs_ts w calym pomiarze), a nie
#   od `plan_ts` — inaczej dosztukowany plan przesuwa granice w przyszlosc.
#   Replay: 0/44 filli po deadline (minimalny zapas 15,42 h) — warstwa jest
#   granica strukturalna, nie filtrem proby.
# Warstwa 2 — ZAKAZ FILLU PO ROZLICZENIU obserwacji (tylko tf <= 3 h):
#   fill na swiecy, ktora wypadla PO zamknieciu bara rozliczenia
#   (`outcome_ts + tf_ms <= fill_ts`), jest innym trade'em niz setup z alertu.
#
# Tryb (`PAPER_LATE_FILL_GATE`):
#   'block'   — warstwa 2 odrzuca fill (`paper_decisions.reason='skipped_late_fill'`),
#   'measure' — DOMYSLNY: fill przechodzi, ale kazdy taki fill dostaje wpis
#               `reason='late_fill_allowed'` (utrata proby jest jawna w /paper/stats),
#   'off'     — zero dodatkowego audytu (zachowanie sprzed karty).
# Dlaczego domyslnie 'measure', a nie 'block': replay na kopii bazy dal dla
# ramienia (c) [deadline + warstwa 2] sredni R -0,310 i WR 21,4 % przy utracie
# 63,6 % setupow, podczas gdy ramie (a) ma -0,182 / 28,6 % — late fille
# (WR 33,3 %, PF 0,830) sa LEPSZE od on-time (WR 21,4 %, PF 0,438). Bramka
# "zawsze dla tf <= 3 h" przeszla wiec przez wlasne GO/NO-GO jako NO-GO
# (>30 % utraty proby). Tryb 'block' wlacza sie jedna zmienna srodowiskowa,
# bez zmiany kodu — gdy proba po fixie resolve (01.12 21:39) to potwierdzi.
FILL_DEADLINE_CLAMP_H = (2.0, 48.0)
LATE_FILL_TFS = ("15m", "1h", "2h", "3h")
LATE_FILL_GATE_MODES = ("off", "measure", "block")
# Etykieta powodu (jedno zrodlo prawdy dla logu, `paper_decisions.reason`
# i licznikow w `/paper/stats` — literowka tutaj rozjechalaby raporty).
DEADLINE_REASON = "po deadline (bramka fillu)"
LATE_FILL_REASON = "skipped_late_fill"
LATE_FILL_ALLOWED_REASON = "late_fill_allowed"
FUNDING_URL = API_BASE + "/hl-funding"
# Karta t_bc2a2379 (D3): JEDNO miejsce z etykieta wyjscia po TTL. Decyzja
# Billa (karta zostawiala ja otwarta) — `ttl` jako etykieta kanoniczna:
# krotka, maszynowa, zgodna ze slownikiem planu (`ttl_hours`), a smoke test
# t_63c30eda oczekiwal „TTL/wygasla”. Czytelnicy MUSZA akceptowac legacy
# `timeout` (wiersze sprzed wdrozenia) — patrz `_exit_label()`.
TTL_EXIT_LABEL = "ttl"
# Karta t_08dfd4d8 (TTL -> BREAK EVEN): wyjscie z pozycji, ktora po
# `BE_TIMEOUT_H` bez TP1 dostala SL na entry i zostala otwarta, a cena wrocila
# do entry. To NIE jest `sl` (poziom ryzyka z planu ani nie ruszyl) i NIE jest
# `be` (ten istnieje od D1 dla reszty po TP1) — wlasna etykieta, zeby audyt
# widzial, ile pozycji konczy sie na kosztach.
BE_EXIT_LABEL = "be_timeout"
EXIT_LABEL_ALIASES = {"timeout": "ttl", "wygasla": "ttl", "wygasła": "ttl"}
# Karta t_bc2a2379: kolumny dodane po pierwszym wdrozeniu `paper_positions`
# (D2/D2b/D5). `paper_init()` dokłada je przez ALTER TABLE, jesli ich nie ma —
# CREATE TABLE IF NOT EXISTS nie zmienia istniejacej tabeli.
#   * `risk_sl`       — poziom ryzyka z planu (NIE ruszany po TP1: to on daje R),
#   * `leg`           — 'entry' (pozycja pierwotna), 'tp1' (odnoga zamknieta na
#                       TP1), 'rest' (reszta po TP1, SL na BE),
#   * `funding_known` — 1 = stawka pobrana z /hl-funding, 0 = brak zrodla
#                       (po fakcie nie da sie tego odroznic od stawki 0).
#   * `tp1_ts`        — karta t_ffe9b0de (F1): ts SWIECY, na ktorej padlo TP1.
#                       Tylko wiersze `leg='rest'`; reszta pozycji testuje SL
#                       (BE) i TP2 dopiero od `ts > tp1_ts`. Bez tego BE
#                       ladowalo na barze WEJSCIA (high bara fill >= entry dla
#                       SHORT-a), hold=0 i runner nigdy nie dozywal TP2.
# Karta t_7012a574 (MFE/MAE, po amendmencie PM 30.11): DWIE liczby toru ceny
# (`mfe_pct` maks. zasieg w nasza strone, `mae_pct` maks. zasieg przeciw nam,
# znak!). Ich migracja MUSI isc tym samym mechanizmem co kolumny tej karty —
# jedna lista = jedno zrodlo prawdy (`paper_init`), bo dwa rownolegle
# `ALTER TABLE`-e w dwoch kartach nadpisywaly sie nawzajem.
PAPER_EXTRA_COLUMNS = (("risk_sl", "REAL"), ("leg", "TEXT"),
                       ("funding_known", "INTEGER"),
                       ("mfe_pct", "REAL"), ("mae_pct", "REAL"),
                       ("tp1_ts", "INTEGER"),
                       # Karta t_2a92cb29 (drabinka): grupa nog setupu,
                       # numer nogi i ZAPLANOWANE ryzyko nogi (% equity).
                       ("ladder_id", "TEXT"), ("ladder_leg", "INTEGER"),
                       ("risk_pct", "REAL"),
                       # Karta t_08dfd4d8 (TTL -> BREAK EVEN): 1 = pozycja
                       # dostala po `BE_TIMEOUT_H` bez TP1 SL na entry i zyje
                       # dalej (tryb TTL_BE_MODE=on). `be_ts` = ts swiecy, od
                       # ktorej BE obowiazuje (`_simulate` testuje je od
                       # `ts > be_ts`) — provenance w kolumnie, nie w markerze.
                       ("be_timeout", "INTEGER"), ("be_ts", "INTEGER"),
                       # Karta t_43f6390e: PROVENANCE uzbrojenia BE ('be_1r' /
                       # 'be_timeout' / 'be'). Uzbrojenie regula 1R nie moglo
                       # byc zapisane samym `be_timeout=1`, bo kolejny przebieg
                       # etykietowal wyjscie jako `be_timeout` (regula ginela).
                       ("be_reason", "TEXT"),
                       # Karta t_c718addd (DWIE SCIEZKI): zrodlo decyzji.
                       # 'auto' = baseline executora, 'artem_reviewed' =
                       # post-only po przegladzie PM. DEFAULT 'auto' sprawia,
                       # ze CALA historia (wiersze sprzed karty) jest
                       # jednoznacznie sciezka automatyczna — zero backfillu.
                       ("track", "TEXT NOT NULL DEFAULT 'auto'"),
                       # Karta t_5e1d1455 (`pm_levels`): 1 = wiersz WIRTUALNY
                       # (pomiar wartosci korekty PM), 0/NULL = ekspozycja.
                       # Wiersze sprzed karty dostaja NULL = „nie wirtualny”,
                       # wiec historia portfela zostaje bez zmian.
                       ("notional_virtual", "INTEGER"),
                       # Karta t_3fa56d5e (P1, decyzja Bill t_817bd4fe pkt 3):
                       # `context_json` setupu paper = MIEJSCE NA METRYKI,
                       # nie na bramki. Pierwsze pole: `rr_entry`
                       # (|TP-entry|/|entry-SL| liczone z geometrii planu),
                       # dotad wyrzucane po zapisie do `paper_decisions.detail`.
                       # Bramka RR zostaje WYLACZONA (`MIN_RR_ENTRY = 0.0`),
                       # wiec kolumna jest wylacznie informacyjna i NIE wplywa
                       # na otwieranie ani rozliczanie pozycji. Wiersze sprzed
                       # wdrozenia maja NULL — zero backfillu historii (raport
                       # liczy dla nich rr_entry z geometrii wiersza).
                       ("context_json", "TEXT"))

# Karta t_758c3505: kolumny kolejki przegladu w `paper_orders` (jedna lista =
# jedno zrodlo migracji, jak PAPER_EXTRA_COLUMNS dla `paper_positions`).
#   * `review_deadline_ts` — created_ts + REVIEW_QUEUE_TTL_H (48 h). Wlasny
#                            zegar KOLEJKI, niezalezny od TF i od `expires_ts`
#                            (ktore zostaje oknem aktywacji planu).
#   * `expired_reason`     — kod powodu wygaszenia ('review_timeout_48h',
#                            'plan_window_expired'); `reason` niesie zdanie.
#   * `expired_ts`         — ZNACZNIK CZASU wygaszenia (ms). Bez niego archiwum
#                            musialoby zgadywac moment z terminu, a DoD karty
#                            wymaga `expired_at` w odpowiedzi API.
PAPER_ORDER_EXTRA_COLUMNS = (("review_deadline_ts", "INTEGER"),
                             ("expired_reason", "TEXT"),
                             ("expired_ts", "INTEGER"))

# Karta t_c718addd: wartosci kolumny `track`. Jedno miejsce prawdy dla
# Pythona i (przez API) dla UI — nie porownuj stringow wpisanych lokalnie.
AUTO_TRACK = "auto"
REVIEW_TRACK = "artem_reviewed"
# Karta t_5e1d1455 — `pm_levels`: PAROWANY POMIAR WARTOSCI KOREKTY PM.
#
# Do 01.12.2026 porownywano 'auto' vs 'artem_reviewed' = „czy ludzki WYBOR
# setupu jest wart wiecej niz automat”. To bylo zanieczyszczone SELEKCJA: dwie
# rozne populacje setupow (inny TF, inny score, inny moment), wiec roznica
# wynikow mogla wynikac z doboru, a nie z decyzji.
#
# Teraz PM NIE wybiera setupow — koryguje WYLACZNIE geometrie. Pomiar robi sie
# na TYM SAMYM setupie (`obs_id`):
#   * `auto`      — tor handlowy (baseline, jedyna ekspozycja portfela),
#   * `pm_levels` — pozycja LUSTRO: ten sam `obs_id`, geometria po korekcie PM
#                   (`obs_level_overrides`, najnowszy wiersz). Wejscie liczy
#                   sie jak limit post-only (dotkniecie skorygowanego poziomu),
#                   wiec korekta, ktorej cena nigdy nie dotknela, NIE udaje
#                   trade'u. `notional_virtual=1` — nie konsumuje budzetu
#                   ryzyka i nie wchodzi do PnL portfela; `size_pct` jest
#                   NOMINALNY (taki jak pozycja auto), zeby `r_multiple`
#                   i `pnl_pct` byly porownywalne.
#
# Metryka: PAROWANA delta `R(pm_levels) - R(auto)` per `obs_id`.
PM_LEVELS_TRACK = "pm_levels"
TRACKS = (AUTO_TRACK, REVIEW_TRACK, PM_LEVELS_TRACK)
# Sciezki, ktore tworza WYNIK portfela (PnL, budzet ryzyka, sizing). Lustro
# `pm_levels` jest swiadomie POZA ta lista — inaczej pomiar zmienialby to,
# co mierzy (ekspozycja rosłaby o wirtualne pozycje).
PORTFOLIO_TRACKS = (AUTO_TRACK, REVIEW_TRACK)
PORTFOLIO_SQL = ("COALESCE(track,'auto') IN ('%s')"
                 % "','".join(PORTFOLIO_TRACKS))


def review_queue_enabled():
    """Czy kolejkujemy propozycje do przegladu PM (PAPER_REVIEW_QUEUE).

    Domyslnie ON, bo samo WPISANIE propozycji do kolejki nic nie otwiera —
    pozycje sciezki 'artem_reviewed' powstaja wylacznie po jawnym
    `approve` z API (decyzja czlowieka). Flaga istnieje dla rollbacku.
    """
    return os.environ.get("PAPER_REVIEW_QUEUE", "on").strip().lower() in (
        "on", "1", "true", "yes")


def review_trade_enabled():
    """Czy tor 'artem_reviewed' MOZE otwierac pozycje (karta t_4c158a63 §5).

    Domyslnie **OFF**. Decyzja PM (Artem, 01.12.2026): kolejka przestaje byc
    drugim torem handlowym — oba tory wybieraly ten sam zbior (`kind='alert'`
    AND `tier='T2'`), wiec ten sam setup mogl dostac dwie ekspozycje. Kolejka
    zostaje lista setupow do ewentualnej KOREKTY poziomow
    (`obs_level_overrides`), a nie bramka ani zlecenie.

    Flaga zostawia furtke na pomiar (`PAPER_REVIEW_TRADE=on`), ale stan
    domyslny to brak handlu: `paper_orders_fill` nie wypelnia zlecen tej
    sciezki, a Node nie uzbraja limitu (patrz `REVIEW_TRADE_ENABLED`).
    """
    return os.environ.get("PAPER_REVIEW_TRADE", "off").strip().lower() in (
        "on", "1", "true", "yes")

# ---------------------------------------------------------------------------
# Karta t_2a92cb29 — DRABINKA 3 POZYCJI (trzy OSOBNE pozycje z jednego setupu).
#
# Decyzja PM (Artem, 30.11.2026): „drabinka tych trzech pozycji jest jak
# najbardziej skazana" + „Jestem za malejacym ryzykiem". Kazda noga ma WLASNY
# poziom wejscia (limit post-only), WLASNY sizing i WLASNE TP1/TP2 (RR liczony
# z jej wlasnego entry); SL to TEN SAM poziom struktury z planu (invalidation),
# wiec przy roznych entry odleglosc entry-SL — a zatem risk na jednostke —
# jest inna.
#
# Model ryzyka (wybrany przez PM, NIE alternatywny): malejacy budzet na setup
#   L1 (poziom planu / POI proximal, najblizej ceny) = 50 % budzetu,
#   L2 (POI distal / retest)                        = 30 %,
#   L3 (0.5 * ATR_1d glebiej)                       = 20 %.
# Suma = 100 % budzetu niezaleznie od tego, ile nog sie wypelni (najgorszy
# przypadek: wszystkie 3 trafione i wszystkie SL = -budzet).
#
# `size_pct` nogi drabinki jest NOTIONALEM (% equity), a nie starym klipsem
# 0.1-2.0 %: notional = risk_pct / risk_dist_pct * 100, gdzie
# risk_dist_pct = |entry - SL| / entry * 100. Glebsza noga ma mniejszy
# notional, bo jej budzet ryzyka jest mniejszy.
#
# LADDER_N=1 (domyslne) = ZACHOWANIE SPRZED DRABINKI, zero zmian: brak
# kolumn ladder_*, stary sizing, stare guardy. Drabinka wlacza sie wylacznie
# przez LADDER_N=3 w srodowisku crona.
LADDER_MAX_LEGS = 3
LADDER_ATR_MULT = 0.5             # L3 = L2 + 0.5 * ATR_1d (glebiej)
# Zrodlo kroku dla L3: '1d' = ATR(14) dziennego interwalu (jak w karcie),
# 'tf' = ATR interwalu pozycji. Przelacznik istnieje, bo na realnych planach
# 0.5*ATR_1d (6-11 % ceny) wypada ZA strukturalnym SL (1-2 % ceny) — patrz
# raport karty: przy 'atr_1d' L3 nie powstaje, przy 'atr_tf' powstaje.
LADDER_ATR_SOURCE = "1d"
LADDER_RISK_BUDGET_PCT = 1.5      # budzet ryzyka CALEGO setupu (% equity)
LADDER_RISK_WEIGHTS = (0.5, 0.3, 0.2)   # malejace ryzyko nog L1/L2/L3
LADDER_MIN_RISK_PCT = 0.05        # min. dystans entry-SL nogi (% ceny) —
                                  # blizej to juz nie pozycja, tylko szum


def ladder_n():
    """Ile nog drabinki (LADDER_N z srodowiska; 1 = zachowanie sprzed karty)."""
    try:
        v = int(str(os.environ.get("LADDER_N", "1")).strip() or "1")
    except (TypeError, ValueError):
        v = 1
    return max(1, min(LADDER_MAX_LEGS, v))


def ladder_enabled():
    """True, gdy drabinka jest wlaczona (LADDER_N > 1)."""
    return ladder_n() > 1


def _ladder_budget_pct():
    try:
        v = float(os.environ.get("LADDER_RISK_BUDGET_PCT",
                                 LADDER_RISK_BUDGET_PCT))
    except (TypeError, ValueError):
        v = LADDER_RISK_BUDGET_PCT
    return v if v > 0 else LADDER_RISK_BUDGET_PCT


def _ladder_weights(n=None):
    """Wagi ryzyka nog (malejace), znormalizowane do sumy 1.0 dla `n` nog."""
    n = ladder_n() if n is None else int(n)
    w = list(LADDER_RISK_WEIGHTS[:n])
    s = sum(w)
    return [x / s for x in w] if s > 0 else [1.0 / n] * n


_ATR1D_CACHE = {}


def _atr_1d(token):
    """ATR(14) dziennego interwalu w cenie (None, gdy brak danych).

    Karta t_2a92cb29: L3 lezy 0.5 * ATR_1d glebiej niz L2 — jednostka musi byc
    w CENIE, nie w procentach, bo poziomy planu sa cenami. Liczone z tych
    samych swiec 1d, ktorych uzywa reszta systemu (SRC.load_candles), TR =
    max(h-l, |h-prev_c|, |l-prev_c|), srednia z 14 (bez wygladzania Wildera —
    ta sama konwencja co `atr_pct_of` w rsidiv).
    """
    key = str(token or "").upper()
    if key in _ATR1D_CACHE:
        return _ATR1D_CACHE[key]
    out = None
    try:
        a = SRC.load_candles(token, "1d")
    except Exception:                                          # noqa: BLE001
        a = None
    # UWAGA: `load_candles` zwraca tablice numpy — `if a:` konczy sie
    # `ValueError: truth value of an array ... is ambiguous`, wiec testujemy
    # None i dlugosc (na tym wywalil sie raport geometrii przy pierwszym
    # uruchomieniu na PROD).
    if a is not None and len(a) > 0:
        rows = [r for r in a
                if len(r) >= 5 and not (len(r) > 6 and int(r[6] or 0) == 1)]
        if len(rows) >= 16:
            trs = []
            for i in range(1, len(rows)):
                hi, lo, pc = (float(rows[i][2]), float(rows[i][3]),
                              float(rows[i - 1][4]))
                trs.append(max(hi - lo, abs(hi - pc), abs(lo - pc)))
            if trs:
                out = sum(trs[-14:]) / 14.0
    _ATR1D_CACHE[key] = out
    return out


def _ladder_step(lv, ctx, atr1d):
    """(krok_glebi, zrodlo) — jak gleboko lezy L3 wzgledem L2.

    Zrodlo kroku wybiera `LADDER_ATR_SOURCE`:
      * '1d' (DOMYSLNE, zgodne z karta) — ATR(14) dziennego interwalu,
      * 'tf'                            — ATR interwalu POZYCJI z kontekstu
                                          (przelacznik dla PM, gdy 0.5*ATR_1d
                                          wypada za SL planu — patrz raport).
    Dalej fallback: drugie zrodlo -> polowa dystansu entry-SL -> None (wtedy
    L3 nie powstaje).
    """
    pref = str(os.environ.get("LADDER_ATR_SOURCE", LADDER_ATR_SOURCE)
               ).strip().lower()
    atr_tf = None
    try:
        a = (ctx or {}).get("atr")
        if a and float(a) > 0:
            atr_tf = float(a)
    except (TypeError, ValueError):
        atr_tf = None
    atr1d = float(atr1d) if atr1d and float(atr1d) > 0 else None
    order = (("tf", atr_tf, "atr_tf"), ("1d", atr1d, "atr_1d"))
    if pref != "tf":
        order = (("1d", atr1d, "atr_1d"), ("tf", atr_tf, "atr_tf"))
    for _tag, val, src in order:
        if val and val > 0:
            return LADDER_ATR_MULT * val, src
    try:
        e, s = float(lv["entry"]), float(lv["sl"])
        if e > 0 and abs(e - s) > 0:
            return 0.5 * abs(e - s), "half_risk"
    except (TypeError, ValueError, KeyError):
        pass
    return None, "brak"


def _ladder_risk_dist_pct(entry, sl):
    """|entry - SL| w procentach ceny (jednostka ryzyka nogi)."""
    try:
        e, s = float(entry), float(sl)
    except (TypeError, ValueError):
        return None
    if e <= 0:
        return None
    return abs(e - s) / e * 100.0


def _ladder_leg_ok(side, entry, sl, tp_ref):
    """Czy noga ma sens: geometria spojna i dystans do SL >= LADDER_MIN_RISK_PCT."""
    if not _paper_geom_ok(side, entry, sl, tp_ref):
        return False
    rd = _ladder_risk_dist_pct(entry, sl)
    return rd is not None and rd >= LADDER_MIN_RISK_PCT


def _ladder_legs(side, lv, ctx, atr1d):
    """Trzy kandydatury wejscia drabinki (L1/L2/L3) z poziomow planu.

    Kolejnosc i zrodla (karta + decyzja PM):
      L1 = `plan.entry` — poziom, na ktorym system wchodzi dzis (POI proximal,
           najblizej ceny). Dzieki temu L1 jest porownywalna z jedna pozycja
           sprzed drabinki.
      L2 = POI distal (krawedz strefy, retest) — TYLKO gdy lezy GLEBIEJ niz
           L1 (LONG: nizej, SHORT: wyzej); inaczej krok ATR_1d od L1.
      L3 = L2 + krok (0.5 * ATR_1d, dalej od ceny).
    Kazda noga jest walidowana osobno (`_ladder_leg_ok`): poziom musi lezec
    miedzy SL a TP1 i byc >= LADDER_MIN_RISK_PCT od SL. Noga, ktora tego nie
    przechodzi, NIE powstaje (status 'invalid' + powod w `paper_ladder_legs`).

    Zwraca liste dictow (zawsze LADDER_MAX_LEGS pozycji, w kolejnosci L1..L3):
    {leg, entry, sl, tp1, tp2, rr, risk_pct, size_pct, status, reason}.
    """
    out = []
    n = ladder_n()
    weights = _ladder_weights(n)
    budget = _ladder_budget_pct()
    entry = lv.get("entry")
    sl = lv.get("sl")
    tp1, tp2 = lv.get("tp1"), lv.get("tp2")
    tp_ref = tp1 if tp1 is not None else tp2
    try:
        e1 = float(entry)
    except (TypeError, ValueError):
        return out
    # kierunek "glebiej": LONG w dol (-1), SHORT w gore (+1)
    s = 1.0 if str(side).upper() == "SHORT" else -1.0
    step, step_src = _ladder_step(lv, ctx, atr1d)
    distal = (ctx or {}).get("distal")
    try:
        distal = float(distal) if distal else None
    except (TypeError, ValueError):
        distal = None

    cands = []
    cands.append((1, e1, "plan_entry"))
    if distal is not None and (distal - e1) * s > 0:
        cands.append((2, distal, "poi_distal"))
    elif step:
        cands.append((2, e1 + s * step, "atr_step"))
    else:
        cands.append((2, None, "brak_kroku"))
    if len(cands) >= 2 and cands[1][1] is not None:
        base2 = cands[1][1]
        cands.append((3, base2 + s * step, "atr_step") if step
                     else (3, None, "brak_atr_1d"))
    else:
        cands.append((3, None, "brak_bazy"))

    for i, (leg, px, src) in enumerate(cands[:n]):
        risk_pct = round(budget * weights[i], 4)
        rec = {"leg": leg, "entry": px, "sl": sl, "tp1": tp1, "tp2": tp2,
               "risk_pct": risk_pct, "size_pct": None, "rr": None,
               "status": "pending", "reason": src}
        if px is None:
            rec["status"] = "invalid"
            rec["reason"] = "brak poziomu (%s)" % src
            out.append(rec)
            continue
        px = float(px)
        rec["entry"] = px
        if not _ladder_leg_ok(side, px, sl, tp_ref):
            rec["status"] = "invalid"
            rec["reason"] = ("poza geometria SL/TP (%s, risk=%.4f%%)"
                             % (src, _ladder_risk_dist_pct(px, sl) or -1))
            out.append(rec)
            continue
        rd = _ladder_risk_dist_pct(px, sl)
        rec["size_pct"] = round(risk_pct / rd * 100.0, 4) if rd else None
        rec["rr"] = _paper_rr_entry(px, sl, tp_ref)
        rec["reason"] = src
        out.append(rec)
    return out



def ttl_be_mode():
    """TTL_BE_MODE=on wlacza tryb „po BE_TIMEOUT_H bez TP1 -> SL na entry”.

    Karta t_08dfd4d8, decyzja PM (Artem, 30.11.2026). Domyslnie OFF: po TTL
    pozycja zamyka sie jak dotad (etykieta `ttl`), a kolumny `be_timeout` /
    `be_ts` zostaja puste — wdrozenie przy OFF nie zmienia zachowania.
    """
    # Karta t_377b1b37: implementacja bezpiecznika czasowego ma JEDNEGO
    # wlasciciela — `position_manager.ttl_be_mode()`. Tutaj zostaje adapter.
    if PM is not None:
        return PM.ttl_be_mode()
    return os.environ.get("TTL_BE_MODE", "off").strip().lower() in (
        "on", "1", "true", "yes")


def be_timeout_h():
    """Ile godzin bez TP1 uzbraja BE — stala `PC.BE_TIMEOUT_H` (8.0 h).

    Zmierzona z rozkladu hold_h zyskownych tradow (mediana 6 h, p75 8 h, n=17),
    patrz komentarz przy stalej w `plan_core.py`. Zmienna srodowiskowa
    `BE_TIMEOUT_H` pozwala nadpisac prog w replayu/testach BEZ zmiany kodu;
    brak lub wartosc niepoprawna -> stala z plan_core.
    """
    raw = os.environ.get("BE_TIMEOUT_H", "").strip()
    try:
        v = float(raw) if raw else float(PC.BE_TIMEOUT_H)
    except (TypeError, ValueError):
        v = float(PC.BE_TIMEOUT_H)
    return v if v > 0 else float(PC.BE_TIMEOUT_H)


def _be_arm_ts(bars, opened_ts, be_h):
    """Ts swiecy, od ktorej obowiazuje BE (karta t_08dfd4d8).

    Pierwsza swieca na/po `opened_ts + BE_TIMEOUT_H h`. Bar `be_ts` testuje
    jeszcze plan SL (BE dziala od `ts > be_ts`), wiec uzbrojenie nie zamyka
    pozycji na swiecy, na ktorej ja ustawiono. Fallback, gdy swiece koncza sie
    przed progiem: sam prog (pozycja i tak jest juz „po czasie”).
    """
    limit = int(opened_ts) + int(round(float(be_h) * 3600_000))
    for b in bars:
        if int(b[0]) >= limit:
            return int(b[0])
    return limit


def paper_enabled():
    """PAPER_AUTOTRADE=on wlacza otwieranie pozycji. Domyslnie OFF."""
    return os.environ.get("PAPER_AUTOTRADE", "off").strip().lower() in (
        "on", "1", "true", "yes")


def paper_init(con):
    """Tworzy tabele paper_positions (schema_paper.sql) — idempotentnie.

    Karta t_bc2a2379: po utworzeniu tabeli dokladamy kolumny dodane pozniej
    (`risk_sl`, `leg`, `funding_known`). CREATE TABLE IF NOT EXISTS nie zmienia
    istniejacej tabeli, a ALTER TABLE ADD COLUMN nie rusza danych historycznych
    (stare wiersze dostaja NULL — backfillu NIE robimy, zeby nie zmieniac
    zamknietych pozycji).

    Karta t_2a92cb29: migracja indeksu unikalnego. Historyczny
    `ux_pp_open_token (token) WHERE closed_ts IS NULL` blokowalby L2/L3 tej
    samej drabinki, wiec jest ZASTEPOWANY przez
    `ux_pp_open_token_leg (token, COALESCE(ladder_leg,0)) WHERE closed_ts IS
    NULL` — dla wierszy sprzed drabinki (ladder_leg NULL -> 0) ochrona jest
    identyczna jak dotad, a trzy nogi moga zyc rownolegle.
    """
    with open(PAPER_SCHEMA, encoding="utf-8") as f:
        con.executescript(f.read())
    _paper_migrate(con)
    # Indeks unikalny tworzony TU, po migracji kolumn: na bazie ze starym
    # schematem `paper_positions` nie ma jeszcze `ladder_leg`, a CREATE INDEX
    # w skrypcie SQL padalby i ucial caly executescript.
    # Karta t_c718addd: klucz rozszerzony o `track` — sciezka 'auto'
    # i 'artem_reviewed' musza moc miec JEDNOCZESNIE otwarta pozycje na tym
    # samym tokenie (inaczej porownanie sciezek jest niemozliwe). Stary indeks
    # bez `track` jest ZASTEPOWANY (DROP), bo blokowalby druga sciezke.
    con.execute("DROP INDEX IF EXISTS ux_pp_open_token")
    con.execute("DROP INDEX IF EXISTS ux_pp_open_token_leg")
    con.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_pp_open_token_leg_track"
        " ON paper_positions(token, COALESCE(ladder_leg, 0),"
        "                    COALESCE(track, 'auto'))"
        " WHERE closed_ts IS NULL")
    con.commit()


def _paper_migrate(con):
    """Dokłada brakujace kolumny paper_positions (ALTER TABLE, idempotentnie)."""
    have = {r[1] for r in con.execute("PRAGMA table_info(paper_positions)")}
    for name, ddl in PAPER_EXTRA_COLUMNS:
        if name in have:
            continue
        con.execute("ALTER TABLE paper_positions ADD COLUMN %s %s"
                    % (name, ddl))
        log("paper: migracja schematu — dodano kolumne %s (%s)" % (name, ddl))
    # Karta t_758c3505: `paper_orders` dostaje WLASNY zegar kolejki przegladu.
    # `review_deadline_ts` = created_ts + 48 h (liczy Python, Node tylko czyta),
    # `expired_reason` = kod powodu wygaszenia obok zdania w `reason`,
    # `expired_ts` = moment wygaszenia (DoD: `expired_at` w API).
    oc = {r[1] for r in con.execute("PRAGMA table_info(paper_orders)")}
    for name, ddl in PAPER_ORDER_EXTRA_COLUMNS:
        if not oc or name in oc:
            continue
        con.execute("ALTER TABLE paper_orders ADD COLUMN %s %s" % (name, ddl))
        log("paper: migracja schematu — dodano paper_orders.%s (%s)"
            % (name, ddl))
    # Karta t_c718addd: `paper_decisions.track` — audyt decyzji musi wiedziec,
    # KTORA sciezka podjela decyzje. Tabela istnieje od karty t_71b22ac7, wiec
    # CREATE TABLE IF NOT EXISTS jej nie zmieni — potrzebny ALTER.
    try:
        dcols = {r[1] for r in con.execute(
            "PRAGMA table_info(paper_decisions)")}
        if dcols and "track" not in dcols:
            con.execute("ALTER TABLE paper_decisions"
                        " ADD COLUMN track TEXT NOT NULL DEFAULT 'auto'")
            log("paper: migracja schematu — dodano paper_decisions.track"
                " (TEXT NOT NULL DEFAULT 'auto')")
    except Exception as e:                                     # noqa: BLE001
        log("paper: migracja paper_decisions.track pominięta (%s)" % e)


def load_funding():
    """{TOKEN: stawka godzinowa} z /hl-funding; {} gdy niedostepne.

    HL liczy funding co godzine, wiec koszt = stawka * godziny trzymania.
    Brak zrodla NIE blokuje pozycji — funding_pct=0 i flaga w raporcie.
    """
    try:
        with urllib.request.urlopen(FUNDING_URL, timeout=20) as r:
            d = json.loads(r.read().decode())
        if not isinstance(d, dict):
            return {}
        return {str(k): float(v) for k, v in d.items()
                if isinstance(v, (int, float))}
    except Exception as e:                                     # noqa: BLE001
        log("paper: /hl-funding niedostepny (%s) — funding_pct=0" % e)
        return {}


def _bars_provider():
    """Domyslne zrodlo swiec: dysk <DATA_DIR>/<T>/perp/hyperliquid/<tf>/."""
    def fn(token, tf, since_ms):
        try:
            a = SRC.load_candles(token, tf)
        except Exception:                                      # noqa: BLE001
            return []
        if a is None or len(a) == 0:
            return []
        return SRC.bars_from_ts(a, since_ms)
    return fn


def _close_at(bars, ts_ms):
    """Close swiecy obejmujacej ts_ms (albo pierwszej po niej)."""
    if not bars:
        return None
    for b in bars:
        if int(b[0]) >= int(ts_ms):
            return float(b[4])
    return float(bars[-1][4])


def _tf_ms(tf):
    """Dlugosc baru TF w ms (None gdy TF nieznany)."""
    return TF_MS.get(str(tf or "").strip().lower())


def _order_price_at(bars, reviewed_ts, tf_ms):
    """Cena w momencie decyzji PM = zamkniecie ostatniej swiecy DOMKNIETEJ
    przed `reviewed_ts` (karta t_77ecf736).

    Bez look-aheadu: swieca, ktora domknela sie PO zatwierdzeniu, nie moze
    decydowac o tym, czy limit stal po wlasciwej stronie rynku w chwili
    uzbrojenia. Zwraca `(close, ts)` albo `(None, None)` gdy brak takiej
    swiecy (wtedy nie mamy dowodu ceny i zlecenie czeka).
    """
    best = None
    for b in bars or []:
        ts = int(b[0])
        closed = ts + int(tf_ms or 0)
        if closed <= int(reviewed_ts):
            best = b
        else:
            break
    if best is None:
        return None, None
    return float(best[4]), int(best[0])


def _to_ms(v):
    """Czas w ms: przyjmuje sekundy (<1e12) i milisekundy (konwencja ctx)."""
    if not isinstance(v, (int, float)) or not v:
        return None
    v = int(v)
    return v * 1000 if v < 10 ** 12 else v


def _plan_expires(ctx, tf):
    """Koniec okna zycia planu (ms) — z triage albo plan_ts + 40 barow TF."""
    v = _to_ms((ctx or {}).get("plan_expires_ts"))
    if v:
        return v
    plan = (ctx or {}).get("plan") if isinstance((ctx or {}).get("plan"),
                                                  dict) else {}
    v = _to_ms(plan.get("plan_expires_ts"))
    if v:
        return v
    ts = _to_ms(plan.get("plan_ts") or (ctx or {}).get("plan_ts"))
    step = _tf_ms(tf)
    if ts and step:
        return ts + OC.TTL_BARS * step
    return None


LEVELS_OVERRIDE_SRC = "override"    # `entry_src`, gdy poziom plynie z korekty PM


# --- BRAMKA FILLU (karta t_8d2dfbce) --------------------------------------
def late_fill_gate_mode():
    """Tryb warstwy 2 bramki fillu: 'block' | 'measure' | 'off'.

    `PAPER_LATE_FILL_GATE`, domyslnie 'measure' (fill przechodzi, ale jest
    odnotowany w `paper_decisions`). Nieznana wartosc => 'measure' + ostrzezenie
    w logu, bo literowka w cronie nie moze po cichu wylaczyc bramki ani jej
    wlaczyc.
    """
    raw = str(os.environ.get("PAPER_LATE_FILL_GATE", "measure")).strip().lower()
    if raw not in LATE_FILL_GATE_MODES:
        log("paper: PAPER_LATE_FILL_GATE=%r nieznany — uzywam 'measure'"
            % raw)
        return "measure"
    return raw


def fill_deadline(obs_ts, ctx, tf):
    """Warstwa 1: deadline fillu (ms) = obs_ts + clamp(okno planu, 2 h, 48 h).

    Okno planu = `plan_expires_ts - plan_ts` (z `context_json`, jak
    `_plan_expires`). Kotwica to `obs_ts` — moment ALERTU, nie `plan_ts`:
    plan dosztukowany po fakcie nie przesuwa granicy w przyszlosc.

    Zwraca None, gdy nie da sie ustalic okna (brak `plan_ts`/`plan_expires_ts`
    i brak TF) — wtedy dziala wylacznie TTL planu z `_activation_fill`.
    """
    try:
        obs_ts = int(obs_ts)
    except (TypeError, ValueError):
        return None
    plan = (ctx or {}).get("plan") if isinstance((ctx or {}).get("plan"),
                                                 dict) else {}
    p_ts = _to_ms(plan.get("plan_ts")) or _to_ms((ctx or {}).get("plan_ts"))
    p_exp = (_to_ms((ctx or {}).get("plan_expires_ts"))
             or _to_ms(plan.get("plan_expires_ts")))
    if p_exp is None and p_ts is not None:
        step = _tf_ms(tf)
        if step:
            p_exp = p_ts + OC.TTL_BARS * step
    if p_ts is None or p_exp is None:
        return None
    lo, hi = FILL_DEADLINE_CLAMP_H
    win = max(int(lo * 3600_000), min(int(hi * 3600_000), int(p_exp - p_ts)))
    return obs_ts + win


def fill_late_after_resolve(row, fill_ts, tf):
    """Warstwa 2: czy fill wypadl PO zamknieciu bara rozliczenia obserwacji.

    `row` to wiersz `observations` (kolumny `outcome`, `outcome_ts`).
    Reguła: `outcome_ts + tf_ms <= fill_ts` — bar, na ktorym setup sie
    rozliczyl, byl juz zamkniety, kiedy cena dotknela limitu wejscia.
    Brak `outcome_ts` przy rozliczonym wierszu => traktujemy jak rozliczony
    (konserwatywnie, zaden taki wiersz nie wystepuje na PROD).
    Zwraca (bool, powod) — powod jest tekstem do audytu.
    """
    if row.get("outcome") is None:
        return False, None
    try:
        fill_ts = int(fill_ts)
        octs = row.get("outcome_ts")
        if octs is None:
            return True, "outcome=%s (brak outcome_ts)" % row.get("outcome")
        step = _tf_ms(tf) or 0
        if int(octs) + step <= fill_ts:
            return True, "outcome=%s rozliczone o %s, fill o %s (+%.2f h)" % (
                row.get("outcome"), int(octs), fill_ts,
                (fill_ts - int(octs)) / 3600_000.0)
    except (TypeError, ValueError):
        return False, None
    return False, None


def _num(v):
    """Liczba dodatnia i skonczona (bool/NaN/inf odpadaja) albo None."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    v = float(v)
    if v != v or v in (float("inf"), float("-inf")) or v <= 0:
        return None
    return v


def _levels_override(base, ctx, side):
    """Korekta poziomow PM (`context_json.levels_override`) — precedencja NAD planem.

    Karta t_ce1d64f5 (decyzja PM 01.12.2026: „jeden tor handlowy = auto, moja
    ingerencja sluzy tylko poprawianiu poziomow"). Korekta zyla dotad wylacznie
    w `obs_level_overrides` (tabela czytana przez backend Node) oraz w
    `context_json.levels_override` — polu, ktore backend zapisywal, a ktorego
    NIE CZYTAL zaden executor. Skutek: korekta dzialala tylko na torze
    'artem_reviewed' (Node przepisywal `paper_orders`), a tor 'auto' bral
    geometrie planu. Tu jest jedno miejsce precedencji dla OBU torow.

    Precedencja jest SWIADOMA (korekta PM wygrywa z `plan`), ale tylko dla
    korekty sensownej — walidacja:

      1) kierunek korekty musi zgadzac sie z kierunkiem obserwacji,
      2) korekta nie moze byc STARSZA od planu (`ov_ts < plan_ts` => dotyczy
         poprzedniego planu; plan_mirror nadpisuje `plan` bez zmiany korekty),
      3) komplet `entry`+`sl`+(`tp1`|`tp2`) i geometria rdzenia spojna
         (`_paper_geom_ok`: LONG `sl<entry<tp`, SHORT odwrotnie),
      4) `tp2` po zlej stronie `tp1` nie kasuje calej korekty — zdejmujemy
         tylko TP2 (entry/SL PM sa poprawne, a tp2==tp1 bywa artefaktem dragu).

    Zwraca dict werdyktu:
      {'status': 'none'}                               — brak korekty,
      {'status': 'applied', 'levels': {...}, 'note':}   — korekta przyjeta,
      {'status': 'rejected', 'reason': '...'}           — odrzucona; wpis do
                                                          logu robi wolajacy
                                                          (ma obs_id w reku).
    """
    ctx = ctx or {}
    ov = ctx.get("levels_override")
    if not isinstance(ov, dict) or not ov:
        return {"status": "none"}
    src = str(ov.get("source") or "?")
    ov_ts = _to_ms(ov.get("ts")) or _to_ms(ctx.get("levels_override_ts"))
    want = str(ov.get("direction") or "").upper()
    side = str(side or "").upper() or want
    if not side:
        return {"status": "rejected", "source": src, "ts": ov_ts,
                "reason": "brak kierunku (side) do walidacji geometrii"}
    if want and side != want:
        return {"status": "rejected", "source": src, "ts": ov_ts,
                "reason": "kierunek korekty %s != obserwacji %s" % (want, side)}
    plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}
    plan_ts = _to_ms(plan.get("plan_ts")) or _to_ms(ctx.get("plan_ts"))
    if ov_ts and plan_ts and int(ov_ts) < int(plan_ts):
        return {"status": "rejected", "source": src, "ts": ov_ts,
                "reason": "korekta starsza niz plan (ov_ts=%d < plan_ts=%d)"
                          % (int(ov_ts), int(plan_ts))}
    # pole nieobecne w korekcie = zostaje wartosc planu (drag jednej linii nie
    # kasuje pozostalych poziomow — ta sama zasada co w POST /obs/:id/levels)
    lvl = {}
    for k in ("entry", "sl", "tp1", "tp2"):
        v = _num(ov.get(k))
        lvl[k] = v if v is not None else base.get(k)
    if lvl["entry"] is None or lvl["sl"] is None \
            or (lvl["tp1"] is None and lvl["tp2"] is None):
        return {"status": "rejected", "source": src, "ts": ov_ts,
                "reason": "brak kompletu poziomow (entry=%s sl=%s tp1=%s tp2=%s)"
                          % (lvl["entry"], lvl["sl"], lvl["tp1"], lvl["tp2"])}
    tp_ref = lvl["tp1"] if lvl["tp1"] is not None else lvl["tp2"]
    if not _paper_geom_ok(side, lvl["entry"], lvl["sl"], tp_ref):
        return {"status": "rejected", "source": src, "ts": ov_ts,
                "reason": "geometria niespojna (%s entry=%s sl=%s tp=%s)"
                          % (side, lvl["entry"], lvl["sl"], tp_ref)}
    note = None
    if lvl["tp1"] is not None and lvl["tp2"] is not None:
        bad = ((lvl["tp2"] <= lvl["tp1"]) if side == "LONG"
               else (lvl["tp2"] >= lvl["tp1"]))
        if bad:
            note = ("tp2=%s po zlej stronie tp1=%s — TP2 zdjety, korekta"
                    " entry/SL przyjeta" % (lvl["tp2"], lvl["tp1"]))
            lvl["tp2"] = None
    return {"status": "applied", "source": src, "ts": ov_ts, "note": note,
            "levels": {"entry": lvl["entry"], "entry_src": LEVELS_OVERRIDE_SRC,
                       "sl": lvl["sl"], "tp1": lvl["tp1"], "tp2": lvl["tp2"]}}


def _paper_levels(ctx, side=None):
    """Poziomy planu z context_json: entry, trigger, SL, TP1, TP2.

    Kolejnosc entry (karta t_9ca05076 §B): `ctx["plan"]["entry"]` — poziom
    wariantu ZAAKCEPTOWANEGO przez silnik (V2 = tenkan, wejscie limitowe) —
    a dopiero potem legacy `entry_trigger`/`entry_limit`/`entry`.
    `trigger` = poziom aktywacji V1 (kijun dla LONG / min(low,9) dla SHORT);
    pozycja NIE otwiera sie na samym triggerze (to fabrykowaloby wynik).

    Karta t_ce1d64f5: po policzeniu poziomow planu dokladana jest KOREKTA PM
    (`ctx["levels_override"]`) z precedencja nad planem (`_levels_override`).
    `trigger` zostaje z planu — korekta zmienia geometrie (entry/SL/TP), nie
    poziom aktywacji setupu. Werdykt korekty jedzie w `override`, a poziomy
    SPRZED korekty w `plan_levels` (kolumny `plan_*` zlecenia = plan silnika).
    """
    ctx = ctx or {}

    plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}

    entry, entry_src = None, "close"
    v = plan.get("entry")
    if isinstance(v, (int, float)) and v:
        entry, entry_src = float(v), "v2"
    if entry is None:
        for key in ("entry_trigger", "entry_limit", "entry"):
            v = ctx.get(key)
            if isinstance(v, (int, float)) and v:
                entry, entry_src = float(v), (
                    "trigger" if key == "entry_trigger"
                    else ("limit" if key == "entry_limit" else "entry"))
                break

    trig = plan.get("entry_trigger")
    if not isinstance(trig, (int, float)) or not trig:
        trig = ctx.get("entry_trigger")
    trigger = float(trig) if isinstance(trig, (int, float)) and trig else None

    sl = plan.get("sl")
    if not isinstance(sl, (int, float)) or not sl:
        sl = ctx.get("invalidation")
    if not isinstance(sl, (int, float)) or not sl:
        sl = ctx.get("sl")
    sl = float(sl) if isinstance(sl, (int, float)) and sl else None

    tp1 = plan.get("tp1") if isinstance(plan.get("tp1"), (int, float)) else None
    tp2 = plan.get("tp2") if isinstance(plan.get("tp2"), (int, float)) else None
    if tp1 is None or tp2 is None:
        for t in (ctx.get("targets") or []):
            if not isinstance(t, dict):
                continue
            lbl = str(t.get("label") or "").upper()
            price = t.get("price")
            if not isinstance(price, (int, float)) or not price:
                continue
            if lbl.startswith("TP1") and tp1 is None:
                tp1 = float(price)
            elif lbl.startswith("TP2") and tp2 is None:
                tp2 = float(price)
    if tp1 is None and isinstance(ctx.get("tp"), (int, float)) and ctx.get("tp"):
        tp1 = float(ctx["tp"])
    lv = {"entry": entry, "entry_src": entry_src, "trigger": trigger,
          "sl": sl, "tp1": tp1, "tp2": tp2,
          "plan_levels": {"entry": entry, "sl": sl, "tp1": tp1, "tp2": tp2},
          "override": {"status": "none"}}
    # Karta t_ce1d64f5: korekta PM ma precedencja nad planem. Odrzucenie NIE
    # blokuje setupu — wracamy do geometrii planu (korekta to udoskonalenie,
    # nie warunek wejscia), ale zostawiamy werdykt z powodem do logu/audytu.
    ov = _levels_override(lv, ctx, side)
    lv["override"] = ov
    if ov["status"] == "applied":
        lv.update(ov["levels"])
    return lv


# --- ROUTING KOREKTY PM: para (token, tf, direction, plan_ts) --------------
# Karta t_b87407aa (decyzja Bill / t_e6e15743, komentarz ROZSTRZYGNIECIE
# 02.12.2026). `context_json.levels_override` zyje na wierszu, ktory PM kliknal
# w panelu — w praktyce `kind='plan'` (12 z 14 wierszy), rzadziej
# `propozycja`/`struktura`. Takie wiersze NIGDY nie sa kandydatami
# `paper_open` (selektor R1: `kind='alert' AND tier='T2'`), wiec precedencja
# z t_ce1d64f5 byla martwa: `korekty_PM(przyjete=0)` przy poprawnym kodzie.
# Tutaj tor auto CZYTA korekte wiersza planu. NIE kopiujemy jej do alertu
# (droga 1 odrzucona: dwa zrodla prawdy rozjezdzaja sie przy kazdym backfillu).
#
# Klucz parowania = (token, tf, direction, plan_ts). `plan_ts` jest
# identyfikatorem GENERACJI planu i wystepuje po obu stronach (wiersz planu
# i `ctx.plan.plan_ts` alertu). Czego NIE uzywamy i dlaczego:
#   * `plan_run_id` — to id PRZEBIEGU silnika (22-31 tokenow na run), wiec
#     parowanie po nim trafia w obcy token (13/13 przypadkow na PROD),
#   * samo (token, tf, side) + swiezosc (`ov_ts > plan_ts`) — przepuszcza
#     mieszanie generacji (np. alert BIGTIME 3104: plan_ts 1796029803000 vs
#     korekta z generacji 1796137810000, okno wygasle).
def _ctx_plan_ts(ctx):
    """Identyfikator generacji planu z `context_json` (ms) albo None.

    Trzy miejsca, w ktorych `plan_ts` bywa zapisany (`plan.plan_ts`,
    `plan_ts`, `plan_ts_sec`) — kolejnosc jak w `_plan_expires`/`fill_deadline`,
    z normalizacja przez `_to_ms` (sekundy vs milisekundy).
    """
    ctx = ctx if isinstance(ctx, dict) else {}
    plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}
    return (_to_ms(plan.get("plan_ts")) or _to_ms(ctx.get("plan_ts"))
            or _to_ms(ctx.get("plan_ts_sec")))


def _gen_key(token, tf, side, plan_ts):
    """Klucz generacji planu: `(token, tf, side, plan_ts_ms)` albo None."""
    if plan_ts is None:
        return None
    tok = str(token or "").strip()
    if not tok:
        return None
    return (tok, str(tf or ""), str(side or "").upper(), int(plan_ts))


def _overrides_by_generation(con):
    """Korekty PM pogrupowane po GENERACJI planu — jedno zapytanie na przebieg.

    Zwraca `(by_gen, diag)`:

      * `by_gen[(token, tf, direction, plan_ts_ms)] = {"obs_id", "ts",
        "override", "source"}` — `override` ma format `ctx["levels_override"]`
        (`entry/sl/tp1/tp2/direction/source/ts`), wiec wchodzi do
        `_paper_levels` ta sama sciezka co korekta zapisana wprost na wierszu,
      * `diag` — liczniki i indeks poboczny:
          `events`         ile zdarzen w `obs_level_overrides`,
          `keys`           ile roznych generacji w mapie,
          `brak_generacji` zdarzenia bez `plan_ts` (nie da sie sparowac),
          `ambiguous`      klucze, na ktorych zdarzenia pochodza z ROZNYCH
                           `obs_id` (dwa wiersze planu tej samej generacji),
          `by_side`        `{(token, tf, side): {plan_ts: obs_id}}` — potrzebne,
                           zeby odroznic „brak pary" od „inna generacja",
          `table`          czy tabela istnieje (na bazie bez korekt: False).

    Zrodlo prawdy = `obs_level_overrides` (append-only audyt korekt PM).
    Na tym samym kluczu WYGRYWA najnowszy `o.ts` — drag entry -> SL -> TP to
    kolejne zdarzenia JEDNEJ korekty, a nie konkurencyjne prawdy. Gdy na
    jednym kluczu stoja rozne `obs_id`, wybieramy najnowsze i glosno to
    logujemy: ciche przyjecie ktoregokolwiek z nich byloby zgadywaniem.

    Tabela nalezy do warstwy Node (`ensureOverrideTable`), wiec na bazie bez
    korekt zwracamy pusta mape (zero korekt, nie blad).
    """
    by_gen = {}
    diag = {"events": 0, "keys": 0, "brak_generacji": 0, "ambiguous": 0,
            "by_side": {}, "table": False}
    try:
        cols = {r[1] for r in con.execute(
            "PRAGMA table_info(obs_level_overrides)")}
    except Exception:                                          # noqa: BLE001
        cols = set()
    if "obs_id" not in cols:
        return by_gen, diag
    diag["table"] = True
    # `json_valid` w CASE: jeden wiersz z ucietym/niepoprawnym `context_json`
    # nie moze wywalic calego prefetchu (wtedy wszystkie korekty znikaja po
    # cichu). Brak JSON-a => '{}' => plan_ts NULL => koszyk `brak_generacji`.
    ctx_expr = ("CASE WHEN json_valid(s.context_json)"
                " THEN s.context_json ELSE '{}' END")
    sql = ("SELECT o.id AS ov_id, o.obs_id, o.ts AS ov_ts, o.entry, o.sl,"
           " o.tp1, o.tp2, o.direction AS ov_dir, o.source,"
           " s.token, s.tf, s.direction AS obs_dir,"
           " json_extract(%s,'$.plan.plan_ts') AS plan_ts_a,"
           " json_extract(%s,'$.plan_ts')      AS plan_ts_b,"
           " json_extract(%s,'$.plan_ts_sec')  AS plan_ts_sec"
           "  FROM obs_level_overrides o"
           "  JOIN observations s ON s.id = o.obs_id"
           " ORDER BY o.ts ASC, o.id ASC") % ((ctx_expr,) * 3)
    try:
        rows = con.execute(sql).fetchall()
    except Exception as exc:                                   # noqa: BLE001
        log("paper: korekta PM: odczyt obs_level_overrides nieudany"
            " (%s) — tor auto liczy wylacznie z planu" % exc)
        return by_gen, diag
    by_side = diag["by_side"]
    for r in rows:
        d = dict(r)
        diag["events"] += 1
        pts = (_to_ms(d.get("plan_ts_a")) or _to_ms(d.get("plan_ts_b"))
               or _to_ms(d.get("plan_ts_sec")))
        side = str(d.get("ov_dir") or d.get("obs_dir") or "").upper()
        key = _gen_key(d.get("token"), d.get("tf"), side, pts)
        if key is None:
            diag["brak_generacji"] += 1
            continue
        try:
            ov_ts = int(d.get("ov_ts") or 0)
            obs_id = int(d.get("obs_id") or 0)
        except (TypeError, ValueError):
            diag["brak_generacji"] += 1
            continue
        by_side.setdefault(key[:3], {})[int(key[3])] = obs_id
        prev = by_gen.get(key)
        if prev is not None and int(prev["ts"]) > ov_ts:
            continue
        if prev is not None and int(prev["obs_id"]) != obs_id:
            diag["ambiguous"] += 1
            log("paper: korekta PM: niejednoznaczna para (generacja=%s,"
                " wiersze=[obs=%d ts=%d, obs=%d ts=%d]), wybrano obs=%d"
                % (key, int(prev["obs_id"]), int(prev["ts"]), obs_id, ov_ts,
                   obs_id))
        by_gen[key] = {
            "obs_id": obs_id, "ts": ov_ts, "source": d.get("source"),
            "override": {"entry": d.get("entry"), "sl": d.get("sl"),
                         "tp1": d.get("tp1"), "tp2": d.get("tp2"),
                         "direction": side, "source": d.get("source"),
                         "ts": ov_ts}}
    diag["keys"] = len(by_gen)
    return by_gen, diag


# Kody zwracane przez `_pair_override_from_plan` — po jednym na kandydata.
OV_PAIR_OWN = "own"                    # wlasna korekta wiersza (precedencja jak dotad)
OV_PAIR_APPLIED = "applied"            # korekta z wiersza planu, TA SAMA generacja
OV_PAIR_MISMATCH = "mismatch"          # korekta jest, ale z INNEJ generacji planu
OV_PAIR_NO_PAIR = "no_pair"            # brak jakiejkolwiek korekty na (token,tf,side)
OV_PAIR_NO_GEN = "brak_generacji"      # nie da sie ustalic plan_ts po stronie alertu


def _pair_override_from_plan(ctx, row, side, by_gen=None, diag=None):
    """Dolacza korekte PM z wiersza planu do `ctx` — TA SAMA generacja albo nic.

    Precedencja (swiadomie waska, karta t_b87407aa):

      1) `ctx["levels_override"]` obecne => zostawiamy (zachowanie z
         t_ce1d64f5, zero zmian: korekta zapisana wprost na wierszu wygrywa),
      2) inaczej szukamy w `by_gen` po `(token, tf, direction, plan_ts)`,
      3) trafienie => `levels_override` + `levels_override_ts` +
         `levels_override_from='plan_row:<obs_id>'` (audyt: z KTOREGO wiersza
         planu poszla korekta),
      4) brak trafienia, ale istnieje korekta na tym samym `(token,tf,side)`
         z innym `plan_ts` => kod `mismatch` (wolajacy loguje i liczy; to
         NIE jest para — inaczej korekta dotyczylaby innej generacji planu).

    Zwraca kod (`OV_PAIR_*`). Funkcja jest czysta poza mutacja `ctx` — zadnego
    SQL, zadnego zapisu do bazy; cala walidacja geometrii zostaje w
    `_levels_override` (korekta z innej generacji nie jest nawet dokladana).
    """
    ctx = ctx if isinstance(ctx, dict) else {}
    row = row if isinstance(row, dict) else {}
    ov = ctx.get("levels_override")
    if isinstance(ov, dict) and ov:
        return OV_PAIR_OWN
    if not by_gen:
        return OV_PAIR_NO_PAIR
    plan_ts = _ctx_plan_ts(ctx)
    key = _gen_key(row.get("token"), row.get("tf"), side, plan_ts)
    if key is None:
        return OV_PAIR_NO_GEN
    hit = by_gen.get(key)
    if hit is not None:
        ctx["levels_override"] = dict(hit["override"])
        ctx["levels_override_ts"] = int(hit["ts"])
        ctx["levels_override_from"] = "plan_row:%d" % int(hit["obs_id"])
        return OV_PAIR_APPLIED
    if ((diag or {}).get("by_side") or {}).get(key[:3]):
        return OV_PAIR_MISMATCH
    return OV_PAIR_NO_PAIR


def _activation_fill(side, bars, trigger, entry, expires_ts, now_ms,
                     deadline_ts=None):
    """Aktywacja -> wypełnienie na swiecach od `ts` obserwacji.

    Trzy warunki otwarcia (karta t_9ca05076 §C):
      1) AKTYWACJA: LONG `high >= trigger`, SHORT `low <= trigger`
         (trigger = poziom V1 z planu: kijun / min(low,9)),
      2) WYPELNIENIE (wejscie limitowe): po aktywacji LONG `low <= entry`,
         SHORT `high >= entry` (entry = poziom V2, tenkan),
      3) WAZNOSC: oba zdarzenia w oknie planu (`bar_ts <= plan_expires_ts`).

    Karta t_8d2dfbce (warstwa 1 bramki fillu): `deadline_ts` to DRUGA, twardsza
    granica liczona od chwili ALERTU (`fill_deadline()`), a nie od `plan_ts`.
    Obowiazuje zawezenie obu granic (`min`). Domyslne `None` = zachowanie
    sprzed karty (sciezki bez bramki: drabinka, `paper_orders`).

    Zwraca (fill_ts, act_ts, reason):
      (ts, ts, None)      — pozycja do otwarcia na barze `fill_ts`,
      (None, None, powod) — brak aktywacji,
      (None, ts, powod)   — aktywowane, ale bez wypełnienia.
    `powod` ∈ {'nie aktywowane', 'nie wypelnione', 'poza TTL planu',
    'po deadline (bramka fillu)'}.
    """
    lg = str(side).upper() == "LONG"
    end_ts = expires_ts
    end_lbl = "poza TTL planu"
    if deadline_ts is not None and (end_ts is None
                                    or int(deadline_ts) < int(end_ts)):
        end_ts = int(deadline_ts)
        end_lbl = DEADLINE_REASON
    act_ts = None
    for b in bars:
        bts = int(b[0])
        if bts > int(now_ms):
            break
        if end_ts is not None and bts > int(end_ts):
            break
        hi, lo = float(b[2]), float(b[3])
        if act_ts is None:
            hit = (hi >= trigger) if lg else (lo <= trigger)
            if hit:
                act_ts = bts
        if act_ts is not None:
            fill = (lo <= entry) if lg else (hi >= entry)
            if fill:
                return bts, act_ts, None
    expired = bool(end_ts is not None and int(now_ms) > int(end_ts))
    if act_ts is None:
        # brak aktywacji: albo okno planu juz minelo, albo setup jeszcze zyje
        return None, None, (end_lbl if expired else "nie aktywowane")
    if expired:
        return None, act_ts, end_lbl
    return None, act_ts, "nie wypelnione"


def _gross_pct(side, entry, exit_price):
    d = 1.0 if str(side).upper() == "LONG" else -1.0
    return d * (float(exit_price) - float(entry)) / float(entry) * 100.0


def _costs(token, hold_ms, funding, side="LONG"):
    """(fees_pct, funding_pct, funding_known) — koszty w procentach.

    Karta t_bc2a2379 (D5): funding ma ZNAK zalezny od strony. HL wyrownuje
    rynek co godzine: stawka dodatnia => longi placa, shorty dostaja; stawka
    ujemna => odwrotnie. Koszt (dodatni = wydatek) liczymy wiec jako
    `+rate * godziny` dla LONG i `-rate * godziny` dla SHORT. Poprzednia
    wersja brala `abs(rate)`, czyli funding byl ZAWSZE kosztem — dla SHORT-a
    przy stawce dodatniej zanizala wynik (i nigdy nie dawala przychodu).
    """
    fees = TAKER_FEE_PCT * 2.0
    rate = (funding or {}).get(token)
    if rate is None:
        return fees, 0.0, False
    hours = max(0.0, float(hold_ms) / 3600_000.0)
    sign = 1.0 if str(side).upper() == "LONG" else -1.0
    return fees, sign * float(rate) * hours * 100.0, True


def _pnl(side, entry, exit_price, risk_sl, hold_ms, token, funding):
    """(pnl_pct, fees_pct, funding_pct, r_multiple, funding_known)."""
    gross = _gross_pct(side, entry, exit_price)
    fees, fund, known = _costs(token, hold_ms, funding, side)
    net = gross - fees - fund
    r = None
    if risk_sl:
        risk_pct = abs(float(entry) - float(risk_sl)) / float(entry) * 100.0
        if risk_pct > 0:
            r = net / risk_pct
    return round(net, 4), round(fees, 4), round(fund, 4), \
        (round(r, 4) if r is not None else None), known


def _paper_rr_entry(entry, sl, tp):
    """RR z GEOMETRII planu: |TP - entry| / |entry - SL| (karta t_fa2250f4 Z1).

    NIE z `plan.rr` silnika: na 21 T2 (30.11.2026) 2 wiersze mialy `plan.rr`
    rozbiezne z geometria (`lilben_limit`: `plan.rr` 3,574 a geometryczne
    1,50) — bramka na `plan.rr` przepuscilaby setup o RR 1,5.
    Wzór i prog sa te same co C3 w warstwie planu (`plan_core.rr_from_entry`
    / `MIN_RR_ENTRY`), bo `plan.entry` = limit V2, `plan.sl` = inwalidacja,
    `plan.tp1` = pierwszy magnes.
    """
    try:
        risk = abs(float(entry) - float(sl))
        if risk <= 0:
            return None
        return abs(float(tp) - float(entry)) / risk
    except (TypeError, ValueError):
        return None


def _paper_ctx_json(rr_entry, tp_src="tp1", tier=None, score_pct=None):
    """`context_json` setupu paper — metryka kontekstowa, NIE bramka (t_3fa56d5e).

    `rr_entry` bylo liczone w `paper_open` od karty t_fa2250f4, ale ladowalo
    wylacznie w tekscie `paper_decisions.detail` — poza jakimkolwiek raportem.
    Teraz trafia do wiersza pozycji, zeby statystyka (WR/R po kubelkach RR)
    liczyla sie z bazy, a nie z parsowania stringa audytu.

    Karta t_548383e4 pkt 4 (ZNACZNIK POCHODZENIA): kazda pozycja niesie
    `opened_by='observer'` i `triage_tier`, zeby statystyki dac sie ciac per
    warstwa (kto otworzyl + z jakiego tieru), oraz `score_percentile` — wage,
    ktora faktycznie weszla do `size_pct`. Wiersz powstaje ZAWSZE (takze bez
    `rr_entry`), bo proveniencja nie moze zalezec od metryki geometrycznej.

    Bramka wejscia zostaje WYLACZONA: `plan_core.MIN_RR_ENTRY = 0.0`
    (decyzja Bill t_817bd4fe pkt 3, spojna z t_393a55b7 — nie zawężamy
    uniwersum, ryzyko regulujemy parametrami zlecenia). Ta funkcja nie
    zmienia ZADNEJ decyzji: zwraca JSON.
    """
    out = {}                                   # type: dict
    out["opened_by"] = "observer"
    out["triage_tier"] = str(tier or PAPER_TIER).upper()
    if score_pct is not None:
        out["score_percentile"] = round(float(score_pct), 2)
    if rr_entry is not None:
        out["rr_entry"] = round(float(rr_entry), 4)
        out["rr_entry_src"] = "geometry_%s" % (tp_src or "tp1")
    try:
        return json.dumps(out, ensure_ascii=False, sort_keys=True)
    except (TypeError, ValueError):
        return None


def _paper_geom_ok(side, entry, sl, tp):
    """Z2: spojnosc geometrii planu — LONG `sl < entry < tp`, SHORT odwrotnie.

    Precedens z produkcji (POLYX 1h LONG: `trigger_up` 0,0248925 przy
    `invalidation_up` 0,024918) — plan, ktorego SL lezy po tej samej stronie
    entry co TP, nie jest planem, tylko bledem danych. Nierownosci sa scisle:
    entry == sl to zerowe ryzyko (RR nieokreslone).
    """
    try:
        e, s, t = float(entry), float(sl), float(tp)
    except (TypeError, ValueError):
        return False
    if str(side).upper() == "LONG":
        return s < e < t
    return s > e > t


# ------------------------------------------------------------- drabinka: silnik
# Karta t_2a92cb29 — funkcje nizej obsluguja WYLACZNIE tryb LADDER_N > 1.
# Sciezka LADDER_N=1 (domyslna) nie wola zadnej z nich, wiec zachowanie na
# produkcji jest identyczne jak przed wdrozeniem karty.
def _ladder_id_of(obs_id):
    """Klucz grupy nog jednego setupu (= str(obs_id))."""
    return str(int(obs_id))


def _ladder_plan_played(con, token, tf, side, entry):
    """Czy ten plan byl juz zagrany (rejestr nog), zeby nie otwierac 2x.

    Odpowiednik starego guardu `plan juz wykorzystany` dla drabinki: patrzy na
    REJESTR NOG (nie na paper_positions), bo noga czekajaca na fill nie ma
    jeszcze wiersza pozycji. Kilka wierszy T2 tej samej trojki dzieli geometrie
    jednego planu — drugi setup nie moze zdublowac ekspozycji.
    """
    try:
        return con.execute(
            "SELECT COUNT(*) FROM paper_ladder_legs"
            " WHERE token=? AND tf=? AND side=? AND entry=?"
            "   AND status IN ('pending','filled')",
            (token, tf, side, float(entry))).fetchone()[0]
    except Exception:                                          # noqa: BLE001
        return 0


def _ladder_upsert_attempts(con, ladder_id, obs_id, token, tf, side, legs,
                            trigger, created_ts, expires_ts):
    """Zapisuje 3 nogi setupu do rejestru (`paper_ladder_legs`).

    `INSERT OR IGNORE` + UNIQUE(ladder_id, leg): powtorka przebiegu nie mnozy
    nog, a nogi 'invalid' zostaja w rejestrze z powodem (audyt: „dlaczego ta
    noga nie istnieje"). Zwraca liczbe NOWYCH wierszy.
    """
    n_new = 0
    for lg in legs:
        n_new += con.execute(
            "INSERT OR IGNORE INTO paper_ladder_legs"
            " (ladder_id, leg, obs_id, token, tf, side, entry, sl, tp1, tp2,"
            "  trigger, risk_pct, size_pct, rr, status, reason, created_ts,"
            "  expires_ts)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (ladder_id, int(lg["leg"]), int(obs_id), token, tf, side,
             lg["entry"], lg["sl"], lg["tp1"], lg["tp2"], trigger,
             lg["risk_pct"], lg["size_pct"], lg["rr"], lg["status"],
             lg["reason"], int(created_ts),
             (int(expires_ts) if expires_ts else None))).rowcount
    return n_new


def _ladder_fill_one(con, a, now_ms, bars_fn, tx=True):
    """Proba wypelnienia JEDNEJ nogi drabinki.

    `tx=True` — wlasna transakcja (BEGIN IMMEDIATE) wokol INSERT pozycji i
    UPDATE rejestru; `tx=False` — caller jest juz w transakcji (tak wola to
    `_ladder_setup`, gdzie rejestr + fill + audyt decyzji sa JEDNA transakcja).
    SQLite nie zna transakcji zagniezdzonych, wiec to rozroznienie jest
    obowiazkowe, nie kosmetyczne.

    Kolejnosc jak w `paper_open` (A2/A8): aktywacja triggera V1 -> dojscie do
    WLASNEGO poziomu nogi -> okno planu. Noga glebsza wypelnia sie tylko, gdy
    cena faktycznie doszla do jej poziomu — dlatego kazda noga ma wlasny
    `opened_ts` (bar swojego fillu) i zyje pozniej niezaleznie.

    Zwraca dict: {status: 'filled'|'pending'|'unfilled', reason, position_id}.
    """
    lid = str(a["ladder_id"])
    token, tf, side = a["token"], a["tf"], str(a["side"]).upper()
    # ten sam token moze byc zajety przez INNY setup — wtedy noga czeka
    # (do konca okna planu), bo guard „token juz otwarty" jest na poziomie
    # SETUPU, nie wiersza
    try:
        other = con.execute(
            "SELECT COUNT(*) FROM paper_positions"
            " WHERE token=? AND closed_ts IS NULL AND COALESCE(ladder_id,'')<>?"
            # Karta t_5e1d1455: lustro `pm_levels` NIE zajmuje tokenu —
            # to pomiar, nie ekspozycja (inaczej wirtualny wiersz blokowalby
            # realna noge drabinki).
            "   AND COALESCE(track,'auto')<>?",
            (token, lid, PM_LEVELS_TRACK)).fetchone()[0]
    except Exception:                                          # noqa: BLE001
        other = 0
    expires = a.get("expires_ts")
    expired = bool(expires is not None and int(now_ms) > int(expires))
    if other:
        if expired:
            con.execute("UPDATE paper_ladder_legs SET status='unfilled',"
                        " reason='token zajety innym setupem' WHERE id=?",
                        (a["id"],))
            return {"status": "unfilled", "reason": "token zajety innym setupem"}
        return {"status": "pending", "reason": "token zajety innym setupem"}
    try:
        since = int(a["created_ts"])
        bars = [b for b in (bars_fn(token, tf, since) or [])
                if since <= int(b[0]) <= int(now_ms)]
    except Exception:                                          # noqa: BLE001
        bars = []
    fill_ts, act_ts, why = _activation_fill(
        side, bars, a["trigger"], a["entry"], expires, now_ms)
    if why is None and fill_ts is not None:
        try:
            if tx:
                con.execute("BEGIN IMMEDIATE")
            cur = con.execute(
                "INSERT INTO paper_positions (obs_id, token, tf, side, entry,"
                " sl, tp1, tp2, size_pct, opened_ts, exit_reason, risk_sl,"
                " leg, ladder_id, ladder_leg, risk_pct, context_json)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (int(a["obs_id"]), token, tf, side, a["entry"], a["sl"],
                 a["tp1"], a["tp2"], a["size_pct"], int(fill_ts),
                 "OPEN:entry=%s;act=%d;ladder=%d/%d"
                 % ("v2", int(act_ts), int(a["leg"]), int(ladder_n())),
                 a["sl"], "entry", lid, int(a["leg"]), a["risk_pct"],
                 # Karta t_3fa56d5e (§B): metryka RR rowniez na nogach drabinki.
                 _paper_ctx_json(
                     _paper_rr_entry(a["entry"], a["sl"],
                                     a["tp1"] if a["tp1"] is not None
                                     else a["tp2"]),
                     "tp1" if a["tp1"] is not None else "tp2")))
            pid = cur.lastrowid
            con.execute(
                "UPDATE paper_ladder_legs SET status='filled', filled_ts=?,"
                " position_id=?, reason=NULL WHERE id=?",
                (int(fill_ts), int(pid), a["id"]))
            if tx:
                con.execute("COMMIT")
            return {"status": "filled", "reason": None,
                    "position_id": int(pid), "fill_ts": int(fill_ts),
                    "leg": int(a["leg"]),
                    "act_ts": (int(act_ts) if act_ts is not None else None)}
        except Exception:
            if tx:
                try:
                    con.execute("ROLLBACK")
                except Exception:                              # noqa: BLE001
                    pass
            raise
    if expired:
        con.execute("UPDATE paper_ladder_legs SET status='unfilled',"
                    " reason=? WHERE id=?", (why or "poza TTL planu", a["id"]))
        return {"status": "unfilled", "reason": why or "poza TTL planu",
                "act_ts": (int(act_ts) if act_ts is not None else None)}
    return {"status": "pending", "reason": why,
            "act_ts": (int(act_ts) if act_ts is not None else None)}


def _ladder_fill_pass(con, now_ms, bars_fn, dry_run=False, ladder_id=None):
    """Domknij wszystkie nogi 'pending' (globalnie albo jednej drabinki).

    MUSI byc wolane takze POZA petla po obserwacjach: gdy L1 sie wypelnil,
    `obs_id` wpada do `paper_positions` i selektor nie poda go juz nigdy —
    bez tego kroku L2/L3 czekajace glebiej nie mialyby kto wypelnic.
    """
    sql = ("SELECT * FROM paper_ladder_legs WHERE status='pending'")
    args = ()
    if ladder_id is not None:
        sql += " AND ladder_id=?"
        args = (str(ladder_id),)
    rows = [dict(r) for r in con.execute(sql + " ORDER BY id", args).fetchall()]
    out = {"pending": 0, "filled": 0, "unfilled": 0, "filled_legs": [],
           "setups": set()}
    for a in rows:
        if dry_run:
            out["pending"] += 1
            continue
        res = _ladder_fill_one(con, a, now_ms, bars_fn)
        st = res.get("status")
        out[st] = out.get(st, 0) + 1
        if st == "filled":
            out["filled_legs"].append(res.get("leg"))
            out["setups"].add(str(a["ladder_id"]))
    out["filled_setups"] = len(out["setups"])
    out.pop("setups", None)
    return out


def _ladder_setup(con, r, lv, ctx, side, token, tf, bars, expires, now_ms,
                  dry_run=False, decide=None):
    """Rejestruje (i od razu probuje wypelnic) trzy nogi jednego setupu.

    Nazwy pol w logu/audycie: `ladder` (grupa nog), `leg` (1..3). Zwraca dict
    z licznikami: registered / filled / filled_legs / invalid / activated.
    """
    lid = _ladder_id_of(r["id"])
    out = {"registered": 0, "filled": 0, "filled_legs": [], "invalid": 0,
           "activated": 0, "reason": None}
    if _ladder_plan_played(con, token, tf, side, lv["entry"]):
        out["reason"] = "plan juz wykorzystany (drabinka)"
        if decide:
            decide("skip", out["reason"],
                   "entry=%s ladder=%s" % (lv["entry"], lid))
        return out
    atr1d = _atr_1d(token)
    legs = _ladder_legs(side, lv, ctx, atr1d)
    valid = [lg for lg in legs if lg["status"] == "pending"]
    out["invalid"] = len(legs) - len(valid) if legs else 0
    if not valid:
        out["reason"] = "drabinka: brak waznych nog"
        if decide:
            decide("skip", out["reason"],
                   "legs=%s" % [(lg["leg"], lg["reason"]) for lg in legs])
        return out
    created_ts = int(bars[0][0]) if bars else int(r.get("ts") or now_ms)
    n = ladder_n()
    if dry_run:
        # dry-run nic nie zapisuje: licznik = 1 setup + plan nog (bez fillu)
        out["registered"] = 1
        out["legs_planned"] = len(valid)
        out["filled"] = 0
        return out
    con.execute("BEGIN IMMEDIATE")
    try:
        out["registered"] = _ladder_upsert_attempts(
            con, lid, r["id"], token, tf, side, legs, lv["trigger"],
            created_ts, expires)
        rows = [dict(x) for x in con.execute(
            "SELECT * FROM paper_ladder_legs WHERE ladder_id=?"
            " AND status='pending' ORDER BY leg", (lid,)).fetchall()]
        for a in rows:
            res = _ladder_fill_one(
                con, a, now_ms, _bars_provider_lambda(bars, token, tf), tx=False)
            if res.get("act_ts") is not None:
                out["activated"] += 1
            if res.get("status") == "filled":
                out["filled_legs"].append(res.get("leg"))
        out["filled"] = len(out["filled_legs"])
        if decide:
            if out["filled"]:
                decide("open", None,
                       "drabinka L%s/%d filled=%s entry=%s sl=%s tp1=%s"
                       " risk=%s size=%s atr_1d=%s"
                       % ([lg["leg"] for lg in valid], n, out["filled_legs"],
                          lv["entry"], lv["sl"], lv["tp1"],
                          [lg["risk_pct"] for lg in valid],
                          [lg["size_pct"] for lg in valid], atr1d))
            else:
                decide("skip", "drabinka: czeka na fill",
                       "legs=%s n=%d bars=%d" % ([lg["leg"] for lg in valid],
                                                 n, len(bars)))
        con.execute("COMMIT")
    except Exception:
        try:
            con.execute("ROLLBACK")
        except Exception:                                      # noqa: BLE001
            pass
        raise
    return out


def _bars_provider_lambda(bars, token, tf):
    """`bars_fn` z JEDNEJ listy swiec (ta sama, ktora juz wczytal paper_open).

    Dzieki temu nogi wypelniane od razu nie bija drugi raz w dysk/HL, a wynik
    jest identyczny z `bars_fn(token, tf, since)`.
    """
    def fn(t, f, since_ms):
        if str(t) != str(token) or str(f) != str(tf):
            return []
        return [b for b in bars if int(b[0]) >= int(since_ms)]
    return fn



def _paper_tier_gate(ctx):
    """Pkt 1 karty t_548383e4: wejscie WYLACZNIE z T2.

    Tier czytamy z `context_json` (jedyne zrodlo prawdy — ingest przepisuje
    `$.tier` z kandydata triage'a). Zwraca `(ok, powod)`. `kind` NIE jest
    tu sprawdzany: to transport, nie decyzja.
    """
    tier = str((ctx or {}).get("tier") or "").strip().upper()
    if tier != PAPER_TIER:
        return False, "tier=%s (wymagane %s)" % (tier or "brak", PAPER_TIER)
    return True, ""


def _size_weight(pct):
    """Waga z oceny triage'a: percentyl 0..100 -> 0.25..1.0 budzetu."""
    p = max(0.0, min(100.0, float(pct)))
    return SIZE_WEIGHT_MIN + (SIZE_WEIGHT_MAX - SIZE_WEIGHT_MIN) * (p / 100.0)


def _score_percentile(con, row, ctx, now_ms):
    """Percentyl `score_q` obserwacji w obrebie (engine, tf), okno 30 dni.

    Karta t_548383e4 pkt 3: `size_pct` ma wynikac z OCENY triage'a, nie z
    domyslnej wartosci executora. Brak oceny (za malo historii albo brak
    score_q) => `None` => pozycja NIE powstaje (nie 0,1 %).
    """
    score = row.get("score_q")
    if score is None:
        score = (ctx or {}).get("score_q")
    if score is None:
        return None
    try:
        score = float(score)
    except (TypeError, ValueError):
        return None
    engine = str((ctx or {}).get("engine") or row.get("source") or "")
    tf = row.get("tf")
    since = int(now_ms) - SCORE_PCT_WINDOW_DAYS * 24 * 3600 * 1000
    try:
        r = con.execute(
            "SELECT SUM(CASE WHEN score_q <= ? THEN 1 ELSE 0 END), COUNT(*)"
            "  FROM observations"
            " WHERE ts >= ? AND tf = ? AND score_q IS NOT NULL"
            "   AND COALESCE(json_extract(context_json,'$.engine'), source)"
            "       = ?",
            (score, since, tf, engine)).fetchone()
    except Exception:                                          # noqa: BLE001
        return None
    le, n = (r[0] or 0), (r[1] or 0)
    if n < SCORE_PCT_MIN_N:
        return None
    return round(100.0 * float(le) / float(n), 2)


def paper_open(con, now_ms, limit=None, dry_run=False, bars_fn=None,
               funding=None):
    """Otwiera pozycje z obserwacji T2, ktore maja GEOMETRIE PLANU z triage.

    Karta t_9ca05076 §C:
      * `PAPER_KINDS=("alert",)` — ingest robi z T2 `kind='alert'`,
      * zycie setupu = **TTL planu**, nie rozliczenie obserwacji — dlatego
        NIE filtrujemy `outcome IS NULL` (setup rozliczony po 48 h TTL
        „alert" nie moze ubic pozycji, ktora plan trzyma 40 barow TF),
        **z jednym wyjatkiem** (karta t_8d2dfbce, warstwa 2): dla tf <= 3 h
        fill na swiecy PO zamknieciu bara rozliczenia jest innym trade'em
        i w trybie `PAPER_LATE_FILL_GATE=block` nie otwiera pozycji
        (`paper_decisions.reason='skipped_late_fill'`). W trybie domyslnym
        'measure' taki fill przechodzi i jest oznaczony jako
        `late_fill_allowed` — decyzja o blokadzie nalezy do PM, a pomiar
        (replay 01.12.2026) pokazal, ze blokada POGARSZA sredni R przy
        utracie 63,6 % proby,
      * otwarcie wymaga trzech warunkow: aktywacja (trigger V1) ->
        wypełnienie (poziom V2, wejscie limitowe) -> w oknie TTL planu,
      * `opened_ts` = bar WYPELNIENIA (nie ts obserwacji).

    Bramki jakosci planu (karta t_fa2250f4, decyzja PAPER-T2 30.11.2026):
      * R2 — komplet `entry`+`sl`+`trigger`+(`tp1`|`tp2`), bez fallbacku
        `entry=close` (selekcja SQL wymaga `$.plan.entry`),
      * R4/Z1 — `rr_entry = |TP-entry| / |entry-SL|` liczony z GEOMETRII planu
        (nie z `plan.rr`) jest **METRYKA KONTEKSTOWA**, nie filtrem: zapis
        do `context_json` setupu (`ctx.rr_entry`, karta t_3fa56d5e) i raport
        po kubelkach RR. Bramka wejscia jest **WYLACZONA ŚWIADOMIE** —
        `plan_core.MIN_RR_ENTRY = 0.0` (decyzja Bill t_817bd4fe pkt 3,
        spojna z t_393a55b7: nie zawężamy uniwersum, ryzyko regulujemy
        parametrami zlecenia, nie filtrem kandydatow). Warunek progu zostaje
        w kodzie (jedno zrodlo progu C3), ale przy 0.0 nie odrzuca niczego,
        a etykieta powodu jest budowana z `PAPER_MIN_RR_ENTRY`, nie z „2,0",
      * Z2 — spojnosc geometrii LONG/SHORT; naruszenie -> `geometria niespojna`
        (fraza `plan_core.GEOMETRY_BAD`),
      * R3 — aktywacja triggera -> powrot do entry w oknie planu.
    Alert, ktory nie przejdzie R2-R4, zostaje WYLACZNIE informacyjny:
    nie otwiera pozycji i jest liczony w lejku z jawnym powodem.

    AUDYT (karta t_71b22ac7): kazda decyzja — `open` i kazdy `skip` wraz
    z powodem — trafia do tabeli `paper_decisions` (schema_paper.sql) w tej
    samej transakcji co insert pozycji. Linia logu `[obs] paper: ...` zostaje
    bez zmian (zrodlo prawdy o przebiegu = baza), wiec rotacja logu nie
    kasuje odpowiedzi na pytanie „dlaczego ten T2 nie wszedl".
    """
    paper_init(con)
    bars_fn = bars_fn or _bars_provider()
    funding = load_funding() if funding is None else funding
    # R1 (selektor): kind='alert' x tier='T2'. Filtry geometrii NIE sa juz
    # w SQL — kazdy wiersz jest klasyfikowany w Pythonie z JAWNYM powodem
    # (karta t_fa2250f4 Z5/A3: „brak planu", „brak sl", „brak tp",
    # „plan nieaktywny", „geometria niespojna", „rr<2.0" musza byc
    # rozroznialne). Wczesniej brak kompletu poziomow zwijal sie do jednego
    # koszyka „brak planu" liczonego jako n_t2 - len(rows).
    rows = [dict(r) for r in con.execute(
        "SELECT id, ts, kind, token, tf, direction, stage, score_q, source,"
        " outcome, outcome_ts,"
        " context_json"
        "  FROM observations"
        " WHERE kind IN (%s)"
        "   AND json_extract(context_json,'$.tier')='T2'"
        "   AND id NOT IN (SELECT obs_id FROM paper_positions)"
        " ORDER BY ts ASC" % ", ".join("?" * len(PAPER_KINDS)),
        PAPER_KINDS).fetchall()]
    items = []
    for r in rows:
        ctx = r.get("context_json")
        if isinstance(ctx, str):
            try:
                ctx = json.loads(ctx)
            except Exception:                                  # noqa: BLE001
                ctx = {}
        items.append((r, ctx or {}))
    # Karta t_b87407aa: KOREKTA PM Z WIERSZA PLANU. Prefetch raz na przebieg —
    # korekta PM siedzi na wierszu `kind='plan'` (poza selektorem R1), wiec bez
    # tego kroku `_paper_levels` nigdy jej nie zobaczy. `_paper_levels` zostaje
    # czysta funkcja (bez `con`): para jest liczona TU i wstrzyknieta do `ctx`
    # w formacie, ktory `_levels_override` juz waliduje (geometria, kierunek,
    # swiezosc). Para jest TWARDA: `(token, tf, direction, plan_ts)`.
    ov_by_gen, ov_diag = _overrides_by_generation(con)
    ov_prefetch = {"rows": 0, OV_PAIR_OWN: 0, OV_PAIR_APPLIED: 0,
                   OV_PAIR_MISMATCH: 0, OV_PAIR_NO_PAIR: 0, OV_PAIR_NO_GEN: 0}
    for _r, _c in items:
        ov_prefetch["rows"] += 1
        _side_p = str(_r.get("direction") or "").upper()
        _code = _pair_override_from_plan(_c, _r, _side_p, ov_by_gen, ov_diag)
        ov_prefetch[_code] = ov_prefetch.get(_code, 0) + 1
        if _code == OV_PAIR_MISMATCH:
            # Jedna linia na przypadek: korekta JEST, ale dotyczy innej
            # generacji planu. Przyjecie jej byloby hindsightem na starym
            # wejsciu (dowod: alert BIGTIME 3104, okno planu wygasle).
            _akey = _gen_key(_r.get("token"), _r.get("tf"), _side_p,
                             _ctx_plan_ts(_c))
            _gens = ((ov_diag.get("by_side") or {}).get(_akey[:3]) or {}) \
                if _akey else {}
            _ov_pts = max(_gens) if _gens else "?"
            log("paper: obs=%s %s %s %s — korekta PM ODRZUCONA: inna"
                " generacja planu (ov_plan_ts=%s != alert_plan_ts=%s, obs=%s)"
                % (_r.get("id"), _r.get("token"), _r.get("tf"), _side_p or "-",
                   _ov_pts, _ctx_plan_ts(_c),
                   _gens.get(_ov_pts, "?") if _gens else "?"))
    # Lejek (wymog karty): ile T2 w bazie w ogole, ile z geometria planu,
    # ile sie aktywowalo, ile wypelnilo. „otwarto 0, pominieto 0" musi miec
    # jawny powod — inaczej nie wiadomo, czy filtr SQL nic nie dopasowal.
    # `n_t2` = T2 bez archiwum C1 (SUPERSEDED), jak dotad.
    n_t2 = sum(1 for _r, c in items
               if str(c.get("plan_state") or "").upper() != "SUPERSEDED")
    opened = skipped = 0
    activated = filled = 0
    superseded = 0
    # Karta t_2a92cb29: licznik setupow zarejestrowanych w drabince (tryb
    # LADDER_N>1). Przy LADDER_N=1 zostaje 0 i nie pojawia sie w logu.
    n_legs = ladder_n()
    registered = 0
    # Karta t_ce1d64f5: ile korekt PM przyjeto / odrzucono (i z jakiego powodu).
    # Karta t_b87407aa: rozbicie przyjetych na ZRODLO — korekta z wiersza planu
    # (`plan_row`) vs zapisana wprost na wierszu kandydata (`alert`). Bez tego
    # rozbicia nie da sie odroznic „routing dziala” od „routing nigdy nie
    # zadzialal, a licznik rosnie z czegos innego”.
    override_applied = 0
    override_rejected = 0
    override_reasons = {}
    override_from_plan = 0
    override_from_alert = 0
    decided = 0                    # ile wierszy audytu faktycznie zapisano
    reasons = {}
    # Karta t_8d2dfbce: liczniki bramki fillu. `past_deadline` (warstwa 1),
    # `skipped_late_fill` (warstwa 2 w trybie 'block'), `late_fill_allowed`
    # (warstwa 2 w trybie 'measure' — fill przeszedl, ale jest jawny).
    past_deadline = 0
    skipped_late_fill = 0
    late_fill_allowed = 0
    gate_mode = late_fill_gate_mode()
    # Kontekst BIEZACEGO wiersza dla audytu decyzji (karta t_71b22ac7):
    # `_skip` musi wiedziec, ktorej obserwacji dotyczy powod. token/tf/side/
    # score_q kopiujemy do `paper_decisions`, zeby raport nie musial joinowac
    # `observations` (a po rotacji logu i tak nie ma czego szukac w tekscie).
    cur = {"obs": None, "token": None, "tf": None, "side": None,
           "score_q": None, "track": AUTO_TRACK}

    def _decide(decision, reason=None, detail=None):
        """Zapisuje decyzje executora do `paper_decisions`.

        Karta t_71b22ac7: dotad „dlaczego ten T2 nie wszedl" zylo wylacznie
        w linii logu `[obs] paper: ... powody={...}`, ktora po rotacji
        /var/log/observations.log znikala. Teraz kazda decyzja (open/skip)
        jest w bazie. Polaczenie jest w AUTOCOMMIT (`isolation_level=None`
        w observations_db.connect), wiec przy otwarciu pozycji transakcje
        otwieramy JAWNIE (BEGIN IMMEDIATE) i obejmuje ona pare
        (INSERT paper_positions + INSERT paper_decisions) — albo oba wiersze
        sa w bazie, albo zadne. `INSERT OR IGNORE` + `UNIQUE(obs_id, run_ts)`
        chroni przed duplikatem przy powtorce przebiegu o tym samym `run_ts`;
        `dry_run` nic nie zapisuje (dry-run nie ma prawa zmieniac bazy).
        """
        nonlocal decided
        r0 = cur["obs"]
        if dry_run or r0 is None:
            return
        decided += con.execute(
            "INSERT OR IGNORE INTO paper_decisions"
            " (obs_id, run_ts, decision, reason, detail, token, tf, side,"
            " score_q, track) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (int(r0["id"]), int(now_ms), decision, reason, detail,
             cur["token"], cur["tf"], cur["side"], cur["score_q"],
             cur["track"])).rowcount

    def _skip(why, detail=None):
        nonlocal skipped
        skipped += 1
        reasons[why] = reasons.get(why, 0) + 1
        _decide("skip", why, detail)

    for r, ctx in items:
        if limit is not None and opened >= limit:
            break
        cur["obs"] = r
        cur["token"] = str(r.get("token") or "").strip() or None
        cur["tf"] = r.get("tf")
        cur["side"] = str(r.get("direction") or "").upper() or None
        cur["score_q"] = r.get("score_q")
        # Karta t_548383e4 pkt 1: BRAMKA TIERU przed czymkolwiek innym.
        # Selektor SQL juz filtruje `$.tier='T2'`, ale bramka w Pythonie jest
        # niezalezna od zapytania — jesli ktos kiedys poluzuje SQL (albo
        # ingest zapisze T1 pod `kind='alert'`), pozycja i tak nie powstanie.
        ok_tier, why_tier = _paper_tier_gate(ctx)
        if not ok_tier:
            _skip("tier!=%s" % PAPER_TIER, why_tier)
            continue
        # C1: archiwum — nie liczy sie do T2 i nie otwiera pozycji.
        # Audyt: archiwum to TEZ decyzja ("nie otwieram, plan zastapiony"),
        # dlatego ma wlasny wiersz z powodem `superseded` (poza licznikiem
        # `pominieto`, tak jak w logu — patrz raport karty).
        if str(ctx.get("plan_state") or "").upper() == "SUPERSEDED":
            superseded += 1
            _decide("skip", "superseded", "plan_state=SUPERSEDED")
            continue
        token = str(r.get("token") or "").strip()
        tf = r.get("tf")
        side = str(r.get("direction") or "").upper()
        if not token or not tf or side not in ("LONG", "SHORT"):
            _skip("brak token/tf/side",
                  "token=%s tf=%s side=%s" % (token or "-", tf or "-",
                                              side or "-"))
            continue
        # Jeden SETUP na token — nie jeden WIERSZ. Karta t_2a92cb29: drabinka
        # zaklada 3 wiersze JEDNEGO setupu (L1/L2/L3), wiec liczymy UNIKALNE
        # setup-y: `ladder_id`, a dla wierszy sprzed drabinki `obs:<obs_id>`.
        # Przy LADDER_N=1 kazdy otwarty wiersz jest osobnym setupem, wiec
        # liczba wychodzi identyczna jak stare `COUNT(*)` — zero zmian.
        # Karta t_c718addd: guard liczy pozycje W TEJ SAMEJ sciezce. Inaczej
        # otwarta pozycja 'auto' blokowalaby zlecenie 'artem_reviewed' na tym
        # samym tokenie i porownanie sciezek nigdy by nie powstalo.
        n_tok = con.execute(
            "SELECT COUNT(DISTINCT COALESCE(ladder_id, 'obs:'||obs_id))"
            "  FROM paper_positions WHERE token=? AND closed_ts IS NULL"
            "    AND COALESCE(track, ?)=?",
            (token, AUTO_TRACK, AUTO_TRACK)).fetchone()[0]
        if n_tok:
            _skip("token juz otwarty", "open_setups_for_token=%d" % n_tok)
            continue
        plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}
        # R2: bez geometrii planu (wariant 1 transportu) alert jest tylko
        # informacyjny — nie ma czego otwierac.
        if not plan:
            _skip("brak planu",
                  "plan_state=%s" % (ctx.get("plan_state") or "-"))
            continue
        # R3 (czesc selektora): plan musi czekac na aktywacje (`state`='WAIT'
        # to stan SILNIKA z plan_log / Lil Bena; gorne `plan_state` jest po
        # Z4 zmapowane na slownik CZEKA/GOTOWE/...).
        pstate = str(plan.get("state") or "")
        if pstate != "WAIT":
            _skip("plan nieaktywny (state=%s)" % (pstate or "?"),
                  "variant=%s" % (plan.get("variant") or "-"))
            continue
        lv = _paper_levels(ctx, side)
        # Karta t_ce1d64f5: korekta PM ma precedencja nad planem — licznik
        # przyjetych/odrzuconych korekt, zeby lej pokazywal JEJ udzial, a nie
        # tylko udzial filtrow planu. Odrzucona korekta = swiadomy wpis z
        # powodem (bez niego „dlaczego PM poprawil, a nic sie nie zmienilo"
        # jest nieodtwarzalne po rotacji logu).
        _ov = lv.get("override") or {}
        # Karta t_b87407aa: z KTOREGO wiersza przyszla przyjeta korekta.
        _ov_from = (ctx.get("levels_override_from")
                    if isinstance(ctx, dict) else None)
        if _ov.get("status") == "applied":
            override_applied += 1
            if _ov_from:
                override_from_plan += 1
            else:
                override_from_alert += 1
            if _ov.get("note") or _ov_from:
                log("paper: obs=%s %s %s %s — korekta PM (%s, ts=%s%s):"
                    " %s"
                    % (r["id"], token, tf, side, _ov.get("source"),
                       _ov.get("ts"),
                       (", zrodlo=%s" % _ov_from) if _ov_from else "",
                       _ov.get("note") or "poziomy przyjete"))
        elif _ov.get("status") == "rejected":
            override_rejected += 1
            override_reasons[_ov["reason"]] = \
                override_reasons.get(_ov["reason"], 0) + 1
            log("paper: obs=%s %s %s %s — korekta PM ODRZUCONA: %s"
                " (zrodlo=%s ts=%s; pozycja liczona z planu)"
                % (r["id"], token, tf, side, _ov["reason"],
                   _ov.get("source"), _ov.get("ts")))
        # Z3: wejscie MUSI byc poziomem planu (`entry` wariantu V2) albo
        # korekta PM (`entry_src='override'`, karta t_ce1d64f5). Dzieki
        # temu fallback `entry_src='close'` jest dla alertow nieosiagalny;
        # galezi `_paper_levels` nie usuwamy, bo korzystaja z niej inne
        # sciezki (legacy/triage signals).
        if lv["entry_src"] not in ("v2", LEVELS_OVERRIDE_SRC):
            _skip("brak entry (poziom planu)",
                  "entry_src=%s" % lv["entry_src"])
            continue
        if lv["sl"] is None:
            _skip("brak sl", "entry=%s trigger=%s" % (lv["entry"],
                                                      lv["trigger"]))
            continue
        if lv["trigger"] is None:
            _skip("brak trigger", "entry=%s sl=%s" % (lv["entry"], lv["sl"]))
            continue
        if lv["tp1"] is None and lv["tp2"] is None:
            _skip("brak tp", "entry=%s sl=%s" % (lv["entry"], lv["sl"]))
            continue
        # --- Z2 (R4a): spojnosc geometrii planu -------------------------
        # TP1 jest pierwszym celem; gdy plan ma tylko TP2, geometrie
        # sprawdzamy na TP2 (R2 dopuszcza `tp1` ALBO `tp2`).
        tp_ref = lv["tp1"] if lv["tp1"] is not None else lv["tp2"]
        if not _paper_geom_ok(side, lv["entry"], lv["sl"], tp_ref):
            _skip(PC.GEOMETRY_BAD, "side=%s entry=%s sl=%s tp=%s"
                  % (side, lv["entry"], lv["sl"], tp_ref))
            continue
        # --- Z1 (R4b): jakosc planu = RR z GEOMETRII, nie z plan.rr -----
        # Karta t_3fa56d5e: przy PAPER_MIN_RR_ENTRY = 0.0 (decyzja Bill
        # t_817bd4fe pkt 3) ten warunek NIE odrzuca niczego — `rr_entry` jest
        # METRYKA: idzie do `context_json` pozycji i do raportu po kubelkach.
        rr_entry = _paper_rr_entry(lv["entry"], lv["sl"], tp_ref)
        tp_src = "tp1" if lv["tp1"] is not None else "tp2"
        if rr_entry is None or rr_entry < PAPER_MIN_RR_ENTRY:
            _skip("rr<%.1f (rr_entry=%s)"
                  % (PAPER_MIN_RR_ENTRY,
                     "?" if rr_entry is None else "%.2f" % rr_entry),
                  "rr_entry=%s" % ("?" if rr_entry is None
                                   else "%.4f" % rr_entry))
            continue
        obs_ts = int(r.get("ts") or now_ms)
        expires = _plan_expires(ctx, tf)
        # Karta t_8d2dfbce warstwa 1: twardy deadline liczony OD ALERTU.
        # `None` = brak danych o oknie planu — wtedy dziala tylko TTL planu.
        deadline = fill_deadline(obs_ts, ctx, tf)
        # Plan nie dziala wstecz: skan aktywacji startuje od max(ts obs, plan_ts).
        # Chroni to przed look-aheadem przy wierszach dosztukowanych backfillem
        # (geometria z najnowszego planu, obserwacja sprzed jego policzenia).
        plan_ts = (ctx.get("plan") or {}).get("plan_ts") \
            if isinstance(ctx.get("plan"), dict) else None
        try:
            scan_from = max(obs_ts, _to_ms(plan_ts) or 0) if plan_ts else obs_ts
        except (TypeError, ValueError):
            scan_from = obs_ts
        bars = [b for b in (bars_fn(token, tf, scan_from) or [])
                if scan_from <= int(b[0]) <= int(now_ms)]
        # --- DRABINKA (karta t_2a92cb29) -------------------------------
        # LADDER_N > 1: rejestrujemy 3 nogi setupu i prosimy o ich fill.
        # Noga, ktora teraz nie doszla do swojego poziomu, zostaje 'pending'
        # i czeka w oknie planu (domyka ja `_ladder_fill_pass` po petli) —
        # dlatego NIE uzywamy tu `_activation_fill` na L1 jako bramki calej
        # trojki. Przy LADDER_N=1 caly ten blok jest pomijany.
        if n_legs > 1:
            res = _ladder_setup(con, r, lv, ctx, side, token, tf, bars,
                                expires, now_ms, dry_run=dry_run,
                                decide=_decide)
            opened += int(res["filled"])
            registered += int(res["registered"])
            filled += 1 if res["filled"] else 0
            if res["activated"]:
                activated += 1
            if res.get("reason"):
                skipped += 1
                reasons[res["reason"]] = reasons.get(res["reason"], 0) + 1
            continue
        fill_ts, act_ts, why = _activation_fill(
            side, bars, lv["trigger"], lv["entry"], expires, now_ms,
            deadline_ts=deadline)
        if act_ts is not None:
            activated += 1
        if why is not None:
            # `bars=0` przy „nie aktywowane" to brak danych, nie brak setupu —
            # bez tego rozroznienia nikt tego nie odtworzy po fakcie.
            if why == DEADLINE_REASON:
                past_deadline += 1
            _skip(why, "bars=%d act_ts=%s deadline=%s"
                  % (len(bars), "-" if act_ts is None else int(act_ts),
                     "-" if deadline is None else int(deadline)))
            continue
        late_reason = None
        # ten sam plan nie moze byc zagrany dwa razy (kilka wierszy T2 tej
        # samej trojki dzieli geometrie jednego planu)
        played = con.execute(
            "SELECT COUNT(*) FROM paper_positions"
            " WHERE token=? AND tf=? AND side=? AND entry=?"
            "   AND COALESCE(track, ?)=?",
            (token, tf, side, lv["entry"], AUTO_TRACK,
             AUTO_TRACK)).fetchone()[0]
        if played:
            _skip("plan juz wykorzystany", "played=%d entry=%s"
                  % (played, lv["entry"]))
            continue
        # --- Karta t_8d2dfbce, warstwa 2: fill po rozliczeniu obserwacji ----
        # Wylacznie tf <= 3 h. LATE_FILL_TFS jest swiadomie waskie: dla 1d/1w
        # rozliczenie trwa dluzej niz opoznienie fillu, wiec regula mierzylaby
        # szum, a nie inny trade (DoD karty).
        # KOLEJNOSC: bramka jest PO guardach ("token juz otwarty", "plan juz
        # wykorzystany") i PRZED otwarciem. Inaczej wiersz, ktory i tak by
        # wypadl, bylby liczony jako `skipped_late_fill` i licznik "utraconej
        # proby" w /paper/stats zawyzalby sie o przypadki, ktore nic nie kosztuja.
        late, late_why = (fill_late_after_resolve(r, fill_ts, tf)
                          if tf in LATE_FILL_TFS else (False, None))
        if late and gate_mode == "block":
            skipped_late_fill += 1
            _skip(LATE_FILL_REASON, late_why or "")
            continue
        if late and gate_mode == "measure":
            late_reason = LATE_FILL_ALLOWED_REASON
        filled += 1
        # Karta t_5e1d1455: budzet ryzyka licza WYLACZNIE sciezki portfela —
        # lustra `pm_levels` (notional_virtual=1) nie moga zmniejszac size'u
        # realnych pozycji, bo inaczej pomiar zmienialby to, co mierzy.
        n_open = con.execute("SELECT COUNT(*) FROM paper_positions"
                             " WHERE closed_ts IS NULL"
                             "   AND " + PORTFOLIO_SQL).fetchone()[0]
        # Karta t_548383e4 pkt 3: WAGA Z OCENY, nie z defaultu executora.
        # `score_percentile` = percentyl `score_q` w obrebie (engine, tf)
        # z okna 30 dni. Brak oceny (za mala proba / brak score_q) => NIE
        # otwieramy: 0,1 % "bo tak" jest zgadywaniem, nie pomiarem.
        score_pct = _score_percentile(con, r, ctx, now_ms)
        if score_pct is None:
            _skip("brak_oceny_score", "score_q=%s tf=%s engine=%s"
                  % (r.get("score_q"), tf, ctx.get("engine") or r.get("source")))
            continue
        size = PAPER_RISK_BUDGET / (n_open + 1) * 100.0 * _size_weight(score_pct)
        size = max(PAPER_MIN_SIZE_PCT, min(PAPER_MAX_SIZE_PCT, size))
        if not dry_run:
            # AUTOCOMMIT (isolation_level=None) => kazdy INSERT commituje sie
            # sam. Zeby pozycja i jej audyt byly ATOMOWE (karta t_71b22ac7),
            # jawna transakcja obejmuje WYLACZNIE pare: albo oba wiersze sa
            # w bazie, albo zadne. Blokada trzyma sie milisekundy, wiec nie
            # szkodzi rownoleglym czytelnikom (WAL) ani API.
            con.execute("BEGIN IMMEDIATE")
            try:
                con.execute(
                    "INSERT INTO paper_positions (obs_id, token, tf, side,"
                    " entry, sl, tp1, tp2, size_pct, opened_ts, exit_reason,"
                    " risk_sl, leg, track, context_json)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (int(r["id"]), token, tf, side, lv["entry"], lv["sl"],
                     lv["tp1"], lv["tp2"], round(size, 4), int(fill_ts),
                     "OPEN:entry=%s;act=%d" % (lv["entry_src"], int(act_ts)),
                     # D2b: poziom ryzyka zapisany na starcie — po TP1 `sl`
                     # pojdzie na entry i tylko ta kolumna pamieta 1R.
                     lv["sl"], "entry", AUTO_TRACK,
                     # Karta t_3fa56d5e (§B): rr_entry to METRYKA w setupie
                     # paper, nie bramka (`MIN_RR_ENTRY` = 0.0). Bez tego pola
                     # statystyka RR musialaby parsowac `paper_decisions.detail`.
                     _paper_ctx_json(rr_entry, tp_src,
                                     tier=str(ctx.get("tier") or PAPER_TIER),
                                     score_pct=score_pct)))
                _decide("open", late_reason,
                        "entry=%s sl=%s tp1=%s tp2=%s rr_entry=%s act=%d"
                        " size=%s open_n_after=%d deadline=%s gate=%s%s"
                        % (lv["entry"], lv["sl"], lv["tp1"], lv["tp2"],
                           "?" if rr_entry is None else "%.4f" % rr_entry,
                           int(act_ts), round(size, 4), n_open + 1,
                           "-" if deadline is None else int(deadline),
                           gate_mode,
                           # Karta t_b87407aa: audyt pochodzenia korekty —
                           # po rotacji logu zostaje w bazie.
                           (" ov_from=%s" % _ov_from) if _ov_from else ""))
                con.execute("COMMIT")
            except Exception:
                con.execute("ROLLBACK")
                raise
        if late_reason:
            late_fill_allowed += 1
        opened += 1
    # Karta t_2a92cb29: domkniecie nog drabinki, ktore czekaja od POPRZEDNICH
    # przebiegow. Musi byc PO petli: po wypelnieniu L1 `obs_id` wpada do
    # `paper_positions` i selektor nie poda tej obserwacji nigdy wiecej, wiec
    # L2/L3 czekajace glebiej nie mialyby kto wypelnic. Nogi biezacego
    # przebiegu sa juz 'filled'/'unfilled', wiec nie licza sie drugi raz.
    ladder_pass = None
    legs_now = opened
    if n_legs > 1 and not dry_run:
        ladder_pass = _ladder_fill_pass(con, now_ms, bars_fn, dry_run=False)
        opened += int(ladder_pass.get("filled", 0))
        filled += int(ladder_pass.get("filled_setups", 0))
    # Karta t_548383e4 pkt 1: DOWOD "pominieto N". Alerty poza T2 nie wchodza
    # do selektora (SQL filtruje tier), wiec bez tego licznika log
    # "otwarto 0, pominieto 0" nie mowi, czy brak T2 = brak sygnalu, czy
    # filtr zjadl kandydatow. Liczone per tier, poza petla — obserwacja
    # bez T2 i tak nie moze otworzyc pozycji.
    tier_rejected = {}
    for _t, _n in con.execute(
            "SELECT COALESCE(json_extract(context_json,'$.tier'),'brak'),"
            " COUNT(*) FROM observations"
            " WHERE kind IN (%s)"
            "   AND COALESCE(json_extract(context_json,'$.tier'),'') <> ?"
            "   AND id NOT IN (SELECT obs_id FROM paper_positions)"
            " GROUP BY 1" % ", ".join("?" * len(PAPER_KINDS)),
            tuple(PAPER_KINDS) + (PAPER_TIER,)).fetchall():
        tier_rejected[str(_t)] = int(_n)
    n_tier_rejected = sum(tier_rejected.values())
    skipped += n_tier_rejected
    if not dry_run:
        con.commit()
    log("paper: tier!=%s pominieto=%d %s (wejscie TYLKO z %s)"
        % (PAPER_TIER, n_tier_rejected, tier_rejected or "{}", PAPER_TIER))
    log("paper: T2=%d aktywowane=%d wypelnione=%d otwarto=%d pominieto=%d"
        " superseded=%d korekty_PM(przyjete=%d odrzucone=%d brak_pary=%d"
        " inne_generacje=%d brak_generacji=%d zrodlo=plan_row:%d/alert:%d)%s"
        " powody=%s"
        % (int(n_t2), activated, filled, opened, skipped, superseded,
           int(override_applied), int(override_rejected),
           # Karta t_b87407aa: `brak_pary` = kandydat bez ZADNEJ korekty na
           # swoim (token,tf,side); `inne_generacje` = korekta jest, ale z
           # innej generacji planu; `brak_generacji` = nie ma czym sparowac
           # (kandydat albo zdarzenie korekty bez `plan_ts`). Kazdy z nich
           # musi umiec pokazac 0 bez wstydu — to raport, nie sukces.
           int(ov_prefetch[OV_PAIR_NO_PAIR]), int(ov_prefetch[OV_PAIR_MISMATCH]),
           int(ov_prefetch[OV_PAIR_NO_GEN]
               + int(ov_diag.get("brak_generacji") or 0)),
           int(override_from_plan), int(override_from_alert),
           (" odrzucone_powody=%s" % override_reasons) if override_reasons
           else "",
           reasons or "{}"))
    # Karta t_8d2dfbce: linia bramki fillu. `tryb` mowi, KTORE warstwy sa
    # aktywne; `po_deadline` i `late` musza byc widoczne takze w trybie
    # 'measure' (inaczej "bramka dziala" byloby nieodroznialne od "bramki nie ma").
    log("paper: bramka fillu tryb=%s deadline_clamp=%g-%gh tf_late=%s"
        " — po_deadline=%d late_fill(block)=%d late_fill(allowed)=%d"
        % (gate_mode, FILL_DEADLINE_CLAMP_H[0], FILL_DEADLINE_CLAMP_H[1],
           "/".join(LATE_FILL_TFS), past_deadline, skipped_late_fill,
           late_fill_allowed))
    if n_legs > 1:
        log("paper: drabinka LADDER_N=%d budzet=%.2f%% wagi=%s"
            " — setupow=%d nogi_teraz=%d nogi_z_zaleglosci=%d pending=%d"
            " unfilled=%d"
            % (n_legs, _ladder_budget_pct(),
               ["%.2f" % w for w in _ladder_weights(n_legs)], registered,
               int(legs_now), int((ladder_pass or {}).get("filled", 0)),
               int((ladder_pass or {}).get("pending", 0)),
               int((ladder_pass or {}).get("unfilled", 0))))
    if not dry_run:
        log("paper: audyt decyzji — paper_decisions run_ts=%d wierszy=%d"
            % (int(now_ms), decided))
    return {"opened": opened, "skipped": skipped, "reasons": reasons,
            "t2_candidates": int(n_t2), "planned": len(rows),
            "activated": activated, "filled": filled, "superseded": superseded,
            "override_applied": int(override_applied),
            "override_rejected": int(override_rejected),
            "override_reasons": override_reasons,
            # Karta t_b87407aa — routing korekty z wiersza planu (para po
            # generacji). `override_prefetch` to raport z prefetchu:
            # ile kandydatow przeszlo, ile mialo wlasna korekte, ile dostalo
            # korekte z planu, ile odrzucono jako inna generacje, ile nie
            # mialo pary i ile nie mialo czym sparowac.
            "override_from_plan": int(override_from_plan),
            "override_from_alert": int(override_from_alert),
            "override_prefetch": dict(
                ov_prefetch, generations=int(len(ov_by_gen)),
                events=int(ov_diag.get("events") or 0),
                brak_generacji_override=int(ov_diag.get("brak_generacji") or 0),
                ambiguous=int(ov_diag.get("ambiguous") or 0),
                table=bool(ov_diag.get("table"))),
            "decisions": decided,
            # Karta t_8d2dfbce — bramka fillu (dwie warstwy).
            "fill_gate": {"mode": gate_mode,
                          "deadline_clamp_h": list(FILL_DEADLINE_CLAMP_H),
                          "tf_late": list(LATE_FILL_TFS),
                          "skipped_past_deadline": int(past_deadline),
                          "skipped_late_fill": int(skipped_late_fill),
                          "late_fill_allowed": int(late_fill_allowed)},
            "ladder_n": n_legs, "ladder_setups": registered,
            "ladder_legs_now": int(opened if n_legs > 1 else 0),
            "ladder_legs_catchup": int((ladder_pass or {}).get("filled", 0)),
            "dry_run": dry_run, "funding_known": bool(funding)}


def _leg_after_tp1(p):
    """Czy wiersz to RESZTA pozycji po TP1 (SL przestawiony na BE)?

    Karta t_bc2a2379 (D1): `_simulate` nie ma historii, wiec fakt „TP1 juz
    bylo” musi byc zapisany w samym wierszu. Rozpoznajemy po:
      1) `leg='rest'` (nowe wiersze; `paper_manage` ustawia przy TP1),
      2) znaczniku `;tp1=1` w `exit_reason` (to samo, tekstowo — widoczne
         w dumpach i audycie),
      3) stanie BE: `tp1 IS NULL` i `sl == entry` (wiersze sprzed wdrozenia
         tej karty; nie ma ich w prod — 0 zamknietych pozycji 30.11.2026).
    Bez tego `tp1_hit` startowalo zawsze od False i wyjscie na BE ladowalo
    jako `sl` (zawyzone SL-e, zanizony win_rate/pf).
    """
    if str(p.get("leg") or "").lower() == "rest":
        return True
    if ";tp1=1" in str(p.get("exit_reason") or ""):
        return True
    try:
        return (p.get("tp1") is None and p.get("sl") is not None
                and float(p["sl"]) == float(p["entry"]))
    except (TypeError, ValueError):
        return False


def _tp1_ts_of(p, con=None):
    """ts SWIECY, na ktorej padlo TP1 dla wiersza reszty (karta t_ffe9b0de / F1).

    Kolejnosc zrodel (pierwsze wygrywa):
      1) kolumna `tp1_ts` — zapisywana od wdrozenia F1 razem z odnoga rest,
      2) marker `;tp1ts=<ms>` w `exit_reason` — ten sam fakt tekstowo (dumpy,
         audyt, wiersze przepisane miedzy bazami),
      3) FALLBACK dla wierszy sprzed F1: `closed_ts` odnogi `leg='tp1'` o tym
         samym (`obs_id`, `opened_ts`). Bez backfillu — historyczne wiersze
         zostaja nietkniete, ts czytamy z ich rodzenstwa.

    None = nie da sie ustalic (wtedy `_simulate` bierze `opened_ts` jako
    konserwatywne dolne ograniczenie: bar wejscia NIGDY nie testuje BE).
    """
    try:
        v = p.get("tp1_ts")
        if v is not None:
            return int(v)
    except (TypeError, ValueError):
        pass
    s = str(p.get("exit_reason") or "")
    if "tp1ts=" in s:
        frag = s.split("tp1ts=")[-1].split(";")[0].strip()
        try:
            return int(frag)
        except (TypeError, ValueError):
            pass
    if con is not None:
        try:
            r = con.execute(
                "SELECT closed_ts FROM paper_positions"
                " WHERE obs_id=? AND opened_ts=? AND leg='tp1'"
                "   AND closed_ts IS NOT NULL"
                " ORDER BY id LIMIT 1",
                (p.get("obs_id"), int(p.get("opened_ts")))).fetchone()
        except Exception:                                      # noqa: BLE001
            return None
        if r is not None and r[0] is not None:
            return int(r[0])
    return None


def _exit_label(exit_reason):
    """Etykieta wyjscia z `exit_reason`.

    ('ttl', 'tp1', 'tp2', 'sl', 'be', 'be_timeout') — `be_timeout` z karty
    t_08dfd4d8 (powrot do entry po BE uzbrojonym czasem); legacy `timeout`
    mapowane na `ttl`.
    """
    lab = str(exit_reason or "").split(";")[0].strip().lower()
    return EXIT_LABEL_ALIASES.get(lab, lab)


def _simulate(p, bars, now_ms, ttl_h, be_ts=None, be_mode=False):
    """Scenariusz pozycji na swiecach: lista zdarzen tp1/tp2/sl/be/ttl/be_timeout.

    Kolejnosc wewnatrz swiecy: SL (pesymistycznie) PRZED TP. Po TP1 SL idzie
    na entry (BE) i liczy sie dalej na reszcie pozycji.
      * D1 — jesli wiersz JEST reszta po TP1 (`_leg_after_tp1`), `tp1_hit`
        startuje od True, wiec dotkniecie BE daje `be`, nie `sl`,
      * D4 — TP2 zamyka takze wtedy, gdy plan nie ma TP1
        (`tp2 is not None and (tp1 is None or tp1_hit)`),
      * D3 — wyjscie po TTL ma etykiete `ttl` i ts OSTATNIEJ SWIECY (nie
        `now_ms`): `closed_ts` i hold licza sie z danych, nie z zegara,
      * t_08dfd4d8 — tryb „TTL -> BREAK EVEN” (`be_mode=True` + `be_ts`): do
        swiecy `be_ts` wlacznie obowiazuje PIERWOTNY SL z planu (w tym trybie
        `p["sl"]` przychodzi jako `risk_sl`), od `ts > be_ts` SL siedzi na
        entry i wyjscie ma etykiete `be_timeout`. TTL NIE zamyka pozycji —
        konczy ja powrot ceny do entry (`be_timeout`) albo TP (`tp1`/`tp2`).
    """
    lg = str(p["side"]).upper() == "LONG"
    entry = float(p["entry"])
    sl = float(p["sl"]) if p["sl"] is not None else None
    tp1 = p["tp1"]
    tp2 = p["tp2"]
    tp1_hit = _leg_after_tp1(p)
    if tp1_hit and sl is None:
        sl = entry                      # reszta po TP1 zyje na BE (D1)
    # F1 (karta t_ffe9b0de): wiersz reszty startuje od swiecy PO TP1. Swiece
    # do `tp1_ts` wlacznie (w tym bar WEJSCIA) nie moga testowac BE ani TP2 —
    # inaczej BE ladowalo na barze fill (`high` bara fill >= entry dla SHORT-a),
    # `closed_ts == opened_ts`, hold 0 h, a runner nigdy nie dozywal TP2.
    # Bez zapisanego ts bierzemy `opened_ts` jako konserwatywne ograniczenie
    # (TP1 nie moze byc wczesniej niz wejscie), wiec bar wejscia jest zawsze
    # wykluczony, a reszta zachowuje sie jak przed F1.
    gate_ts = None
    if tp1_hit:
        try:
            gate_ts = int(p["opened_ts"])
        except (KeyError, TypeError, ValueError):
            gate_ts = None
        ts_stored = p.get("tp1_ts")
        try:
            if ts_stored is not None:
                gate_ts = int(ts_stored)
        except (TypeError, ValueError):
            pass
    # t_08dfd4d8: w trybie BE pierwszy etap (swiece do `be_ts`) testuje
    # pierwotny SL z planu — `paper_manage` podaje go jako `p["sl"]`, bo w
    # bazie `sl` jest juz nadpisane przez entry (BE).
    sl_plan = sl
    events = []
    last_close = None
    last_ts = None
    for b in bars:
        bts = int(b[0])
        if bts > now_ms:
            break
        hi, lo, cl = float(b[2]), float(b[3]), float(b[4])
        last_close, last_ts = cl, bts
        # swieca TP1 lub wczesniejsza — dla reszty pozycji jeszcze „nie ma”
        # czego zamykac (BE i TP2 dopiero PO TP1)
        before = gate_ts is not None and bts <= gate_ts
        # t_08dfd4d8: po uzbrojeniu BE (`ts > be_ts`) i po TP1 stop siedzi na
        # entry. Bar `be_ts` testuje jeszcze PLAN SL — BE nie moze zamknac
        # pozycji na swiecy, na ktorej dopiero ja uzbrajamy (ta sama zasada
        # co F1: bar wejscia nie moze zamknac reszty po TP1).
        be_on = bool(be_mode) and be_ts is not None and bts > int(be_ts)
        # `sl` (a nie `sl_plan`) przed uzbrojeniem BE: po TP1 w tej samej
        # petli `sl` idzie na entry, a wiersz reszty ma juz `sl=entry` — dzieki
        # temu przy `TTL_BE_MODE=off` tor jest 1:1 z kodem sprzed karty.
        cur_sl = entry if be_on else sl
        if cur_sl is not None and not before:
            hit = (lo <= cur_sl) if lg else (hi >= cur_sl)
            if hit:
                if be_on:
                    kind = BE_EXIT_LABEL      # powrot do entry po BE
                elif tp1_hit:
                    kind = "be"               # reszta po TP1 na BE (D1)
                else:
                    kind = "sl"               # pierwotny SL z planu
                events.append({"kind": kind, "ts": bts, "price": cur_sl})
                return events
        if tp1 is not None and not tp1_hit:
            hit = (hi >= float(tp1)) if lg else (lo <= float(tp1))
            if hit:
                tp1_hit = True
                events.append({"kind": "tp1", "ts": bts, "price": float(tp1)})
                sl = entry          # BE na reszcie pozycji
                continue
        if tp2 is not None and (tp1 is None or tp1_hit) and not before:
            hit = (hi >= float(tp2)) if lg else (lo <= float(tp2))
            if hit:
                events.append({"kind": "tp2", "ts": bts, "price": float(tp2)})
                return events
    # timeout po TTL planu — zamkniecie po close ostatniej swiecy (D3b).
    # t_08dfd4d8: w trybie BE TTL NIE zamyka — pozycja zyje dalej z SL na
    # entry. Zachowanie `ttl` zostaje fallbackiem przy TTL_BE_MODE=off.
    if (not be_mode
            and (now_ms - int(p["opened_ts"])) > ttl_h * 3600_000
            and last_close):
        events.append({"kind": TTL_EXIT_LABEL,
                       "ts": (last_ts if last_ts is not None else int(now_ms)),
                       "price": last_close})
    return events


def _track_extremes(side, entry, bars):
    """MFE/MAE z listy swiec: jak daleko cena doszla za i przeciw nam.

    Karta t_7012a574 (zakres po amendmencie PM): DWIE liczby w procentach
    entry, ZE ZNAKIEM, liczone tym samym wzorem co `_gross_pct`:
      * LONG  — w nasza strone `high` (mfe >= 0), przeciw `low` (mae <= 0),
      * SHORT — w nasza strone `low`  (mfe >= 0), przeciw `high` (mae <= 0).
    Zwraca {"mfe_pct", "mae_pct"} albo None, gdy brak swiec.
    """
    lg = str(side).upper() == "LONG"
    mfe = mae = None
    for b in bars:
        hi, lo = float(b[2]), float(b[3])
        fav = _gross_pct(side, entry, hi if lg else lo)
        adv = _gross_pct(side, entry, lo if lg else hi)
        if mfe is None or fav > mfe:
            mfe = fav
        if mae is None or adv < mae:
            mae = adv
    if mfe is None:
        return None
    return {"mfe_pct": mfe, "mae_pct": mae}


def _merge_extremes(row, res):
    """Narastajace maksima: nie nadpisujemy mniejszym MFE ani wiekszym MAE.

    `row` to zapisana pozycja (dict z `mfe_pct`/`mae_pct`), `res` wynik
    `_track_extremes`. Zwraca (mfe_pct, mae_pct, zmiana) — `zmiana` False,
    gdy przebieg nie wniosl nowego ekstremum.
    """
    if not res:
        return (row.get("mfe_pct"), row.get("mae_pct"), False)
    mfe, mae = round(res["mfe_pct"], 6), round(res["mae_pct"], 6)
    changed = False
    old_mfe = row.get("mfe_pct")
    if old_mfe is not None and mfe <= float(old_mfe):
        mfe = float(old_mfe)
    else:
        changed = True
    old_mae = row.get("mae_pct")
    if old_mae is not None and mae >= float(old_mae):
        mae = float(old_mae)
    else:
        changed = True
    return (mfe, mae, changed)


def paper_track(con, now_ms, bars_fn=None, dry_run=False):
    """Aktualizuje MFE/MAE otwartych pozycji (karta t_7012a574).

    ZAKRES: wylacznie dwie kolumny sledzenia — ZERO zmian w logice decyzji
    (otwieranie i zamykanie licza `paper_open` / `paper_manage`, ten krok
    tylko czyta). Dla kazdej pozycji z `closed_ts IS NULL`:

      * swiece TF pozycji od `opened_ts` do `now_ms` (bar wypelnienia wchodzi
        do zakresu — to bar, w ktorym pozycja powstawala),
      * LONG: MFE z `max(high)`, MAE z `min(low)`; SHORT odwrotnie
        (`_track_extremes` — znak rozstrzyga test na LIT),
      * zapis NARASTAJACY — mniejszy MFE / wiekszy MAE nie nadpisuje
        zapisanego ekstremum (maksima nigdy nie maleja).

    Idempotencja: te same swiece => identyczne wartosci.
    """
    paper_init(con)
    bars_fn = bars_fn or _bars_provider()
    rows = [dict(r) for r in con.execute(
        "SELECT id, token, tf, side, entry, opened_ts, mfe_pct, mae_pct"
        "  FROM paper_positions WHERE closed_ts IS NULL").fetchall()]
    tracked = changed = skipped = 0
    for p in rows:
        opened_ts = int(p["opened_ts"])
        # guard: bez sensownego entry nie ma procentu (i nie ma dzielenia
        # przez zero w srodku kroku crona)
        if not p["entry"]:
            skipped += 1
            continue
        try:
            bars = [b for b in (bars_fn(p["token"], p["tf"], opened_ts) or [])
                    if opened_ts <= int(b[0]) <= int(now_ms)]
        except Exception:                                      # noqa: BLE001
            bars = []
        if not bars:
            skipped += 1
            continue
        res = _track_extremes(p["side"], float(p["entry"]), bars)
        mfe, mae, move = _merge_extremes(p, res)
        tracked += 1
        if move:
            changed += 1
        if not dry_run:
            con.execute(
                "UPDATE paper_positions SET mfe_pct=?, mae_pct=? WHERE id=?",
                (mfe, mae, p["id"]))
    if not dry_run:
        con.commit()
    return {"tracked": tracked, "changed": changed, "skipped": skipped,
            "dry_run": dry_run}


def pm_profile():
    """Profil position managera z env `PM_PROFILE` (A/B/C).

    Karta t_377b1b37. Domyslnie `legacy` = tor sprzed karty (zachowanie 1:1).
    Dopiero `PM_PROFILE=A|B|C` przekazuje decyzje PO otwarciu do
    `position_manager.decide()` (przez `PM.manage`) — zgodnie z decyzja Artema
    „najpierw replay”, produkcja zostaje na `legacy` do decyzji po replayu.
    """
    raw = str(os.environ.get("PM_PROFILE", "legacy") or "legacy").strip().lower()
    return raw if raw in ("a", "b", "c") else "legacy"


def _pm_events(p, bars, now_ms, profile, risk_sl, ttl_h):
    """Zdarzenia position managera: `(events, arm)` (karta t_377b1b37).

    `move_sl` to NIE zamkniecie, a sam ruch stopu — ale dwa z nich niosa
    UZBROJENIE BE i musza wrocic do `paper_manage` osobno:

      * `reason == 'be_1r'`     — regula 1R (MFE >= 1R => SL na entry),
      * `reason == 'be_timeout'` — bezpiecznik czasowy (adapter be_mode).

    Karta t_43f6390e: do tej karty funkcja zwracala TYLKO liste po filtrze
    `kind != 'move_sl'`, wiec uzbrojenie 1R (kind=`move_sl`, reason=`be_1r`)
    bylo wyrzucane i `sl`/`be_ts` nigdy sie nie zapisywaly — XTEN 1,62R bez BE.
    Zwracamy je jako `arm` (dict z `kind`/`ts`/`price`), a reszta `move_sl`
    (trailing) dalej jest filtrowana.
    """
    if PM is None:
        raise RuntimeError("position_manager niedostepny (PM_PROFILE=%s)" % profile)
    # Bramka F1 takze dla uzbrojenia 1R: po zapisie `sl=entry` symulacja rusza
    # od `opened_ts`, a bar wejscia/uzbrojenia dotyka entry z definicji —
    # bez `gate_ts` pozycja zamykalaby sie na wlasnej swiecy uzbrojenia.
    gate_ts = p.get("tp1_ts") if _leg_after_tp1(p) else None
    if p.get("be_ts") is not None and str(p.get("be_reason") or "") in (
            getattr(PM, "LBL_BE_1R", "be_1r"),
            getattr(PM, "LBL_BE_TIMEOUT", "be_timeout")):
        gate_ts = (int(p["be_ts"]) if gate_ts is None
                   else max(int(gate_ts), int(p["be_ts"])))
    state = PM.state_from_row(p, tp1_hit=_leg_after_tp1(p),
                              risk_sl=risk_sl, gate_ts=gate_ts)
    events, _state = PM.manage(state, bars, profile=profile, now_ms=now_ms,
                               ttl_h=ttl_h)
    arm = None
    kept = []
    for e in events:
        if e["kind"] == "move_sl":
            reason = str(e.get("reason") or "")
            if reason in (getattr(PM, "LBL_BE_1R", "be_1r"),
                          getattr(PM, "LBL_BE_TIMEOUT", "be_timeout")):
                if arm is None:
                    arm = {"kind": reason, "ts": int(e["ts"]),
                           "price": e.get("price")}
            continue
        kept.append(e)
    return kept, arm


def paper_manage(con, now_ms, bars_fn=None, funding=None, dry_run=False):
    """Prowadzi otwarte pozycje: TP1 (50% + BE), TP2, SL, TTL.

    Karta t_bc2a2379:
      * `risk_sl` — poziom ryzyka brany z KOLUMNY `risk_sl` (ustawionej przy
        otwarciu), a nie z biezacego `sl`: po TP1 `sl` = entry, wiec
        `risk_pct` wychodzilo 0 i R odnogi bylo NULL (D2),
      * TP1 zapisuje dwie odnogi z `leg` ('tp1' zamknieta, 'rest' otwarta)
        i zostawia oryginalny `risk_sl` w obu — audyt R per wiersz bez JOIN-a
        do `observations.context_json` (D2b),
      * reszta po TP1 dostaje marker `;tp1=1` w `exit_reason`, zeby kolejny
        przebieg wiedzial, ze BE to `be`, a nie `sl` (D1),
      * `funding_known` laduje w wierszu (0 = brak zrodla stawki) (D5).
    """
    paper_init(con)
    bars_fn = bars_fn or _bars_provider()
    funding = load_funding() if funding is None else funding
    ttl_h = OC.ttl_hours("propozycja")     # TTL planu = TTL propozycji
    # Karta t_e0044da5: pozycja na 1w nie moze wygac po 168 h (= jedna swieca
    # tygodniowa) — zegar paper liczymy per TF pozycji, jak w obserwacjach.
    # Dla pozostalych TF `ttl_hours` zwraca te sama wartosc co dotad.
    # t_08dfd4d8 (TTL -> BREAK EVEN): tryb wylacznie za flaga TTL_BE_MODE=on.
    # Przy `off` ponizsze galezie nie sa uzywane, a `_simulate` dostaje te same
    # argumenty co przed karta (parity zachowania).
    be_mode = ttl_be_mode()
    be_h = be_timeout_h()
    rows = [dict(r) for r in con.execute(
        "SELECT * FROM paper_positions WHERE closed_ts IS NULL").fetchall()]
    closed = partial = 0
    be_armed = 0
    funding_missing = 0
    for p in rows:
        opened_ts = int(p["opened_ts"])
        # zegar TTL per pozycja: 1w = 7x dluzej (patrz OC.TTL_HOURS_TF_SCALE),
        # dla 15m..1d zwraca dokladnie te sama wartosc co `ttl_h` wyzej
        ttl_h = OC.ttl_hours("propozycja", p.get("tf"))
        bars = bars_fn(p["token"], p["tf"], opened_ts) or []
        bars = [b for b in bars if int(b[0]) >= opened_ts]
        if not bars:
            continue
        # SL z PLANU (niezmienny przez cale zycie pozycji) — to on definiuje
        # 1R. Fallback na `sl` tylko dla wierszy sprzed migracji.
        risk_sl = p.get("risk_sl")
        if risk_sl is None:
            risk_sl = p["sl"]
        src = _entry_src(p.get("exit_reason"))
        rem = float(p["size_pct"] or 0.0)
        # F1 (karta t_ffe9b0de): wiersz reszty musi znac ts TP1, zeby `_simulate`
        # nie testowal BE na barze wejscia. Kolejnosc: kolumna `tp1_ts` ->
        # marker `;tp1ts=` -> `closed_ts` odnogi `leg='tp1'` (wiersze sprzed F1).
        if _leg_after_tp1(p):
            stored = p.get("tp1_ts")
            p["tp1_ts"] = _tp1_ts_of(p, con)
            # Utrwalenie ts TP1 w wierszu, ktory jest JESZCZE OTWARTY i nie ma
            # znacznika (reszta utworzona przed wdrozeniem F1). To NIE backfill
            # historii: wiersze z `closed_ts IS NOT NULL` zostaja nietkniete —
            # zapisujemy wylacznie zywa pozycje, zeby kolejne przebiegi i
            # kontrole mialy provenance (bez tego kazdy przebieg szuka
            # fallbacku od nowa i kontrola C10 nie odroznia regresji od historii).
            if (stored is None and p["tp1_ts"] is not None and not dry_run):
                con.execute("UPDATE paper_positions SET tp1_ts=?"
                            " WHERE id=? AND tp1_ts IS NULL",
                            (int(p["tp1_ts"]), p["id"]))
        # t_08dfd4d8 (TTL -> BREAK EVEN): pozycja BEZ TP1 (leg='main'/'entry',
        # brak markera `;tp1=1`) i starsza niz BE_TIMEOUT_H godzin dostaje
        # `sl = entry` + `be_timeout=1` i ZOSTAJE OTWARTA. Poziom ryzyka z
        # planu zyje w `risk_sl` (niezmienny), wiec etap „przed BE” nadal
        # testuje wlasciwy SL, a R liczy sie jak dotad.
        be_ts = None
        arm_now = False
        arm_kind = None
        pm_prof = pm_profile()
        if pm_prof != "legacy":
            # Karta t_377b1b37: PO OTWARCIU decyduje wylacznie position
            # manager — `decide()` przez `PM.manage` (paper, live i replay
            # dziela te sama funkcje czysta). Bezpiecznik czasowy zostaje
            # bezpiecznikiem: PM moze go WYWOLAC, a zapis `be_timeout` robi
            # ten sam tor co dotad.
            #
            # Karta t_43f6390e: uzbrojenie BE wraca z `_pm_events` jako `arm`
            # (kind `be_1r`/`be_timeout`), a nie jako zdarzenie zamykajace.
            # Wczesniej `move_sl`/`be_1r` bylo filtrowane i regula 1R ginela.
            events, _arm = _pm_events(p, bars, now_ms, pm_prof, risk_sl, ttl_h)
            # Slad w logu: dowod, ze przebieg wszedl w galaz PM i co zdecydowal.
            log("[pm] #%s %s %s pm_prof=%s bars=%d risk_sl=%s mfe_pct=%s "
                "be_ts=%s arm=%s events=%s"
                % (p["id"], p["token"], p["tf"], pm_prof, len(bars), risk_sl,
                   p.get("mfe_pct"), p.get("be_ts"),
                   (None if _arm is None else (_arm["kind"], _arm["ts"])),
                   [(e["kind"], int(e["ts"])) for e in events]))
            if _arm is not None:
                be_ts, arm_now, arm_kind = int(_arm["ts"]), True, _arm["kind"]
        elif be_mode and not _leg_after_tp1(p):
            stored_be = p.get("be_ts")
            if int(p.get("be_timeout") or 0) == 1 and stored_be is not None:
                be_ts = int(stored_be)          # BE juz uzbrojone (idempotencja)
            elif (now_ms - opened_ts) > be_h * 3600_000:
                be_ts = _be_arm_ts(bars, opened_ts, be_h)
                arm_now = True
            events = None
        else:
            events = None
        if events is not None:
            pass
        elif be_ts is not None:
            p_sim = dict(p)
            p_sim["sl"] = risk_sl               # etap przed BE: plan SL
            events = _simulate(p_sim, bars, now_ms, ttl_h,
                               be_ts=be_ts, be_mode=True)
        else:
            events = _simulate(p, bars, now_ms, ttl_h)

        def _res_upto(ts, _bars=bars, _p=p):
            """MFE/MAE tylko do swiecy zdarzenia (karta t_7012a574).

            Swiece PO zamknieciu nie naleza do toru pozycji — bez tego
            przecięcia MFE zawyzyloby sie o ruch, ktory juz nas nie dotyczyl.
            """
            return _track_extremes(
                _p["side"], float(_p["entry"]),
                [b for b in _bars if int(b[0]) <= int(ts)])

        row_closed = row_partial = False
        for ev in events:
            hold = int(ev["ts"]) - opened_ts
            res = _res_upto(ev["ts"])
            mfe, mae, _mv = _merge_extremes(p, res)
            if ev["kind"] == "tp1":
                part = round(rem / 2.0, 4)
                pnl, fees, fund, r, f_known = _pnl(
                    p["side"], p["entry"], ev["price"], risk_sl, hold,
                    p["token"], funding)
                if not f_known:
                    funding_missing += 1
                if not dry_run:
                    con.execute(
                        "INSERT INTO paper_positions (obs_id, token, tf, side,"
                        " entry, sl, tp1, tp2, size_pct, opened_ts, closed_ts,"
                        " exit_price, exit_reason, pnl_pct, fees_pct,"
                        " funding_pct, r_multiple, risk_sl, leg, funding_known,"
                        " mfe_pct, mae_pct, ladder_id, ladder_leg, risk_pct,"
                        " track, notional_virtual, context_json)"
                        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (p["obs_id"], p["token"], p["tf"], p["side"],
                         p["entry"], ev["price"], p["tp1"], p["tp2"], part,
                         opened_ts, int(ev["ts"]), ev["price"],
                         "tp1;entry=%s" % src,
                         pnl, fees, fund, r, risk_sl, "tp1",
                         1 if f_known else 0, mfe, mae,
                         # Karta t_2a92cb29: odnoga TP1 jest DALEJ noga tej
                         # samej drabinki — grupa i numer nogi musza przejsc,
                         # inaczej statystyka per noga gubi polowe pozycji.
                         p.get("ladder_id"), p.get("ladder_leg"),
                         p.get("risk_pct"),
                         # Karta t_c718addd: odnoga TP1 zostaje w TEJ SAMEJ
                         # sciezce co pozycja macierzysta — inaczej statystyka
                         # per track rozjechalaby sie z rzeczywistoscia.
                         (p.get("track") or AUTO_TRACK),
                         1 if p.get("notional_virtual") else 0,
                         # Karta t_3fa56d5e: obie odnogi JEDNEGO setupu niosa
                         # te sama metryke rr_entry (setup = 2 wiersze).
                         p.get("context_json")))
                    # reszta pozycji: SL -> entry (BE), TP1 zdjete.
                    # `risk_sl` NIE zmieniamy (D2b) + marker (D1) + ts TP1 (F1:
                    # `_simulate` testuje BE/TP2 dopiero od `ts > tp1_ts`).
                    reason = str(p.get("exit_reason") or "OPEN")
                    if ";tp1=1" not in reason:
                        reason += ";tp1=1"
                    if "tp1ts=" not in reason:
                        reason += ";tp1ts=%d" % int(ev["ts"])
                    con.execute(
                        "UPDATE paper_positions"
                        "   SET sl=?, tp1=NULL, size_pct=?, leg='rest',"
                        "       risk_sl=?, exit_reason=?, mfe_pct=?, mae_pct=?,"
                        "       tp1_ts=?"
                        " WHERE id=?",
                        (p["entry"], part, risk_sl, reason, mfe, mae,
                         int(ev["ts"]), p["id"]))
                rem = part
                partial += 1
                row_partial = True
                continue
            pnl, fees, fund, r, f_known = _pnl(
                p["side"], p["entry"], ev["price"], risk_sl, hold,
                p["token"], funding)
            if not f_known:
                funding_missing += 1
            if not dry_run:
                con.execute(
                    "UPDATE paper_positions SET closed_ts=?, exit_price=?,"
                    " exit_reason=?, pnl_pct=?, fees_pct=?, funding_pct=?,"
                    " r_multiple=?, size_pct=?, risk_sl=?, funding_known=?,"
                    " mfe_pct=?, mae_pct=?"
                    " WHERE id=?",
                    (int(ev["ts"]), ev["price"],
                     "%s;entry=%s" % (ev["kind"], src),
                     pnl, fees, fund, r, rem, risk_sl,
                     1 if f_known else 0, mfe, mae, p["id"]))
            closed += 1
            row_closed = True
            break
        # t_08dfd4d8: uzbrojenie BE zapisujemy DOPIERO gdy pozycja przezyla ten
        # przebieg. Gdyby SL z planu (albo TP1) padl na swiecy PRZED `be_ts`,
        # zapis `sl=entry`+`be_timeout=1` klamalby w audycie: wiersz zamkniety
        # na `sl`, ale z `sl == entry` (replay/opozniony cron). Zachowanie
        # zamykania jest identyczne — rozni sie tylko zapis stanu.
        if arm_now and not row_closed and not row_partial:
            if not dry_run:
                # `risk_sl` uzupelniamy TYLKO gdy jest NULL (wiersze sprzed
                # migracji D2b): po nadpisaniu `sl` entry nie ma juz skad wziac
                # poziomu 1R, a `r_multiple` liczy sie z `risk_sl`.
                #
                # Karta t_43f6390e: `be_reason` = PROVENANCE uzbrojenia
                # (`be_1r` z reguly 1R, `be_timeout` z bezpiecznika), a
                # `be_timeout=1` zapisujemy tylko dla bezpiecznika czasowego —
                # inaczej kolejny przebieg czyta uzbrojenie 1R jako timeout
                # i etykietuje wyjscie `be_timeout` zamiast `be_1r`.
                _knd = str(arm_kind or BE_EXIT_LABEL)
                con.execute(
                    "UPDATE paper_positions"
                    "   SET sl=?, be_ts=?, be_reason=?, be_timeout=?,"
                    "       risk_sl=COALESCE(risk_sl, ?)"
                    " WHERE id=? AND closed_ts IS NULL",
                    (float(p["entry"]), int(be_ts), _knd,
                     1 if _knd == BE_EXIT_LABEL else 0, risk_sl, p["id"]))
            be_armed += 1
            log("paper: BE(%s) po %gh bez TP1 — #%s %s sl=entry (be_ts=%d)"
                % (str(arm_kind or BE_EXIT_LABEL), be_h, p["id"], p["token"],
                   be_ts))
    if not dry_run:
        con.commit()
    return {"closed": closed, "partial": partial, "dry_run": dry_run,
            "funding_missing": funding_missing,
            # t_08dfd4d8: ile pozycji uzbroilo BE w tym przebiegu + czy tryb
            # w ogole jest wlaczony (widoczne w logu/reporcie crona).
            "be_armed": be_armed, "be_mode": be_mode}


def _entry_src(exit_reason):
    """Ze 'OPEN:entry=v2;act=1796...' wyciaga 'v2' (skad weszlo wejscie).

    Format `exit_reason` z karty t_9ca05076 §C ma dodatkowy czlon `;act=<ts>`
    (bar aktywacji), wiec bierzemy tylko fragment do pierwszego ';'.
    """
    s = str(exit_reason or "")
    if "entry=" in s:
        return s.split("entry=")[-1].split(";")[0].strip() or "close"
    return "close"


# ===========================================================================
# Karta t_c718addd — SCIEZKA 'artem_reviewed' (post-only po przegladzie PM)
#
# Ta sama baza, ten sam schemat `paper_positions`, ten sam silnik prowadzenia
# pozycji (`paper_manage`/`paper_track`). Rozni sie WYLACZNIE momentem
# i zrodlem decyzji:
#
#   'auto'           — executor otwiera sam (paper_open, bramki R2/R3/R4/Z1-Z3),
#   'artem_reviewed' — propozycja (T2 + PLAN/WAIT + geometria + rr>=2) trafia
#                      do `paper_orders` jako `pending_review` i CZEKA. Po
#                      `approve` z API (PM zatwierdza poziomy planu albo
#                      koryguje je z wykresu bocznego t_bc647a5f) powstaje
#                      zlecenie LIMIT POST-ONLY: nie moze przecinac rynku
#                      (przy przecieciu -> `post_only_cross`), a wypelnia sie
#                      dopiero, gdy cena dotknie poziomu (maker).
#
# Bramki jakosci propozycji sa TE SAME co w `paper_open` — inaczej porownanie
# sciezek mierzyloby roznice w filtrach, a nie wplyw przegladu czlowieka:
# `_paper_levels` (entry z planu), `_paper_geom_ok` (Z2), `_paper_rr_entry`
# (Z1, prog `plan_core.MIN_RR_ENTRY`), plan w stanie WAIT, brak SUPERSEDED.
REVIEW_QUEUE_LOOKBACK_H = 168.0   # okno, z ktorego kolejkowane sa propozycje
# ---------------------------------------------------------------------------
# KARTA t_758c3505 — KOLEJKA PRZEGLADU MA WLASNY ZEGAR (48 h od utworzenia).
#
# Do 01.12.2026 kolejka nie wygasala w ogole: `expires_ts` w `paper_orders` to
# okno PLANU (`plan_expires_ts` = plan_ts + 40 barow TF), wiec dla `1d` dawalo
# ~932-960 h (40 dni), a najpozniejszy `expires_ts` siegal 2027-01-10.
# Efekt: 54 propozycje czekaly nieruchomo, `counts.expired` = 0, a kolejka
# zamieniala sie w archiwum. Sens przegladu jest INNY niz sens planu:
#
#   * `expires_ts`      — do kiedy CENA moze aktywowac plan (okno rynku),
#   * `review_deadline_ts` — do kiedy CZLOWIEK ma podjac decyzje (48 h od
#                          `created_ts`, niezaleznie od TF).
#
# Decyzja Artema (2026-12-01): „moze po 48 jest madre". Po terminie wpis
# zostaje w bazie jako slad (`status='expired'`, `expired_reason`), ale znika
# z kolejki. Sciezka 'auto' (`paper_positions`) nie jest tym ruszana.
REVIEW_QUEUE_TTL_H = 48.0
REVIEW_TTL_MS = int(REVIEW_QUEUE_TTL_H * 3600_000)
REVIEW_EXPIRED_TIMEOUT = "review_timeout_48h"
REVIEW_EXPIRED_PLAN_WINDOW = "plan_window_expired"
# ---------------------------------------------------------------------------
# KARTA t_4c158a63 — KOLEJKA PRZESTAJE BYC BRAMKA I DRUGIM TOREM HANDLOWYM.
#
# Stan na 01.12.2026 20:40 UTC: 54 wiersze `pending_review`, z czego 27 mialo
# JUZ pozycje na torze `auto` (ten sam `obs_id`), a 9 tokenow mialo otwarta
# pozycje auto I jednoczesnie wiersz w kolejce. Powod: oba tory braly TEN SAM
# zbior (`kind='alert'` AND `tier='T2'`), a `paper_review_sync` deduplikowal
# tylko po `track='artem_reviewed'` — luka w dedupe.
#
# Decyzja PM: kolejka to LISTA SETUPOW DO KOREKTY POZIOMOW, nie kolejka do
# akceptacji i nie drugi tor handlowy. Wiersz nalezy sie tylko wtedy, gdy da
# sie go POPRAWIC, czyli:
#   * plan jest AKTYWNY (`plan.state`/`plan_state` = WAIT/CZEKA, nie
#     SUPERSEDED/NIEAKTUALNE) — inaczej poziom jest historyczny,
#   * setup jest NEROZLICZONY (`observations.outcome IS NULL`) — korekta po
#     fakcie mierzylaby wynik, ktory juz sie stalo,
#   * okno planu jeszcze trwa (`expires_ts > now`) — inaczej limit bylby takerem,
#   * na tokenie NIE MA otwartej pozycji `auto` — setup juz jest na rynku
#     (to jest wlasnie dublet, ktory znikal z oczu),
#   * na tokenie nie ma tez otwartej pozycji `artem_reviewed`.
# Wiersze, ktore wypadly z tego zakresu, sa ARCHIWIZOWANE (status `expired`,
# `expired_reason='review_out_of_scope'`) — historia zostaje, kolejka nie puchnie.
REVIEW_EXPIRED_OUT_OF_SCOPE = "review_out_of_scope"
REVIEW_TRADE_OFF_REASON = ("tor artem_reviewed wylaczony: kolejka to lista"
                           " setupow do korekty poziomow, bez handlu")
REVIEW_ACTIVE_PLAN_STATES = ("WAIT", "CZEKA")
REVIEW_DEAD_PLAN_STATES = ("SUPERSEDED", "NIEAKTUALNE")
REVIEW_DEADLINE_MIN_H = 6.0       # UI: ponizej tylu godzin podswietla wiersz

# ---------------------------------------------------------------------------
# KARTA t_04374bf5 — POLITYKA KOLEJKI REVIEW PER TF (decyzja PM, 02.12.2026).
#
# PM (Artem, 02.12) zatwierdzil kolejke review per TF (karta t_c264cc80,
# weryfikacja read-only na PROD):
#
#   * `1d` — POZA KOLEJKA: nowe `pending_review` dla `1d` nie powstaja
#     (1d = 20/55 slotow kolejki, 0 pozycji w calej historii, 0 TP, -2,00 R).
#     Istniejacych 20 wpisow NIE kasujemy — wygasna wlasnym TTL 48 h.
#   * `3h` — w kolejce tylko gdy `score_q >= 60` (oba TP w 30 d maja score
#     61 i 63; kubełek >=60 = +1,45 R vs <60 = -0,87 R).
#   * `1h`, `2h`, `1w`, `4h` — BEZ ZMIAN.
#
# Filtr siedzi PO bramce `_review_gate_reason` (lejek odrzuceń bez zmian),
# a własne pominięcia mają własne etykiety powodu w `reasons`.
#
# KILL-SWITCH (bez deployu kodu): w srodowisku procesu ustaw OBE zmienne
# puste — `REVIEW_QUEUE_TF_EXCLUDE=` i `REVIEW_QUEUE_MIN_SCORE_BY_TF=`
# (np. w linijce crona `<OBS_DIR>`). Wtedy zachowanie jest DOKLADNIE
# takie jak przed zmiana. Zmienna NIEustawiona -> wartosc domyslna ponizej.
REVIEW_QUEUE_TF_EXCLUDE_DEFAULT = "1d"
REVIEW_QUEUE_MIN_SCORE_BY_TF_DEFAULT = "3h:60"
REVIEW_QUEUE_TF_EXCLUDE_ENV = "REVIEW_QUEUE_TF_EXCLUDE"
REVIEW_QUEUE_MIN_SCORE_ENV = "REVIEW_QUEUE_MIN_SCORE_BY_TF"


def _env_or_default(name, default):
    """Zmienna env: NIEobecna -> `default`; obecna (nawet pusta) -> jej tresc.

    Rozroznienie 'nieustawiona' vs 'ustawiona pusto' jest kluczowe dla
    kill-switcha: pusta wartosc = polityka wylaczona, brak zmiennej = default.
    """
    if name in os.environ:
        return str(os.environ.get(name) or "").strip()
    return default


def review_queue_tf_exclude():
    """Zbior TF, ktore NIE wchodza do kolejki review (domyslnie `1d`)."""
    raw = _env_or_default(REVIEW_QUEUE_TF_EXCLUDE_ENV,
                          REVIEW_QUEUE_TF_EXCLUDE_DEFAULT)
    return {t.strip() for t in raw.split(",") if t.strip()}


def review_queue_min_score_by_tf():
    """Mapa TF -> minimalny `score_q` (domyslnie `{'3h': 60.0}`)."""
    raw = _env_or_default(REVIEW_QUEUE_MIN_SCORE_ENV,
                          REVIEW_QUEUE_MIN_SCORE_BY_TF_DEFAULT)
    out = {}
    for part in raw.split(","):
        part = part.strip()
        if not part or ":" not in part:
            continue
        tf, _, sc = part.partition(":")
        tf = tf.strip()
        sc = sc.strip()
        if not tf or not sc:
            continue
        try:
            out[tf] = float(sc)
        except (TypeError, ValueError):
            continue
    return out


def _fmt_score(v):
    """Wyswietlenie progu/score: `61` albo `61.5`, a `None` -> `brak`."""
    if v is None:
        return "brak"
    try:
        f = float(v)
    except (TypeError, ValueError):
        return str(v)
    return ("%d" % f) if float(f).is_integer() else ("%.2f" % f)



def review_deadline_ts(created_ts):
    """Termin przegladu PM = `created_ts` + REVIEW_QUEUE_TTL_H (ms)."""
    if created_ts is None:
        return None
    return int(created_ts) + REVIEW_TTL_MS




def _review_gate_reason(ctx, side, row=None, ov_by_gen=None, ov_diag=None):
    """Powod odrzucenia propozycji (albo None) — lustro bramek `paper_open`.

    Zwraca krotke `(reason, levels)`; `levels` wypelnione tylko gdy reason
    jest None. Frazy powodu sa te same co w lejku executora, zeby raport
    „dlaczego propozycja nie weszla do kolejki" mial jedno slownictwo.

    Karta t_b87407aa: tor `artem_reviewed` ma widziec DOKLADNIE to samo, co
    auto. Gdy wolajacy poda gotowa mape korekt (`ov_by_gen` z
    `_overrides_by_generation`, prefetch raz na przebieg) oraz wiersz
    obserwacji (`row`), korekta wiersza planu jest dokladana ta sama para
    `(token, tf, direction, plan_ts)` — bez zapytania na wiersz.
    """
    ctx = ctx or {}
    if row is not None and ov_by_gen is not None:
        _pair_override_from_plan(
            ctx, row if isinstance(row, dict) else dict(row or {}),
            side, ov_by_gen, ov_diag)
    plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}
    if not plan:
        return "brak planu", None
    pstate = str(plan.get("state") or "")
    if pstate != "WAIT":
        return "plan nieaktywny (state=%s)" % (pstate or "?"), None
    lv = _paper_levels(ctx, side)
    # Z3 (karta t_ce1d64f5): poziomem wejscia jest `entry` wariantu V2 ALBO
    # korekta PM (`entry_src='override'`) — ta sama precedencja co w `paper_open`.
    if lv["entry_src"] not in ("v2", LEVELS_OVERRIDE_SRC):
        return "brak entry (poziom planu)", None
    if lv["sl"] is None:
        return "brak sl", None
    if lv["trigger"] is None:
        return "brak trigger", None
    if lv["tp1"] is None and lv["tp2"] is None:
        return "brak tp", None
    tp_ref = lv["tp1"] if lv["tp1"] is not None else lv["tp2"]
    if not _paper_geom_ok(side, lv["entry"], lv["sl"], tp_ref):
        return PC.GEOMETRY_BAD, None
    rr = _paper_rr_entry(lv["entry"], lv["sl"], tp_ref)
    if rr is None or rr < PAPER_MIN_RR_ENTRY:
        # Prog bierzemy z `plan_core.MIN_RR_ENTRY` (jedno zrodlo progu C3),
        # a etykiete budujemy z tej liczby — nie wpisujemy „2.0" na sztywno,
        # bo prog jest konfigurowalny (obecnie 0.0 = brak bramki RR).
        return ("rr<%.1f (rr_entry=%s)"
                % (PAPER_MIN_RR_ENTRY,
                   "?" if rr is None else "%.2f" % rr)), None
    lv_out = dict(lv)
    lv_out["rr"] = rr
    return None, lv_out


def review_scope_reason(con, token, ctx, outcome=None, now_ms=None):
    """Czy setup nadaje sie do KOLEJKI KOREKTY (karta t_4c158a63 §1/§3).

    `None` = nadaje sie. W przeciwnym razie zdanie z powodem — te same frazy
    trafiaja do `paper_review_sync` (skip) i do archiwum wygaszen, wiec raport
    „dlaczego setup nie jest w kolejce" ma jedno slownictwo.

    Kolejnosc ma znaczenie (pierwszy pasujacy powod wygrywa): najpierw setup
    jako taki (rozliczony / plan martwy), potem zajetosc tokenu. Inaczej
    „token ma otwarta pozycje auto" przykryloby fakt, ze setup juz sie rozliczyl.
    """
    ctx = ctx if isinstance(ctx, dict) else {}
    if outcome:
        return "setup rozliczony (outcome=%s)" % outcome
    plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}
    plan = plan if isinstance(plan, dict) else {}
    pstate = str(ctx.get("plan_state") or "").strip().upper()
    pplan = str(plan.get("state") or "").strip().upper()
    if pstate in REVIEW_DEAD_PLAN_STATES:
        return "plan nieaktualny (plan_state=%s)" % pstate
    if pplan and pplan not in REVIEW_ACTIVE_PLAN_STATES:
        return "plan nieaktywny (state=%s)" % pplan
    # brak `plan_state` = kontekst sprzed lustra; sam `plan.state` wystarcza
    if not pplan and pstate and pstate not in REVIEW_ACTIVE_PLAN_STATES:
        return "plan nieaktywny (plan_state=%s)" % pstate
    if now_ms is not None:
        exp = ctx.get("plan_expires_ts")
        if exp is None:
            exp = plan.get("plan_expires_ts")
        if exp is not None and int(now_ms) > int(exp):
            return "okno planu minelo"
    # HARD-GUARD PODWOJNEJ EKSPOZYCJI (karta t_4c158a63 §1/§2): ten sam setup
    # jest JUZ na rynku torem auto — kolejka nie jest drugim torem handlowym,
    # wiec nie proponuje drugi raz tego samego tokenu.
    n_auto = con.execute(
        "SELECT COUNT(*) FROM paper_positions"
        " WHERE token=? AND closed_ts IS NULL AND COALESCE(track,?)=?",
        (token, AUTO_TRACK, AUTO_TRACK)).fetchone()[0]
    if n_auto:
        return "token ma otwarta pozycje auto"
    n_rev = con.execute(
        "SELECT COUNT(*) FROM paper_positions"
        " WHERE token=? AND closed_ts IS NULL AND COALESCE(track,?)=?",
        (token, REVIEW_TRACK, REVIEW_TRACK)).fetchone()[0]
    if n_rev:
        return "token juz otwarty (artem_reviewed)"
    return None


def paper_review_sync(con, now_ms, dry_run=False):
    """Kolejkuje propozycje T2 do przegladu PM (`paper_orders.pending_review`).

    NIC NIE OTWIERA — wpis w kolejce to tylko zaproszenie do decyzji. Dlatego
    funkcja dziala niezaleznie od `PAPER_AUTOTRADE` (sciezka 'auto' moze byc
    wylaczona, a kolejka i tak ma zbierac propozycje).

    Dedupe:
      * `UNIQUE(obs_id)` — jedna propozycja na obserwacje (powtorka przebiegu
        nie mnozy wierszy),
      * jeden AKTYWNY wpis per token (`pending_review`/`approved`/
        `pending_fill`) — PM nie przeglada trzech wariantow tego samego tokena,
      * pozycja `track='artem_reviewed'` juz otwarta na tokenie — nie ma czego
        zatwierdzac.
    """
    paper_init(con)
    if not review_queue_enabled():
        return {"queued": 0, "skipped": 0, "reasons": {},
                "enabled": False}
    # KARTA t_04374bf5 — polityka kolejki per TF (env, kill-switch).
    tf_exclude = review_queue_tf_exclude()
    min_score_by_tf = review_queue_min_score_by_tf()
    since = int(now_ms - REVIEW_QUEUE_LOOKBACK_H * 3600_000)
    rows = [dict(r) for r in con.execute(
        "SELECT id, ts, token, tf, direction, score_q, context_json, outcome"
        "  FROM observations"
        " WHERE kind IN (%s)"
        "   AND json_extract(context_json,'$.tier')='T2'"
        "   AND ts >= ?"
        "   AND id NOT IN (SELECT obs_id FROM paper_orders)"
        " ORDER BY ts ASC" % ", ".join("?" * len(PAPER_KINDS)),
        tuple(PAPER_KINDS) + (since,)).fetchall()]
    queued = skipped = 0
    reasons = {}
    queued_by_tf = {}
    # Karta t_04374bf5: tokeny "zajete" przez setupy odfiltrowane polityka
    # TF (jakby wchodzily do kolejki przed zmiana) — patrz nizej.
    virtual_busy = set()
    active = {"pending_review", "approved", "pending_fill"}
    # Karta t_b87407aa: ten sam prefetch co w `paper_open` — tor `artem_reviewed`
    # widzi korekte PM z wiersza planu (para po generacji), nie tylko korekte
    # zapisana wprost na alercie. Jedno zapytanie na przebieg, nie na wiersz.
    ov_by_gen, ov_diag = _overrides_by_generation(con)
    ov_review = {OV_PAIR_OWN: 0, OV_PAIR_APPLIED: 0, OV_PAIR_MISMATCH: 0,
                 OV_PAIR_NO_PAIR: 0, OV_PAIR_NO_GEN: 0}

    def _skip(why):
        nonlocal skipped
        skipped += 1
        reasons[why] = reasons.get(why, 0) + 1

    for r in rows:
        ctx = r.get("context_json")
        if isinstance(ctx, str):
            try:
                ctx = json.loads(ctx)
            except Exception:                                  # noqa: BLE001
                ctx = {}
        ctx = ctx or {}
        token = str(r.get("token") or "").strip()
        tf = r.get("tf")
        side = str(r.get("direction") or "").upper()
        if not token or not tf or side not in ("LONG", "SHORT"):
            _skip("brak token/tf/side")
            continue
        if str(ctx.get("plan_state") or "").upper() == "SUPERSEDED":
            _skip("superseded")
            continue
        why, lv = _review_gate_reason(ctx, side, row=r, ov_by_gen=ov_by_gen,
                                      ov_diag=ov_diag)
        # Licznik zrodla korekty dla tego toru (karta t_b87407aa). Wpis w
        # `paper_orders` powstaje po bramce, wiec liczymy tylko kandydatow,
        # ktorzy przeszli — „przyjeta korekta na odrzuconym wierszu" nie jest
        # korekta przyjeta.
        if why is None:
            _ov_from = ctx.get("levels_override_from")
            _akey = _gen_key(token, tf, side, _ctx_plan_ts(ctx))
            _ov_gens = ((ov_diag.get("by_side") or {}).get(_akey[:3])
                        if _akey else None)
            if _ov_from:
                ov_review[OV_PAIR_APPLIED] += 1
            elif isinstance(ctx.get("levels_override"), dict) \
                    and ctx.get("levels_override"):
                ov_review[OV_PAIR_OWN] += 1
            elif _ov_gens:
                ov_review[OV_PAIR_MISMATCH] += 1
            elif _akey is None:
                ov_review[OV_PAIR_NO_GEN] += 1
            else:
                ov_review[OV_PAIR_NO_PAIR] += 1
        if why:
            _skip(why)
            continue
        busy = con.execute(
            "SELECT COUNT(*) FROM paper_orders"
            " WHERE token=? AND status IN (?,?,?)",
            (token,) + tuple(sorted(active))).fetchone()[0]
        # Karta t_04374bf5: token moze byc "zajety" nie tylko przez wiersz
        # w kolejce, ale tez przez setup, ktory PRZED zmiana trafilby do
        # kolejki (a teraz jest odfiltrowany polityka TF). Bez tego
        # wpuszczenie `1d` zwalnialoby tokeny i TF nieobjete polityka dostawaly
        # by wiecej wierszy niz przed zmiana (DoD: liczba wierszy dla TF
        # nieobjetych polityka musi byc identyczna jak przed zmiana).
        if busy or token in virtual_busy:
            _skip("token juz w kolejce")
            continue
        # KARTA t_4c158a63: kolejka = lista do KOREKTY, wiec wiersz nalezy sie
        # tylko setupowi, ktory da sie jeszcze poprawic. Gate obejmuje m.in.
        # otwarta pozycje `auto` na tym tokenie (dotad dedupe patrzyl WYLACZNIE
        # na `track='artem_reviewed'` — to byla luka, przez ktora ten sam setup
        # mial dwie ekspozycje).
        scope = review_scope_reason(con, token, ctx, r.get("outcome"), now_ms)
        if scope:
            _skip(scope)
            continue
        # KARTA t_04374bf5 — POLITYKA KOLEJKI PER TF (zatwierdzona przez PM
        # 02.12): `1d` poza kolejka, `3h` tylko gdy `score_q >= 60`.
        # Filtr stoi PO bramce `_review_gate_reason` i PO bramce zakresu
        # (lejek odrzuceń bez zmian), a PRZED zapisem — wiec nowe wiersze
        # `pending_review` dla `1d` nie powstaja w ogole, a `3h` tylko dla
        # dostatecznie wysokiego score. Istniejacych wierszy NIE ruszamy —
        # wygasna wlasnym TTL 48 h.
        _tf = str(tf or "").strip()
        _policy_block = False
        if _tf in tf_exclude:
            _skip("tf poza kolejka (%s)" % _tf)
            _policy_block = True
        else:
            _min_score = min_score_by_tf.get(_tf)
            if _min_score is not None:
                _sq = r.get("score_q")
                try:
                    _sqf = float(_sq) if _sq is not None else None
                except (TypeError, ValueError):
                    _sqf = None
                # Brak score traktujemy jako "ponizej progu" — do kolejki
                # wchodzi tylko to, co ma score jawny i wystarczajacy.
                if _sqf is None or _sqf < _min_score:
                    _skip("score ponizej progu TF (%s, score=%s)"
                          % (_tf, _fmt_score(_sq)))
                    _policy_block = True
        if _policy_block:
            # Setup zostaje "zajety" (jakby wszedl do kolejki przed zmiana) —
            # inaczej kolejny setup tego samego tokena dostalby wiersz, a to
            # zmienilo by liczbe slotow dla TF nieobjetych polityka.
            virtual_busy.add(token)
            continue
        expires = _plan_expires(ctx, tf)
        # Kolumny `plan_*` = GEOMETRIA SILNIKA (audyt porownania „plan vs
        # korekta PM"), a `entry/sl/tp1/tp2` = to, co realnie pojedzie do
        # zlecenia (po precedencji `_levels_override`, karta t_ce1d64f5).
        plan_lv = lv.get("plan_levels") or {}
        if not dry_run:
            con.execute(
                "INSERT OR IGNORE INTO paper_orders"
                " (obs_id, token, tf, side, track, status,"
                "  entry, sl, tp1, tp2, trigger,"
                "  plan_entry, plan_sl, plan_tp1, plan_tp2,"
                "  rr, score_q, engine, created_ts, expires_ts,"
                "  review_deadline_ts)"
                " VALUES (?,?,?,?,?,'pending_review',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (int(r["id"]), token, tf, side, REVIEW_TRACK,
                 lv["entry"], lv["sl"], lv["tp1"], lv["tp2"], lv["trigger"],
                 plan_lv.get("entry"), plan_lv.get("sl"),
                 plan_lv.get("tp1"), plan_lv.get("tp2"),
                 lv["rr"], r.get("score_q"), ctx.get("engine"),
                 int(now_ms), (int(expires) if expires else None),
                 review_deadline_ts(int(now_ms))))
        queued += 1
        queued_by_tf[_tf] = queued_by_tf.get(_tf, 0) + 1
    if not dry_run:
        con.commit()
    return {"queued": queued, "skipped": skipped, "reasons": reasons,
            "enabled": True, "considered": len(rows),
            # Karta t_04374bf5: ile slotow kolejki powstalo per TF (raport
            # przed/po polityki) + jaka polityka wazyla (env kill-switch).
            "queued_by_tf": queued_by_tf,
            "policy": {"tf_exclude": sorted(tf_exclude),
                       "min_score_by_tf": dict(min_score_by_tf)},
            # Karta t_b87407aa: pochodzenie korekty PM na tym torze (ta sama
            # para (token,tf,direction,plan_ts) co w `paper_open`).
            "override_from_plan": int(ov_review[OV_PAIR_APPLIED]),
            "override_own": int(ov_review[OV_PAIR_OWN]),
            "override_mismatch": int(ov_review[OV_PAIR_MISMATCH]),
            "override_prefetch": dict(
                ov_review, generations=int(len(ov_by_gen)),
                ambiguous=int(ov_diag.get("ambiguous") or 0),
                table=bool(ov_diag.get("table")))}


def _order_size_pct(con, track):
    """Sizing jak w sciezce 'auto', ale liczony W OBRĘBIE sciezki.

    Wspolny mianownik (wszystkie otwarte pozycje obu sciezek) karalby sciezke
    'artem_reviewed' za pozycje 'auto' — porownanie przestaloby byc czyste.
    """
    n_open = con.execute(
        "SELECT COUNT(*) FROM paper_positions"
        "  WHERE closed_ts IS NULL AND COALESCE(track,?)=?",
        (track, track)).fetchone()[0]
    size = PAPER_RISK_BUDGET / (n_open + 1) * 100.0
    return max(PAPER_MIN_SIZE_PCT, min(PAPER_MAX_SIZE_PCT, size))


def paper_orders_fill(con, now_ms, bars_fn=None, funding=None, dry_run=False):
    """Prowadzi zlecenia sciezki 'artem_reviewed' od `approved` do `filled`.

    Maszyna stanow:
      pending_review — czeka na PM (nic nie robimy),
      approved       — PM zatwierdzil. Sprawdzamy POST-ONLY na cenie z chwili
                       DECYZJI (zamkniecie ostatniej swiecy domknietej przed
                       `reviewed_ts`): LONG: `entry >= cena` znaczy kupno po
                       cenie wyzszej niz rynkowa = taker, wiec odrzucamy
                       (`post_only_cross`). SHORT symetrycznie. Po sprawdzeniu
                       -> `pending_fill` z `fill_scan_ts=reviewed_ts`;
      pending_fill   — zlecenie stoi. Wypelnia sie na pierwszej DOMKNIETEJ
                       swiecy po chwili decyzji PM, ktorej knot dotknie limitu
                       (LONG `low <= entry`, SHORT `high >= entry`) -> INSERT
                       do `paper_positions` z `track='artem_reviewed'`;
                       swieca, ktora OTWIERA sie juz za poziomem SL (luka),
                       uniewaznia zlecenie (`cancelled`, `sl_przed_wejściem`);
      expired        — minelo `expires_ts` (okno planu) bez dotkniecia limitu.

    KARTA t_77ecf736 (trzy defekty tej sciezki):

    1. `fill_scan_ts` = MOMENT DECYZJI PM, nie „ostatnia przetworzona swieca".
       Poprzednia wersja ustawiala znacznik na `bars[-1]` (ostatnia swieca
       domknieta w chwili skanu) i wymagala `bar.ts > znacznik`. Przy skanie
       cyklicznym (cron) swieca, ktora domknela sie PO zatwierdzeniu i dotknela
       limitu, wypadala z okna — zlecenie nigdy nie dostawalo fillu, a
       `fill_scan_ts` zostawalo `NULL` (objaw na PROD: order#59/#56/#38).
    2. Zlecenie jest NIEZALEZNE od zycia obserwacji zrodlowej: brak filtra
       `plan_state`/`outcome` — poziom wybral PM, wiec `SUPERSEDED`/`NIEAKTUALNE`
       obserwacji nie moze zatrzymac skanowania ani wypelnienia (koniec zycia
       wyznaczaja `expires_ts`, reczne anulowanie i SL przed wejsciem).
    3. Post-only oceniamy RAZ, na cenie z chwili decyzji. Pozniejsze dojscie
       ceny do limitu to WYPELNIENIE, nie „przeciecie rynku" — inaczej wzrost
       ceny po zatwierdzeniu SHORT-a odrzucalby zlecenie, ktore powinno sie
       wypelnic.

    Swiece pochodza z `_bars_provider()` -> `load_candles()`, ktore ODRZUCA
    niedomknieta swiecze (`forming=1`), wiec „cena teraz" = close ostatniej
    domknietej swiecy. To celowo konserwatywne: post-only oceniamy na danych,
    ktore sa juz faktem, a nie na formujacym sie barze.
    """
    paper_init(con)
    bars_fn = bars_fn or _bars_provider()
    funding = load_funding() if funding is None else funding
    rows = [dict(r) for r in con.execute(
        "SELECT * FROM paper_orders WHERE status IN ('approved','pending_fill')"
        " ORDER BY id ASC").fetchall()]
    out = {"filled": 0, "rejected": 0, "expired": 0, "waiting": 0,
           "post_only_cross": 0, "invalidated": 0, "scanned": len(rows),
           "cancelled": 0}

    def _decide(order, decision, reason=None, detail=None):
        if dry_run:
            return
        con.execute(
            "INSERT OR IGNORE INTO paper_decisions"
            " (obs_id, run_ts, decision, reason, detail, token, tf, side,"
            " score_q, track) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (int(order["obs_id"]), int(now_ms), decision, reason, detail,
             order["token"], order["tf"], order["side"], order.get("score_q"),
             REVIEW_TRACK))

    def _set_status(order_id, status, reason=None, **cols):
        if dry_run:
            return
        sets = ["status=?"] + ["%s=?" % k for k in cols]
        vals = [status]
        if reason is not None:
            sets.append("reason=?")
            vals.append(reason)
        vals.extend(cols.values())
        vals.append(int(order_id))
        con.execute("UPDATE paper_orders SET %s WHERE id=?" % ", ".join(sets),
                    tuple(vals))

    # ------------------------------------------------------------------ §5
    # KARTA t_4c158a63: tor 'artem_reviewed' NIE JEST juz torem handlowym.
    # Zlecenia uzbrojone PRZED zmiana nie moga sie wypelnic — inaczej kolejka
    # znowu tworzylaby druga ekspozycje na setup, ktory tor 'auto' ma juz
    # otwarty (dokladnie ten dublet, ktory znikal z oczu: 27 z 54 wierszy).
    # Anulujemy je z jawnym powodem; wiersze ZOSTAJA w bazie jako historia.
    if not review_trade_enabled():
        for o in rows:
            _set_status(o["id"], "cancelled", REVIEW_TRADE_OFF_REASON)
            _decide(o, "skip", "track_disabled", "PAPER_REVIEW_TRADE=off")
            out["cancelled"] += 1
        if not dry_run:
            con.commit()
        return out

    for o in rows:
        side = str(o.get("side") or "").upper()
        token, tf = o.get("token"), o.get("tf")
        entry = o.get("entry")
        sl = o.get("sl")
        tp1, tp2 = o.get("tp1"), o.get("tp2")
        expires = o.get("expires_ts")
        if expires is not None and int(now_ms) > int(expires):
            _set_status(o["id"], "expired", "okno planu minelo bez fillu")
            _decide(o, "skip", "expired", "expires_ts=%s" % expires)
            out["expired"] += 1
            continue
        if not token or not tf or side not in ("LONG", "SHORT") \
                or entry is None or sl is None or (tp1 is None and tp2 is None):
            _set_status(o["id"], "rejected", "brak kompletu poziomow")
            _decide(o, "skip", "brak kompletu poziomow",
                    "entry=%s sl=%s tp1=%s tp2=%s" % (entry, sl, tp1, tp2))
            out["rejected"] += 1
            continue
        # --- OKNO SKANU (karta t_77ecf736, defekt 1) ----------------------
        # `fill_scan_ts` = moment decyzji PM (`reviewed_ts`), nie „ostatnia
        # przetworzona swieca": skan jest cykliczny, wiec swieca domknieta PO
        # zatwierdzeniu (ta, ktora dotyka limitu) musi zostac oceniona.
        reviewed = int(o.get("reviewed_ts") or o.get("created_ts") or now_ms)
        scan_from = int(o.get("fill_scan_ts") or reviewed)
        tf_ms = _tf_ms(tf) or 0
        # Wczytujemy odrobine wstecz: do oceny post-only potrzebna jest cena z
        # zamkniecia PRZED decyzja PM (bez look-aheadu).
        back = max(0, min(scan_from, reviewed) - 3 * tf_ms) if tf_ms else 0
        all_bars = sorted((bars_fn(token, tf, back) or []), key=lambda b: int(b[0]))
        # okno wypelnienia: swieca zaczyna sie po (lub w) momencie decyzji
        # i jest juz DOMKNIETA (bez formujacego sie bara = bez look-aheadu)
        window = [b for b in all_bars
                  if int(b[0]) >= scan_from and int(b[0]) <= int(now_ms)
                  and (tf_ms == 0 or int(b[0]) + tf_ms <= int(now_ms))]
        if o["status"] == "approved":
            price, price_ts = _order_price_at(all_bars, reviewed, tf_ms)
            if price is None:
                out["waiting"] += 1
                continue                     # brak dowodu ceny na moment decyzji
            lg = side == "LONG"
            cross = (entry >= price) if lg else (entry <= price)
            if cross:
                detail = ("side=%s entry=%s cena=%s bar=%s (%s)"
                          % (side, entry, price, price_ts,
                             "limit kupna nad rynkiem" if lg
                             else "limit sprzedazy pod rynkiem"))
                _set_status(o["id"], "rejected", "post_only_cross (%s)" % detail)
                _decide(o, "skip", "post_only_cross", detail)
                out["rejected"] += 1
                out["post_only_cross"] += 1
                continue
            # rynek po wlasciwej stronie limitu -> zlecenie stoi jako maker,
            # a okno skanu startuje od momentu decyzji PM (nie od ostatniej
            # swiecy widzianej przez skaner — inaczej gubimy swiece fillu)
            _set_status(o["id"], "pending_fill", None, fill_scan_ts=scan_from)
            o["status"] = "pending_fill"
        if o["status"] != "pending_fill":
            continue
        lg = side == "LONG"
        fill_bar = broke = None
        for b in window:
            if int(b[0]) < scan_from:
                continue
            opx, hi, lo = float(b[1]), float(b[2]), float(b[3])
            # SL PRZED WEJSCIEM: swieca OTWIERA sie juz za poziomem uniewaznienia
            # (luka ponad SL dla SHORT / pod SL dla LONG). W realu limit
            # wypelnilby sie po nieznanej cenie, wiec konserwatywnie uniewazniamy
            # zlecenie zamiast symulowac fantomowy trade.
            if (opx <= float(sl)) if lg else (opx >= float(sl)):
                broke = b
                break
            if (lo <= entry) if lg else (hi >= entry):
                fill_bar = b
                break
        if broke is not None:
            detail = ("side=%s open=%s sl=%s entry=%s bar=%s"
                      % (side, float(broke[1]), sl, entry, int(broke[0])))
            _set_status(o["id"], "cancelled",
                        "sl_przed_wejściem (luka przez SL: %s)" % detail)
            _decide(o, "skip", "sl_przed_wejściem", detail)
            out["invalidated"] += 1
            continue
        if fill_bar is None:
            out["waiting"] += 1
            continue
        # Jedna otwarta pozycja per token W TEJ SCIEZCE (ten sam guard co auto).
        n_tok = con.execute(
            "SELECT COUNT(*) FROM paper_positions"
            " WHERE token=? AND closed_ts IS NULL AND COALESCE(track,?)=?",
            (token, REVIEW_TRACK, REVIEW_TRACK)).fetchone()[0]
        if n_tok:
            _set_status(o["id"], "cancelled", "token juz otwarty (artem_reviewed)")
            _decide(o, "skip", "token juz otwarty", "open=%d" % n_tok)
            continue
        # HARD-GUARD PODWOJNEJ EKSPOZYCJI (karta t_4c158a63 §2). Dotad guard
        # patrzyl WYLACZNIE na `track='artem_reviewed'`, wiec token z otwarta
        # pozycja `auto` mogl dostac druga. To jest ostatnia bramka przed
        # powstaniem pozycji — jesli tu przepusci, duplikat jest faktem.
        n_auto = con.execute(
            "SELECT COUNT(*) FROM paper_positions"
            " WHERE token=? AND closed_ts IS NULL AND COALESCE(track,?)=?",
            (token, AUTO_TRACK, AUTO_TRACK)).fetchone()[0]
        if n_auto:
            _set_status(o["id"], "cancelled", "token ma otwarta pozycje auto")
            _decide(o, "skip", "double_exposure", "open_auto=%d" % n_auto)
            out["cancelled"] += 1
            continue
        size = _order_size_pct(con, REVIEW_TRACK)
        fill_ts = int(fill_bar[0])
        if not dry_run:
            con.execute("BEGIN IMMEDIATE")
            try:
                cur = con.execute(
                    "INSERT INTO paper_positions (obs_id, token, tf, side,"
                    " entry, sl, tp1, tp2, size_pct, opened_ts, exit_reason,"
                    " risk_sl, leg, track, context_json)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (int(o["obs_id"]), token, tf, side, entry, sl, tp1, tp2,
                     round(size, 4), fill_ts,
                     "OPEN:entry=pm_review;act=%d;order=%d"
                     % (fill_ts, int(o["id"])),
                     sl, "entry", REVIEW_TRACK,
                     # Karta t_3fa56d5e (§B): ta sama metryka co tor 'auto' —
                     # rr_entry z GEOMETRII pozycji (po korekcie PM poziomy sa
                     # w `entry`/`sl`/`tp*`), zeby kubełki RR obejmowaly oba
                     # tory. Wylacznie informacyjnie.
                     _paper_ctx_json(
                         _paper_rr_entry(entry, sl,
                                         tp1 if tp1 is not None else tp2),
                         "tp1" if tp1 is not None else "tp2")))
                pos_id = int(cur.lastrowid)
                _decide(o, "open", None,
                        "order=%d entry=%s sl=%s tp1=%s tp2=%s rr=%s size=%s"
                        " fill_bar=%d"
                        % (int(o["id"]), entry, sl, tp1, tp2, o.get("rr"),
                           round(size, 4), fill_ts))
                con.execute(
                    "UPDATE paper_orders SET status='filled', filled_ts=?,"
                    " position_id=?, reason=NULL WHERE id=?",
                    (fill_ts, pos_id, int(o["id"])))
                con.execute("COMMIT")
            except Exception:
                con.execute("ROLLBACK")
                raise
        out["filled"] += 1
    if not dry_run:
        con.commit()
    return out


def _paper_orders_migrate(con, dry_run=False):
    """Dokłada kolumny zegara kolejki do `paper_orders` (idempotentnie).

    Jedna lista kolumn (`PAPER_ORDER_EXTRA_COLUMNS`) dla migracji w
    `_paper_migrate` i tutaj — inaczej cron `--paper-orders` (co 15 min)
    przewracalby sie na bazie sprzed migracji, bo nie przechodzi przez
    `paper_init`. W `dry_run` NIE robimy DDL (dry-run ma nie zmieniac bazy),
    a wolajacy dostaje faktyczny zestaw kolumn i liczy termin z `created_ts`.

    Zwraca set nazw kolumn `paper_orders` (pusty = brak tabeli).
    """
    try:
        cols = {r[1] for r in con.execute("PRAGMA table_info(paper_orders)")}
    except Exception:                                          # noqa: BLE001
        return set()
    if not cols or dry_run:
        return cols
    for name, ddl in PAPER_ORDER_EXTRA_COLUMNS:
        if name not in cols:
            con.execute("ALTER TABLE paper_orders ADD COLUMN %s %s" % (name, ddl))
            cols.add(name)
            log("paper[review]: migracja schematu — dodano paper_orders.%s (%s)"
                % (name, ddl))
    return cols


def paper_review_expire(con, now_ms, dry_run=False):
    """Wygasza propozycje, ktore lezaly w kolejce przegladu za dlugo (t_758c3505).

    DWA niezalezne powody wygaszenia `pending_review` (jeden wiersz = jeden,
    pierwszy pasujacy; kolejnosc ma znaczenie, bo mowi PM-owi, co zawinilo):

      1. `review_timeout_48h`   — minelo `created_ts` + 48 h (wlasny zegar
                                  KOLEJKI, niezalezny od TF). To jest decyzja
                                  Artema: setup, ktory przez dwie doby nie
                                  doczekal sie przegladu, przestaje byc
                                  kolejka, a staje sie archiwum.
      2. `plan_window_expired`  — okno planu (`expires_ts`) zamknelo sie JESZCZE
                                  przed decyzja PM. Takie zlecenie nie moze
                                  juz sensownie wejsc: poziom planu jest
                                  nieaktualny, a zgoda PM tworzylaby limit po
                                  cenie historycznej (taker). Objaw na PROD:
                                  order#19 BLUR (`expires_ts` −11 h) i
                                  order#28 MOVE siedzialy jako `pending_review`.

    Wpis NIE jest usuwany — dostaje `status='expired'`, `expired_reason`
    (kod maszynowy) i `reason` (zdanie dla czlowieka), zeby historia kolejki
    byla mierzalna (`counts.expired`, „ile setupow przeoczylismy").
    `paper_positions` (sciezka 'auto') nie jest dotykane — ta funkcja nie
    czyta tej tabeli i nie pisze do niej.

    Zwraca dict z licznikami; `deadlines_backfilled` = ile wierszy dostalo
    `review_deadline_ts` (migracja starych wpisow, jednorazowo).
    """
    out = {"scanned": 0, "expired": 0, "deadlines_backfilled": 0,
           "review_timeout_48h": 0, "plan_window_expired": 0,
           "review_out_of_scope": 0}
    cols = _paper_orders_migrate(con, dry_run=dry_run)
    if not cols or "status" not in cols:
        return out
    # Migracja: stare wiersze nie maja `review_deadline_ts` (kolumna dodana
    # ALTER-em), a termin liczy sie z `created_ts` — jedno zrodlo prawdy
    # (`review_deadline_ts`), wiec uzupelniamy je RAZ i dalej tylko czytamy.
    if "review_deadline_ts" in cols:
        missing = con.execute(
            "SELECT COUNT(*) FROM paper_orders"
            " WHERE review_deadline_ts IS NULL AND created_ts IS NOT NULL"
        ).fetchone()[0]
        if missing and not dry_run:
            con.execute(
                "UPDATE paper_orders SET review_deadline_ts = created_ts + ?"
                " WHERE review_deadline_ts IS NULL AND created_ts IS NOT NULL",
                (REVIEW_TTL_MS,))
            out["deadlines_backfilled"] = int(missing)
        elif missing:
            out["deadlines_backfilled"] = int(missing)
        if missing:
            log("paper[review]: backfill review_deadline_ts dla %d wierszy"
                " (+%d h od created_ts)" % (missing, int(REVIEW_QUEUE_TTL_H)))
    # `--paper-orders` (cron co 15 min) NIE przechodzi przez `paper_init`, wiec
    # migracja musi byc w tym miejscu; a gdy baza jest sprzed migracji i trwa
    # dry-run (zero DDL), termin liczymy z `created_ts` w locie — kolumny nie
    # mozna uzyc w SELECT, bo jeszcze nie istnieje.
    sel_deadline = ("review_deadline_ts" if "review_deadline_ts" in cols
                    else "NULL AS review_deadline_ts")
    rows = [dict(r) for r in con.execute(
        "SELECT o.id, o.obs_id, o.token, o.tf, o.side, o.score_q,"
        "       o.created_ts, o.expires_ts, o.status, %s,"
        "       obs.outcome AS obs_outcome,"
        "       obs.context_json AS obs_ctx"
        "  FROM paper_orders o"
        "  LEFT JOIN observations obs ON obs.id = o.obs_id"
        " WHERE o.status IN ('pending_review','approved','pending_fill')"
        " ORDER BY o.created_ts ASC, o.id ASC" % sel_deadline).fetchall()]
    out["scanned"] = len(rows)
    for o in rows:
        deadline = o.get("review_deadline_ts")
        if deadline is None:
            deadline = review_deadline_ts(o.get("created_ts"))
        expires = o.get("expires_ts")
        reason = None
        human = None
        # Zegar kolejki dotyczy WYLACZNIE wpisow czekajacych na decyzje PM.
        # `approved`/`pending_fill` to juz zlecenia (decyzja zapadla) — ich
        # koniec zycia wyznacza `paper_orders_fill`, a tu tylko guard zakresu.
        if o.get("status") == "pending_review" \
                and deadline is not None and int(now_ms) > int(deadline):
            reason = REVIEW_EXPIRED_TIMEOUT
            human = ("kolejka przegladu: %d h bez decyzji PM"
                     % int(round((int(now_ms) - int(o["created_ts"])) / 3600_000.0)))
        elif o.get("status") == "pending_review" \
                and expires is not None and int(now_ms) > int(expires):
            reason = REVIEW_EXPIRED_PLAN_WINDOW
            human = "okno planu minelo przed przegladem PM"
        if reason is None:
            # KARTA t_4c158a63 (§1/§2/§3): wiersz, ktory wypadl z ZAKRESU
            # kolejki korekty — plan martwy, setup rozliczony albo token zajety
            # torem `auto` — nie ma czego poprawiac. Archiwizujemy go, zeby
            # kolejka pokazywala wylacznie setupy do korekty (54 -> ~15).
            ctx_ex = {}
            if o.get("obs_ctx"):
                try:
                    ctx_ex = json.loads(o["obs_ctx"]) or {}
                except Exception:                              # noqa: BLE001
                    ctx_ex = {}
            scope = review_scope_reason(con, o.get("token"), ctx_ex,
                                        o.get("obs_outcome"), now_ms)
            if scope:
                reason = REVIEW_EXPIRED_OUT_OF_SCOPE
                human = "poza zakresem kolejki korekty: %s" % scope
        if reason is None:
            continue
        out["expired"] += 1
        out[reason] = out.get(reason, 0) + 1
        if dry_run:
            continue
        sets = ["status='expired'", "reason=?"]
        vals: list = [human]
        if "expired_reason" in cols:
            sets.append("expired_reason=?")
            vals.append(reason)
        if "expired_ts" in cols:
            # DoD karty: `expired_at` = moment, w ktorym wpis wypadl z kolejki
            # (nie termin, ktory minal — te dwie daty moga sie roznic, gdy
            # cron nie chodzil albo wpis wygasil sie przez okno planu).
            sets.append("expired_ts=?")
            vals.append(int(now_ms))
        vals.append(int(o["id"]))
        con.execute("UPDATE paper_orders SET %s WHERE id=?" % ", ".join(sets),
                    tuple(vals))
        # Slad w audycie decyzji: ten sam format co skaner fillu, zeby tor
        # 'artem_reviewed' mial JEDNO miejsce, w ktorym widac pominiete setupy.
        try:
            con.execute(
                "INSERT OR IGNORE INTO paper_decisions"
                " (obs_id, run_ts, decision, reason, detail, token, tf, side,"
                " score_q, track) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (int(o["obs_id"]), int(now_ms), "skip", "expired",
                 "queue=%s created_ts=%s deadline=%s expires_ts=%s"
                 % (reason, o.get("created_ts"), deadline, expires),
                 o["token"], o["tf"], o["side"], o.get("score_q"),
                 REVIEW_TRACK))
        except Exception as e:                                  # noqa: BLE001
            log("paper[review]: decyzja audytowa pominięta (%s)" % e)
    if not dry_run and out["expired"]:
        con.commit()
    return out


def paper_orders_step(con, now_ms, bars_fn=None, funding=None,
                      dry_run=False):
    """Krok sciezki 'artem_reviewed': wygaszanie kolejki + kolejka + zlecenia.

    Kolejnosc jest istotna (karta t_758c3505): NAJPIERW wygaszamy przeterminowane
    propozycje, DOPIERO POTEM kolejka. Wygaszony wpis zwalnia miejsce „jeden
    aktywny wpis per token", wiec ten sam przebieg moze zakolejkowac swieza
    propozycje na ten token zamiast czekac godzine na kolejny cykl.
    """
    bars_fn = bars_fn or _bars_provider()
    x = paper_review_expire(con, now_ms, dry_run=dry_run)
    q = paper_review_sync(con, now_ms, dry_run=dry_run)
    f = paper_orders_fill(con, now_ms, bars_fn=bars_fn, funding=funding,
                          dry_run=dry_run)
    log("paper[artem_reviewed]: wygaszone=%d (timeout48h=%d okno_planu=%d"
        " poza_zakresem=%d termin_dopisany=%d) · kolejka +%d (pominieto %d,"
        " rozwazane %d) · zlecenia skanowane=%d wypelnione=%d oczekuje=%d"
        " odrzucone=%d (post_only_cross=%d) uniewaznione=%d wygasle=%d"
        " anulowane=%d powody=%s"
        % (x["expired"], x.get("review_timeout_48h", 0),
           x.get("plan_window_expired", 0),
           x.get("review_out_of_scope", 0), x.get("deadlines_backfilled", 0),
           q["queued"], q["skipped"], q.get("considered", 0),
           f["scanned"], f["filled"], f["waiting"], f["rejected"],
           f["post_only_cross"], f.get("invalidated", 0), f["expired"],
           f.get("cancelled", 0), q["reasons"] or "{}"))
    _pol = q.get("policy") or {}
    log("paper[artem_reviewed]: kolejka per TF — w kolejce=%s polityka="
        " tf_poza_kolejka=%s min_score=%s"
        % (q.get("queued_by_tf") or {}, _pol.get("tf_exclude") or [],
           _pol.get("min_score_by_tf") or {}))
    return {"queue": q, "orders": f, "review_expired": x}


def paper_track_stats(con):
    """Statystyki per SCIEZKA (auto vs artem_reviewed) — do statystyk i UI.

    Liczone z `paper_positions` (ta sama baza co executor), wiec porownanie
    „win rate / R / PnL auto vs reviewed" nie zalezy od zadnego innego zrodla.
    Dodatkowo licznik kolejki (`paper_orders`) — ile propozycji czeka, ile
    odrzucono i z jakiego powodu, zeby pusty wynik sciezki reviewed nie byl
    zagadka.
    """
    out = {"tracks": [], "orders": {}, "review_queue_enabled":
           review_queue_enabled()}
    try:
        rows = [dict(r) for r in con.execute(
            "SELECT COALESCE(track, ?) track,"
            "  COUNT(*) n_all,"
            "  SUM(CASE WHEN closed_ts IS NULL THEN 1 ELSE 0 END) n_open,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL THEN 1 ELSE 0 END) n_closed,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0"
            "           THEN 1 ELSE 0 END) n_win,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0"
            "           THEN pnl_pct * COALESCE(size_pct,0) ELSE 0 END) gw,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct < 0"
            "           THEN -pnl_pct * COALESCE(size_pct,0) ELSE 0 END) gl,"
            "  AVG(CASE WHEN closed_ts IS NOT NULL THEN r_multiple END) avg_r,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL THEN pnl_pct ELSE 0 END)"
            "    pnl_sum,"
            "  AVG(CASE WHEN closed_ts IS NOT NULL"
            "           THEN (closed_ts - opened_ts)/3600000.0 END) avg_hold"
            " FROM paper_positions GROUP BY COALESCE(track, ?)",
            (AUTO_TRACK, AUTO_TRACK)).fetchall()]
    except Exception:                                          # noqa: BLE001
        rows = []
    seen = set()
    for r in rows:
        track = str(r["track"] or AUTO_TRACK)
        seen.add(track)
        n_closed = int(r.get("n_closed") or 0)
        gw = float(r.get("gw") or 0.0)
        gl = float(r.get("gl") or 0.0)
        out["tracks"].append({
            "track": track,
            # Karta t_5e1d1455: `pm_levels` to pomiar wirtualny (pozycje
            # `notional_virtual=1`) — flaga mowi konsumentowi, ze te liczby
            # NIE sa czescia wyniku portfela.
            "notional_virtual": track == PM_LEVELS_TRACK,
            "open": int(r.get("n_open") or 0),
            "closed": n_closed,
            "total_rows": int(r.get("n_all") or 0),
            "win_rate": (round(100.0 * int(r.get("n_win") or 0) / n_closed, 2)
                         if n_closed else None),
            "pf": (round(gw / gl, 4) if gl > 0 else None),
            "avg_r": (round(float(r["avg_r"]), 4)
                      if r.get("avg_r") is not None else None),
            "avg_hold_h": (round(float(r["avg_hold"]), 2)
                           if r.get("avg_hold") is not None else None),
            "pnl_sum_pct": round(float(r.get("pnl_sum") or 0.0), 4),
        })
    # Sciezka bez ani jednego wiersza musi byc WIDOCZNA jako zero, a nie
    # nieobecna — inaczej UI nie odroznia „brak danych" od „brak sciezki".
    for track in TRACKS:
        if track in seen:
            continue
        out["tracks"].append({"track": track,
                              # Karta t_5e1d1455: flaga musi byc takze na
                              # sciezce bez wierszy — konsument czyta ja
                              # bezwarunkowo (parity z API Node).
                              "notional_virtual": track == PM_LEVELS_TRACK,
                              "open": 0, "closed": 0,
                              "total_rows": 0, "win_rate": None, "pf": None,
                              "avg_r": None, "avg_hold_h": None,
                              "pnl_sum_pct": 0.0})
    out["tracks"].sort(key=lambda x: 0 if x["track"] == AUTO_TRACK else 1)
    try:
        for st, n in con.execute(
                "SELECT status, COUNT(*) FROM paper_orders GROUP BY status"):
            out["orders"][str(st)] = int(n)
    except Exception:                                          # noqa: BLE001
        out["orders"] = {}
    return out


def paper_position_pnl(con, obs_id):
    """Wynik pozycji (wszystkie odnogi) wazony rozmiarem — % i R."""
    rows = [dict(r) for r in con.execute(
        "SELECT size_pct, pnl_pct, r_multiple, closed_ts FROM paper_positions"
        " WHERE obs_id=?", (int(obs_id),)).fetchall()]
    closed = [r for r in rows if r.get("pnl_pct") is not None]
    w = sum(float(r.get("size_pct") or 0) for r in closed)
    if not closed or w <= 0:
        return None
    pnl = sum(float(r["pnl_pct"]) * float(r.get("size_pct") or 0)
              for r in closed) / w
    rs = [r for r in closed if r.get("r_multiple") is not None]
    rw = sum(float(r.get("size_pct") or 0) for r in rs)
    r = (sum(float(x["r_multiple"]) * float(x.get("size_pct") or 0)
             for x in rs) / rw) if rw > 0 else None
    return {"pnl_pct": round(pnl, 4), "r_multiple": (round(r, 4) if r is not None else None),
            "legs": len(rows), "open": any(x.get("closed_ts") is None for x in rows)}


def paper_leg_stats(con):
    """Statystyki PER NOGA drabinki (karta t_2a92cb29) — „jak sie zachowuja".

    Dwa zrodla, bo kazde odpowiada na inne pytanie:
      * `paper_ladder_legs` — ILE NOG W OGOLE POWSTALO i ile sie wypelnilo
        (fill rate; noga bez fillu nie ma wiersza pozycji),
      * `paper_positions` (ladder_leg NOT NULL) — JAK te nogi sie skonczyly:
        open/closed, win_rate, avg R, suma pnl.
    Nogi 'invalid' nie wchodza do mianownika fill rate — nie byly oferta,
    tylko odrzucona geometria (powod jest w rejestrze).
    """
    out = {"enabled": ladder_enabled(), "ladder_n": ladder_n(),
           "budget_pct": _ladder_budget_pct(),
           "weights": [round(w, 4) for w in _ladder_weights(ladder_n())],
           "legs": []}
    try:
        att = [dict(r) for r in con.execute(
            "SELECT leg, status, COUNT(*) n, AVG(rr) avg_rr,"
            " AVG(risk_pct) avg_risk_pct, AVG(size_pct) avg_size_pct"
            "  FROM paper_ladder_legs GROUP BY leg, status").fetchall()]
    except Exception:                                          # noqa: BLE001
        att = []
    try:
        pos = [dict(r) for r in con.execute(
            "SELECT ladder_leg leg,"
            " COUNT(*) n_all,"
            " SUM(CASE WHEN closed_ts IS NULL THEN 1 ELSE 0 END) n_open,"
            " SUM(CASE WHEN closed_ts IS NOT NULL THEN 1 ELSE 0 END) n_closed,"
            " SUM(CASE WHEN closed_ts IS NOT NULL AND pnl_pct > 0 THEN 1 ELSE 0 END) n_win,"
            " AVG(CASE WHEN closed_ts IS NOT NULL THEN r_multiple END) avg_r,"
            " SUM(CASE WHEN closed_ts IS NOT NULL THEN pnl_pct ELSE 0 END) pnl_sum_pct,"
            " AVG(risk_pct) avg_risk_pct"
            "  FROM paper_positions WHERE ladder_leg IS NOT NULL"
            " GROUP BY ladder_leg").fetchall()]
    except Exception:                                          # noqa: BLE001
        pos = []
    by_leg_pos = {}
    for r in pos:
        by_leg_pos[int(r["leg"])] = r
    by_leg_att = {}
    for r in att:
        by_leg_att.setdefault(int(r["leg"]), {})[r["status"]] = r
    legs = sorted(set(list(by_leg_att.keys()) + list(by_leg_pos.keys())))
    for leg in legs:
        a = by_leg_att.get(leg, {})
        eligible = sum(int(a.get(st, {}).get("n", 0))
                       for st in ("pending", "filled", "unfilled"))
        filled = int(a.get("filled", {}).get("n", 0))
        invalid = int(a.get("invalid", {}).get("n", 0))
        p = by_leg_pos.get(leg, {})
        filled_att = a.get("filled") or {}

        def _f(v):
            return round(float(v), 4) if v is not None else None

        n_closed = int(p.get("n_closed") or 0)
        n_win = int(p.get("n_win") or 0)
        avg_risk = p.get("avg_risk_pct")
        if avg_risk is None:
            avg_risk = filled_att.get("avg_risk_pct")
        out["legs"].append({
            "leg": leg,
            "attempts": eligible + invalid,
            "invalid": invalid,
            "eligible": eligible,
            "filled": filled,
            "fill_rate": (round(100.0 * filled / eligible, 2)
                          if eligible else None),
            "pending": int(a.get("pending", {}).get("n", 0)),
            "unfilled": int(a.get("unfilled", {}).get("n", 0)),
            "open": int(p.get("n_open") or 0),
            "closed": n_closed,
            "win_rate": (round(100.0 * n_win / n_closed, 2)
                         if n_closed else None),
            "avg_r": _f(p.get("avg_r")),
            "pnl_sum_pct": round(float(p.get("pnl_sum_pct") or 0), 4),
            "avg_risk_pct": _f(avg_risk),
            "avg_size_pct": _f(filled_att.get("avg_size_pct")),
            "avg_rr": _f(filled_att.get("avg_rr")),
        })
    return out


# ===========================================================================
# Karta t_5e1d1455 — `pm_levels`: PAROWANY POMIAR WARTOSCI KOREKTY PM
#
# Model (decyzja PM 01.12.2026): jeden tor handlowy (`auto`) + korekta geometrii
# przez PM. Porownanie „auto vs artem_reviewed” mierzylo SELEKCJE setupow
# (rozne populacje), wiec zostaje zastapione parowana delta R na TYM SAMYM
# `obs_id`:  `corr_value_R = mean(R(pm_levels) - R(auto))`.
#
# Trzy rzeczy, ktore ten kod robi swiadomie:
#   1. ZRODLO KOREKTY = `obs_level_overrides` (append-only audyt korekt PM:
#      drag na wykresie `chart_drag`, zatwierdzenie z przegladu `paper_review`).
#      Bierzemy NAJNOWSZY wiersz per `obs_id` — tak wyglada aktualna geometria.
#   2. LUSTRO POWSTAJE TYLKO DLA SETUPU, KTORY AUTO ZAGRALO (ten sam `obs_id`
#      ma wiersz `track='auto'`). Setup z korekta BEZ pozycji auto to
#      `corr_idle` — miara „korekta przyszla za pozno / auto jej nie wzielo”.
#   3. WEJSCIE LUSTRA = limit post-only: pierwsza DOMKNIETA swieca od
#      `max(opened_ts auto, ts korekty)`, ktorej knot dotknie skorygowanego
#      `entry`; swieca otwierajaca sie za SL uniewaznia pomiar. Bez tego
#      korekta przesuwajaca entry w miejsce, w ktorym cena NIGDY nie byla,
#      wygladalaby na zysk (fantomowy fill) i pomiar klamalby na swoja korzysc.
# ===========================================================================
def _pm_latest_overrides(con):
    """Najnowsza korekta poziomow per `obs_id` z `obs_level_overrides`.

    Tabela nalezy do warstwy Node (`ensureOverrideTable`), wiec na bazie bez
    ani jednej korekty moze nie istniec — wtedy zwracamy `{}` (zero korekt,
    nie blad). Klucz to `obs_id`, wartosc — caly wiersz audytu.
    """
    try:
        cols = {r[1] for r in con.execute(
            "PRAGMA table_info(obs_level_overrides)")}
    except Exception:                                          # noqa: BLE001
        return {}
    if not cols or "obs_id" not in cols:
        return {}
    order = "ts ASC, id ASC" if "ts" in cols and "id" in cols else "rowid ASC"
    try:
        rows = con.execute("SELECT * FROM obs_level_overrides"
                           " ORDER BY %s" % order).fetchall()
    except Exception:                                          # noqa: BLE001
        return {}
    out = {}
    for r in rows:
        d = dict(r)
        try:
            out[int(d["obs_id"])] = d
        except (KeyError, TypeError, ValueError):
            continue
    return out


def _pm_sl_reversed(side, entry, sl):
    """Czy SL lezy po TEJ SAMEJ stronie co TP (korekta odwrocona = blad planu).

    Karta t_5e1d1455 §3: taka korekta to nie korekta, tylko blad planu —
    liczy sie do `corr_direction` i NIE tworzy lustra (nie ma czego mierzyc).
    """
    try:
        e, s = float(entry), float(sl)
    except (TypeError, ValueError):
        return True
    if str(side).upper() == "LONG":
        return s >= e
    return s <= e


def _pm_levels_of(side, ov):
    """Poziomy z korekty PM + werdykt geometrii.

    Zwraca `(levels | None, kod)`; `kod` to `None` przy poprawnej geometrii,
    `"direction"` gdy korekta zmienia strone setupu, `"reversed"` gdy SL jest
    po zlej stronie entry, `"invalid"` gdy brakuje kompletu poziomow albo TP
    lezy po zlej stronie.
    """
    side = str(side or "").upper()
    ov = ov or {}
    try:
        entry = float(ov["entry"])
        sl = float(ov["sl"])
    except (KeyError, TypeError, ValueError):
        return None, "invalid"
    tp1 = ov.get("tp1")
    tp2 = ov.get("tp2")
    tp1 = float(tp1) if tp1 is not None else None
    tp2 = float(tp2) if tp2 is not None else None
    tp_ref = tp1 if tp1 is not None else tp2
    if tp_ref is None or side not in ("LONG", "SHORT"):
        return None, "invalid"
    ov_side = str(ov.get("direction") or side).upper()
    if ov_side in ("LONG", "SHORT") and ov_side != side:
        return None, "direction"
    if _pm_sl_reversed(side, entry, sl):
        return None, "reversed"
    if not _paper_geom_ok(side, entry, sl, tp_ref):
        return None, "invalid"
    return {"entry": entry, "sl": sl, "tp1": tp1, "tp2": tp2,
            "override_id": ov.get("id"), "ts": int(ov.get("ts") or 0),
            "side": side}, None


def _pm_positions_by_obs(con):
    """{(obs_id): {"auto": [...], "pm_levels": [...]}} dla skorygowanych setupow.

    Jedno zapytanie na cala tabele skorygowanych `obs_id` — korekt jest w
    praktyce kilka(nascie), a pozycji setki, wiec czytamy cala mape zamiast
    N+1 zapytan.
    """
    out = {}
    for p in con.execute(
            "SELECT id, obs_id, token, tf, side, entry, sl, tp1, tp2,"
            " size_pct, opened_ts, closed_ts, r_multiple, pnl_pct,"
            " COALESCE(track,'auto') track"
            "  FROM paper_positions"
            " WHERE obs_id IN (SELECT obs_id FROM obs_level_overrides)"
            " ORDER BY opened_ts ASC, id ASC").fetchall():
        d = dict(p)
        tr = str(d.get("track") or AUTO_TRACK)
        out.setdefault(int(d["obs_id"]), {}).setdefault(tr, []).append(d)
    return out


def paper_pm_levels_sync(con, now_ms, bars_fn=None, dry_run=False):
    """Tworzy pozycje LUSTRO `track='pm_levels'` dla skorygowanej geometrii PM.

    Uruchamiany w kazdym przebiegu paper (cron `:32` i `*/15`), bo korekta
    przychodzi z API o dowolnej godzinie. Idempotentny: istnieje co najwyzej
    JEDNO lustro na `obs_id` (`exists`), a pozycja zyje dalej wlasnym zyciem
    (`paper_manage` prowadzi ja tym samym kodem co `auto`).

    Liczniki (`out`):
      * `corrections`   — ile setupow ma korekty,
      * `created`       — ile luster powstalo w tym przebiegu,
      * `exists`        — juz mialy lustro (idempotencja),
      * `idle`          — korekta bez pozycji `auto` (corr_idle),
      * `reversed`      — korekta zmieniajaca strone (SL po entry),
      * `invalid`       — niekompletna/inna zla geometria,
      * `pending`       — cena jeszcze nie dotknela skorygowanego entry,
      * `unfilled`      — auto juz zamkniete, a entry nigdy nie dotknieto,
      * `invalidated`   — swieca otworzyla sie za SL (pomiar bez fantomowego fillu),
      * `blocked_token` — na tokenie stoi juz inne OTWARTE lustro.
    """
    paper_init(con)
    out = {"corrections": 0, "created": 0, "exists": 0, "idle": 0,
           "reversed": 0, "invalid": 0, "pending": 0, "unfilled": 0,
           "invalidated": 0, "blocked_token": 0, "dry_run": dry_run}
    corr = _pm_latest_overrides(con)
    out["corrections"] = len(corr)
    if not corr:
        return out
    bars_fn = bars_fn or _bars_provider()
    pos = _pm_positions_by_obs(con)
    for obs_id, ov in sorted(corr.items()):
        by_track = pos.get(int(obs_id)) or {}
        if by_track.get(PM_LEVELS_TRACK):
            out["exists"] += 1
            continue
        auto = by_track.get(AUTO_TRACK) or []
        if not auto:
            out["idle"] += 1
            continue
        base = auto[0]                      # najstarszy wiersz auto = setup
        side = str(base.get("side") or "").upper()
        lv, why = _pm_levels_of(side, ov)
        if lv is None:
            if why == "reversed":
                out["reversed"] += 1
            else:
                out["invalid"] += 1
            continue
        # Jedno OTWARTE lustro na token — ten sam guard co sciezki portfela
        # (indeks unikalny jest per track, wiec kolizja bylaby bledem SQL).
        n_tok = con.execute(
            "SELECT COUNT(*) FROM paper_positions WHERE token=?"
            "   AND closed_ts IS NULL AND COALESCE(track,?)=?",
            (base["token"], PM_LEVELS_TRACK, PM_LEVELS_TRACK)).fetchone()[0]
        if n_tok:
            out["blocked_token"] += 1
            continue
        start = max(int(base["opened_ts"]), int(lv["ts"] or 0))
        try:
            bars = [b for b in (bars_fn(base["token"], base["tf"], start) or [])
                    if start <= int(b[0]) <= int(now_ms)]
        except Exception:                                      # noqa: BLE001
            bars = []
        if not bars:
            out["pending"] += 1
            continue
        lg = side == "LONG"
        fill_ts = None
        invalidated = False
        for b in bars:
            opx, hi, lo = float(b[1]), float(b[2]), float(b[3])
            # SL PRZED WEJSCIEM: swieca OTWIERA sie juz za poziomem
            # uniewaznienia (LONG: ponizej SL). W realu limit wypelnilby sie
            # po nieznanej cenie, wiec pomiaru nie udajemy.
            if (opx <= lv["sl"]) if lg else (opx >= lv["sl"]):
                invalidated = True
                break
            if (lo <= lv["entry"]) if lg else (hi >= lv["entry"]):
                fill_ts = int(b[0])
                break
        if invalidated:
            out["invalidated"] += 1
            continue
        if fill_ts is None:
            # auto zamkniete => cena nie dotknela skorygowanego poziomu w
            # calym zyciu setupu; korekta nigdy nie byla trade'em.
            if base.get("closed_ts") is None:
                out["pending"] += 1
            else:
                out["unfilled"] += 1
            continue
        size = base.get("size_pct")
        if not dry_run:
            con.execute(
                "INSERT INTO paper_positions (obs_id, token, tf, side, entry,"
                " sl, tp1, tp2, size_pct, opened_ts, exit_reason, risk_sl,"
                " leg, track, notional_virtual)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)",
                (int(obs_id), base["token"], base["tf"], side, lv["entry"],
                 lv["sl"], lv["tp1"], lv["tp2"],
                 (round(float(size), 4) if size is not None else None),
                 fill_ts,
                 "OPEN:entry=pm_levels;override=%s;pair=%s;act=%d"
                 % (lv["override_id"], base["id"], fill_ts),
                 lv["sl"], "entry", PM_LEVELS_TRACK))
        out["created"] += 1
    if not dry_run:
        con.commit()
    return out


def paper_pm_step(con, now_ms, bars_fn=None, dry_run=False):
    """Krok `pm_levels` dla crona: lustro korekty + log jednej linii.

    Wydzielone z `main`, zeby WIRING byl testowalny (test wola te funkcje i
    sprawdza liczniki w logu) i zeby oba crony — `--paper` (:32) i
    `--paper-orders` (co 15 min) — robily dokladnie to samo. Blad pomiaru
    NIE moze przewrocic przebiegu executora: wyjatek leci do logu, krok
    zwraca `{"error": ...}`.
    """
    try:
        out = paper_pm_levels_sync(con, now_ms, bars_fn=bars_fn, dry_run=dry_run)
    except Exception as e:                                     # noqa: BLE001
        log("paper[pm_levels]: pominiety (%s)" % e)
        return {"error": str(e), "dry_run": dry_run}
    log("paper[pm_levels]: korekt=%(corrections)d lustra=%(created)d "
        "istniejace=%(exists)d idle=%(idle)d odwrocone=%(reversed)d "
        "niepoprawne=%(invalid)d czeka=%(pending)d niedotkniete=%(unfilled)d "
        "uniewaznione=%(invalidated)d token_zajety=%(blocked_token)d" % out)
    return out


def _pm_r_by_obs(con, track):
    """R per `obs_id` w jednej sciezce — srednia wazona `size_pct`.

    Ta sama definicja co `paper_position_pnl` (odnogi TP1/rest sa wazone
    rozmiarem, bo polowa pozycji zamknieta na TP1 to inny wklad w wynik).
    """
    acc = {}
    for r in con.execute(
            "SELECT obs_id, size_pct, r_multiple FROM paper_positions"
            "  WHERE COALESCE(track,'auto')=? AND closed_ts IS NOT NULL"
            "    AND r_multiple IS NOT NULL", (track,)).fetchall():
        w = float(r["size_pct"] or 0.0) or 1.0
        a = acc.setdefault(int(r["obs_id"]), [0.0, 0.0])
        a[0] += float(r["r_multiple"]) * w
        a[1] += w
    return {k: (v[0] / v[1] if v[1] else None) for k, v in acc.items()}


def _pm_ci95(xs):
    """Srednia i 95 % CI (normalne, `1.96*sd/sqrt(n)`); `n<2` => CI brak."""
    n = len(xs)
    if not n:
        return None, None
    mean = sum(xs) / n
    if n < 2:
        return mean, None
    var = sum((x - mean) ** 2 for x in xs) / (n - 1)
    half = 1.96 * (var ** 0.5) / (n ** 0.5)
    return mean, [mean - half, mean + half]


def paper_correction_stats(con):
    """`correction_value` — parowana wartosc korekty PM (karta t_5e1d1455).

    Sekcja jest OSOBNA od PnL portfela: `pm_levels` to pomiar wirtualny
    (`notional_virtual=1`), wiec jego PnL rosnie obok, nigdy w sumie toru.

      * `corr_value_R`      — srednia parowanej delty `R(pm) - R(auto)`,
      * `corr_value_R_ci95` — 95 % CI tej sredniej (n<2 => null),
      * `corr_hit_rate`     — % par, w ktorych korekta poprawila wynik,
      * `corr_direction`    — korekty zmieniajace strone (SL po entry),
      * `corr_idle`         — skorygowane setupy BEZ pozycji auto („za pozno”),
      * `corr_unfilled`     — auto zamkniete, skorygowanego entry nie dotknieto,
      * `corr_pending`      — lustro jeszcze nie powstalo, auto zyje.
    """
    out = {
        "track": PM_LEVELS_TRACK,
        "notional_virtual": True,
        # Parity z API Node (`correctionValue`): konsument czyta te dwie flagi
        # bezwarunkowo, wiec musza byc w OBU warstwach.
        "in_portfolio": False,
        "label": "pm_levels (korekta PM) — pomiar wirtualny",
        "definition": "parowana delta R(pm_levels) - R(auto) na tym samym "
                      "obs_id; R per setup = srednia wazona size_pct",
        "corrections": 0, "pairs": 0, "pairs_open": 0,
        "corr_value_R": None, "corr_value_R_ci95": None,
        "corr_hit_rate": None, "corr_hits": 0,
        "corr_direction": 0, "corr_idle": 0, "corr_unfilled": 0,
        "corr_pending": 0, "corr_invalid": 0,
        "pm_levels_pnl_pct": 0.0, "pm_levels_closed": 0,
        "pm_levels_fees_pct": 0.0, "pm_levels_funding_pct": 0.0,
        "pm_levels_open": 0,
        "warning": "pm_levels = pomiar wirtualny (notional_virtual=1) — "
                   "NIE wchodzi do PnL portfela ani do budzetu ryzyka",
    }
    corr = _pm_latest_overrides(con)
    out["corrections"] = len(corr)
    try:
        pos = _pm_positions_by_obs(con)
    except Exception:                                          # noqa: BLE001
        pos = {}
    for obs_id, ov in corr.items():
        by_track = pos.get(int(obs_id)) or {}
        auto = by_track.get(AUTO_TRACK) or []
        mirror = by_track.get(PM_LEVELS_TRACK) or []
        if not auto:
            out["corr_idle"] += 1
            side = str(ov.get("direction") or "").upper()
            lv, why = _pm_levels_of(side, ov)
            if why == "reversed" or why == "direction":
                out["corr_direction"] += 1
            elif why:
                out["corr_invalid"] += 1
            continue
        side = str(auto[0].get("side") or "").upper()
        lv, why = _pm_levels_of(side, ov)
        if why in ("reversed", "direction"):
            out["corr_direction"] += 1
        elif why:
            out["corr_invalid"] += 1
        if not mirror:
            if any(p.get("closed_ts") is None for p in auto):
                out["corr_pending"] += 1
            else:
                out["corr_unfilled"] += 1
        elif any(p.get("closed_ts") is None for p in mirror):
            out["pairs_open"] += 1
    r_auto = _pm_r_by_obs(con, AUTO_TRACK)
    r_pm = _pm_r_by_obs(con, PM_LEVELS_TRACK)
    deltas = []
    for obs_id in sorted(set(r_auto) & set(r_pm)):
        ra, rp = r_auto.get(obs_id), r_pm.get(obs_id)
        if ra is None or rp is None:
            continue
        deltas.append(float(rp) - float(ra))
    out["pairs"] = len(deltas)
    out["corr_hits"] = sum(1 for d in deltas if d > 0)
    mean, ci = _pm_ci95(deltas)
    out["corr_value_R"] = None if mean is None else round(mean, 4)
    out["corr_value_R_ci95"] = None if ci is None else [round(ci[0], 4),
                                                       round(ci[1], 4)]
    out["corr_hit_rate"] = (round(100.0 * out["corr_hits"] / len(deltas), 2)
                            if deltas else None)
    try:
        agg = con.execute(
            "SELECT COUNT(*) n_all,"
            "  SUM(CASE WHEN closed_ts IS NULL THEN 1 ELSE 0 END) n_open,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL THEN 1 ELSE 0 END) n_closed,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL THEN pnl_pct ELSE 0 END) pnl,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(fees_pct,0)"
            "           ELSE 0 END) fees,"
            "  SUM(CASE WHEN closed_ts IS NOT NULL THEN COALESCE(funding_pct,0)"
            "           ELSE 0 END) fund"
            "  FROM paper_positions WHERE COALESCE(track,'auto')=?",
            (PM_LEVELS_TRACK,)).fetchone()
        if agg is not None:
            out["pm_levels_open"] = int(agg["n_open"] or 0)
            out["pm_levels_closed"] = int(agg["n_closed"] or 0)
            out["pm_levels_pnl_pct"] = round(float(agg["pnl"] or 0.0), 4)
            out["pm_levels_fees_pct"] = round(float(agg["fees"] or 0.0), 4)
            out["pm_levels_funding_pct"] = round(float(agg["fund"] or 0.0), 4)
    except Exception:                                          # noqa: BLE001
        pass
    return out


def paper_stats(con):
    """Statystyki paper tradingu dla endpointu /api/v1/paper/stats."""
    q = con.execute
    # Karta t_5e1d1455: liczby najwyzszego poziomu = WYNIK PORTFELA, wiec
    # licza sie wylacznie sciezki portfela (`auto` + `artem_reviewed`).
    # Lustra `pm_levels` (notional_virtual=1) sa pomiarem i ida osobno w
    # bloku `pm_levels` / `correction_value` — inaczej wirtualne pozycje
    # zmienialyby wynik, ktory maja mierzyc.
    n_open = q("SELECT COUNT(*) FROM paper_positions"
               " WHERE closed_ts IS NULL AND " + PORTFOLIO_SQL).fetchone()[0]
    rows = [dict(r) for r in q(
        "SELECT size_pct, pnl_pct, r_multiple, opened_ts, closed_ts,"
        " fees_pct, funding_pct, exit_reason"
        "  FROM paper_positions WHERE closed_ts IS NOT NULL"
        "    AND " + PORTFOLIO_SQL).fetchall()]
    wins = [r for r in rows if (r["pnl_pct"] or 0) > 0]
    gross_win = sum(r["pnl_pct"] * (r["size_pct"] or 0) for r in wins)
    gross_loss = -sum(r["pnl_pct"] * (r["size_pct"] or 0)
                      for r in rows if (r["pnl_pct"] or 0) < 0)
    rs = [r["r_multiple"] for r in rows if r["r_multiple"] is not None]
    holds = [((r["closed_ts"] or 0) - (r["opened_ts"] or 0)) / 3600_000.0
             for r in rows if r["closed_ts"]]
    # Karta t_bc2a2379 (D1): rozbicie po etykiecie wyjscia. BE po TP1 ma
    # wlasna etykiete `be` (wczesniej wpadalo w `sl`), wiec z tego pola widac
    # ile „stopow” to naprawde breakeven. win_rate/pf licza sie jak dotad
    # (pnl>0) — zgodnie z endpointem Node (`/api/v1/paper/stats`).
    by_reason = {}
    for r in rows:
        lab = _exit_label(r.get("exit_reason"))
        by_reason[lab] = by_reason.get(lab, 0) + 1
    return {
        "open": int(n_open),
        "closed": len(rows),
        "win_rate": round(100.0 * len(wins) / len(rows), 2) if rows else None,
        "pf": round(gross_win / gross_loss, 4) if gross_loss > 0 else None,
        "avg_r": round(sum(rs) / len(rs), 4) if rs else None,
        "avg_hold_h": round(sum(holds) / len(holds), 2) if holds else None,
        # Sumy po zamknietych (karta t_4ec3ae6a §2) — parity z API Node.
        "pnl_sum_pct": round(sum(r["pnl_pct"] or 0 for r in rows), 4),
        "fees_sum_pct": round(sum(r["fees_pct"] or 0 for r in rows), 4),
        "funding_sum_pct": round(sum(r["funding_pct"] or 0 for r in rows), 4),
        "by_reason": by_reason,
        # Karta t_2a92cb29: statystyki PER NOGA drabinki (L1/L2/L3) — PM
        # patrzy, jak kazda noga sie zachowuje (fill rate, win rate, avg R).
        # Puste `legs` przy LADDER_N=1 / braku rejestru, wiec konsument
        # sprzed karty widzi ten sam komplet pol co wczesniej.
        "per_leg": paper_leg_stats(con),
        # Karta t_c718addd: porownanie sciezek ('auto' vs 'artem_reviewed') —
        # te same metryki liczone osobno, plus licznik kolejki przegladu.
        # `by_track` w Pythonie ma te sama semantyke co `tracks` w API Node.
        "by_track": paper_track_stats(con),
        # Karta t_5e1d1455: `correction_value` = parowana wartosc korekty PM
        # (delta R na TYM SAMYM `obs_id`) — osobna sekcja, bo `pm_levels`
        # jest pomiarem, a nie skladnikiem wyniku portfela.
        "correction_value": paper_correction_stats(con),
    }


def obs_stats(con, now_ms=None):
    """Statystyki obserwacji dla endpointu /api/v1/observations/stats."""
    now_ms = int(now_ms or time.time() * 1000)
    total = con.execute("SELECT COUNT(*) FROM observations").fetchone()[0]
    resolved = con.execute("SELECT COUNT(*) FROM observations"
                           " WHERE outcome IS NOT NULL").fetchone()[0]
    by_kind = {}
    for kind, n, res in con.execute(
            "SELECT kind, COUNT(*), SUM(CASE WHEN outcome IS NOT NULL"
            " THEN 1 ELSE 0 END) FROM observations GROUP BY kind"):
        by_kind[kind or "?"] = {"n": int(n or 0), "resolved": int(res or 0)}
    older = 0
    for r in con.execute("SELECT kind, ts, tf FROM observations"
                         " WHERE outcome IS NULL").fetchall():
        if OC.ttl_expired(r[0], r[1], now_ms, r[2]):
            older += 1
    return {
        "total": int(total),
        "resolved_pct": round(100.0 * resolved / total, 2) if total else 0.0,
        "open_older_than_ttl": int(older),
        "by_kind": by_kind,
    }


def paper_step(con, now_ms, limit=None, dry_run=False, bars_fn=None,
               funding=None):
    """Krok executora: otwieranie + prowadzenie pozycji (jedno wejscie)."""
    if not paper_enabled():
        log("paper: PAPER_AUTOTRADE=off — 0 nowych pozycji (bezpieczne)")
        return {"opened": 0, "skipped": 0, "closed": 0, "partial": 0,
                "reason": "autotrade_off", "funding_known": False}
    bars_fn = bars_fn or _bars_provider()
    funding = load_funding() if funding is None else funding
    op = paper_open(con, now_ms, limit=limit, dry_run=dry_run,
                    bars_fn=bars_fn, funding=funding)
    mg = paper_manage(con, now_ms, bars_fn=bars_fn, funding=funding,
                      dry_run=dry_run)
    # Karta t_7012a574: MFE/MAE PO prowadzeniu pozycji — wiersze zamkniete w
    # tym przebiegu maja juz ekstrema przeciete na swiecy zdarzenia
    # (`paper_manage`), wiec ten krok dokancza wylacznie pozycje otwarte.
    tr = paper_track(con, now_ms, bars_fn=bars_fn, dry_run=dry_run)
    out = {"opened": op["opened"], "skipped": op["skipped"],
           "reasons": op["reasons"], "closed": mg["closed"],
           "partial": mg["partial"], "funding_known": op["funding_known"],
           "funding_missing": mg.get("funding_missing", 0), "dry_run": dry_run,
           # t_08dfd4d8: ile pozycji uzbroilo BE w tym przebiegu (0 przy OFF).
           "be_armed": mg.get("be_armed", 0), "be_mode": mg.get("be_mode", False),
           "tracked": tr["tracked"], "track_changed": tr["changed"],
           "track_skipped": tr["skipped"]}
    if not funding:
        out["warning"] = "funding niedostepny (/hl-funding) — funding_pct=0"
    log("paper: otwarto %(opened)d, pominieto %(skipped)d, zamknieto "
        "%(closed)d, czesciowo %(partial)d" % out)
    log("paper: mfe/mae sledzone=%(tracked)d zmienione=%(track_changed)d "
        "bez_swiec=%(track_skipped)d" % out)
    return out


# -------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ingest", action="store_true")
    ap.add_argument("--resolve", action="store_true")
    ap.add_argument("--paper", action="store_true",
                    help="paper executor (wymaga PAPER_AUTOTRADE=on)")
    ap.add_argument("--paper-limit", type=int, default=None,
                    help="max nowych pozycji w tym przebiegu")
    ap.add_argument("--paper-dry-run", action="store_true",
                    help="licz, ale NIE zapisuj pozycji")
    ap.add_argument("--paper-orders", action="store_true",
                    help="sciezka 'artem_reviewed': kolejka przegladu PM"
                         " + zlecenia limit post-only (dziala takze przy"
                         " PAPER_AUTOTRADE=off, bo decyzje podejmuje PM)")
    args = ap.parse_args()
    any_step = args.ingest or args.resolve or args.paper or args.paper_orders
    do_ingest = args.ingest or not any_step
    do_resolve = args.resolve or not any_step

    now_ms = int(time.time() * 1000)
    con = ODB.open_db()
    t0 = time.time()
    if do_ingest:
        c, s = ingest(con, now_ms)
        log("ingest: utworzono %d, pominieto %d" % (c, s))
        # --- PLAN MIRROR (karta t_57cc50d2) --- TOP N planow z `plan_log`
        # jako `kind='plan'` w observations (ta sama regula co TOP 10 Pulpitu).
        # Musi byc PRZED refresh_plans: geometria planu pochodzi z silnika,
        # nie z POI (plan_ingest pomija wiersze z `cand_kind='plan'`).
        try:
            st_pm = plan_mirror(con, now_ms)
            log("plan_mirror: inserted=%d updated=%d superseded_exit=%d "
                "skipped_no_wait=%d skipped_alert=%d collision_alert=%d "
                "skipped_pm=%d m2_filled=%d m2_missing=%d"
                " (mode=%s, run_id=%s, wybranych=%d)"
                % (st_pm["inserted"], st_pm["updated"],
                   st_pm["superseded_exit"], st_pm["skipped_no_wait"],
                   st_pm["skipped_alert"], st_pm["collision_alert"],
                   st_pm["skipped_pm"],
                   st_pm.get("m2_filled", 0), st_pm.get("m2_missing", 0),
                   st_pm["mode"], st_pm["run_id"], st_pm["selected"]))
        except Exception as e:
            log("plan_mirror: pominiety (%s)" % e)
        # --- PLAN (D2/B3) --- przelicz plan dla obserwacji (plan_state,
        # entry_trigger, entry_limit, invalidation, rr_at_trigger, targets).
        # Warstwa prezentacji/planu — nie rusza silnikow tradingowych.
        try:
            n_upd, st_plan = PING.refresh_plans(con, only_missing=False,
                                                log=log)
        except Exception as e:
            log("plan: refresh pominiety (%s)" % e)
        # --- MIĘKKIE REGUŁY (M1..M5) — po ingest + planie, zeby kazda
        # nowa obserwacja od razu miala ostrzezenia i score_final.
        # ZASADA PM: nic nie usuwa — tylko obniza score i dodaje etykiete.
        try:
            import soft_rules as SR
            n_sr = SR.refresh(con, verbose=False)
            log("soft: przeliczono %d obserwacji (miękkie reguly M1..M5)" % n_sr)
        except Exception as e:
            log("soft: refresh pominiety (%s)" % e)
    if do_resolve:
        r, p = resolve(con, now_ms)
        log("resolve: rozliczono %d, otwartych %d" % (r, p))
    # Karta t_5e1d1455 (`pm_levels`): lustro korekty PM powstaje PRZED
    # prowadzeniem pozycji, zeby nowy wiersz byl w tym samym przebiegu
    # prowadzony (`paper_manage`) i sledzony (MFE/MAE). Sync jest tani
    # (czyta tylko skorygowane `obs_id`) i idempotentny, a korekta z API
    # moze przyjsc o dowolnej godzinie — dlatego chodzi w OBU cronach
    # (`--paper` :32 i `--paper-orders` co 15 min), nie tylko w pelnym.
    pm_out = None
    if args.paper or args.paper_orders:
        pm_out = paper_pm_step(con, now_ms, dry_run=args.paper_dry_run)
    # Karta t_c718addd: sciezka 'artem_reviewed' chodzi NIEZALEZNIE od
    # PAPER_AUTOTRADE — 'auto' moze byc wylaczone, a kolejka przegladu i tak
    # ma zbierac propozycje. `--paper` uruchamia obie sciezki (domyslnie),
    # `--paper-orders` tylko reviewed (uzyteczne w osobnym cronie).
    orders_out = None
    if args.paper or args.paper_orders:
        orders_out = paper_orders_step(con, now_ms,
                                       dry_run=args.paper_dry_run)
    if args.paper:
        out = paper_step(con, now_ms, limit=args.paper_limit,
                         dry_run=args.paper_dry_run)
        st = paper_stats(con)
        log("paper: otwarte=%(open)s zamkniete=%(closed)s wr=%(win_rate)s "
            "pf=%(pf)s avg_r=%(avg_r)s" % st)
        if out.get("funding_missing"):
            log("paper: UWAGA funding niedostepny dla %d nog pozycji — "
                "funding_pct=0" % out["funding_missing"])
        if out.get("warning"):
            log("paper: UWAGA %s" % out["warning"])
    c = ODB.counts(con)
    log("licznik: nowe=%s skomentowane=%s do_rozliczenia=%s total=%s"
        % (c["nowe"], c["skomentowane"], c["do_rozliczenia"], c["total"]))
    con.close()
    log("czas: %.1fs" % (time.time() - t0))
    return 0


if __name__ == "__main__":
    sys.exit(main())
