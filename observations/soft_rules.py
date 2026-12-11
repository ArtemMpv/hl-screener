#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""soft_rules.py — MIĘKKIE REGUŁY oceny setupów (zamiast twardych blokad).

Decyzja PM (25.11.2026):
  "Wolę miękką, żeby widzieć, co system zrobił i samemu decydować.
   To się tyczy w ogóle wszystkich zasad teraz. Twarde zasady będą nas
   trochę sabotować."

ZASADA: żadna reguła NIE usuwa setupu z listy. Każda reguła obniża score
i dokłada etykietę ostrzeżenia. PM widzi wszystko z pełnym uzasadnieniem.

Twarde (pozostają, bo to bezpieczeństwo operacyjne, nie ocena):
  * brak danych (lb_disqualifier == brak_danych) — nie ma czego oceniać
  * krach BTC <= -2% blokuje LONG
  * płynność < 100k USD -> sizing 0

Reguły miękkie:
  M1  dywergencja RSI na TF o >=1 stopień wyżej    0  (PM 26.11: ETYKIETA,
                                                    nie kara — dywergencja
                                                    czasem się sprawdza,
                                                    czasem nie; ma być widoczna)
  M2  konflikt z trendem wyższego TF (dominant_dir) -20  (role = korekta)
  M3  niski RR (< 2.0)                              -25
  M4  strefa dotknięta / wiek BOS (> 40 barów)      -15
  M5  RSI ekstremum przeciw trade (1d)              -15

score_final = clamp(score_bazowy - suma_kar M2..M5, 0, 100)
M1 NIE wchodzi do score_final — zostaje w `warnings` i w `penalties`
(z wpisem `penalty: 0`) jako informacja dla PM.

Setup z score_final == 0 NADAL jest na liście (na końcu, z ostrzeżeniami).

Moduł jest w dużej części czysty (zero I/O w evaluate()), żeby dało się
testować jednostkowo: python3 soft_rules.py  ->  selftest >= 10/10.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

# --------------------------------------------------------------- hierarchia TF
# 1d > 4h > 3h > 2h > 1h (H1, Bill). TF spoza hierarchii (15m/30m/8h)
# nie maja "wyzszego TF" w sensie M1 — brak danych porownawczych.
TF_RANK = {"1h": 1, "2h": 2, "3h": 3, "4h": 4, "1d": 5}
TF_ORDER = ("1h", "2h", "3h", "4h", "1d")

# ------------------------------------------------------------------- kary
PEN_M1 = 0           # dywergencja RSI na wyzszym TF — ETYKIETA, nie kara (PM 26.11)
PEN_M2 = 20          # konflikt z trendem wyzszego TF
PEN_M3 = 25          # niski RR
PEN_M4 = 15          # strefa dotknieta / wiek BOS
PEN_M5 = 15          # RSI ekstremum przeciw trade

RR_MIN = 2.0         # ponizej -> kara M3
BOS_AGE_MAX = 40     # powyzej -> kara M4
RSI_1D_LOW = 30.0    # SHORT przy RSI 1d < 30 -> kara M5
RSI_1D_HIGH = 70.0   # LONG przy RSI 1d > 70 -> kara M5

SCORE_MIN = 0
SCORE_MAX = 100

# Baza score: context_score (0..10) * 10 -> 0..100.
# score_q (silnik triage) jest mniejszy (28..69) i mniej rozroznialny —
# po odjeciu kar wszystko spadloby do 0. Kontekst daje rozstaw 40..82,
# co sie zgadza z przykladami PM (GOAT 68, BTC 72).
# Gdy context_score brak -> score_q -> 50.
BASE_MODE = os.environ.get("SOFT_BASE", "context").strip().lower()


def higher_tfs(tf):
    """TF o co najmniej jeden stopien wyzsze niz tf (do wykrywania M1)."""
    r = TF_RANK.get(str(tf).lower())
    if r is None:
        return []
    return [t for t, rr in TF_RANK.items() if rr > r]


def _f(x):
    try:
        if x is None:
            return None
        v = float(x)
        return v if v == v else None      # odfiltruj NaN
    except (TypeError, ValueError):
        return None


def clamp_score(v):
    try:
        v = int(round(float(v)))
    except (TypeError, ValueError):
        return SCORE_MIN
    if v < SCORE_MIN:
        return SCORE_MIN
    if v > SCORE_MAX:
        return SCORE_MAX
    return v


