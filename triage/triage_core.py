#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
triage_core.py — czysta logika TRIAGE (SPEC-TRIAGE-SYGNALOW §1-§7).

Zero I/O, zero stanu: wszystko funkcjami, zeby dalo sie testowac jednostkowo.
  - stage_of(ctx)                  — etap struktury Billa 0-6 z lb_context
  - independent_layers(measures)   — liczba NIEZALEZNYCH warstw (dedup rodzin)
  - context_score(...)             — sedzia rynkowy 0-10 (§4)
  - score_q(signal, mkt)           — jakosc sygnalu 0-100 (§2)
  - triggers(...)                  — G1..G4 (§3)
  - triage(...)                    — tier T0/T1/T2 + beta-guard + "brakuje:"
  - suppress(...)                  — cooldown / cap 5 dziennie / klaster / ciche godziny

UWAGA: progi score_q sa PROVISIONAL. v2 (26.11.2026): t1 40->50, t2 75->55.
Wartosci 50/55 pochodza z rozkladu (P75/P92) i sa przeliczane mechanicznie
po kazdej zmianie formuly (t1 = round5(P75), t2 = round5(P92)) — patrz
SPEC-TRIAGE-SYGNALOW §1 + §6a. Pole `status` w THRESHOLDS mowi, czy prog jest
"provisional" (z rozkladu) czy "calibrated" (potwierdzony trafnoscia).
"""

THRESHOLDS = {
    # v2, wyliczone z rozkladu po poprawce §2a (3 przebiegi 26.11.2026, N=179,
    # run 20/21/22 identyczne: p50 44, p75 51, p90 58, p92 59, max 80):
    #   t1 = round5(P75) = round5(51) = 50
    #   t2 = round5(P92) = round5(59) = 60   (<= 65, wiec bez podnoszenia powyzej)
    "t1": 50,
    "t2": 60,               # podloga; brama T2 jest trigger, nie wynik zlozony
    "t2_layers_g1": 3,      # v2: bylo 4 (4 warstw nie mial zaden sygnal na 179)
    "t2_stage_g1": 4,       # v2: bylo 5 (etapu 5 nie mial zaden sygnal na 179)
    "rsi_pct_extreme": 5,
    "rsi_pct_hard": 2,
    "rr_min": 2.5,
    "rr_strong": 3.5,
    "rr_elite": 5.0,
    "sl_atr_max": 3.0,
    "zone_atr_max": 2.2,
    "funding_z_extreme": 3.0,
    "status": "provisional",   # v2: prog wyliczony z rozkladu, trafnosc jeszcze niepotwierdzona
}

# rodziny warstw — dwie miary z tej samej rodziny to JEDNA warstwa (§2)
FAMILIES = ("structure", "htf", "momentum", "volume", "positioning")

TF_WEIGHT = {"15m": 4, "30m": 5, "1h": 7, "2h": 9, "3h": 11, "4h": 13, "1d": 15}

STAGE_POINTS = {0: 0, 1: 0, 2: 0, 3: 10, 4: 15, 5: 22, 6: 25}
LAYER_POINTS = {0: 0, 1: 0, 2: 8, 3: 14, 4: 20}


# ------------------------------------------- tryb INGEST: score z zrodel (v3)
# WAGA TF w `plan_quality` (karta t_a39422df, decyzja PM 30.11.2026).
# Uzasadnienie PM: "1h to zly TF dla Ichimoku — Kijun/chmura/Tenkan na
# godzinowce to szum; RSI 1h tez". Waga mnozy WYLACZNIE `plan_quality`
# (jakosc planu silnika), bo regime_fit/flow/positioning/freshness sa
# niezalezne od TF. 1w = pelna waga: wyzszy TF nie jest gorszy od 1d.
# 15m/30m nie wystapily w karcie — dostaja wage < 1h, bo sa jeszcze nizsze
# (monotoniczne rozszerzenie, bez zmiany kolejnosci TF).
TF_PLAN_WEIGHT = {
    "1w": 1.0, "1d": 1.0,
    "4h": 0.85, "3h": 0.85,
    "2h": 0.60, "1h": 0.60,
    "30m": 0.50, "15m": 0.45,
    "5m": 0.40,
}
TF_PLAN_WEIGHT_DEFAULT = 0.60   # nieznany TF = traktuj jak 1h

# KARA ZA BRAK DANYCH (karta t_a39422df): kazda pozycja `missing` = -4 pkt.
# -4 uzasadnione skala: krok TF 1d->3h kosztuje 4,5 pkt plan_quality, krok
# 3h->1h kosztuje 7,5 pkt — wiec jeden brak to ok. pol kroku TF, dwa braki to
# caly krok 3h->1h. Z przedzialu 3-5 pkt (karta) 4 trafia w srodek: jeden brak
# nie przewraca rankingu, ale dwa+ realnie spychaja kandydata.
DATA_PENALTY_PER_MISSING = 4
# Wyjatki: brak, ktory jest ograniczeniem ZAKRESU SILNIKA, a nie brakiem danych.
# Silnik ichi-rsi liczy tylko 1h/3h/1d/1w (CONFIG["tfs"]), wiec dywergencja na
# 15m/30m/2h NIE MOZE istniec. Karanie za nia = karanie triage za wlasny zakres,
# czyli dokladnie to, czego PM zakazal przy wyborze wariantu B (kara ma mierzyc
# brak DANYCH, nie brak funkcji). Kara zostaje dla: funding, oi_delta_24h,
# sector_z, sector_flow, levels, score_axes, rsi_1d oraz divergence na 1h/3h/1d/1w.
DATA_PENALTY_EXEMPT = {("divergence", "15m"), ("divergence", "30m"),
                       ("divergence", "2h")}
# Zrodlo brakujace w >= polowie przebiegu to awaria FEEDU, nie brak danych
# kandydata. Kara za takie zrodlo jest stala dla wszystkich kandydatow: zero
# informacji o jakosci, a obniza wszystkich o te sama wartosc, przez co progi
# bezwzgledne (T2>=45, T1>=40) cinaja zdrowe sygnaly (zmierzone: /hl-funding
# zwracal `{}` → 455/455 brakow → T1 46 -> 34 bez zmiany rynku).
# Takie zrodlo jest wylaczane z kary i raportowane w logu przebiegu.
DATA_PENALTY_COVERAGE_MIN = 0.5


def plan_tf_weight(tf):
    """Waga TF dla `plan_quality` (0..1). Nieznany TF -> jak 1h."""
    return TF_PLAN_WEIGHT.get(str(tf or "").lower(), TF_PLAN_WEIGHT_DEFAULT)


def penalty_skip_sources(cands, min_coverage=DATA_PENALTY_COVERAGE_MIN):
    """Zrodla tak rzadkie w przebiegu, ze kara za nie jest szumem.

    Zwraca (skip: set nazw, coverage: {nazwa: (braki, n, udzial)}).
    Liczone po kandydatach nie-STALE (tylko oni sa punktowani).
    """
    scored = [c for c in cands if not c.get("stale")]
    n = len(scored)
    counts = {}
    for c in scored:
        for name in {str(m).strip() for m in (c.get("missing") or []) if str(m).strip()}:
            counts[name] = counts.get(name, 0) + 1
    skip, cov = set(), {}
    for name, k in counts.items():
        share = (k / n) if n else 0.0
        cov[name] = (k, n, round(share, 3))
        if share >= min_coverage:
            skip.add(name)
    return skip, cov


def data_penalty(c, tf=None, skip=None):
    """Kara za brak danych: -4 pkt za kazda pozycje `missing`.

    Pomija braki wynikajace z zakresu silnika (DATA_PENALTY_EXEMPT) oraz
    zrodla wskazane w `skip` (awaria feedu w calym przebiegu).
    Zwraca (punkty <= 0, lista policzonych brakow) — lista idzie do raportu.
    """
    tf = str((tf if tf is not None else c.get("tf")) or "").lower()
    skip = skip or ()
    counted = []
    for m in (c.get("missing") or []):
        name = str(m).strip()
        if not name or name in skip or (name, tf) in DATA_PENALTY_EXEMPT:
            continue
        counted.append(name)
    return -DATA_PENALTY_PER_MISSING * len(counted), counted


def score_from_sources(c, ctx, run_ctx=None):
    """Score 0-80 z szesciu skladnikow — tryb INGEST (triage jako selektor).

    c:       kandydat (plan_score, side, stale, tf, missing, ...)
    ctx:     kontekst (regime, sector_z, oi_aligned)
    run_ctx: opcjonalny kontekst przebiegu; `{"penalty_skip": set(zrodel)}`
             — zrodla pomijane w karze za brak danych (awaria feedu).

    Skladniki: plan_quality 30 (x waga TF) + regime_fit 15 + flow 15
    + positioning 10 + freshness 10 = 80 max, minus `data_penalty`
    (0 do -4*k, k = liczba brakow danych). Wynik nie schodzi ponizej 0.
    """
    comp = {}
    tf = str(c.get("tf") or "").lower()
    plan_frac = min(1.0, max(0.0, (c.get("plan_score") or 0) / 100.0))
    comp["plan_quality"] = round(30 * plan_frac * plan_tf_weight(tf))
    regime_dir = "LONG" if ctx.get("regime") != "RISK-OFF" else "SHORT"
    comp["regime_fit"] = 15 if c.get("side") == regime_dir else 0
    comp["flow"] = round(15 * min(1.0, abs(ctx.get("sector_z") or 0) / 1.5))
    comp["positioning"] = 10 if ctx.get("oi_aligned") else 0
    # freshness: 10 gdy kandydat swiezy. Jesli czesc zrodel jest stara
    # (a wiec kandydat ma 0 zrodla w ogole), skladek jest proporcjonalny
    # do udzialu swiezego zrodla (0 przy pelnym STALE).
    if c.get("stale"):
        comp["freshness"] = 0
    else:
        stale_src = c.get("stale_sources") or []
        fresh_src = (ctx.get("fresh_sources") or []) if ctx else []
        if stale_src and fresh_src:
            comp["freshness"] = round(10.0 * len(fresh_src) / (len(fresh_src) + len(stale_src)))
        else:
            comp["freshness"] = 10
    # KARA ZA BRAK DANYCH (karta t_a39422df) — zawsze obecna w `components`,
    # zeby bylo widac, ze kara zostala policzona (0 = brak brakow).
    skip = (run_ctx or {}).get("penalty_skip") or ()
    comp["data_penalty"] = data_penalty(c, tf, skip)[0]
    return max(0, sum(comp.values())), comp


# Progi tierow w trybie INGEST (decyzja PM 30.11): percentyle, nie liczby.
INGEST_T2_SCORE = 45      # minimalny score dla T2 (karta t_368447f0: T2=45 obok T1=40)
INGEST_T1_SCORE = 40      # minimalny score dla T1
INGEST_T2_PCT = 0.02      # top 2% przebiegu
INGEST_T1_PCT = 0.10      # kolejne top 10% przebiegu


def assign_tiers(cands):
    """Przypisz tiery T2/T1/T0/STALE wg percentyli przebiegu (tryb INGEST).

    Ranking = score malejaco. T2 = top max(1, round(n*2%)) kandydatow,
    T1 = kolejne max(1, round(n*10%)). Progi score: T2 >= 45, T1 >= 40.
    Kandydat ze starym zrodlem -> STALE, score None, poza rankingiem.
    Zwraca liste w tej samej kolejnosci (mutuje cands).
    """
    scored = [c for c in cands if c.get("score_q") is not None]
    for c in cands:
        c.setdefault("score_q", None)
        c["tier"] = "STALE" if c.get("score_q") is None else "T0"
        c.setdefault("tier_reason", "zrodlo nieaktualne" if c.get("score_q") is None else "poza top 10%")
    n = len(scored)
    if n == 0:
        return cands
    scored.sort(key=lambda c: (-(c.get("score_q") or 0), str(c.get("token"))))
    k2 = max(1, int(round(n * INGEST_T2_PCT))) if n < 50 else int(round(n * INGEST_T2_PCT))
    k1 = max(1, int(round(n * INGEST_T1_PCT))) if n < 50 else int(round(n * INGEST_T1_PCT))
    for i, c in enumerate(scored):
        if i < k2:
            if (c.get("score_q") or 0) >= INGEST_T2_SCORE:
                c["tier"] = "T2"
                c["tier_reason"] = "top %d/%d (>=%d pkt)" % (i + 1, n, INGEST_T2_SCORE)
            else:
                c["tier_reason"] = "top %d/%d ale score < %d" % (i + 1, n, INGEST_T2_SCORE)
        elif i < k2 + k1:
            if (c.get("score_q") or 0) >= INGEST_T1_SCORE:
                c["tier"] = "T1"
                c["tier_reason"] = "top %d-%d/%d (>=%d pkt)" % (k2 + 1, i + 1, n, INGEST_T1_SCORE)
            else:
                c["tier_reason"] = "top %d-%d/%d ale score < %d" % (k2 + 1, i + 1, n, INGEST_T1_SCORE)
        else:
            c["tier_reason"] = "poza top %d/%d" % (k2 + k1, n)
    return cands


# -------------------------------------------------------- geometria (v2 §2a.3)
def geometry_base(rr):
    """Punktacja geometrii PRZED kara (0-15), stopniowana — nie klif.

    v1 dawal 0 pkt dla RR < 2,5, co na 76% populacji nie rankowalo niczego.
    Progi: <1,0 -> 0 | 1,0-1,5 -> 1 | 1,5-2,0 -> 2 | 2,0-2,5 -> 3 |
           >=2,5 -> 5 | >=3,5 -> 10 | >=5,0 -> 15
    """
    if rr is None:
        return 0
    if rr >= THRESHOLDS["rr_elite"]:
        return 15
    if rr >= THRESHOLDS["rr_strong"]:
        return 10
    if rr >= THRESHOLDS["rr_min"]:
        return 5
    if rr >= 2.0:
        return 3
    if rr >= 1.5:
        return 2
    if rr >= 1.0:
        return 1
    return 0


def geometry_penalty(sl_atr, zone_width_atr):
    """Kara -5 pkt: SL > 3xATR albo strefa > 2,2xATR (bez zmian od v1)."""
    if (sl_atr is not None and sl_atr > THRESHOLDS["sl_atr_max"]) or \
       (zone_width_atr is not None and zone_width_atr > THRESHOLDS["zone_atr_max"]):
        return 5
    return 0


def geometry_points(rr, sl_atr=None, zone_width_atr=None):
    """Punkty geometrii PO karze, dol ograniczony zerem (0-15)."""
    return max(0, geometry_base(rr) - geometry_penalty(sl_atr, zone_width_atr))

def _pick(ctx, long_name, short_name):
    """Czyta pole pod nazwa dluga (lb_context) albo krotka (context_for)."""
    v = ctx.get(long_name)
    return ctx.get(short_name) if v is None else v


def _normalize(ctx):
    """Dopasowuje ctx do jednego jezyka pol.

    stage_of() musi dac TEN SAM etap dla:
      a) surowego ctx z lb_context  (sweep_seen, zone_type, geom_ok, ...)
      b) ctx z observations_sources.context_for() (sweep, unmitigated, ...),
         ktory jest zapisywany w context_json i nie zawiera zone_type/geom_ok.

    Brakujace pola odtwarzamy:
      zone_type  <- strefa istnieje wtedy i tylko wtedy, gdy lb_context
                    ustawil zone_width_atr (robimy to wylacznie dla zone_ok)
      geom_ok    <- entry lezy pomiedzy sl a tp (wlasnie tak liczy lb_context)
    """
    if "zone_type" in ctx and "geom_ok" in ctx:
        return ctx
    c = dict(ctx)
    if "zone_type" not in c:
        zw = _pick(c, "zone_width_atr", "width_atr")
        c["zone_type"] = "demand_OB" if zw is not None else "brak"
    if "geom_ok" not in c:
        sl = _pick(c, "sl_structural", "sl")
        tp = _pick(c, "tp_structural", "tp")
        e = c.get("entry")
        c["geom_ok"] = bool(sl is not None and tp is not None and e is not None
                            and min(sl, tp) < e < max(sl, tp))
    return c




# --------------------------------------------------------------------- struktura
def stage_of(ctx):
    """Etap struktury Billa 0-6 wyliczony z lb_context (TF-agnostyczny).

    0 = brak danych, 1 = brak BOS (tylko zakres), 2 = BOS bez strefy POI,
    3 = BOS + strefa, 4 = + swieza strefa + retracement w pasmie 0.45-0.85,
    5 = 4 + sweep/reclaim (płynność zdjęta), 6 = kompletny (RR>=2.5,
    geometria spójna, strefa <=2.5 ATR, wiek BOS <=40 barow).
    """
    if not ctx:
        return 0
    if ctx.get("lb_disqualifier") == "brak_danych" or ctx.get("atr") in (None, 0):
        return 0
    if not ctx.get("has_bos"):
        return 1
    # Nazwy pol: lb_context zapisuje `sweep_seen/retr_depth/zone_fresh/...`,
    # a observations_sources.context_for() wystawia krotsze aliasy
    # (`sweep/retrace/unmitigated/rr/width_atr/bos_age`). Czytamy OBIE —
    # inaczej stage_of dostaje None i etapy 5-6 nigdy nie powstaja.
    # _normalize musi dzialac PRZED sprawdzeniem zone_type, bo ctx z
    # context_for() nie zawiera klucza zone_type w ogole.
    ctx = _normalize(ctx)
    if ctx.get("zone_type") in (None, "brak"):
        return 2
    st = 3
    rd = _pick(ctx, "retr_depth", "retrace")
    in_band = rd is not None and 0.45 <= rd <= 0.85
    # 4 = strefa SWIEZA + retracement w pasmie 0.45-0.85 (cena sie zbliza)
    if _pick(ctx, "zone_fresh", "unmitigated") and in_band:
        st = 4
    # 5 = 4 + plynnosc zdjeta (sweep/reclaim)
    if st == 4 and (_pick(ctx, "sweep_seen", "sweep")
                     or _pick(ctx, "reclaim_ok", "reclaim")):
        st = 5
    rr = _pick(ctx, "rr_structural", "rr")
    zwatr = _pick(ctx, "zone_width_atr", "width_atr")
    age = _pick(ctx, "bars_since_bos", "bos_age")
    if (st >= 5 and rr is not None and rr >= THRESHOLDS["rr_min"]
            and ctx.get("geom_ok") is True
            and (zwatr is None or zwatr <= 2.5)
            and (age is None or age <= 40)):
        st = 6
    return st


def structure_missing(ctx):
    """Co dokladnie brakuje do etapu 6 (jezyk Billa, do sekcji A i E)."""
    st = stage_of(ctx)
    if st == 0:
        return ["brak danych do odczytu struktury"]
    miss = []
    if st == 1:
        miss.append("brak BOS (brak potwierdzonego zlamania struktury)")
    if st == 2:
        miss.append("brak strefy POI z nogi BOS")
    if st >= 3:
        if not _pick(ctx, "zone_fresh", "unmitigated"):
            miss.append("strefa dotknieta (nie unmitigated)")
        rd = _pick(ctx, "retr_depth", "retrace")
        if rd is None or not (0.45 <= rd <= 0.85):
            miss.append("retracement %s poza pasmem 0,45-0,85" % ("brak" if rd is None else "%.2f" % rd))
    if st == 3 or st == 4:
        if not (_pick(ctx, "sweep_seen", "sweep") or _pick(ctx, "reclaim_ok", "reclaim")):
            miss.append("brak sweep/reclaim płynności")
    if st >= 3:
        rr = _pick(ctx, "rr_structural", "rr")
        if rr is None:
            miss.append("RR strukturalne niepoliczalne (geometria niespojna)")
        elif rr < THRESHOLDS["rr_min"]:
            miss.append("RR %.2f < 2,5" % rr)
        zwatr = _pick(ctx, "zone_width_atr", "width_atr")
        if zwatr is not None and zwatr > 2.5:
            miss.append("strefa %.2f ATR > 2,5" % zwatr)
        age = _pick(ctx, "bars_since_bos", "bos_age")
        if age is not None and age > 40:
            miss.append("wiek BOS %d barow > 40" % age)
    return miss


# ------------------------------------------------------------------- warstwy
def independent_layers(measures):
    """measures: [{'family': 'momentum'|'structure'|'htf'|'volume'|'positioning',
                   'name': str, 'aligned': bool}]
    Zwraca (n, families_aligned, measures_aligned). Dwie skorelowane miary
    (RSI 3h + stochastic 3h) => JEDNA warstwa (ta sama rodzina).
    """
    fams, names = [], []
    for m in measures or []:
        fam = (m.get("family") or "").strip()
        if fam not in FAMILIES:
            continue
        if not m.get("aligned"):
            continue
        if fam not in fams:
            fams.append(fam)
        names.append(m.get("name") or fam)
    fams.sort()
    return len(fams), fams, sorted(names)


# ------------------------------------------------------------- kontekst rynku
def _clamp(x, lo=0.0, hi=10.0):
    return max(lo, min(hi, x))


def context_score(breadth_over_ema200, breadth_pos24h, btc_over_ema200, btc_chg24h,
                  btc_funding_abs, atr_pctile, concentration_pct, side=None):
    """§4: sedzia rynkowy 0-10. Liczony raz na przebieg z pelnego uniwersum.

    breadth (3) + rezim BTC (3) + zmiennosc (2) + koncentracja (2).
    Gdy podano `side`, rezim BTC jest liczony jako zgodnosc ze strona sygnalu
    (zgodnosc dodaje, sprzecznosc odejmuje) — to jest wersja per-sygnal.
    Zwraca dict z punktami i podsumowaniem (bez liczb-legion).
    """
    pts_breadth = 0.0
    # skrajne wartosci = 1-3 pkt, srodek = 0-1
    for b in (breadth_over_ema200, breadth_pos24h):
        if b is None:
            continue
        if b > 75 or b < 25:
            ext = max(b, 100 - b)  # 75..100
            pts_breadth += 1.0 + 0.5 * min(1.0, (ext - 75) / 25.0)  # 1.0..1.5
        else:
            pts_breadth += 0.5 * (1.0 - abs(b - 50) / 25.0)        # 0..0.5
    pts_breadth = min(3.0, pts_breadth)

    # rezim BTC (3)
    bull = (btc_over_ema200 is True) or (btc_chg24h or 0) > 0
    if btc_over_ema200 is None:
        pts_btc = 1.0
    else:
        pts_btc = 1.5 if (btc_over_ema200 and (btc_chg24h or 0) > 0) else \
                  (1.5 if ((not btc_over_ema200) and (btc_chg24h or 0) < 0) else 0.75)
        if abs(btc_chg24h or 0) >= 3:
            pts_btc += 0.75
        if abs(btc_funding_abs or 0) >= 0.0005:
            pts_btc += 0.75
        pts_btc = min(3.0, pts_btc)
        if side is not None:
            side_bull = str(side).upper() in ("LONG", "1", "TRUE")
            agrees = (side_bull and bull) or ((not side_bull) and (not bull))
            pts_btc = pts_btc if agrees else max(0.0, pts_btc - 1.5)

    # zmiennosc (2)
    if atr_pctile is None:
        pts_vol = 1.0
    elif atr_pctile > 80 or atr_pctile < 20:
        pts_vol = 2.0
    elif atr_pctile > 60 or atr_pctile < 40:
        pts_vol = 1.0
    else:
        pts_vol = 0.5

    # koncentracja (2) — duzo tokenow z tym samym sygnalem = sygnal systemowy
    c = concentration_pct or 0
    if c > 15:
        pts_conc = 2.0
    elif c > 8:
        pts_conc = 1.0
    else:
        pts_conc = 0.0

    total = _clamp(pts_breadth + pts_btc + pts_vol + pts_conc)
    if total >= 7:
        regime = "ekstremum/silny trend"
    elif total >= 4.5:
        regime = "normalny"
    else:
        regime = "kompresja/niepewny"
    return {
        "score": round(total, 2),
        "pts_breadth": round(pts_breadth, 2),
        "pts_btc": round(pts_btc, 2),
        "pts_vol": round(pts_vol, 2),
        "pts_conc": round(pts_conc, 2),
        "regime": regime,
        "breadth_over_ema200": breadth_over_ema200,
        "breadth_pos24h": breadth_pos24h,
        "btc_over_ema200": btc_over_ema200,
        "btc_chg24h": btc_chg24h,
        "concentration_pct": c,
    }


def beta_aligned(side, breadth_over_ema200, btc_over_ema200, btc_chg24h):
    """Czy kierunek sygnalu to zgoda z betą rynku (breadth + BTC)?"""
    if side is None:
        return False
    sb = str(side).upper() in ("LONG", "1", "TRUE")
    votes_bull = 0
    votes = 0
    if breadth_over_ema200 is not None:
        votes += 1
        votes_bull += 1 if breadth_over_ema200 > 50 else 0
    if btc_over_ema200 is not None:
        votes += 1
        votes_bull += 1 if btc_over_ema200 else 0
    if btc_chg24h is not None:
        votes += 1
        votes_bull += 1 if btc_chg24h > 0 else 0
    if votes == 0:
        return False
    market_bull = votes_bull * 2 > votes
    return market_bull == sb


# ------------------------------------------------------------------ score_q
def score_q(sig, mkt=None):
    """§2 (v2): jakosc sygnalu 0-100 z policzalnych skladnikow.

    sig: {stage_at_trigger, stage_current, setup_state, measures[], rsi_pctile,
          divergence, rr_entry, rr_close, sl_atr, zone_width_atr, tf}
    Zgodnosc wstecz: gdy brak `rr_entry`/`stage_at_trigger`, czytamy `rr`/`stage`
    (tak wolaja starsze wywolania — m.in. backfill v1).
    mkt: wynik context_score() (dict) — uzyty jako skladnik 6.
    """
    stage_at_trigger = sig.get("stage_at_trigger")
    stage_current = sig.get("stage_current")
    if stage_current is None:
        stage_current = sig.get("stage")
    stage = int((stage_at_trigger if stage_at_trigger is not None else stage_current) or 0)
    setup_state = sig.get("setup_state")

    n_layers, fams, names = independent_layers(sig.get("measures"))
    pct = sig.get("rsi_pctile")
    div = bool(sig.get("divergence"))
    # v2: RR liczone OD WEJSCIA TRIGGERA (rr_entry). rr_close tylko obserwacyjnie.
    rr_entry = sig["rr_entry"] if "rr_entry" in sig else sig.get("rr")
    rr_close = sig["rr_close"] if "rr_close" in sig else sig.get("rr")
    sl_atr = sig.get("sl_atr")
    zwatr = sig.get("zone_width_atr")
    tf = sig.get("tf")

    c_struct = STAGE_POINTS.get(stage, 0)
    c_layers = LAYER_POINTS.get(min(4, n_layers), 0)

    # ekstremum / dywergencja (max 15)
    c_ext = 0
    if pct is not None:
        if pct <= THRESHOLDS["rsi_pct_hard"] or pct >= 100 - THRESHOLDS["rsi_pct_hard"]:
            c_ext = 15
        elif pct <= THRESHOLDS["rsi_pct_extreme"] or pct >= 100 - THRESHOLDS["rsi_pct_extreme"]:
            c_ext = 10
        if div:
            c_ext = min(15, c_ext + 5)
    elif div:
        c_ext = 5
    c_ext = min(15, c_ext)

    c_tf = TF_WEIGHT.get(str(tf).lower(), 0)

    # geometria (max 15, kara -5) — stopniowana, nie klif (v2 §2a.3)
    geom_pts = geometry_base(rr_entry)
    penalty = geometry_penalty(sl_atr, zwatr)
    if setup_state == "INVALIDATED":
        # setup uniewazniony = nie ma czego wejsc, geometria 0 niezaleznie od RR
        c_geom = 0
    else:
        c_geom = max(0, geom_pts - penalty)

    c_ctx = int(round((mkt or {}).get("score") or 0))

    total = c_struct + c_layers + c_ext + c_tf + c_geom + c_ctx
    total = max(0, min(100, total))
    return {
        "score_q": total,
        "c_structure": c_struct,
        "c_layers": c_layers,
        "c_extreme": c_ext,
        "c_tf": c_tf,
        "c_geometry": c_geom,
        "c_context": c_ctx,
        "geometry_points": geom_pts,        # przed kara (0 gdy INVALIDATED liczony nizej)
        "geometry_penalty": penalty,
        "layers_n": n_layers,
        "layers_families": fams,
        "layers_names": names,
        "stage": stage,
        "stage_at_trigger": stage_at_trigger,
        "stage_current": stage_current,
        "setup_state": setup_state,
        "score_basis": sig.get("score_basis"),
        "tf": tf,
        "rsi_pctile": pct,
        "rr_entry": rr_entry,
        "rr_close": rr_close,
    }


# ------------------------------------------------------------------- triggery
def triggers(sq, sig, mkt=None):
    """§3 (v2): G1..G4. Zwraca (lista_triggerow, szczegoly).

    G1/G2 czytaja ETAP Z TRIGGERA (stage_at_trigger), nie biezacy — setup
    PENDING_RETEST nie ma jeszcze triggera, wiec G1 nie moze zapalic na planie.
    G3 czyta rr_entry (RR od wejscia triggera), nie rr_close.
    """
    out = []
    detail = {}
    stage_cur = sig.get("stage_current")
    if stage_cur is None:
        stage_cur = sig.get("stage")
    stage_cur = int(stage_cur or 0)
    sat = sig.get("stage_at_trigger")
    if "stage_at_trigger" in sig:
        # klucz JAWNIE podany: None = setup bez triggera (PENDING_RETEST) => G1 nie zapala
        stage_trg = int(sat) if sat is not None else None
    else:
        stage_trg = stage_cur      # zgodnosc wstecz: stare wywolania nie znaja tego pola
    n = sq.get("layers_n") or 0
    pct = sig.get("rsi_pctile")
    div = bool(sig.get("divergence"))
    rr = sq.get("rr_entry") if sq.get("rr_entry") is not None else sig.get("rr")
    tf = str(sig.get("tf") or "").lower()

    if n >= THRESHOLDS["t2_layers_g1"] and stage_trg is not None and stage_trg >= THRESHOLDS["t2_stage_g1"]:
        out.append("G1")
        detail["G1"] = "%d niezalezne warstwy + stage_at_trigger %d" % (n, stage_trg)
    if pct is not None and div and stage_cur >= 3 and (pct <= THRESHOLDS["rsi_pct_hard"] or pct >= 100 - THRESHOLDS["rsi_pct_hard"]):
        out.append("G2")
        detail["G2"] = "percentyl RSI %.0f + dywergencja (stage %d)" % (pct, stage_cur)
    if stage_cur == 6 and tf in ("4h", "1d") and (rr or 0) >= 4:
        out.append("G3")
        detail["G3"] = "stage 6 na %s, RR(entry) %.2f" % (tf, rr)
    if mkt and mkt.get("regime_change"):
        out.append("G4")
        detail["G4"] = mkt.get("regime_change_reason") or "zmiana rezimu rynku"
    if mkt and (mkt.get("funding_z_market") is not None and abs(mkt["funding_z_market"]) >= THRESHOLDS["funding_z_extreme"]):
        if "G4" not in out:
            out.append("G4")
        detail["G4"] = "ekstremum funding |z|=%.1f na rynku" % mkt["funding_z_market"]
    return out, detail


# ---------------------------------------------------------------------- triage
def triage(sig, mkt=None, thresholds=None):
    """Tier T0/T1/T2 + beta-guard + lista 'brakuje:' (§1/§3/§4/§5E)."""
    th = thresholds or THRESHOLDS
    sq = score_q(sig, mkt)
    trg, trg_detail = triggers(sq, sig, mkt)
    score = sq["score_q"]

    beta = beta_aligned(sig.get("side"),
                        (mkt or {}).get("breadth_over_ema200"),
                        (mkt or {}).get("btc_over_ema200"),
                        (mkt or {}).get("btc_chg24h"))
    own_structure = "structure" in (sq.get("layers_families") or [])
    conc = (mkt or {}).get("concentration_pct") or 0
    # §4 reguła krytyczna: kierunek zgodny z betą rynku i (brak własnej struktury
    # LUB ten sam sygnał ma >15% uniwersum = sygnał systemowy) => brak T2.
    beta_only = bool(beta and (not own_structure or conc >= 15))

    tier = "T0"
    if score >= th["t2"] and trg and not beta_only:
        tier = "T2"
    elif score >= th["t1"]:
        tier = "T1"

    missing = []
    if tier != "T2":
        if score < th["t2"]:
            gaps = []
            if sq["c_structure"] < 22:
                gaps.append("struktura %d/25 (etap %d < 6)" % (sq["c_structure"], sq["stage"]))
            if sq["c_layers"] < 14:
                gaps.append("%d niezalezne warstwy (potrzeba >=4 do G1)" % sq["layers_n"])
            if sq["c_extreme"] < 10:
                gaps.append("brak ekstremum/dywergencji (percentyl %s)" % (sq["rsi_pctile"]))
            if sq["c_tf"] < 9:
                gaps.append("TF %s za niski" % (sq.get("tf") or "?"))
            if sq["c_geometry"] < 5:
                gaps.append("geometria %d/15 (RR od wejscia %s)" % (
                    sq["c_geometry"],
                    ("%.2f" % sq["rr_entry"]) if sq.get("rr_entry") is not None else "brak"))
            missing.append("score_q %d < %d" % (score, th["t2"]))
            missing.extend(gaps)
        elif not trg:
            missing.append("score_q %d >= %d, ale zaden trigger 'duzy' (G1-G4) nie zapalil" % (score, th["t2"]))
        if beta_only:
            if not own_structure:
                missing.append("beta rynku: kierunek zgodny z breadth/BTC, brak wlasnej struktury tokenu -> T2 zabronione")
            else:
                missing.append("beta rynku: ten sam sygnal ma %.1f%% uniwersum (sygnal systemowy) -> T2 zabronione, idzie do klastra G4" % conc)
    return {
        "score_q": score,
        "tier": tier,
        "triggers": trg,
        "trigger_detail": trg_detail,
        "beta_aligned": beta,
        "beta_only": beta_only,
        "own_structure": own_structure,
        "missing": missing,
        "components": {
            "structure": sq["c_structure"],
            "layers": sq["c_layers"],
            "extreme": sq["c_extreme"],
            "tf": sq["c_tf"],
            "geometry": sq["c_geometry"],
            "context": sq["c_context"],
        },
        "layers_n": sq["layers_n"],
        "layers_families": sq["layers_families"],
        "layers_names": sq["layers_names"],
        "rr_entry": sq["rr_entry"],
        "rr_close": sq["rr_close"],
        "setup_state": sq["setup_state"],
        "stage_at_trigger": sq["stage_at_trigger"],
        "stage_current": sq["stage_current"],
        "score_basis": sq["score_basis"],
        "geometry_points": sq["geometry_points"],
        "geometry_penalty": sq["geometry_penalty"],
        "thresholds": {"t1": th["t1"], "t2": th["t2"], "status": th["status"]},
    }


# ------------------------------------------------------------------ tłumienie
class _H:
    pass


def suppress(candidates, now_ts, history=None, cap_t2=5, cooldown_t2_h=6.0,
             cooldown_t1_h=1.0, quiet_hours=(23, 7), clusters=None, tz_hour=None):
    """§3 tłumienie hałasu. candidates: lista dict z kluczami
    token, side, score_q, tier, triggers. Zwraca (alerts, suppressed)

    - cooldown per token: 6h dla T2, 1h dla T1 (powtorka -> obnizka do T1/skip)
    - cap dzienny T2 = 5, rozstrzygane po score_q malejaco, nadwyzka -> T1
    - grupowanie klastra korelacji > 0,8: >=4 tokeny ten sam kierunek -> jedno powiadomienie
    - ciche godziny 23:00-07:00 (bez T2, chyba ze G4) -> kolejka do rana
    history: [{'token':..,'ts':..,'tier':'T2'|'T1'}]
    clusters: {token: cluster_id}
    tz_hour: godzina lokalna (0-23) do cichych godzin; None = liczone z now_ts UTC+1
    """
    hist = list(history or [])
    alerts, dropped = [], []
    hour = tz_hour if tz_hour is not None else ((now_ts // 3600 + 1) % 24)  # Europe/Warsaw = UTC+1 (zima)
    quiet = _in_quiet(hour, quiet_hours)

    cands = sorted(candidates, key=lambda c: (-(c.get("score_q") or 0), c.get("token") or ""))
    taken_t2 = 0
    for c in cands:
        tier = c.get("tier") or "T0"
        if tier == "T0":
            dropped.append({**c, "suppressed": "T0 — cisza"})
            continue
        token = c.get("token")
        # cooldown
        cd_h = cooldown_t2_h if tier == "T2" else cooldown_t1_h
        recent = [h for h in hist if h.get("token") == token]
        if recent:
            last = max(h.get("ts") or 0 for h in recent)
            if (now_ts - last) < cd_h * 3600:
                new_tier = "T1" if tier == "T2" else "T0"
                dropped.append({**c, "suppressed": "cooldown %gh/%s -> %s" % (cd_h, token, new_tier)})
                continue
        if tier == "T2":
            if quiet and "G4" not in (c.get("triggers") or []):
                dropped.append({**c, "suppressed": "ciche godziny 23:00-07:00 -> kolejka do rana (T1)"})
                continue
            if taken_t2 >= cap_t2:
                dropped.append({**c, "suppressed": "cap %d alertow/dzien -> T1" % cap_t2})
                continue
            taken_t2 += 1
        alerts.append(c)
        hist.append({"token": token, "ts": now_ts, "tier": tier})

    # grupowanie klastra korelacji
    if clusters:
        grouped, out = {}, []
        for a in alerts:
            cid = clusters.get(a.get("token"))
            if a.get("tier") == "T2" and cid:
                key = (cid, str(a.get("side")).upper())
                grouped.setdefault(key, []).append(a)
            else:
                out.append(a)
        for (cid, side), grp in grouped.items():
            if len(grp) >= 4:
                out.append({
                    "type": "cluster",
                    "cluster": cid,
                    "side": side,
                    "tokens": [g["token"] for g in grp],
                    "score_q": max(g.get("score_q") or 0 for g in grp),
                    "tier": "T2",
                    "triggers": sorted({t for g in grp for t in (g.get("triggers") or [])}),
                    "message": "klaster %s: %d tokenow, kierunek %s, wspolny trigger %s" % (
                        cid, len(grp), side, ",".join(sorted({t for g in grp for t in (g.get("triggers") or [])}))),
                })
            else:
                out.extend(grp)
        alerts = out
    return alerts, dropped


def _in_quiet(hour, quiet_hours):
    a, b = quiet_hours
    if a == b:
        return False
    if a < b:
        return a <= hour < b
    return hour >= a or hour < b
