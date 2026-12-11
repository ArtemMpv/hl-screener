#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""plan_core.py — WARSTWA PLANU (obserwacja = plan warunkowy, nie sygnal).

Decyzja PM (25.11.2026):
  "nie wejscie teraz, tylko pokazywac gdzie bedzie optymalne wejscie
   w przyszlosci, jesli cena dostanie danej ceny" — na TF 1d / 3h / 1h.

Kazdy setup dostaje:
  entry_trigger  — poziom aktywacji (dystalny edge strefy)
  entry_limit    — poziom limitu po aktywacji (proksymalny edge strefy)
  invalidation   — zamkniecie poza sl_structural uniewaznia plan
  activation_cond— warunek slowy
  rr_at_trigger  — RR liczony OD TRIGGERA (nie od ceny biezacej)
  targets        — lista magnesow plynnosci TP1/TP2/TP3 (kolejne cele)

ZERO I/O — czysta logika (testowalna jednostkowo). I/O swiecek jest
w observations_sources.py, zapis w observations_db.py / run_observations.py.

NIE zmienia logiki detekcji ani progow silnikow — to warstwa prezentacji.
"""
import json

# ------------------------------------------------------------------ stany
# SUPERSEDED (C1) — wiersz starszy w grupie (token, tf, direction):
# istnieje nowsza obserwacja tej samej trójki. Wiersz zostaje w bazie
# (historia), ale UI go domyslnie ukrywa.
PLAN_STATES = ("CZEKA", "GOTOWE", "NIEAKTUALNE", "SUPERSEDED")

# ile barow od obserwacji plan wazny (TTL) oraz ile od BOS
TTL_BARS = 40
BOS_AGE_MAX = 40

# ------------------------------------------------- TTL -> BREAK EVEN (czas)
# Karta t_08dfd4d8 (decyzja PM Artem, 30.11.2026): „moze nie tyle zamykanie
# pozycji jest skazane, co przesuniecie stop losu do break even”.
# Po `BE_TIMEOUT_H` godzinach BEZ dotkniecia TP1 pozycja paper NIE jest
# zamykana — jej SL idzie na entry (BE) i zyje dalej:
#   * powrot ceny do entry -> zamkniecie z `exit_reason='be_timeout'`
#     (pnl = -koszty: prowizje + funding),
#   * dojscie do TP           -> normalne zamkniecie (`tp1`/`tp2`).
# Tryb wlacza wylacznie flaga srodowiskowa `TTL_BE_MODE=on` (domyslnie OFF:
# po TTL zamyka jak dotad, etykieta `ttl`).
#
# WARTOSC ZMIERZONA, NIE ZGADNIETA (30.11.2026) — rozklad `hold_h` tradow
# ZYSKOWNYCH, n=17 (16 zamknietych tradow LilBena z `lb.sqlite`, TF 2h —
# wszystkie 28 tradow zamknietych, 17 z `net_pct>0` — plus 1 zamknieta
# pozycja paper z `pnl_pct>0`):
#   mediana 6.0 h | p75 8.0 h | p90 14.0 h | max 34.0 h | srednia 7.35 h
#   buckety: <6h 7, 6-12h 7, 12-24h 2, 24-48h 1
# Bierzemy p75 = 8.0 h: 3/4 zyskownych tradow rozstrzyga sie w ciagu 8 h,
# wiec po 8 h bez TP1 pozycja jest realnie „zawieszona”, a nie „w trakcie”.
# Mediana (6 h) odcinalaby 1/4 zwyciezcow, ktore potrzebuja 6-8 h; p90 (14 h)
# i max (34 h) to juz ogony. 8 h to jednoczesnie 21x mniej niz TTL pozycji
# (`OC.ttl_hours('propozycja')` = 168 h), wiec BE dotyka tylko tych pozycji,
# ktore i tak nie dowiozly TP w racjonalnym czasie.
BE_TIMEOUT_H = 8.0

# minimalne RR od triggera — TYLKO informacja (rr_at_trigger)
MIN_RR_READY = 2.5

# C3: minimalne RR liczone OD ENTRY_LIMIT (realne wejscie) do stanu GOTOWE.
# R4 OFF (decyzja PM Artem, 30.11.2026, wariant (a), karta t_b4092a70):
# dolna granica RR w bramce paper USUNIETA — 2.0 -> 0.0. Podstawa pomiarowa:
# Z8 (karta t_8655374b, 123 736 wierszy, forward 72 h) — prog RR >= 2.0
# POGARSZAL wynik (E[R]/trade -0.195 +/-0.043 R z bramka vs -0.042 +/-0.011 R
# bez bramki) i odrzucal 44 % alertow T2. Kod bramki zostaje jako NO-OP, zeby
# powrot byl zmiana jednej cyfry. Twardy sanity guard (RR <= 0 / geometria
# niespojna -> odrzucenie, powody `rr_malformed` / `geometria niespojna`)
# dziala niezaleznie od tej stalej — to ochrona przed smieciem, nie prog jakosci.
MIN_RR_ENTRY = 0.0

# C3: pasmo retracementu (retr_depth) w ktorym geometria jest spojna
RETRACE_BAND = (0.45, 0.85)

# C3: fraza w `missing` oznaczajaca niespojna geometrie
GEOMETRY_BAD = "geometria niespojna"

# Z4 (decyzja PAPER-T2 30.11.2026): stan SILNIKA -> slownik planu.
# `plan_log` silnika ichimoku_rsi i plany Lil Bena podaja `state='WAIT'`
# (setup czeka na aktywacje), a `PLAN_STATES` zna tylko CZEKA/GOTOWE/
# NIEAKTUALNE/SUPERSEDED. Bez mapowania 'WAIT' przeciekalo do GORNEGO
# `context_json.plan_state` (API/UI: observationsRoutes.js) — 60 wierszy
# na produkcji 30.11.2026. Stan silnika zostaje w `ctx.plan.state`.
ENGINE_STATE_MAP = {"WAIT": "CZEKA"}


def normalize_state(state):
    """Mapuje stan silnika na wartosc ze slownika `PLAN_STATES`.

    * `None` -> `None` (brak planu zostaje brakiem planu),
    * stan silnika z `ENGINE_STATE_MAP` ('WAIT') -> stan planu ('CZEKA'),
    * wartosc juz ze slownika przechodzi bez zmian,
    * nieznana wartosc przechodzi bez zmian (kompatybilnosc wsteczna:
      nie kasujemy danych, ktorych nie znamy).
    """
    if state is None:
        return None
    s = str(state).strip()
    if not s:
        return None
    if s in PLAN_STATES:
        return s
    return ENGINE_STATE_MAP.get(s, s)


# parametry wykrywania magnesow plynnosci (A1b)
SWING_LOOKBACK = 40        # swingi z ostatnich N barow
HIST_WINDOW = 500          # okno historii dla poziomow historycznych
HIST_TOL = 0.012           # tolerancja klastrowania 1,2 %
HIST_MIN_TOUCHES = 5       # minimalna liczba dotkniec poziomu
MAX_TARGETS = 3            # TP1 / TP2 / TP3
MIN_DIST_PCT = 3.0         # TP1 musi byc >= 3% od triggera (magnes, nie szum
                          # wewnatrz strefy POI). Bez tego BTC 1d daje
                          # rr_at_trigger = 0,824 zamiast 2,235.
MAGNET_WINDOW = 120        # okno magnesow plynnosci (barow)


def _num(x):
    try:
        if x is None:
            return None
        f = float(x)
        return f if f == f else None          # odfiltruj NaN
    except (TypeError, ValueError):
        return None


def _fmt(x):
    """Format ceny do tekstu (bez miejsc dziesietnych dla duzych kwot)."""
    v = _num(x)
    if v is None:
        return "?"
    if abs(v) >= 100:
        return str(int(round(v)))
    return ("%.2f" % v).rstrip("0").rstrip(".")


# ------------------------------------------------------------- poziomy planu
def plan_levels(direction, distal, proximal, sl, price=None):
    """Poziomy planu z geometrii strefy POI.

    direction : LONG / SHORT
    distal    : dystalny edge strefy (lb_context.ctx['distal'])
    proximal  : proksymalny edge strefy (lb_context.ctx['prox'])
    sl        : sl_structural (buffer ATR od dystalu)
    price     : cena biezaca (do dist_to_trigger_pct), opcjonalna

    Kierunek rozgrywa geometrie strefy:
      LONG  — strefa pod cena (demand): trigger = dystal (dolny edge),
              triggerem jest spadek ceny do dolu strefy; limit = proksymal
              (gorny edge strefy) — zamkniecie powyzej niego potwierdza odbicie.
      SHORT — strefa nad cena (supply): trigger = dystal (gorny edge),
              triggerem jest wzrost ceny do gory strefy; limit = proksymal
              (dolny edge strefy) — zamkniecie pod nim potwierdza odbicie.

    Zwraca dict: entry_trigger, entry_limit, invalidation, activation_cond,
                 dist_to_trigger_pct (+ sl/sl_source dla audytu).
    """
    d, p, s = _num(distal), _num(proximal), _num(sl)
    out = {"entry_trigger": None, "entry_limit": None, "invalidation": None,
           "activation_cond": None, "dist_to_trigger_pct": None,
           "sl": s, "sl_source": "sl_structural"}
    if d is None or p is None:
        return out
    lg = str(direction).upper() == "LONG"
    out["entry_trigger"] = d
    out["entry_limit"] = p
    out["invalidation"] = s
    if lg:
        out["activation_cond"] = ("sweep pod %s + close nad %s"
                                   % (_fmt(d), _fmt(p)))
    else:
        out["activation_cond"] = ("sweep nad %s + close pod %s"
                                   % (_fmt(d), _fmt(p)))
    px = _num(price)
    if px and px > 0:
        out["dist_to_trigger_pct"] = round((d - px) / px * 100.0, 3)
    return out


def rr_from_trigger(direction, entry_trigger, sl, target):
    """RR liczony OD TRIGGERA (A3).

    rr = |target - entry_trigger| / |entry_trigger - SL|

    To jest realne RR — tam faktycznie wchodzimy. RR liczony od ceny
    biezacej/proximal jest geometrycznym szumem i odrzuca realne setupy.
    """
    t, s, tp = _num(entry_trigger), _num(sl), _num(target)
    if t is None or s is None or tp is None:
        return None
    risk = abs(t - s)
    if risk <= 0:
        return None
    return round(abs(tp - t) / risk, 3)


def rr_from_entry(entry_limit, sl, target):
    """RR liczony OD ENTRY_LIMIT (C3) — realne wejscie.

    rr_entry = |TP1 - entry_limit| / |entry_limit - SL|

    Trigger to tylko aktywacja; realnie wchodzimy limitem przy proksymalnym
    edge strefy. Dla BNB #817: |575,79 - 561,73| / |561,73 - 552,31| = 1,49
    (a nie 6,95 jak RR od triggera).
    """
    l, s, tp = _num(entry_limit), _num(sl), _num(target)
    if l is None or s is None or tp is None:
        return None
    risk = abs(l - s)
    if risk <= 0:
        return None
    return round(abs(tp - l) / risk, 3)


RETRACE_LOOKBACK_BARS = 40      # okno struktury dla przeliczenia strefy


def trigger_stale(direction, trigger, price):
    """Plan, ktorego trigger lezy po ZLEJ stronie ceny, opisuje setup miniony.

    SHORT: trigger musi lezec POWYZEJ ceny (czekamy na wzrost do strefy).
    LONG : trigger musi lezec PONIZEJ ceny (czekamy na spadek do strefy).
    Trigger rowny cenie uznajemy za aktywny (tolerancja 0).

    Artem 02.12.2026 (CASHCAT/MEGA/kNEIRO/UNI/BOME): 298 z 716 planow
    w run 91 stalo w WAIT z triggerem po zlej stronie.
    """
    t, p = _num(trigger), _num(price)
    if t is None or p is None or p <= 0:
        return False
    if str(direction).upper() == "SHORT":
        return t <= p
    return t >= p


def recompute_zone(direction, ctx, bars):
    """Przelicza strefe POI od nowa z ostatnich barow (decyzja: przeliczac od nowa).

    Bierze realny swing z okna RETRACE_LOOKBACK_BARS i buduje spojna trojke:
      LONG : distal = swing low, proximal = low + atr, sl = low - atr
      SHORT: distal = swing high, proximal = high - atr, sl = high + atr

    Zwraca dict albo None gdy brak swiec. Nie mutuje `ctx`.
    """
    bars = bars or []
    if len(bars) < 5:
        return None
    atr = _num(ctx.get("atr"))
    if atr is None or atr <= 0:
        hi0 = max(float(b[2]) for b in bars)
        lo0 = min(float(b[3]) for b in bars)
        atr = (hi0 - lo0) / max(len(bars), 1) * 2.0
        if atr <= 0:
            return None
    win = bars[-RETRACE_LOOKBACK_BARS:]
    hi = max(float(b[2]) for b in win)
    lo = min(float(b[3]) for b in win)
    if str(direction).upper() == "LONG":
        distal, proximal, sl = lo, lo + atr, lo - atr
    else:
        distal, proximal, sl = hi, hi - atr, hi + atr
    return {"distal": distal, "proximal": proximal, "sl": sl,
            "atr": atr, "zone_source": "recomputed"}


def entry_in_zone(direction, entry, distal, proximal):
    """Czy entry lezy wewnatrz strefy [distal, proximal]."""
    e, d, p = _num(entry), _num(distal), _num(proximal)
    if None in (e, d, p):
        return False
    return min(d, p) <= e <= max(d, p)


def retr_depth(direction, entry, distal, proximal):
    """Retracement entry wewnatrz strefy, 0 = distal, 1 = proximal."""
    e, d, p = _num(entry), _num(distal), _num(proximal)
    if None in (e, d, p) or abs(p - d) < 1e-12:
        return None
    return (e - d) / (p - d)


def geometry_blockers(ctx):
    """C3: lista powodow blokujacych GOTOWE (geometria niespojna).

    Zrodla (w kolejnosci waznosci):
      1) `missing` — fraza "geometria niespojna" (RR strukturalne
         niepoliczalne) lub "poza pasmem" z KONKRETNA wartoscia
         (retracement poza 0,45-0,85);
      2) pole `retrace` — poza pasmem 0,45-0,85 (gdy `missing` tego
         nie opisuje).

    BRAK retracementu NIE BLOKUJE (wymog C3): wpis "retracement brak
    poza pasmem ..." w `missing` nie jest powodem blokady.

    Zwraca liste stringow (pusta = geometria OK).
    """
    ctx = ctx or {}
    out = []
    missing = ctx.get("missing") or []
    if isinstance(missing, str):
        missing = [missing]
    retr_reported = False
    for m in missing:
        s = str(m or "")
        if not s:
            continue
        if GEOMETRY_BAD in s:
            out.append(s)
        elif "poza pasmem" in s and "brak" not in s:
            out.append(s)
            retr_reported = True
    retr = _num(ctx.get("retrace"))
    if retr is not None and not retr_reported:
        lo, hi = RETRACE_BAND
        if not (lo <= retr <= hi):
            out.append("retracement %.2f poza pasmem %.2f-%.2f"
                       % (retr, lo, hi))
    return out


# ------------------------------------------------------- magnesy plynnosci
def swing_levels(bars, lookback=SWING_LOOKBACK):
    """Swing highs/lows z ostatnich `lookback` barow.

    swing low  : low  < low[s-1]  i low  < low[s+1]
    swing high : high > high[s-1] i high > high[s+1]

    bars: lista [ts, o, h, l, c, v] rosnaco po ts.
    Zwraca liste dict {price, kind: 'swing', side: 'low'|'high'}.
    """
    out = []
    if not bars:
        return out
    n = len(bars)
    if n < 3:
        return out
    start = max(1, n - int(lookback))
    for i in range(start, n - 1):
        prev, cur, nxt = bars[i - 1], bars[i], bars[i + 1]
        try:
            if cur[3] < prev[3] and cur[3] < nxt[3]:
                out.append({"price": float(cur[3]), "kind": "swing",
                            "side": "low"})
            if cur[2] > prev[2] and cur[2] > nxt[2]:
                out.append({"price": float(cur[2]), "kind": "swing",
                            "side": "high"})
        except (IndexError, TypeError):
            continue
    return out


def _touch_count(bars, level, tol):
    """Ile barow 'przetramialo' poziom (low <= level*(1+tol) i high >= level*(1-tol))."""
    n = 0
    for b in bars:
        try:
            lo, hi = float(b[3]), float(b[2])
        except (IndexError, TypeError):
            continue
        if lo <= level * (1.0 + tol) and hi >= level * (1.0 - tol):
            n += 1
    return n


def historical_levels(bars, side="low", window=HIST_WINDOW, tol=HIST_TOL,
                      min_touches=HIST_MIN_TOUCHES):
    """Poziomy historyczne — klastry low/high z tolerancja 1,2 % i >= 5 dotkniec.

    side: 'low'  (magnesy pod cena — cele dla SHORT)
          'high' (magnesy nad cena — cele dla LONG)
    Zwraca liste dict {price, kind: 'historical', side, touches}.
    """
    out = []
    if not bars:
        return out
    win = bars[-int(window):] if len(bars) > window else list(bars)
    col = 3 if side == "low" else 2
    vals = []
    for b in win:
        try:
            vals.append(float(b[col]))
        except (IndexError, TypeError):
            continue
    if not vals:
        return out
    vals.sort()
    clusters = []
    cur = [vals[0]]
    for v in vals[1:]:
        ref = cur[-1]
        if abs(v - ref) <= ref * tol:
            cur.append(v)
        else:
            clusters.append(cur)
            cur = [v]
    clusters.append(cur)
    for cl in clusters:
        if len(cl) < 2:
            continue
        lvl = sorted(cl)[len(cl) // 2]
        touches = _touch_count(win, lvl, tol)
        if touches >= min_touches:
            out.append({"price": round(lvl, 8), "kind": "historical",
                        "side": side, "touches": touches})
    return out


def find_magnets(bars, direction, entry_trigger, sl, structural_tp=None,
                  max_targets=MAX_TARGETS, min_dist_pct=MIN_DIST_PCT,
                  window=MAGNET_WINDOW):
    """Lista magnesow plynnosci TP1/TP2/TP3 w kierunku trade'a.

    Kierunek: SHORT -> cele POD triggerem (swing lows / poziomy historyczne
    od lows), LONG -> cele NAD triggerem (swing highs / highs).

    source: 'swing' | 'historical' | 'structural'
    Zwraca liste dict {price, label, source, dist_pct, rr, touches?}.
    Sort po odleglosci od triggera (najblizszy = TP1).
    """
    t = _num(entry_trigger)
    s = _num(sl)
    if t is None:
        return []
    lg = str(direction).upper() == "LONG"
    side = "high" if lg else "low"
    cands = []
    seen = []

    def _add(price, source, touches=None):
        v = _num(price)
        if v is None or v <= 0:
            return
        if lg and v <= t:
            return                      # musi byc NAD triggerem
        if (not lg) and v >= t:
            return                      # musi byc POD triggerem
        for q in seen:                 # dedupe wg tolerancji 0,3 %
            if abs(v - q) <= max(q, 1e-9) * 0.003:
                return
        seen.append(v)
        cands.append({"price": v, "source": source, "touches": touches})

    for b in swing_levels(bars, lookback=window):
        if b["side"] != side:
            continue
        _add(b["price"], "swing")
    for b in historical_levels(bars, side=side, window=window):
        _add(b["price"], "historical", b.get("touches"))
    if structural_tp is not None:
        _add(structural_tp, "structural")

    # sort po odleglosci od triggera, ALE z minimalnym odsunieciem:
    # poziom blizej niz min_dist_pct od triggera to szum wewnatrz strefy
    # POI, a nie magnes plynnosci. Bez tego filtra TP1 = 63818 dla BTC 1d
    # i rr_at_trigger = 0,824 (defekt "RR 0,85" zamiast 2,3).
    def _far_enough(c):
        return abs(c["price"] - t) / t * 100.0 >= min_dist_pct

    far = [c for c in cands if _far_enough(c)]
    if far:
        cands = far
    cands.sort(key=lambda c: abs(c["price"] - t))
    out = []
    for i, c in enumerate(cands[:int(max_targets)]):
        rr = rr_from_trigger(direction, t, s, c["price"])
        out.append({
            "price": round(c["price"], 8),
            "label": "TP%d" % (i + 1),
            "source": c["source"],
            "dist_pct": round((c["price"] - t) / t * 100.0, 3),
            "rr": rr,
            "touches": c.get("touches"),
        })
    return out


# ------------------------------------------------------------- budowa planu
def build_plan(direction, ctx, bars=None, price=None, tf=None,
               min_rr=MIN_RR_READY):
    """Buduje komplet pol planu z kontekstu strukturalnego + swiec.

    ctx: dict kontekstu (jak w observations.context_json) — wymagane:
         distal, proximal, sl, tp (opcjonalnie), sweep, bos_age, stage.
    bars: swiece TF planu (do magnesow); brak -> brak targets.
    price: cena biezaca (do dist_to_trigger_pct).
    tf:   TF planu (1d / 3h / 1h) -> plan_tf.

    Zwraca dict pol planu (bez plan_state — to osobny krok, patrz A2).
    """
    ctx = ctx or {}
    lv = plan_levels(direction, ctx.get("distal"), ctx.get("proximal"),
                     ctx.get("sl"), price=price)
    t = lv.get("entry_trigger")
    s = lv.get("sl")
    targets = find_magnets(bars or [], direction, t, s,
                            structural_tp=ctx.get("tp"))
    rr_tr = targets[0]["rr"] if targets else None
    if rr_tr is None:
        rr_tr = rr_from_trigger(direction, t, s, ctx.get("tp"))
    # C3: RR od REALNEGO wejscia (entry_limit), nie od triggera.
    tp1 = targets[0]["price"] if targets else ctx.get("tp")
    rr_en = rr_from_entry(lv.get("entry_limit"), s, tp1)
    plan = {
        "entry_trigger": lv.get("entry_trigger"),
        "entry_limit": lv.get("entry_limit"),
        "invalidation": lv.get("invalidation"),
        "activation_cond": lv.get("activation_cond"),
        "rr_at_trigger": rr_tr,
        "rr_entry": rr_en,
        "plan_tf": tf,
        "dist_to_trigger_pct": lv.get("dist_to_trigger_pct"),
        "targets": targets,
    }
    return plan


def plan_state(direction, ctx, bars=None, price=None, min_rr=MIN_RR_READY,
               min_rr_entry=MIN_RR_ENTRY):
    """Stan planu (A2 + C3): CZEKA / GOTOWE / NIEAKTUALNE.

    CZEKA:       struktura w etapie {4,5} i cena nie dotarla do triggera
    GOTOWE:      cena dotarla do triggera + sweep + geometria spojna
                 + RR od ENTRY_LIMIT >= min_rr_entry
    NIEAKTUALNE: close poza invalidation ALBO bars_since_bos > 40
                 ALBO TTL 40 barow od obserwacji

    C3: `rr_at_trigger` zostaje jako informacja, ale do decyzji uzywamy
    `rr_entry` (RR liczone od entry_limit — tam realnie wchodzimy).
    Geometria: retracement w pasmie 0,45-0,85 oraz brak frazy
    "geometria niespojna" w `missing`.

    Zwraca (state, reason).
    """
    ctx = ctx or {}
    t = _num(ctx.get("entry_trigger"))
    inval = _num(ctx.get("invalidation"))
    rr = _num(ctx.get("rr_at_trigger"))
    stage = ctx.get("stage")
    try:
        stage = int(stage)
    except (TypeError, ValueError):
        stage = 0
    bos_age = _num(ctx.get("bos_age"))
    lg = str(direction).upper() == "LONG"

    # 1) NIEAKTUALNE — close poza invalidation
    if inval is not None and bars:
        last = bars[-1]
        try:
            cl = float(last[4])
        except (IndexError, TypeError):
            cl = None
        if cl is not None:
            if lg and cl < inval:
                return "NIEAKTUALNE", "close %.2f ponizej invalidacji %.2f" % (cl, inval)
            if (not lg) and cl > inval:
                return "NIEAKTUALNE", "close %.2f powyzej invalidacji %.2f" % (cl, inval)
    # 2) NIEAKTUALNE — wiek BOS
    if bos_age is not None and bos_age > BOS_AGE_MAX:
        return "NIEAKTUALNE", "wiek BOS %d barow > %d" % (
            int(float(bos_age)), BOS_AGE_MAX)

    # --- karta t_75f566f6: trigger po zlej stronie rynku -----------------
    # LONG: trigger (limit kupna) musi lezec PONIZEJ ceny; SHORT: trigger
    # (limit sprzedazy) musi lezec POWYZEJ ceny. Walidacja od CENY RYNKOWEJ
    # z chwili emisji (plan.price), nie od poziomu wskaznika. Naruszenie =
    # odwrocona geometria (dowod ZEC 1d SHORT) — setup NIE wychodzi ze
    # stanu CZEKA (nie jest GOTOWE) i nie jest promowany do TOP.
    em_price = None
    _pl = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else None
    if _pl:
        em_price = _num(_pl.get("price"))
    if em_price is None:
        em_price = _num(ctx.get("price"))
    if em_price is None:
        em_price = price
    if t is not None and em_price is not None and em_price > 0:
        # Artem 02.12.2026: odwrocona geometria NIE zostaje w CZEKA.
        # W CZEKA plan byl widoczny jako "czekajacy setup" i wracal do TOP
        # przy kazdym przebiegu — 298 z 716 planow (41,6%) w run 91.
        # Teraz: NIEAKTUALNE + powod `trigger_odwrocony`, wiec plan wypada
        # z obiegu i nie jest promowany. Naprawa zrodla = przeliczenie strefy
        # (`recompute_zone`), ktore robi warstwa plan_apply.
        if lg and t > em_price:
            return "NIEAKTUALNE", ("trigger_odwrocony: %.2f powyzej ceny %.2f "
                                   "(LONG: trigger musi byc ponizej rynku)"
                                   % (t, em_price))
        if (not lg) and t < em_price:
            return "NIEAKTUALNE", ("trigger_odwrocony: %.2f ponizej ceny %.2f "
                                   "(SHORT: trigger musi byc powyzej rynku)"
                                   % (t, em_price))

    # 3) czy cena dotarla do triggera (od obserwacji)
    touched = False
    if t is not None and bars:
        for b in bars:
            try:
                hi, lo = float(b[2]), float(b[3])
            except (IndexError, TypeError):
                continue
            if lg and lo <= t:
                touched = True
                break
            if (not lg) and hi >= t:
                touched = True
                break

    if touched:
        # C3: geometria niespojna blokuje GOTOWE (niezaleznie od RR)
        blockers = geometry_blockers(ctx)
        if blockers:
            return "CZEKA", "; ".join(blockers)
        sweep = bool(ctx.get("sweep"))
        if not sweep:
            return "CZEKA", "cena dotarla do triggera, ale brak sweep"
        # C3: RR od entry_limit (realne wejscie) — decyzja
        rr_en = _num(ctx.get("rr_entry"))
        if rr_en is None:
            return "CZEKA", "cena dotarla do triggera + sweep, ale brak RR od entry_limit"
        if rr_en < min_rr_entry:
            return "CZEKA", "cena dotarla do triggera + sweep, ale RR od entry %.2f < %.2f" % (
                rr_en, min_rr_entry)
        return "GOTOWE", "cena dotarla do triggera + sweep + RR(entry) %.2f" % rr_en

    # 4) nie dotarla -> CZEKA tylko dla struktur 4/5
    if stage in (4, 5):
        return "CZEKA", "czeka na cene %s" % _fmt(t)
    return "CZEKA", "stage %s — plan bez stanu aktywacji" % stage


def apply_plan(ctx, plan, state=None):
    """Wpisuje pola planu do context_json (in-place, zwraca ten sam dict)."""
    if not isinstance(ctx, dict):
        ctx = {}
    ctx.update(plan or {})
    if state:
        ctx["plan_state"] = state
    return ctx


def dump_plan(ctx):
    """Mini-podsumowanie planu do logu/backfillu."""
    if not isinstance(ctx, dict):
        return ""
    return json.dumps({
        "entry_trigger": ctx.get("entry_trigger"),
        "entry_limit": ctx.get("entry_limit"),
        "invalidation": ctx.get("invalidation"),
        "rr_at_trigger": ctx.get("rr_at_trigger"),
        "plan_state": ctx.get("plan_state"),
        "plan_tf": ctx.get("plan_tf"),
        "targets": [(t.get("label"), t.get("price"), t.get("source"),
                     t.get("rr")) for t in (ctx.get("targets") or [])],
    }, ensure_ascii=False)