# --------------------------------------------------------------- czysta logika
def evaluate(base_score, direction, tf, rr=None, rr_at_trigger=None, bos_age=None,
             dominant_dir=None, dominant_tf=None, divergence=None,
             rsi_1d=None, zone_touches=None, zone_touched=None,
             htf_dir=None, htf_tf=None, role_hint=None):
    """Zwraca dict z oceną miękką.

    base_score   : score bazowy (0..100)
    direction    : LONG / SHORT
    tf           : TF setupu
    rr           : RR (rr_at_trigger / rr strukturalny)
    bos_age      : bars_since_bos
    dominant_dir : kierunek dominujacy wg H1 (najwyzszy TF z etapem >= 4)
    dominant_tf  : TF tego trendu
    divergence   : dict z kluczami 'bycza'/'niedzwiedzia' + 'tf'
                    (z kontekstu obserwacji, przeniesiony z ichi-rsi)
    rsi_1d       : RSI(14) na 1d
    zone_touches : liczba dotkniec strefy (opcjonalne)
    zone_touched : strefa dotknieta (unmitigated == 0)
    htf_dir/htf_tf: kierunek trendu na TF WYŻSZYM niż tf setupu (M2)
    role_hint    : rola z H1 (glowna/korekta/None) — zachowujemy ja,
                    o ile M2 nie wymusi korekta.

    Zwraca: warnings (lista etykiet), penalties (lista dict), penalty_total,
            score_final, role.
    """
    warnings = []
    penalties = []
    total = 0
    lg = str(direction or "").upper() == "LONG"
    short = str(direction or "").upper() == "SHORT"

    # ---- M1: dywergencja RSI na TF o >= 1 stopien wyzszym — ETYKIETA, nie kara
    # PM 26.11: „chce, zeby byla informacja, ze dywergencja jest, bo ona
    # czasami sie sprawdza, czasami nie". Dlatego M1:
    #   * NADAL wykrywa i NADAL dopisuje etykiete do `warnings`,
    #   * NADAL dopisuje wpis do `penalties` (z `penalty: PEN_M1` = 0),
    #   * NIE wchodzi do sumy kar -> nie obniza `score_final`.
    # Twardy warunek bez zmian: dywergencja musi byc na TF STRICT WYZSZYM niz
    # TF setupu (dywergencja na tym samym TF to informacja o tym samym rynku).
    div_tf = str((divergence or {}).get("tf") or "").lower()
    div_higher = False
    if div_tf in TF_RANK:
        div_higher = TF_RANK[div_tf] > TF_RANK.get(str(tf or "").lower(), 0)
    if divergence and div_higher:
        if short and divergence.get("bycza"):
            dtf = divergence.get("tf") or "wyzszym TF"
            warnings.append("bycza dywergencja RSI %s — spadek traci impet" % dtf)
            penalties.append({"code": "M1", "penalty": PEN_M1, "info": True,
                              "label": warnings[-1]})
        elif lg and divergence.get("niedzwiedzia"):
            dtf = divergence.get("tf") or "wyzszym TF"
            warnings.append("niedzwiedzia dywergencja RSI %s — wzrost traci impet" % dtf)
            penalties.append({"code": "M1", "penalty": PEN_M1, "info": True,
                              "label": warnings[-1]})

    # ---- M2: konflikt z trendem wyższego TF
    # Preferujemy trend z TF o co najmniej jeden stopień wyższego niż TF
    # setupu (dokładnie to, co opisuje PM: "trend wyższego TF przeciwny").
    # Gdy brak danych z wyższego TF, bierzemy dominant z H1.
    dir_cmp = str(htf_dir or "").upper()
    tf_cmp = htf_tf
    if dir_cmp not in ("LONG", "SHORT"):
        dir_cmp = str(dominant_dir or "").upper()
        tf_cmp = dominant_tf
    role = role_hint
    if dir_cmp in ("LONG", "SHORT"):
        if dir_cmp == str(direction or "").upper():
            role = "glowna"
        else:
            role = "korekta"
            dtf = tf_cmp or "wyzszy TF"
            warnings.append("przeciw trendowi %s (%s)" % (dtf, dir_cmp))
            penalties.append({"code": "M2", "penalty": PEN_M2,
                              "label": warnings[-1]})
            total += PEN_M2

    # ---- M3: niski RR
    # efektywne RR: mniejsze z dostepnych (rr strukturalny i rr_at_trigger).
    # PM: "RR {rr} < 2.0 — mało miejsca do TP" (przyklad MOVE: rr=0.46).
    rr_vals = [v for v in (_f(rr), _f(rr_at_trigger)) if v is not None]
    rrv = min(rr_vals) if rr_vals else None
    if rrv is not None and rrv < RR_MIN:
        warnings.append("RR %s < %.1f — mało miejsca do TP"
                        % (round(rrv, 2), RR_MIN))
        penalties.append({"code": "M3", "penalty": PEN_M3,
                          "label": warnings[-1]})
        total += PEN_M3

    # ---- M4: strefa dotknieta / wiek BOS
    age = _f(bos_age)
    if age is not None and age > BOS_AGE_MAX:
        warnings.append("struktura stara (%d barów) — słabsza" % int(age))
        penalties.append({"code": "M4", "penalty": PEN_M4,
                          "label": warnings[-1]})
        total += PEN_M4
    else:
        nt = None
        if zone_touches is not None:
            try:
                nt = int(zone_touches)
            except (TypeError, ValueError):
                nt = None
        if nt is not None and nt >= 3:
            warnings.append("strefa dotknięta %d× — słabsza" % nt)
            penalties.append({"code": "M4", "penalty": PEN_M4,
                              "label": warnings[-1]})
            total += PEN_M4
        elif zone_touched:
            warnings.append("strefa dotknięta — słabsza")
            penalties.append({"code": "M4", "penalty": PEN_M4,
                              "label": warnings[-1]})
            total += PEN_M4

    # ---- M5: RSI ekstremum przeciw trade
    rv = _f(rsi_1d)
    if rv is not None:
        if short and rv < RSI_1D_LOW:
            warnings.append("RSI %s ekstremum — wejście w wyprzedanie"
                            % round(rv, 1))
            penalties.append({"code": "M5", "penalty": PEN_M5,
                              "label": warnings[-1]})
            total += PEN_M5
        elif lg and rv > RSI_1D_HIGH:
            warnings.append("RSI %s ekstremum — wejście w wykupienie"
                            % round(rv, 1))
            penalties.append({"code": "M5", "penalty": PEN_M5,
                              "label": warnings[-1]})
            total += PEN_M5

    base = clamp_score(base_score if base_score is not None else 50)
    # PM 26.11: M1 (dywergencja) jest ETYKIETA, nie kara -> do score_final
    # wchodzi wylacznie suma M2..M5. Liczone z listy `penalties`, zeby nie
    # dalo sie przypadkiem doliczyc M1.
    pen_total = sum(int(p.get("penalty") or 0) for p in penalties
                    if p.get("code") != "M1")
    score_final = clamp_score(base - pen_total)
    return {
        "warnings": warnings,
        "penalties": penalties,
        "penalty_total": pen_total,
        "score_base": base,
        "score_final": score_final,
        "role": role,
    }


