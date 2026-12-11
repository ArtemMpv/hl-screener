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

UWAGA: progi score_q >= 40 / >= 75 sa HIPOTEZAMI (unverified) do kalibracji
rozkładem po N >= 100 sygnalach — patrz THRESHOLDS.
"""

THRESHOLDS = {
    "t1": 40,
    "t2": 75,
    "t2_layers_g1": 4,
    "t2_stage_g1": 5,
    "rsi_pct_extreme": 5,
    "rsi_pct_hard": 2,
    "rr_min": 2.5,
    "rr_strong": 3.5,
    "rr_elite": 5.0,
    "sl_atr_max": 3.0,
    "zone_atr_max": 2.2,
    "funding_z_extreme": 3.0,
    "status": "unverified",
}

# rodziny warstw — dwie miary z tej samej rodziny to JEDNA warstwa (§2)
FAMILIES = ("structure", "htf", "momentum", "volume", "positioning")

TF_WEIGHT = {"15m": 4, "30m": 5, "1h": 7, "2h": 9, "3h": 11, "4h": 13, "1d": 15}

STAGE_POINTS = {0: 0, 1: 0, 2: 0, 3: 10, 4: 15, 5: 22, 6: 25}
LAYER_POINTS = {0: 0, 1: 0, 2: 8, 3: 14, 4: 20}


# --------------------------------------------------------------------- struktura
def stage_of(ctx):
    """Etap struktury Billa 0-6 wyliczony z lb_context (TF-agnostyczny).

    0 = brak danych, 1 = brak BOS (tylko zakres), 2 = BOS bez strefy POI,
    3 = BOS + strefa, 4 = + swieza strefa + retracement w pasmie 0.45-0.85,
    5 = + sweep/reclaim (płynność zdjęta), 6 = setup kompletny (RR>=2.5,
    geometria spójna, strefa <=2.5 ATR, wiek BOS <=40 barow).
    """
    if not ctx:
        return 0
    if ctx.get("lb_disqualifier") == "brak_danych" or ctx.get("atr") in (None, 0):
        return 0
    if not ctx.get("has_bos"):
        return 1
    if ctx.get("zone_type") in (None, "brak"):
        return 2
    st = 3
    rd = ctx.get("retr_depth")
    in_band = rd is not None and 0.45 <= rd <= 0.85
    if ctx.get("zone_fresh") and in_band:
        st = 4
    if st == 4 and (ctx.get("sweep_seen") or ctx.get("reclaim_ok")):
        st = 5
    rr = ctx.get("rr_structural")
    zwatr = ctx.get("zone_width_atr")
    age = ctx.get("bars_since_bos")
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
        if not ctx.get("zone_fresh"):
            miss.append("strefa dotknieta (nie unmitigated)")
        rd = ctx.get("retr_depth")
        if rd is None or not (0.45 <= rd <= 0.85):
            miss.append("retracement %s poza pasmem 0,45-0,85" % ("brak" if rd is None else "%.2f" % rd))
    if st == 3 or st == 4:
        if not (ctx.get("sweep_seen") or ctx.get("reclaim_ok")):
            miss.append("brak sweep/reclaim płynności")
    if st >= 3:
        rr = ctx.get("rr_structural")
        if rr is None:
            miss.append("RR strukturalne niepoliczalne (geometria niespojna)")
        elif rr < THRESHOLDS["rr_min"]:
            miss.append("RR %.2f < 2,5" % rr)
        zwatr = ctx.get("zone_width_atr")
        if zwatr is not None and zwatr > 2.5:
            miss.append("strefa %.2f ATR > 2,5" % zwatr)
        age = ctx.get("bars_since_bos")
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
    """§2: jakosc sygnalu 0-100 z policzalnych skladnikow.

    sig: {stage, measures[], rsi_pctile, divergence, rr, sl_atr, zone_width_atr, tf}
    mkt: wynik context_score() (dict) — uzyty jako skladnik 6.
    """
    stage = int(sig.get("stage") or 0)
    n_layers, fams, names = independent_layers(sig.get("measures"))
    pct = sig.get("rsi_pctile")
    div = bool(sig.get("divergence"))
    rr = sig.get("rr")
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

    # geometria (max 15, kara -5)
    if rr is None:
        c_geom = 0
    elif rr >= THRESHOLDS["rr_elite"]:
        c_geom = 15
    elif rr >= THRESHOLDS["rr_strong"]:
        c_geom = 10
    elif rr >= THRESHOLDS["rr_min"]:
        c_geom = 5
    else:
        c_geom = 0
    penalty = 0
    if (sl_atr is not None and sl_atr > THRESHOLDS["sl_atr_max"]) or \
       (zwatr is not None and zwatr > THRESHOLDS["zone_atr_max"]):
        penalty = 5
    c_geom = max(0, c_geom - penalty)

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
        "geometry_penalty": penalty,
        "layers_n": n_layers,
        "layers_families": fams,
        "layers_names": names,
        "stage": stage,
        "tf": tf,
        "rsi_pctile": pct,
        "rr": rr,
    }


# ------------------------------------------------------------------- triggery
def triggers(sq, sig, mkt=None):
    """§3: G1..G4. Zwraca (lista_triggerow, szczegoly)."""
    out = []
    detail = {}
    stage = int(sig.get("stage") or 0)
    n = sq.get("layers_n") or 0
    pct = sig.get("rsi_pctile")
    div = bool(sig.get("divergence"))
    rr = sig.get("rr")
    tf = str(sig.get("tf") or "").lower()

    if n >= THRESHOLDS["t2_layers_g1"] and stage >= THRESHOLDS["t2_stage_g1"]:
        out.append("G1")
        detail["G1"] = "%d niezalezne warstwy + stage %d" % (n, stage)
    if pct is not None and div and stage >= 3 and (pct <= THRESHOLDS["rsi_pct_hard"] or pct >= 100 - THRESHOLDS["rsi_pct_hard"]):
        out.append("G2")
        detail["G2"] = "percentyl RSI %.0f + dywergencja (stage %d)" % (pct, stage)
    if stage == 6 and tf in ("4h", "1d") and (rr or 0) >= 4:
        out.append("G3")
        detail["G3"] = "stage 6 na %s, RR %.2f" % (tf, rr)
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
                gaps.append("RR %s < 2,5" % (("%.2f" % sq["rr"]) if sq.get("rr") is not None else "brak"))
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
