#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""observations_core.py — czysta logika OBSERWACJE (SPEC-OBSERWACJE-FEED).

Zero I/O, zero stanu — wszystko funkcjami, zeby dalo sie testowac jednostkowo.

  - resolve_outcome(...)      — rozliczenie automatyczne (§4): tp/sl/invalidacja/
                                wygasla_ttl/nierozstrzygnieta
  - geometry(direction, ctx)  — czy wiersz ma kompletna, spojna geometrie
                                (entry/sl/tp); bez niej wynik = brak_geometrii
  - outcome_r(...)            — R od entry dla propozycji
  - dedup_key(...)            — klucz deduplikacji (token, tf, direction, stage)
  - should_create(...)        — deduplikacja + cooldown (§3 zakres 3)
  - validate_tags(...)        — etykiety komentarzy (§3)
  - aggregate_report(...)     — raport kalibracyjny (§5/§7)

Kontrakt danych (wiersz obserwacji):
  ts            ms UTC (moment utworzenia)
  token, tf, direction
  stage         1..6
  kind          struktura (3-4) | propozycja (5-6) | alert | kontekst | notatka_pm
  context_json  dict z: zone_low, zone_high, width_atr, unmitigated, sweep,
                retrace, bos_age, htf, entry, sl, tp, rr, missing, variant