def base_score_for(score_q, ctx=None, mode=None):
    """Score bazowy dla obserwacji.

    score_q (z silnika, 0..100) jest bazą. Gdy go nie ma (np. rekordy
    'bill'), liczymy bazę z kontekstu — neutralna 50, bo brak danych nie
    może zerować oceny (ta sama zasada co w <REPO>/scoring.py).
    """
    m = (mode or BASE_MODE or "score_q").lower()
    ctx = ctx or {}
    if m == "context":
        v = _f(ctx.get("context_score"))
        if v is not None:
            return clamp_score(v * 10.0)
    v = _f(score_q)
    if v is not None:
        return clamp_score(v)
    v = _f(ctx.get("context_score"))
    if v is not None:
        return clamp_score(v * 10.0)
    return 50


# ------------------------------------------------------- agregacja po tokenie
def dominant_for_token(rows_for_token):
    """dominant (direction, tf) dla tokenu — najwyzszy TF z etapem >= 4.

    rows_for_token: lista dict z tf, direction, stage.
    """
    cand = [o for o in (rows_for_token or [])
            if (o.get("stage") or 0) >= 4 and o.get("tf") in TF_RANK]
    if not cand:
        return (None, None)
    best = max(cand, key=lambda o: (TF_RANK[o["tf"]], o.get("stage") or 0))
    return (best.get("direction"), best.get("tf"))


