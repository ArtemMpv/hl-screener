#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""geometry_sanity.py — sanity geometrii TP/SL (karta t_75f566f6).

Problem: geometria 1W/1D liczy TP ze struktury bez ograniczenia odleglosci
(KAITO 1w: entry 0,1475 -> TP1 1,0460 = 6,7x ceny, RR_tp1 = 101). RR staje
sie fikcja, a po akceptacji PM te poziomy trafiaja do `obs_level_overrides`
i paper liczy na nich fill/R.

Regula (parametry w `geometry_config.json`, NIE w kodzie):
  * TP:  |tp1 - entry| <= max_tp_mult(tf) * ATR(tf)   -> poza limitem TP jest
         PRZYTNIANY do limitu + warning "TP przyciete (ATR)" (setup zostaje).
  * SL:  |sl - entry| / entry <= max_sl_pct(tf)       -> warning
         "SL za szeroki" (poziom SL NIE jest przycinany — to struktura).
  * RR liczony PO sanity; RR_tp1 < min_rr (1,0) -> tier T0 + etykieta
         "slaba geometria" (setup przestaje byc alertem).

Zero I/O w module — czysta logika (testowalna jednostkowo).
"""
import json
import os

CFG_PATH = os.environ.get(
    "OBS_GEOM_CONFIG",
    os.path.join(os.path.dirname(os.path.abspath(__file__)),
                 "geometry_config.json"))

WARN_TP_CLIPPED = "TP przyciete (ATR)"
WARN_SL_WIDE = "SL za szeroki"
WARN_TRIGGER_SIDE = "trigger po zlej stronie rynku"
LABEL_SIDE = "zla strona triggera"
LABEL_WEAK = "slaba geometria"

_DEFAULTS = {
    "min_rr": 1.0,
    "max_tp_mult": {"1w": 3.0, "1d": 3.0, "default": 4.0},
    "max_sl_pct": {"1w": 0.25, "1d": 0.25, "default": 0.10},
    "max_tp_pct": {"1w": None, "1d": None, "default": None},
    "trigger_side_check": True,
    # Tolerancja odchylenia triggera od ceny rynkowej [% ceny].
    # 0 % oznaczaloby "kazde odchylenie = blad" -> 1385 flagow na 6693
    # wierszy (wiekszosc to szum +-0,5 % przy 1h/3h), a prawdziwe
    # odwrocenia (ZEC 1d -19,7 %) ginely w szumie. Progi per TF:
    # 1h/3h -> struktura blisko ceny, 1d/1w -> poziomy strukturalne
    # dalej od ceny.
    "trigger_side_tol_pct": {"1w": 15.0, "1d": 10.0, "3h": 5.0,
                           "default": 3.0},
    "max_rr": 20.0,
    "min_risk_pct": 0.0001,
}


def load_config(path=None):
    """Konfig z pliku JSON + fallback na wbudowane domyslne."""
    cfg = json.loads(json.dumps(_DEFAULTS))
    p = path or CFG_PATH
    try:
        with open(p, "r") as f:
            raw = json.load(f)
    except (IOError, OSError, ValueError):
        return cfg
    if not isinstance(raw, dict):
        return cfg
    for k, v in raw.items():
        if k.startswith("_"):
            continue
        if k in ("max_tp_mult", "max_sl_pct", "max_tp_pct") and isinstance(v, dict):
            cfg[k].update(v)
        elif k == "min_rr":
            try:
                cfg[k] = float(v)
            except (TypeError, ValueError):
                pass
        elif k == "trigger_side_tol_pct" and isinstance(v, dict):
            cfg[k].update(v)
        elif k == "trigger_side_check":
            cfg[k] = bool(v)
        elif k == "max_rr":
            try:
                cfg[k] = float(v)
            except (TypeError, ValueError):
                pass
        elif k == "min_risk_pct":
            try:
                cfg[k] = float(v)
            except (TypeError, ValueError):
                pass
    return cfg


def _num(x):
    try:
        if x is None:
            return None
        f = float(x)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def tf_limits(tf, cfg=None):
    """(max_tp_mult, max_sl_pct, max_tp_pct) dla TF."""
    cfg = cfg or load_config()
    tf = str(tf or "").strip().lower()

    def _pick(table, fallback):
        v = _num((table or {}).get(tf))
        if v is None:
            v = _num((table or {}).get("default"))
        if v is None:
            v = fallback
        return v

    mult = _pick(cfg.get("max_tp_mult"), 4.0)
    pct = _pick(cfg.get("max_sl_pct"), 0.10)
    tp_pct = _pick(cfg.get("max_tp_pct"), None) if cfg.get("max_tp_pct") else None
    return mult, pct, tp_pct


def sanitize_geometry(tf, direction, entry, sl, tp1, tp2=None, atr=None,
                       cfg=None):
    """Sanity geometrii jednego setupu.

    Zwraca dict:
      sl, tp1, tp2 (po ewentualnym przycięciu TP),
      rr_tp1, rr_tp2 (liczone PO sanity),
      warnings (lista etykiet), weak (bool), clipped_tp (bool).
    """
    cfg = cfg or load_config()
    mult, max_sl_pct, max_tp_pct = tf_limits(tf, cfg)
    e, s, a = _num(entry), _num(sl), _num(atr)
    t1, t2 = _num(tp1), _num(tp2)
    warnings = []
    short = str(direction or "").strip().upper() == "SHORT"

    out = {"sl": s, "tp1": t1, "tp2": t2, "rr_tp1": None, "rr_tp2": None,
           "warnings": warnings, "weak": False, "clipped_tp": False,
           "atr": a, "max_tp_mult": mult, "max_sl_pct": max_sl_pct}
    if e is None or e <= 0:
        return out

    def _cap(distance):
        """Limit odleglosci TP: ATR * mult (i opcjonalnie % od entry)."""
        lim = None
        if a and a > 0:
            lim = mult * a
        if max_tp_pct:
            p_lim = max_tp_pct * e
            lim = p_lim if lim is None else min(lim, p_lim)
        return lim

    def _clip(price, key):
        lim = _cap(abs(price - e))
        if lim is None or price is None:
            return price
        if abs(price - e) <= lim + 1e-12:
            return price
        out["clipped_tp"] = True
        if WARN_TP_CLIPPED not in warnings:
            warnings.append(WARN_TP_CLIPPED)
        out[key] = (e + lim) if not short else (e - lim)
        return out[key]

    if t1 is not None:
        t1 = _clip(t1, "tp1")
    if t2 is not None:
        t2 = _clip(t2, "tp2")
    # `degenerate` = ryzyko policzalne, ale bez sensu (SL przyklejony do entry,
    # zwykle przez zaokraglenie ceny do 6 miejsc). Takim wierszom RR wychodzi
    # astronomiczne (7,8e13) — to nie "super setup", tylko blad geometrii.
    risk = abs(e - s) if s is not None else None
    min_risk_pct = _num(cfg.get("min_risk_pct"))
    degenerate = False
    if s is not None:
        if risk is None or risk <= 0:
            degenerate = True
        elif min_risk_pct and e > 0 and (risk / e) < min_risk_pct:
            degenerate = True
    # limit RR (DoD 5: zero RR > 20) — TP nie moze byc dalej niz
    # MAX_RR * risk; risk = |entry - SL|. Bez tego maly SL (risk ~0,1 %)
    # daje RR 100+ mimo poprawnego limitu ATR.
    # UWAGA: przy `degenerate` ten limit KASOWALBY TP na sam entry (risk ~0),
    # wiec go pomijamy — taki wiersz i tak nie jest alertem (weak).
    max_rr = _num(cfg.get("max_rr"))
    if max_rr and s is not None and not degenerate and risk is not None:
        if risk > 0:
            cap = max_rr * risk
            for key in ("tp1", "tp2"):
                val = out[key]
                if val is None:
                    continue
                if abs(val - e) > cap + 1e-12:
                    out[key] = (e + cap) if not short else (e - cap)
                    out["clipped_tp"] = True
                    if WARN_TP_CLIPPED not in warnings:
                        warnings.append(WARN_TP_CLIPPED)
            t1, t2 = out["tp1"], out["tp2"]
    # drabina monotoniczna: TP2 musi byc DALEJ od entry niz TP1
    if t1 is not None and t2 is not None:
        if (not short and t2 <= t1) or (short and t2 >= t1):
            t2 = None

    if s is not None:
        if abs(s - e) / e > max_sl_pct + 1e-12:
            if WARN_SL_WIDE not in warnings:
                warnings.append(WARN_SL_WIDE)

    rr1 = rr2 = None
    if risk and risk > 0 and not degenerate:
        # `degenerate` -> RR niepoliczalne (ryzyko ~0): RR = None, a nie
        # astronomiczna wartosc. Node (sanitizeGeometryLevels) tak samo.
        if t1 is not None:
            rr1 = round(abs(t1 - e) / risk, 3)
        if t2 is not None:
            rr2 = round(abs(t2 - e) / risk, 3)

    min_rr = float(cfg.get("min_rr") or 1.0)
    # `degenerate` -> RR niepoliczalne/bez sensu: traktujemy jak "slaba
    # geometria" (T0, nie alert), a glodowa wartosc RR z kontekstu kasujemy.
    weak = bool(rr1 is not None and rr1 < min_rr) or degenerate
    out.update({"sl": s, "tp1": t1, "tp2": t2, "rr_tp1": rr1, "rr_tp2": rr2,
                "weak": weak, "degenerate": degenerate})
    return out


def check_trigger_side(direction, trigger, price, tf=None, cfg=None):
    """Trigger musi lezec po WLASCIWEJ stronie ceny rynkowej.

    LONG  — trigger (dystalny edge strefy popytu) <= cena: limit kupna
             ponizej rynku (cena musi zejsc do strefy).
    SHORT — trigger >= cena: limit sprzedazy powyzej rynku (cena musi wzejsc
             do strefy).
    Odwrotna strona = odwrocona geometria (dowod ZEC 1d SHORT: trigger
    663,94 przy cenie ~799 -> trigger jest poziomem wsparcia, dla shorta
    odwrocony). Taki setup NIE wychodzi ze stanu CZEKA i nie jest promowany
    do TOP — dostaje etykiete + degradacje tieru.
    Zwraca dict: ok, checked, reason.
    """
    cfg = cfg or load_config()
    if not cfg.get("trigger_side_check", True):
        return {"ok": True, "checked": False, "reason": None}
    t = _num(trigger)
    p = _num(price)
    if t is None or p is None or p <= 0:
        return {"ok": True, "checked": False, "reason": None}
    table = cfg.get("trigger_side_tol_pct") or {}
    key = str(tf or "").strip().lower()
    tol = _num(table.get(key))
    if tol is None:
        tol = _num(table.get("default"))
    if tol is None:
        tol = 3.0
    tol = tol / 100.0
    short = str(direction or "").strip().upper() == "SHORT"
    if short:
        ok = t >= p * (1.0 - tol)
        reason = ("SHORT: trigger %.8f ponizej ceny %.8f — odwrocona strona"
                  % (t, p))
    else:
        ok = t <= p * (1.0 + tol)
        reason = ("LONG: trigger %.8f powyzej ceny %.8f — odwrocona strona"
                  % (t, p))
    return {"ok": bool(ok), "checked": True, "reason": None if ok else reason}


def enforce_geom_tier(out):
    """Wymusza degradacje setupu przy slabszej/wrong-side geometrii.

    Wywolywane PO tym, jak caller nadpisuje `out["tier"]` (np. `ingest()`
    w run_observations.py ustawia tier z kandydata PO `build_context()`).
    Bez tego degradacja ustawiona przez sanity znikala i setup z RR < 1
    wracal do bramki paper.

    Kolejnosc: `slaba geometria` ma pierwszenstwo przed `zla strona
    triggera` (tak jak w `apply_to_observation_context`).
    """
    if not isinstance(out, dict):
        return out
    # `tier='PLAN'` = podglad TOP N (wiersz `kind='plan'`), nie alert.
    # Paper otwiera tylko `kind='alert' AND tier='T2'`, wiec podgladu nie
    # degradujemy — dostaje etykiete, ale zostaje podgladem.
    if out.get("tier") == "PLAN":
        return out
    if out.get("geom_weak"):
        out["tier"] = "T0"
        out["geom_label"] = LABEL_WEAK
    elif out.get("geom_trigger_side_invalid"):
        out["tier"] = "T0"
        out["geom_label"] = LABEL_SIDE
    return out


def apply_to_observation_context(out, cand=None, cfg=None):
    """Sanity geometrii dla `context_json` obserwacji (alerty i plany).

    Czyta geometria z `plan` (priorytet) albo z gory pola `out`, liczy sanity
    i zapisuje poprawione TP/SL + RR + ostrzezenia z powrotem do `out`
    (i do dicta `plan`, jesli jest).
    """
    cand = cand or {}
    plan = out.get("plan")
    plan = plan if isinstance(plan, dict) else None

    def pick(*vals):
        for v in vals:
            n = _num(v)
            if n is not None:
                return n
        return None

    p = plan or {}
    entry = pick(p.get("entry"), out.get("entry"))
    sl = pick(p.get("sl"), p.get("invalidation"), out.get("sl"))
    tp1 = pick(p.get("tp1"), out.get("tp1"), out.get("tp"))
    tp2 = pick(p.get("tp2"), out.get("tp2"))
    atr = pick(p.get("atr"), out.get("atr"))
    tf = cand.get("tf") or out.get("tf")
    direction = cand.get("direction") or out.get("direction") or "LONG"

    res = sanitize_geometry(tf, direction, entry, sl, tp1, tp2, atr, cfg=cfg)

    if plan is not None:
        if res["tp1"] is not None:
            plan["tp1"] = res["tp1"]
        if res["tp2"] is not None:
            plan["tp2"] = res["tp2"]
        elif "tp2" in plan:
            plan["tp2"] = None
        if res["sl"] is not None:
            plan["sl"] = res["sl"]
            if "invalidation" in plan:
                plan["invalidation"] = res["sl"]
    if res["tp1"] is not None:
        out["tp1"] = res["tp1"]
    if res["tp2"] is not None:
        out["tp2"] = res["tp2"]
    if res["sl"] is not None:
        out["sl"] = res["sl"]
    if res["rr_tp1"] is not None:
        out["rr"] = res["rr_tp1"]
        if plan is not None:
            plan["rr"] = res["rr_tp1"]
        if out.get("rr_at_trigger") is not None:
            out["rr_at_trigger"] = res["rr_tp1"]
    elif res.get("degenerate"):
        # entry == SL: RR niepoliczalne, a w kontekście siedzi stara wartosc
        # (bywa 7,8e13) — kasujemy ja, inaczej wiersz wyglada jak "super setup".
        out["rr"] = None
        if plan is not None:
            plan["rr"] = None
        out["rr_at_trigger"] = None
    if res["rr_tp2"] is not None:
        out["rr_tp2"] = res["rr_tp2"]

    # --- trigger po zlej stronie rynku (karta t_75f566f6, dowod ZEC) ----
    # Trigger liczony od CENY RYNKOWEJ chwili emisji (plan.price / levels.price),
    # nie od poziomu wskaznika. LONG: trigger <= cena; SHORT: trigger >= cena.
    price = pick(p.get("price"), out.get("price"))
    if price is None:
        lvs = out.get("levels")
        if isinstance(lvs, dict):
            price = pick(lvs.get("price"))
    trigger = pick(p.get("entry_trigger"), out.get("entry_trigger"))
    side_res = check_trigger_side(direction, trigger, price, tf=tf,
                                   cfg=cfg)
    res["trigger_side"] = side_res
    if side_res.get("checked") and not side_res.get("ok"):
        if WARN_TRIGGER_SIDE not in res["warnings"]:
            res["warnings"].append(WARN_TRIGGER_SIDE)
        out["geom_trigger_side_invalid"] = True
        out["geom_trigger_side_reason"] = side_res.get("reason")
        out["geom_label"] = LABEL_SIDE
        # setup NIE jest promowany do TOP (tier T0 = nie alert)
        if out.get("tier") != "PLAN":
            out["tier"] = "T0"

    w = out.get("geom_warnings")
    if not isinstance(w, list):
        w = []
    for x in res["warnings"]:
        if x not in w:
            w.append(x)
    out["geom_warnings"] = w
    out["geom_weak"] = bool(res["weak"])
    if res["weak"]:
        out["geom_label"] = LABEL_WEAK
        # Setup ze slabą geometria NIE jest alertem: tier T0 (paper go nie
        # otwiera), ale wiersz zostaje w bazie. Wyjatkiem jest wiersz planu
        # (tier='PLAN' = podglad TOP N) — ten zostaje planem.
        if out.get("tier") != "PLAN":
            out["tier"] = "T0"
    return res
