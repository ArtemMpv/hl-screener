"""plan_apply.py — D2: warstwa PLANU na obserwacjach.

Odpowiada za:
  * wyznaczenie TF planu (plan_tf) — 1d / 3h / 1h (decyzja PM 25.11),
  * przeliczenie pol planu (entry_trigger / entry_limit / invalidation /
    activation_cond / rr_at_trigger / dist_to_trigger_pct / targets)
    przez plan_core.build_plan,
  * wyliczenie plan_state: CZEKA / GOTOWE / NIEAKTUALNE (reguly A2),
  * zapis pol planu do context_json obserwacji.

Matematyka planu liczona jest na swiecach TF obserwacji (geometria
distal/proximal/sl pochodzi z tego samego TF), plan_tf to TF prezentacji
(1d/3h/1h) — poziomy sa cenami absolutnymi, wiec rysuja sie poprawnie.

ZERO I/O poza odczytem swiec (observations_sources) i zapisem context_json.
NIE zmienia logiki detekcji ani progow silnikow — to warstwa prezentacji.
"""
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import plan_core as PC  # noqa: E402

try:
    import observations_sources as SRC  # noqa: E402
except Exception:  # pragma: no cover
    SRC = None


# TF prezentacji planu wg decyzji PM (25.11): 1d / 3h / 1h.
# Obserwacje na 4h pokazujemy na 3h, 2h -> 1h.
PLAN_TF_MAP = {
    "1d": "1d", "8h": "1d", "4h": "3h", "3h": "3h",
    "2h": "1h", "1h": "1h", "30m": "1h", "15m": "1h",
}
PLAN_TF = ("1d", "3h", "1h")

TTL_BARS = PC.TTL_BARS          # 40 barow od obserwacji
MIN_RR_READY = PC.MIN_RR_READY  # 2.5

_BARS_CACHE = {}


def plan_tf_for(tf):
    """TF prezentacji planu dla danego TF obserwacji."""
    t = str(tf or "").strip()
    return PLAN_TF_MAP.get(t, t if t in PLAN_TF else "1h")


def bars_for(token, tf):
    """Swiece TF z dysku (cache per token/tf) jako lista [ts,o,h,l,c,v].

    observations_sources.load_candles resampluje 2h/4h z 1h, wiec kazdy
    TF obserwacji ma dane.
    """
    key = (str(token), str(tf))
    if key in _BARS_CACHE:
        return _BARS_CACHE[key]
    out = []
    if SRC is not None:
        try:
            a = SRC.load_candles(token, tf)
            if a is not None:
                out = SRC.bars_from(a)
        except Exception:
            out = []
    _BARS_CACHE[key] = out
    return out


def price_now(bars):
    """Ostatni close jako cena biezaca."""
    if not bars:
        return None
    try:
        return float(bars[-1][4])
    except (IndexError, TypeError, ValueError):
        return None


def _ctx_of(obj):
    """context_json jako dict (wiersz sqlite albo dict)."""
    ctx = None
    if isinstance(obj, dict):
        ctx = obj.get("context_json")
        if ctx is None:
            ctx = obj.get("context")
    if isinstance(ctx, str):
        try:
            ctx = json.loads(ctx)
        except Exception:
            ctx = {}
    return ctx if isinstance(ctx, dict) else {}


def compute_plan(obs, ctx=None, asof_ts=None):
    """Przelicza plan dla jednej obserwacji.

    obs: dict z kluczami token / tf / direction / stage / ts
          (dopuszczalny wiersz z sqlite: Row -> dict).
    asof_ts: C2 — policz plan TYLKO na swiecach do tego znacznika
          (dla rozliczonych: moment rozliczenia). None = biezaca cena.

    Zwraca (plan, state, reason):
      plan   — dict pol planu (bez plan_state; do wpisania do context_json),
      state  — 'CZEKA' | 'GOTOWE' | 'NIEAKTUALNE' | None (brak planu),
      reason — czytelny powod.
    """
    if ctx is None:
        ctx = _ctx_of(obs)
    if not isinstance(ctx, dict):
        ctx = {}

    tok = obs.get("token")
    obs_tf = str(obs.get("tf") or "")
    plan_tf = plan_tf_for(obs_tf)
    # matematyka planu na TF obserwacji (tam zrodla geometria)
    bars = bars_for(tok, obs_tf)
    if asof_ts:
        # C2: zamrozenie — bierzemy tylko swiece znane w momencie rozliczenia
        try:
            cut = int(asof_ts)
            bars = [b for b in bars if int(b[0]) <= cut]
        except (TypeError, ValueError):
            pass
    price = price_now(bars)

    # etap struktury: context_json (po czyszczeniu H2) ma pierwszenstwo,
    # kolumna stage w tabeli jest fallbackiem.
    stage = ctx.get("stage")
    if stage is None:
        stage = obs.get("stage")
    try:
        stage = int(stage)
    except (TypeError, ValueError):
        stage = 0

    # geometria planu musi pochodzic z obserwacji (distal/proximal/sl z ctx)
    if ctx.get("distal") is None or ctx.get("proximal") is None \
            or ctx.get("sl") is None:
        return None, None, "brak geometrii (distal/proximal/sl)"

    plan = PC.build_plan(obs.get("direction"), ctx, bars=bars,
                         price=price, tf=plan_tf)
    if plan.get("entry_trigger") is None:
        return None, None, "brak entry_trigger"

    full = dict(ctx)
    full.update(plan)
    full["stage"] = stage

    # bary od chwili obserwacji (TTL liczymy od obserwacji)
    try:
        obs_ts = int(obs.get("ts") or 0)
    except (TypeError, ValueError):
        obs_ts = 0
    obs_bars = [b for b in bars if int(b[0]) >= obs_ts] if obs_ts else []
    if not obs_bars and bars:
        obs_bars = bars[-1:]     # obserwacja z dzisiaj na TF 1d -> ostatni bar

    state, reason = PC.plan_state(obs.get("direction"), full,
                                  bars=obs_bars, price=price)

    # TTL: plan wazny 40 barow od obserwacji
    if state != "NIEAKTUALNE" and len(obs_bars) > TTL_BARS:
        state = "NIEAKTUALNE"
        reason = "TTL %d barow od obserwacji" % len(obs_bars)

    # etap 3 = sama struktura, brak aktywacji — plan czeka, ale nie jest
    # ani GOTOWE, ani NIEAKTUALNE (zgodnie z A2: CZEKA dla struktur 4/5).
    # C3: NIE nadpisujemy powodu, gdy blokuje geometria/RR — PM musi widziec
    # "retracement 1.76 poza pasmem", a nie ogolne "etap 3".
    if state == "CZEKA" and stage not in (4, 5):
        if not PC.geometry_blockers(full):
            reason = "etap %d — struktura bez aktywacji, plan czeka" % stage

    plan["plan_state"] = state
    plan["plan_reason"] = reason
    plan["plan_stage"] = stage
    plan["plan_ts"] = obs_ts
    # C2: kiedy policzono plan. Dla zamrozonych (rozliczonych) = asof_ts,
    # zeby dowod "plan nie nowszy niz rozliczenie" byl sprawdzalny w bazie.
    plan["plan_calc_ts"] = int(asof_ts) if asof_ts else int(time.time() * 1000)
    plan["plan_price"] = price
    plan["plan_math_tf"] = obs_tf
    return plan, state, reason


def apply_to_context(ctx, plan):
    """Wpisuje pola planu do context_json (in-place, zwraca ten sam dict)."""
    if not isinstance(ctx, dict):
        ctx = {}
    ctx.update(plan or {})
    return ctx