def dominant_map(rows):
    """dominant_dir per token (H1): najwyzszy TF z etapem >= 4.

    rows: lista dict z token, tf, direction, stage.
    Zwraca: {token: (direction, tf)}
    """
    by_tok = {}
    for r in rows or []:
        tok = r.get("token")
        if not tok:
            continue
        by_tok.setdefault(tok, []).append(r)
    dom = {}
    for tok, obs in by_tok.items():
        dom[tok] = dominant_for_token(obs)
    return dom


def htf_trend_map(rows):
    """Kierunek trendu na TF WYŻSZYM niż TF setupu (dla M2).

    Dla kazdego (token, tf) zwraca (direction, tf) z najwyzszego TF
    wiekszego od tf, na ktorym token ma obserwacje.
    """
    by_tok = {}
    for r in rows or []:
        tok = r.get("token")
        tf = r.get("tf")
        if not tok or tf not in TF_RANK:
            continue
        by_tok.setdefault(tok, []).append(r)
    out = {}
    for tok, obs in by_tok.items():
        for o in obs:
            tf = o.get("tf")
            cands = [x for x in obs if TF_RANK.get(x.get("tf"), 0) > TF_RANK[tf]]
            if not cands:
                out[(tok, tf)] = (None, None)
                continue
            best_tf = max(TF_RANK[x["tf"]] for x in cands)
            at_tf = [x for x in cands if TF_RANK[x["tf"]] == best_tf]
            dirs = {str(x.get("direction") or "").upper() for x in at_tf}
            dirs = {d for d in dirs if d in ("LONG", "SHORT")}
            if len(dirs) == 1:
                out[(tok, tf)] = (dirs.pop(), max(x["tf"] for x in at_tf))
            else:
                out[(tok, tf)] = (None, None)
    return out