"""
import json

# ---------------------------------------------------------------- etykiety (§3)
VALID_TAGS = (
    "zgadzam_sie",
    "nie_zgadzam_sie",
    "za_plytko",
    "za_pozno",
    "inny_kierunek",
    "czekam_na_sweep",
    "czekam_na_close",
    "zamknij",
    "do_obserwacji",
)

# ---------------------------------------------------------------- statusy (§1)
VALID_STATUS = ("nowa", "obejrzana", "skomentowana", "zaakceptowana",
                "odrzucona", "wygasla")
# `plan` = zwierciadlo TOP 10 planow z `plan_log` silnika ichimoku_rsi
# (karta t_57cc50d2). Wiersz podgladowy: bez rozliczania, bez paper.
VALID_KIND = ("struktura", "propozycja", "alert", "kontekst", "notatka_pm", "plan")
# Karta t_0773d98e: `brak_geometrii` = wiersz NIE MA kompletnej, spojnej
# geometrii (entry/sl/tp), wiec nie da sie go rozliczyc cenowo. To NIE jest
# wynik i NIE jest przegrana — to brak poziomow (dawniej wpadalo w
# `invalidacja`/`wygasla_ttl` i psulo statystyke).
VALID_OUTCOME = ("tp", "sl", "invalidacja", "wygasla_ttl", "nierozstrzygnieta",
                 "brak_geometrii")
VALID_SOURCE = ("engine", "bill", "pm")

# Szybkie akcje UI (§6) -> status w observations
QUICK_ACTIONS = {
    "obejrzane": "obejrzana",
    "zaakceptowana": "zaakceptowana",
    "odrzucona": "odrzucona",
    "wygasla": "wygasla",
}

TTL_BARS = 40          # §4 — wygasla_ttl po 40 barach bez rozstrzygniecia
COOLDOWN_H = 6.0       # cooldown deduplikacji (godziny) — lista nie pucha

# TTL W GODZINACH, per typ obserwacji (karta t_b9bdc077 §3).
# TTL_BARS liczy sie w barach TF, wiec dla TF 4h/1d "40 barow" to 6-40 dni —
# obserwacja wisiala jako 'nowa' tygodniami. Ten TTL jest jawny i liczony od
# ts obserwacji, niezaleznie od TF.
TTL_HOURS = {
    "struktura": 96.0,     # 4 dni
    "propozycja": 168.0,   # 7 dni
    "alert": 48.0,         # 2 dni
    "kontekst": 72.0,      # 3 dni
    # plan z `plan_log` jest odswiezany co godzine nowym `plan_ts`; stary wpis
    # po dobie jest juz nieaktualny (karta t_57cc50d2).
    "plan": 24.0,
}
TTL_HOURS_DEFAULT = 96.0

# Karta t_e0044da5 (`1w` ginie w pipeline): TTL w godzinach jest dobrany do
# swiecy ~1d. Dla TF o dluzszej swiecy (1w = 168 h) ten sam TTL konczyl
# obserwacje PRZED zamknieciem pierwszej swiecy tego TF — wiersz dostawal
# `wygasla_ttl` bez zadnej szansy na rozliczenie.
# Skala WYDŁUZA zegar tylko dla 1w i tylko dla obserwacji ROZLICZANYCH —
# dla 15m/30m/1h/2h/3h/4h/8h/1d zwraca 1.0, wiec ich TTL jest bit w bit
# taki sam jak przed zmiana. Wiersze `plan` (podglad TOP 10) maja wlasny
# zegar 24 h odswiezany co godzine — ich skala zostaje 1.0.
TTL_HOURS_TF_SCALE = {"1w": 7.0}
TTL_TF_SCALE_SKIP = ("plan",)


def ttl_tf_scale(kind, tf):
    """Mnoznik TTL dla TF: 1.0 dla wszystkiego poza swiecami tygodniowymi."""
    if str(kind or "").strip() in TTL_TF_SCALE_SKIP:
        return 1.0
    return TTL_HOURS_TF_SCALE.get(str(tf or "").strip().lower(), 1.0)


def ttl_hours(kind, tf=None):
    """TTL w godzinach dla typu obserwacji (nieznany typ -> domyslny).

    `tf` (opcjonalny) rozszerza zegar dla TF dluzszych niz 1d — patrz
    TTL_HOURS_TF_SCALE. Bez `tf` zachowanie jest identyczne jak dotad.
    """
    base = TTL_HOURS.get(str(kind or "").strip(), TTL_HOURS_DEFAULT)
    return base * ttl_tf_scale(kind, tf)


def ttl_expired(kind, obs_ts, now_ms, tf=None):
    """True gdy obserwacja przekroczyla TTL swojego typu (w godzinach)."""
    try:
        ts = int(obs_ts)
    except (TypeError, ValueError):
        return False
    if ts <= 0:
        return False
    return (int(now_ms) - ts) > ttl_hours(kind, tf) * 3600_000

DEFAULT_KIND_BY_STAGE = {3: "struktura", 4: "struktura",
                         5: "propozycja", 6: "propozycja"}


# ---------------------------------------------------------------- etykiety
def validate_tags(tags):
    """Zwraca (lista_poprawnych, lista_nieznanych). Nieznane sa cicho pomijane
    przez API, ale raportowane — zeby PM widzial literowke w interfejsie."""
    out, bad = [], []
    for t in (tags or []):
        if t is None:
            continue
        t = str(t).strip()
        if not t:
            continue
        if t in VALID_TAGS:
            if t not in out:
                out.append(t)
        else:
            bad.append(t)
    return out, bad


def validate_status(status):
    s = str(status or "").strip()
    return (s, s in VALID_STATUS)


def validate_kind(kind):
    k = str(kind or "").strip()
    return (k, k in VALID_KIND)


def validate_outcome(outcome):
    o = str(outcome or "").strip()
    return (o, o in VALID_OUTCOME)


def kind_for_stage(stage):
    """§2: etap 3-4 -> struktura, 5-6 -> propozycja."""
    try:
        s = int(stage)
    except (TypeError, ValueError):
        return "struktura"
    return DEFAULT_KIND_BY_STAGE.get(s, "struktura")


def quick_action_status(action):
    """Mapuje szybka akcje UI (§6) na status; None gdy nieznana."""
    return QUICK_ACTIONS.get(str(action or "").strip())


# ---------------------------------------------------------------- deduplikacja
def dedup_key(token, tf, direction, stage):
    return (str(token).upper(), str(tf), str(direction).upper(), int(stage))


def should_create(existing, now_ts, cooldown_h=COOLDOWN_H):
    """existing: lista wierszy obserwacji o tym samym kluczu dedup
    (token, tf, direction, stage) — najnowsze pierwsze.

    Zwraca (True/False, powod).
    Zasada: istniejaca, nierozliczona obserwacja blokuje nowa (to ta sama
    obserwacja w trakcie). Rozwiazana obserwacja blokuje nowa przez cooldown
    (domyslnie 6h) — potem mozna zapisac kolejna.
    """
    if not existing:
        return True, "brak poprzedniej"
    last = max(existing, key=lambda r: r.get("ts") or 0)
    last_ts = last.get("ts") or 0
    if not last.get("outcome"):
        return False, "istnieje nierozliczona (ts=%s)" % last_ts
    age_h = (now_ts - last_ts) / 3600000.0
    if age_h < cooldown_h:
        return False, "cooldown %.1fh < %.1fh" % (age_h, cooldown_h)
    return True, "po cooldown %.1fh" % age_h


def should_create_setup(existing, now_ts, stage, cooldown_h=COOLDOWN_H):
    """C1: deduplikacja setupu per (token, tf, direction) — BEZ etapu.

    existing: wiersze tej samej trojki (ODB.same_setup), nowsze pierwsze.
    Jedna AKTYWNA obserwacja na trojke:
      * brak wierszy                      -> tworz,
      * najnowszy NIEROZLICZONY:
          - nowy etap WYZSZY niz zapisany -> tworz (setup awansowal,
            starszy wiersz dostanie SUPERSEDED),
          - etap <= zapisany              -> NIE (ten sam setup — duplikat),
      * najnowszy ROZLICZONY              -> cooldown od jego ts.

    Zwraca (True/False, powod).
    """
    if not existing:
        return True, "brak poprzedniej"
    last = max(existing, key=lambda r: ((r.get("ts") or 0), (r.get("id") or 0)))
    last_ts = last.get("ts") or 0
    st_old = last.get("stage")
    try:
        st_old = int(st_old or 0)
    except (TypeError, ValueError):
        st_old = 0
    try:
        st_new = int(stage or 0)
    except (TypeError, ValueError):
        st_new = 0
    if not last.get("outcome"):
        if st_new > st_old:
            return True, ("awans etapu %d -> %d (zastapi #%s)"
                          % (st_old, st_new, last.get("id")))
        return False, ("istnieje nierozliczona #%s (etap %d, ts=%s) — ten sam setup"
                       % (last.get("id"), st_old, last_ts))
    age_h = (now_ts - last_ts) / 3600000.0
    if age_h < cooldown_h:
        return False, "cooldown %.1fh < %.1fh" % (age_h, cooldown_h)
    return True, "po cooldown %.1fh" % age_h


# ---------------------------------------------------------------- rozliczenie
def _num(x):
    try:
        if x is None:
            return None
        f = float(x)
        return f if f == f else None   # odfiltruj NaN
    except (TypeError, ValueError):
        return None


def outcome_r(direction, entry, sl, price):
    """R zrealizowane od entry (dla propozycji). direction: LONG/SHORT."""
    e, s, p = _num(entry), _num(sl), _num(price)
    if e is None or s is None or p is None:
        return None
    risk = abs(e - s)
    if risk <= 0:
        return None
    d = 1.0 if str(direction).upper() == "LONG" else -1.0
    return round((p - e) * d / risk, 3)


# ------------------------------------------------------------- geometria wiersza
# Karta t_0773d98e: JEDNO miejsce, ktore odpowiada na pytanie "czy z tego wiersza
# da sie w ogole policzyc wynik". Wczesniej decydowal o tym `kind`
# (struktura => levels_active=False), wiec wiersz ze zdrowymi poziomami nie mogl
# trafic TP, a wiersz BEZ poziomow liczyl sie jako `invalidacja`. Teraz decyduje
# GEOMETRIA, nie etykieta rodzaju.
GEOM_FIELDS = ("entry", "sl", "tp")


def geometry(direction, ctx):
    """Kompletna i spojna geometria wiersza (entry / sl / tp).

    Wejscie: `ctx` = context_json obserwacji (dict). Zwraca dict:
      entry, sl, tp  — poziomy uzyte do rozliczenia (None gdy brak),
      ok             — True tylko gdy wszystkie trzy istnieja, sa > 0 i leza
                       po wlasciwych stronach (LONG: sl < entry < tp,
                       SHORT: tp < entry < sl),
      reason         — 'ok' | 'brak_entry' | 'brak_sl' | 'brak_tp' |
                       'zla_kolejnosc' (powod BRAKU geometrii, wprost do noty).

    Kolejnosc pol: `tp1` wygrywa nad `tp` (tp1 = pierwszy cel, ten sam poziom
    co w planie), `sl` bez fallbacku na `invalidation` (to inny byt: poziom
    uniewaznienia strefy, nie stop-loss pozycji).
    """
    ctx = ctx or {}
    e = _num(ctx.get("entry"))
    s = _num(ctx.get("sl"))
    t = _num(ctx.get("tp1"))
    if t is None:
        t = _num(ctx.get("tp"))
    out = {"entry": e, "sl": s, "tp": t, "ok": False, "reason": "ok"}
    if e is None:
        out["reason"] = "brak_entry"
        return out
    if s is None:
        out["reason"] = "brak_sl"
        return out
    if t is None:
        out["reason"] = "brak_tp"
        return out
    if e <= 0 or s <= 0 or t <= 0:
        out["reason"] = "zla_kolejnosc"
        return out
    long_side = str(direction).upper() == "LONG"
    if long_side:
        ok = (s < e < t)
    else:
        ok = (t < e < s)
    out["ok"] = bool(ok)
    out["reason"] = "ok" if ok else "zla_kolejnosc"
    return out


def resolve_outcome(direction, entry, sl, tp, zone_low, zone_high,
                    obs_ts, bars, ttl_bars=TTL_BARS, tf_minutes=None,
                    levels_active=True, entry_trigger=False):
    """Automatyczne rozliczenie obserwacji na tych samych swiecach (§4).

    direction : LONG / SHORT
    entry/sl/tp: poziomy z chwili wpisu (moze byc None dla wczesnych etapow)
    zone_low / zone_high: dystalny i proksymalny edge strefy (dla invalidacji)
    obs_ts    : ms UTC momentu wpisu
    bars      : lista [ts_ms, o, h, l, c, v] uporzadkowanych rosnaco (ts w ms)
    levels_active  : False dla obserwacji etapu 3-4 (struktura) — brak wejscia,
                     wiec liczymy tylko invalidacje i TTL (SPEC §4)
    entry_trigger  : True dla propozycji (etap 5-6) — TP/SL liczy sie dopiero
                     po osiagnieciu ceny wejscia (SPEC §4: 'od entry')

    Zwraca dict: outcome, price, bar_ts, r, method, note  (albo None gdy brak danych)
    Zasada wewnetrzna: w jednym barze najpierw SL (pesymistycznie), potem TP —
    swiecz nie wie, gdzie najpierw uderzono.
    """
    if bars is None or len(bars) == 0:
        return {"outcome": "nierozstrzygnieta", "price": None, "bar_ts": None,
                "r": None, "method": "brak_danych", "note": "brak swiec po wpisie",
                "n_bars": 0, "last_bar_ts": None}
    e, s, t = _num(entry), _num(sl), _num(tp)
    zl, zh = _num(zone_low), _num(zone_high)
    lg = str(direction).upper() == "LONG"
    n = 0
    entered = not entry_trigger
    for b in bars:
        bts = int(b[0])
        if bts < obs_ts:
            continue
        n += 1
        hi, lo, cl = float(b[2]), float(b[3]), float(b[4])
        # 0) wejscie (tylko dla propozycji) — od tego momentu liczymy TP/SL.
        #    Test MUSI byc po stronie limitu (karta t_8a76a73a): plan stawia
        #    `entry` po stronie rynku (SHORT: entry POWYZEJ ceny, LONG: PONIZEJ),
        #    wiec SHORT czeka na `hi >= e`, a LONG na `lo <= e`. Odwrotny test
        #    (`hi >= e` dla LONG) byl spelniony na 1. barze po alercie w ~95%
        #    przypadkow i bramka `entry_trigger` NIGDY nie blokowala — obs
        #    ksiegowala TP po cenie, ktorej rynek nie odwiedzil (WR 72% vs 29%).
        #    Ten sam warunek co `run_observations._activation_fill` (paper).
        if not entered and e is not None:
            touched = (lo <= e) if lg else (hi >= e)
            if touched:
                entered = True
        # 1) SL
        if s is not None and levels_active and entered:
            hit = (lo <= s) if lg else (hi >= s)
            if hit:
                return {"outcome": "sl", "price": s, "bar_ts": bts,
                        "r": outcome_r(direction, e, s, s),
                        "method": "sl", "note": "cena dotarla do SL",
                        "n_bars": n, "last_bar_ts": bts}
        # 2) TP
        if t is not None and levels_active and entered:
            hit = (hi >= t) if lg else (lo <= t)
            if hit:
                return {"outcome": "tp", "price": t, "bar_ts": bts,
                        "r": outcome_r(direction, e, s, t),
                        "method": "tp", "note": "cena dotarla do TP",
                        "n_bars": n, "last_bar_ts": bts}
        # 3) TTL (SPEC §4) — 40 barow bez rozstrzygniecia = wygasla_ttl.
        #    KOLEJNOSC MA ZNACZENIE (decyzja Billa 26.11): TTL sprawdzamy
        #    PRZED invalidacja. Obserwacja, ktora przezyla ttl_bars barow i
        #    dopiero potem zamyka sie poza dystalnym edge, WYGASA — nie jest
        #    invalidacja. Inaczej licznik `wygasla_ttl` zawsze byl 0.
        if n >= ttl_bars:
            return {"outcome": "wygasla_ttl", "price": cl, "bar_ts": bts,
                    "r": outcome_r(direction, e, s, cl),
                    "method": "wygasla_ttl",
                    "note": "%d barow bez rozstrzygniecia (TTL przed invalidacja)"
                            % ttl_bars,
                    "n_bars": n, "last_bar_ts": bts}
        # 4) invalidacja — close poza dystalnym edge strefy (tylko w oknie TTL)
        if zl is not None and zh is not None:
            if lg:
                inval = (cl < zl)
            else:
                inval = (cl > zh)
            if inval:
                return {"outcome": "invalidacja", "price": cl, "bar_ts": bts,
                        "r": outcome_r(direction, e, s, cl),
                        "method": "invalidacja",
                        "note": "zamkniecie poza dystalnym edge strefy",
                        "n_bars": n, "last_bar_ts": bts}
    # koniec historii bez rozstrzygniecia
    return {"outcome": "nierozstrzygnieta", "price": float(bars[-1][4]),
            "bar_ts": int(bars[-1][0]),
            "r": outcome_r(direction, e, s, float(bars[-1][4])),
            "method": "nierozstrzygnieta",
            "note": "historia zakonczona bez rozstrzygniecia",
            "n_bars": n, "last_bar_ts": int(bars[-1][0])}


def is_final(result, now_ts, tf_ms=None):
    """Czy wynik mozna juz zapisac jako koncowy.

    'nierozstrzygnieta' zapisujemy tylko wtedy, gdy historia faktycznie sie
    skonczyla (brak nowych barow przez >2 okresy TF) — inaczej to tylko
    momentalny brak danych i obserwacja zostaje otwarta.
    """
    if not result:
        return False
    if result.get("outcome") != "nierozstrzygnieta":
        return True
    if result.get("method") == "brak_danych":
        return False
    last = result.get("last_bar_ts")
    if not last or not tf_ms:
        return False
    return (now_ts - int(last)) > (2 * tf_ms)


# ---------------------------------------------------------------- raport (§5/§7)
def _blank():
    return {"n": 0, "tp": 0, "sl": 0, "invalidacja": 0, "wygasla_ttl": 0,
            "nierozstrzygnieta": 0, "resolved": 0, "wr": None, "pf": None,
            "avg_r": None,
            # karta t_0773d98e: wiersz bez geometrii NIE jest wynikiem —
            # liczymy go osobno, zeby nie wchodzil do `resolved` ani do WR.
            "brak_geometrii": 0}


def _bucket(store, key):
    return store.setdefault(str(key), _blank())


def _finish(b):
    res = b["tp"] + b["sl"]
    if res:
        b["wr"] = round(100.0 * b["tp"] / res, 1)
        b["pf"] = round(b["tp"] / b["sl"], 3) if b["sl"] else None
    b["resolved"] = b["tp"] + b["sl"] + b["invalidacja"]
    return b


def aggregate_report(observations, comments=None):
    """Raport kalibracyjny z REALNYCH danych (§5, §7 zakres 7).

    observations: lista dictow z polami: id, stage, kind, direction, outcome,
                  outcome_r, context_json (str lub dict), score_q, token
    comments:    lista dictow {obs_id, tags(list|str json)} — do tabeli
                 "co PM uwaza (tags) vs co rynek zrobil (outcome)"

    Zwraca dict z sekcjami: by_stage, by_kind, by_direction, by_variant,
    tags_vs_outcome, totals.
    """
    comments = comments or []
    tag_by_obs = {}
    for c in comments:
        tags = c.get("tags")
        if isinstance(tags, str):
            try:
                tags = json.loads(tags)
            except Exception:
                tags = [t for t in (tags or "").split(",") if t]
        for t in (tags or []):
            tag_by_obs.setdefault(c.get("obs_id"), []).append(t)

    by_stage, by_kind, by_dir, by_var = {}, {}, {}, {}
    tag_vs = {}
    totals = _blank()
    scored_r = []

    for o in observations:
        stage = o.get("stage")
        kind = o.get("kind")
        direction = o.get("direction")
        outcome = o.get("outcome")
        ctx = o.get("context_json")
        if isinstance(ctx, str):
            try:
                ctx = json.loads(ctx)
            except Exception:
                ctx = {}
        ctx = ctx or {}
        variant = ctx.get("variant") or "brak"
        r = _num(o.get("outcome_r"))

        for store, key in ((by_stage, stage), (by_kind, kind),
                           (by_dir, direction), (by_var, variant)):
            b = _bucket(store, key)
            b["n"] += 1
            if outcome in ("tp", "sl", "invalidacja", "wygasla_ttl",
                           "nierozstrzygnieta", "brak_geometrii"):
                b[outcome] += 1
            if r is not None:
                scored_r.append(r)

        tb = totals
        tb["n"] += 1
        if outcome:
            tb[outcome] = tb.get(outcome, 0) + 1

        if outcome:
            for t in tag_by_obs.get(o.get("id"), []):
                key = "%s|%s" % (t, outcome)
                b = _bucket(tag_vs, key)
                b["n"] += 1
                if outcome in ("tp", "sl", "invalidacja", "wygasla_ttl",
                               "nierozstrzygnieta", "brak_geometrii"):
                    b[outcome] += 1

    for store in (by_stage, by_kind, by_dir, by_var, tag_vs):
        for b in store.values():
            _finish(b)
    _finish(totals)
    if scored_r:
        totals["avg_r"] = round(sum(scored_r) / len(scored_r), 3)

    # tabela tags vs outcome w czytelnej formie
    tags_table = []
    for key, b in sorted(tag_vs.items()):
        t, oc = key.split("|", 1)
        tags_table.append({"tag": t, "outcome": oc, "n": b["n"]})

    return {
        "by_stage": by_stage,
        "by_kind": by_kind,
        "by_direction": by_dir,
        "by_variant": by_var,
        "tags_vs_outcome": tags_table,
        "totals": totals,
        "n_observations": len(observations),
        "n_commented": len(tag_by_obs),
    }