# ------------------------------------------------------------------ refresh DB
def refresh(con, verbose=True, tokens=None):
    """Przelicza miękkie reguły dla obserwacji i zapisuje do
    context_json: warnings, penalties, score_penalty_total, score_base,
    score_final, role, dominant_dir, dominant_tf, trend_tf, trend_dir.

    Nic nie usuwa — rekordy pozostaja, zmienia sie tylko ocena.

    tokens: opcjonalna lista tokenow — przeliczamy tylko ich obserwacje
    (uzywane po ingest, zeby nie liczyc calego koszyka co godzine).
    dominant i trend i tak liczone sa po CALEJ bazie (hierarchia TF jest
    wspolna dla tokenu).
    """
    import observations_db as ODB

    all_rows = [dict(r) for r in con.execute(
        "SELECT id, token, tf, direction, stage, score_q, context_json"
        " FROM observations").fetchall()]
    dom = dominant_map(all_rows)
    htf = htf_trend_map(all_rows)
    if tokens is not None:
        want = {str(t).upper() for t in tokens}
        rows = [r for r in all_rows if str(r.get("token") or "").upper() in want]
    else:
        rows = all_rows

    # --- D1 (karta t_41159f34): dywergencja RSI i RSI(1d) pochodza z KONTEKSTU
    # obserwacji (triage przenosi je z `ichimoku_rsi`). Zero liczenia lokalnego:
    # ten modul NIE wola detektora z `observations_sources`.
    # Mapy budujemy z zapisanego `context_json` (persystencja = jedno zrodlo).
    div_by_tf = {}
    rsi_1d_map = {}
    for r in all_rows:
        try:
            cj0 = json.loads(r["context_json"] or "{}")
        except (ValueError, TypeError):
            continue
        if not isinstance(cj0, dict):
            continue
        tok = str(r.get("token") or "").upper()
        if not tok:
            continue
        # mapa per-TF przeniesiona przez triage z ichi-rsi (M1: TF wyzszy)
        m = cj0.get("divergence_by_tf")
        if isinstance(m, dict):
            for tf_x, d in m.items():
                if isinstance(d, dict):
                    div_by_tf[(tok, str(tf_x).lower())] = d
        dv = cj0.get("divergence")
        if isinstance(dv, dict):
            div_by_tf.setdefault(
                (tok, str(dv.get("tf") or r.get("tf") or "").lower()), dv)
        v = _f(cj0.get("rsi_1d"))
        if v is not None:
            rsi_1d_map.setdefault(tok, v)

    def divergence_for(token, tf):
        """Dywergencja RSI z KONTEKSTU obserwacji (ichi-rsi), nie z liczenia."""
        return div_by_tf.get((str(token).upper(), str(tf).lower())) or {}

    def rsi_1d_for(token):
        """RSI(1d) z kontekstu obserwacji (ichi-rsi), nie z liczenia swiecy."""
        return rsi_1d_map.get(str(token).upper())

    updated = 0
    n_warn = 0
    for r in rows:
        try:
            cj = json.loads(r["context_json"] or "{}")
        except (ValueError, TypeError):
            cj = {}
        if not isinstance(cj, dict):
            cj = {}
        dd, dtf = dom.get(r["token"], (None, None))
        hdir, htf_tf = htf.get((r["token"], r["tf"]), (None, None))

        # --- dywergencja RSI na TF o >= 1 stopien wyzszym
        div = None
        for h in higher_tfs(r["tf"]):
            d = divergence_for(r["token"], h)
            if d and (d.get("bycza") or d.get("niedzwiedzia")):
                div = dict(d)
                div["tf"] = h
                break

        res = evaluate(
            base_score_for(r["score_q"], cj),
            r["direction"], r["tf"],
            rr=cj.get("rr"), rr_at_trigger=cj.get("rr_at_trigger"),
            bos_age=cj.get("bos_age"),
            dominant_dir=dd, dominant_tf=dtf,
            divergence=div,
            rsi_1d=rsi_1d_for(r["token"]),
            zone_touches=cj.get("zone_touches"),
            zone_touched=(cj.get("unmitigated") == 0),
            htf_dir=hdir, htf_tf=htf_tf,
            role_hint=cj.get("role"),
        )
        cj["warnings"] = res["warnings"]
        cj["penalties"] = res["penalties"]
        cj["score_penalty_total"] = res["penalty_total"]
        cj["score_base"] = res["score_base"]
        cj["score_final"] = res["score_final"]
        if res["role"]:
            cj["role"] = res["role"]
        cj["dominant_dir"] = dd
        cj["dominant_tf"] = dtf
        cj["trend_dir"] = hdir
        cj["trend_tf"] = htf_tf
        # UWAGA (D1, karta t_41159f34): NIE nadpisujemy `divergence` w kontekscie —
        # to DANA wejsciowa z triage/ichi-rsi. Etykiete M1 zapisujemy osobno
        # w `divergence_m1`, zeby nie zniszczyc zrodla prawdy.
        if div:
            cj["divergence_m1"] = {k: v for k, v in div.items()
                                   if k in ("bycza", "niedzwiedzia", "tf",
                                            "kind", "detail", "source")}
        else:
            cj.pop("divergence_m1", None)

        con.execute("UPDATE observations SET context_json=? WHERE id=?",
                    (json.dumps(cj, ensure_ascii=False), r["id"]))
        updated += 1
        n_warn += len(res["warnings"])
    con.commit()
    if verbose:
        print("[soft] przeliczono %d obserwacji, %d ostrzezen" % (updated, n_warn))
    return updated


# ------------------------------------------------------------------ selftest
def selftest():
    """Zwraca (passed, total, checks). Wymagane >= 10/10."""
    P = []

    def t(name, cond):
        P.append((name, bool(cond)))

    # 1) brak kar -> score bazowe
    r = evaluate(70, "LONG", "3h", rr=3.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d")
    t("brak kar: score_final == bazowy", r["score_final"] == 70)
    t("brak kar: pusto ostrzezen", r["warnings"] == [])

    # 2) M1 dywergencja bycza dla SHORT — ETYKIETA, nie kara (PM 26.11)
    r = evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                 dominant_dir="SHORT", dominant_tf="1d",
                 divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    t("M1: kara 0 (etykieta)", r["penalty_total"] == 0)
    t("M1: score bez zmian 70", r["score_final"] == 70)
    t("M1: etykieta zawiera TF", "3h" in r["warnings"][0])
    t("M1: wpis w penalties z penalty 0",
      any(p["code"] == "M1" and p["penalty"] == 0
          and p.get("info") for p in r["penalties"]))

    # 3) M1 niedzwiedzia dla LONG
    r = evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d",
                 divergence={"bycza": False, "niedzwiedzia": True, "tf": "4h"})
    t("M1 (LONG): kara 0", r["penalty_total"] == 0)
    t("M1 (LONG): etykieta jest", any("dywergencja" in w for w in r["warnings"]))

    # 3b) score_final = base - sum(M2..M5); M1 nie zmienia wyniku
    r_nom1 = evaluate(70, "SHORT", "1h", rr=0.46, bos_age=60,
                      dominant_dir="LONG", dominant_tf="1d", rsi_1d=20.0)
    r_m1 = evaluate(70, "SHORT", "1h", rr=0.46, bos_age=60,
                    dominant_dir="LONG", dominant_tf="1d", rsi_1d=20.0,
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    t("M1: score_final identyczny z/bez dywergencji",
      r_m1["score_final"] == r_nom1["score_final"])
    t("M1: score_final == base - sum(M2..M5)",
      r_m1["score_final"] == clamp_score(70 - sum(
          p["penalty"] for p in r_m1["penalties"] if p["code"] != "M1")))

    # 4) M1 nie dziala dla przeciwnego kierunku
    r = evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d",
                 divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    t("M1: dywergencja w przeciwnym kierunku nie karze", r["penalty_total"] == 0)

    # 5) M2 konflikt z hierarchia
    r = evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d")
    t("M2: kara -20", r["penalty_total"] == 20)
    t("M2: role=korekta", r["role"] == "korekta")
    t("M2: etykieta zawiera trend", "przeciw trendowi 1d (LONG)" in r["warnings"][0])

    # 6) M2 zgodny z trendem -> role glowna, brak kary
    r = evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d")
    t("M2: zgodny z trendem = glowna", r["role"] == "glowna")
    t("M2: zgodny z trendem brak kary", r["penalty_total"] == 0)

    # 6b) M2 z trendu WYZSZEGO TF (preferuje htf_dir)
    r = evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                 dominant_dir="SHORT", dominant_tf="1h",
                 htf_dir="LONG", htf_tf="3h")
    t("M2: trend z wyzszego TF daje korekte", r["role"] == "korekta")
    t("M2: etykieta uzywa TF z trendu", "przeciw trendowi 3h (LONG)" in r["warnings"][0])

    # 7) M3 niski RR
    r = evaluate(70, "LONG", "1h", rr=0.46, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d")
    t("M3: kara -25", r["penalty_total"] == 25)
    t("M3: etykieta zawiera RR", "RR 0.46" in r["warnings"][0])

    # 8) M3 na granicy RR=2.0 nie karze
    r = evaluate(70, "LONG", "1h", rr=2.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d")
    t("M3: RR=2.0 bez kary", r["penalty_total"] == 0)

    # 9) M4 wiek BOS
    r = evaluate(70, "LONG", "1h", rr=3.0, bos_age=41,
                 dominant_dir="LONG", dominant_tf="1d")
    t("M4: kara -15", r["penalty_total"] == 15)
    r = evaluate(70, "LONG", "1h", rr=3.0, bos_age=40,
                 dominant_dir="LONG", dominant_tf="1d")
    t("M4: BOS=40 bez kary", r["penalty_total"] == 0)

    # 9b) M4 strefa dotknieta
    r = evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d", zone_touched=True)
    t("M4: strefa dotknieta -15", r["penalty_total"] == 15)
    t("M4: etykieta strefa", "strefa dotknięta" in r["warnings"][0])

    # 10) M5 RSI ekstremum
    r = evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                 dominant_dir="SHORT", dominant_tf="1d", rsi_1d=26.1)
    t("M5: SHORT przy RSI 26.1 -> kara", r["penalty_total"] == 15)
    r = evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d", rsi_1d=75.0)
    t("M5: LONG przy RSI 75 -> kara", r["penalty_total"] == 15)
    r = evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d", rsi_1d=55.0)
    t("M5: RSI neutralne bez kary", r["penalty_total"] == 0)

    # 11) nakladanie kar (kolejnosc)
    r = evaluate(70, "SHORT", "1h", rr=0.46, bos_age=60,
                 dominant_dir="LONG", dominant_tf="1d",
                 divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"},
                 rsi_1d=20.0)
    t("nakladanie: suma 20+25+15+15=75 (M1=0)", r["penalty_total"] == 75)
    t("nakladanie: 5 etykiet (M1 nadal widoczna)", len(r["warnings"]) == 5)

    # 12) clamp dolny
    r = evaluate(30, "SHORT", "1h", rr=0.1, bos_age=99,
                 dominant_dir="LONG", dominant_tf="1d",
                 divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"},
                 rsi_1d=10.0)
    t("clamp: score_final >= 0", r["score_final"] == 0)
    t("clamp: setup zostaje (nie jest ukryty)", len(r["warnings"]) == 5)

    # 13) clamp gorny
    r = evaluate(150, "LONG", "1h", rr=5.0, bos_age=1,
                 dominant_dir="LONG", dominant_tf="1d")
    t("clamp: score bazowy > 100 -> 100", r["score_final"] == 100)

    # 14) hierarchia TF
    t("hierarchia: 1h -> wyzsze to 2h/3h/4h/1d",
      set(higher_tfs("1h")) == {"2h", "3h", "4h", "1d"})
    t("hierarchia: 1d nie ma wyzszych", higher_tfs("1d") == [])
    t("hierarchia: 3h -> 4h/1d",
      set(higher_tfs("3h")) == {"4h", "1d"})

    # 15) dominant_map (H1)
    dom = dominant_map([
        {"token": "AAA", "tf": "1h", "direction": "LONG", "stage": 3},
        {"token": "AAA", "tf": "1d", "direction": "SHORT", "stage": 4},
        {"token": "BBB", "tf": "1h", "direction": "LONG", "stage": 3},
    ])
    t("dominant: AAA -> SHORT 1d", dom["AAA"] == ("SHORT", "1d"))
    t("dominant: BBB bez wyzszego TF", dom["BBB"] == (None, None))

    # 16) brak danych nie zeruje score
    r = evaluate(70, "LONG", "1h", rr=None, bos_age=None,
                 dominant_dir=None, rsi_1d=None)
    t("brak danych: score bazowe bez zmian", r["score_final"] == 70)
    t("brak danych: brak ostrzezen", r["warnings"] == [])

    # 17) RR z kontekstu jako ulamek
    r = evaluate(70, "LONG", "1h", rr="1.9", bos_age=5,
                 dominant_dir="LONG", dominant_tf="1d")
    t("M3: RR jako string dziala", r["penalty_total"] == 25)

    # 18) htf_trend_map — trend z wyzszego TF
    h = htf_trend_map([
        {"token": "AAA", "tf": "1h", "direction": "LONG", "stage": 3},
        {"token": "AAA", "tf": "3h", "direction": "SHORT", "stage": 3},
        {"token": "AAA", "tf": "1d", "direction": "SHORT", "stage": 3},
    ])
    t("htf_trend: 1h -> SHORT z 1d", h[("AAA", "1h")] == ("SHORT", "1d"))
    t("htf_trend: 1d -> brak wyzszego", h[("AAA", "1d")] == (None, None))

    # 19) baza score: score_q vs context_score
    t("baza: score_q uzyty (jawny tryb)",
      base_score_for(45, {"context_score": 8.2}, mode="score_q") == 45)
    t("baza: default = context (score_q w kontekście ma pierwszenstwo w trybie context)",
      base_score_for(45, {"context_score": 8.2}) == 82)
    t("baza: context tryb", base_score_for(None, {"context_score": 8.2},
                                           mode="context") == 82)
    t("baza: brak danych -> 50", base_score_for(None, {}) == 50)

    # 20) idempotencja: te same wejscia -> ten sam wynik
    a = evaluate(70, "SHORT", "1h", rr=0.46, bos_age=41,
                 dominant_dir="LONG", dominant_tf="1d", rsi_1d=20.0,
                 divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    b = evaluate(70, "SHORT", "1h", rr=0.46, bos_age=41,
                 dominant_dir="LONG", dominant_tf="1d", rsi_1d=20.0,
                 divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    t("idempotencja: identyczny wynik", a == b)

    passed = sum(1 for _, ok in P if ok)
    return passed, len(P), P


if __name__ == "__main__":
    if "--refresh" in sys.argv:
        # przelicza miękkie reguły dla całej bazy (migracja)
        import observations_db as ODB
        con = ODB.open_db()
        n = refresh(con)
        print("[soft] przeliczono %d obserwacji" % n)
        raise SystemExit(0)
    p, n, checks = selftest()
    for name, ok in checks:
        print("  %s %s" % ("PASS" if ok else "FAIL", name))
    print("SOFT RULES SELFTEST: %d/%d PASS" % (p, n))
    raise SystemExit(0 if p == n and n >= 10 else 1)
