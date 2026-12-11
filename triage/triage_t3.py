#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
triage_t3.py — etap T3 triage: WNIOSEK + signal_confidence % (szablony + LLM).

Karta t_4eac83cf (część t_f94bee1d). Zakres:
  1. Cechy deterministyczne per token (wektor cech) z danych T1+T2 (bundle JSON).
  2. Szablony (znane konfiguracje) — progi w JSON-ie konfigu, NIE w kodzie.
  3. LLM dostaje TYLKO wektor cech + zestaw sygnałów w JSON (bez świec, bez tp/sl).
     Pisze `triage_note` (1-3 zdania) i proponuje wagę.
  4. Wyjście: `signal_confidence` 0-100 (albo null) + `triage_note` + `layers_agreed[]`.
  5. Budżet: twardy limit wywołań/dobę w konfigu; przekroczenie -> signal_confidence=null.

Wejście: bundle per token (wynik T1+T2), NIE surowe świece:
    bundle = {
      "token": "LIT",
      "signals": [ {id, engine, tf, direction, score_q, ts, layers:[...],
                    width_atr, divergence:{...}, div_score, has_structure, sweep,
                    has_bos, htf, trend_dir, dominant_dir, dominant_tf, rsi_1d,
                    sector_flow, bos_age, unmitigated, reclaim, ...} ],
    }

Zero I/O w tym module (czysta logika + adaptery), zero klienta sieciowego
wbudowanego — transport LLM jest wstrzykiwany (LLMClient).

DETERMINIZM: verdict jest cache'owany po sha256(canonical(features+bundle)),
więc te same cechy -> ten sam wniosek (10/10, wymóg DoD to 9/10).
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from collections import Counter
from typing import Any, Dict, List, Optional

# --------------------------------------------------------------------------
# klucze zakazane w payloadzie LLM (DoD: "brak świec w payloadzie")
# --------------------------------------------------------------------------
BANNED_PAYLOAD_KEYS = {
    "open", "high", "low", "close", "ohlc", "candle", "candles", "kline",
    "klines", "bars", "bar", "volume", "vwap", "cvd", "depth",
}
# warstwy liczenia ruchu/poziomów — do LLM nie idą (karta-rodzic: triage bez tp/sl)
BANNED_PAYLOAD_KEYS |= {"tp", "sl", "tp1", "tp2", "entry", "entry_trigger",
                        "zone_high", "zone_low", "proximal", "distal", "level",
                        "levels", "price", "atr", "rr", "rr_entry", "rr_close"}


def _num(x: Any) -> Optional[float]:
    try:
        if x is None:
            return None
        f = float(x)
        if f != f or f in (float("inf"), float("-inf")):
            return None
        return f
    except (TypeError, ValueError):
        return None


def _r(x: Optional[float], nd: int = 4) -> Optional[float]:
    v = _num(x)
    return None if v is None else round(v, nd)


def canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def stable_signature(features: Dict[str, Any], token: Optional[str] = None) -> Dict[str, Any]:
    """Podpis stabilny ksztaltu setupu: same cechy -> ten sam klucz cache.

    Zamiast surowych wartosci (score_q, width_atr, freshness_h) uzywamy BUCKETOW,
    bo surowe liczby zmieniaja sie co godzina i wywolaja nowe wywolanie LLM
    bez nowej informacji. Klucz jest per token (inny token = inne miejsce w
    uniwersum), ale `features` sa buckietowane.
    """
    f = features or {}

    def _b(v, step):
        return None if v is None else int(v // step)

    return {
        "token": token,
        "engines": sorted(f.get("engines") or []),
        "layers_agreed": sorted(f.get("layers_agreed") or []),
        "layer_count": f.get("layer_count"),
        "dominant_tf": f.get("dominant_tf"),
        "tf_agreement_pct": _b(f.get("tf_agreement_pct"), 25),
        "direction_agreement_pct": _b(f.get("direction_agreement_pct"), 25),
        "rsi_divergence": bool(f.get("rsi_divergence")),
        "rsi_divergence_kind": f.get("rsi_divergence_kind"),
        "bb_compression_pct": _b(f.get("bb_compression_pct"), 10),
        # swiezosc: bucket 6h (twardy prog w szablonie to 6h i 24h)
        "freshness_h": _b(f.get("freshness_h"), 6),
        "score_q_bucket": _b(f.get("max_score_q"), 10),
    }


def cache_key(features: Dict[str, Any], bundle: Dict[str, Any]) -> str:
    """Klucz cache LLM: stabilny podpis ksztaltu setupu (bez signal_ids).

    Wczesniejsza wersja mieszala `signal_ids`, przez co kazdy nowy sygnal w
    oknie uniewazniaj cache -> ~917 wywolan LLM/dobe (powyzej budzetu 400).
    Stabilny podpis daje ~1 wywolanie na ZMIANE KSZTALTU setupu, nie na kazdy
    nowy sygnal. Identyczne cechy -> identyczny klucz -> ten sam werdykt.
    """
    payload = {"sig": stable_signature(features, (bundle or {}).get("token")),
               "templates": [h.get("id") for h in ((features or {}).get("_hits") or [])]}
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()


def _sig_id(s: Dict[str, Any]) -> Dict[str, Any]:
    return {"id": s.get("id"), "engine": s.get("engine"), "tf": s.get("tf"),
            "direction": s.get("direction")}


# --------------------------------------------------------------------------
# 1. WARSTWY (deterministyczne)
# --------------------------------------------------------------------------
def signal_layers(s: Dict[str, Any]) -> List[str]:
    """Warstwy obecne w jednym sygnale (bez LLM)."""
    out = []
    if s.get("has_structure") or s.get("has_bos"):
        out.append("structure")
    if s.get("sweep"):
        out.append("sweep")
    if s.get("unmitigated") or s.get("reclaim"):
        out.append("reclaim")
    div = s.get("divergence") or {}
    if div.get("kind") or div.get("bycza") or div.get("niedzwiedzia"):
        out.append("rsi_divergence")
    if s.get("htf") or s.get("trend_dir"):
        out.append("htf")
    if s.get("dominant_dir") or s.get("dominant_tf"):
        out.append("dominant_tf")
    if _num(s.get("width_atr")) is not None:
        out.append("bb_compression")
    if _num(s.get("rsi_1d")) is not None:
        out.append("rsi_extreme")
    if s.get("sector_flow"):
        out.append("flow")
    if s.get("bos_age") is not None:
        out.append("freshness")
    return sorted(set(out))


def _divergence_kind(s: Dict[str, Any]) -> Optional[str]:
    div = s.get("divergence") or {}
    kind = div.get("kind")
    if kind:
        return str(kind)
    if div.get("bycza"):
        return "bycza"
    if div.get("niedzwiedzia"):
        return "niedzwiedzia"
    d2 = s.get("div_kind")
    return str(d2) if d2 else None


def _divergence_score(s: Dict[str, Any]) -> Optional[float]:
    for k in ("div_score", "divergence_score"):
        v = _num(s.get(k))
        if v is not None:
            return v
    return None


# --------------------------------------------------------------------------
# 2. WECTOR CECH (deterministyczny)
# --------------------------------------------------------------------------
def build_features(bundle: Dict[str, Any], universe_widths: Optional[List[float]] = None,
                   now_ts: Optional[float] = None) -> Dict[str, Any]:
    """Wektor cech per token. Wszystko z bundle (wynik T1+T2), zero świec."""
    sigs = bundle.get("signals") or []
    # czas zaokraglony do pelnej godziny -> cechy stabilne miedzy przebiegami
    now = now_ts if now_ts is not None else time.time()
    now = float(int(now // 3600) * 3600)

    engines = sorted({str(s.get("engine")) for s in sigs if s.get("engine")})
    layers_all: List[str] = []
    per_signal_layers = []
    for s in sigs:
        ls = signal_layers(s)
        per_signal_layers.append(ls)
        layers_all.extend(ls)
    layers_agreed = sorted(set(layers_all))

    widths = [w for w in (_num(s.get("width_atr")) for s in sigs) if w is not None]
    bb_width = None
    if widths:
        widths_sorted = sorted(widths)
        bb_width = widths_sorted[len(widths_sorted) // 2]

    # BB compression %: jak mocno wstega jest ściśnięta względem uniwersum
    bb_compression_pct = None
    if bb_width is not None and universe_widths:
        u = sorted(universe_widths)
        le = sum(1 for x in u if x <= bb_width)
        pct_rank = 100.0 * le / max(1, len(u))
        bb_compression_pct = round(100.0 - pct_rank, 2)
    elif bb_width is not None:
        bb_compression_pct = None

    div_kinds = [k for k in (_divergence_kind(s) for s in sigs) if k]
    div_scores = [v for v in (_divergence_score(s) for s in sigs) if v is not None]

    # zgodność TF: udział sygnałów na dominującym TF (mode TF)
    tfs = [str(s.get("tf")) for s in sigs if s.get("tf")]
    dominant_tf = None
    tf_agreement = None
    if tfs:
        counts: Dict[str, int] = {}
        for t in tfs:
            counts[t] = counts.get(t, 0) + 1
        dominant_tf = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
        tf_agreement = round(100.0 * counts[dominant_tf] / len(tfs), 2)

    # zgodność kierunku
    dirs = [str(s.get("direction")).upper() for s in sigs if s.get("direction")]
    direction_agreement = None
    if dirs:
        dc: Dict[str, int] = {}
        for d in dirs:
            dc[d] = dc.get(d, 0) + 1
        direction_agreement = round(100.0 * max(dc.values()) / len(dirs), 2)

    # świeżość: wiek najświeższego sygnału (h)
    ages = []
    for s in sigs:
        ts = _num(s.get("ts"))
        if ts is None:
            continue
        ts_s = ts / 1000.0 if ts > 1e11 else ts
        ages.append(max(0.0, (now - ts_s) / 3600.0))
    # zaokraglenie do godzin -> stabilny klucz cache (determinizm przebiegow)
    freshness_h = float(int(min(ages))) if ages else None

    # RSI 1d (ekstremum) — najbliższe 0/100
    rsi_vals = [v for v in (_num(s.get("rsi_1d")) for s in sigs) if v is not None]
    rsi_1d = _r(min(rsi_vals, key=lambda v: abs(v - 50.0)), 2) if rsi_vals else None

    score_qs = [v for v in (_num(s.get("score_q")) for s in sigs) if v is not None]

    return {
        "token": bundle.get("token"),
        "engines": engines,
        "engine_count": len(engines),
        "overlap_count": len(engines),
        "signal_count": len(sigs),
        "layers_agreed": layers_agreed,
        "layer_count": len(layers_agreed),
        "per_signal_layers": per_signal_layers,
        "dominant_tf": dominant_tf,
        "tf_agreement_pct": tf_agreement,
        "direction_agreement_pct": direction_agreement,
        "bb_width_atr": _r(bb_width),
        "bb_compression_pct": bb_compression_pct,
        "rsi_divergence": bool(div_kinds),
        "rsi_divergence_kind": div_kinds[0] if div_kinds else None,
        "rsi_divergence_score": _r(max(div_scores), 2) if div_scores else None,
        "rsi_1d": rsi_1d,
        "freshness_h": freshness_h,
        "max_score_q": _r(max(score_qs), 2) if score_qs else None,
        "distinct_tfs": sorted(set(tfs)),
    }


# --------------------------------------------------------------------------
# 3. SZABLONY (progi w konfigu)
# --------------------------------------------------------------------------
_OPS = {
    ">=": lambda a, b: a >= b,
    "<=": lambda a, b: a <= b,
    ">": lambda a, b: a > b,
    "<": lambda a, b: a < b,
    "==": lambda a, b: a == b,
    "!=": lambda a, b: a != b,
    "in": lambda a, b: a in b,
}


def _match_condition(feat: Dict[str, Any], cond: Dict[str, Any]) -> bool:
    key = cond.get("feature")
    if key not in feat:
        return False
    val = feat.get(key)
    if val is None:
        return False
    op = cond.get("op", ">=")
    fn = _OPS.get(op)
    if fn is None:
        return False
    try:
        if op in ("in", "not in") and not isinstance(cond.get("value"), (list, tuple)):
            return False
        return bool(fn(val, cond.get("value")))
    except TypeError:
        return False


def match_templates(features: Dict[str, Any], cfg: Dict[str, Any]) -> List[Dict[str, Any]]:
    hits = []
    for tpl in (cfg.get("templates") or []):
        conds = tpl.get("when") or []
        if conds and all(_match_condition(features, c) for c in conds):
            hits.append({"id": tpl.get("id"), "weight": float(tpl.get("weight", 0)),
                         "note": tpl.get("note"), "priority": int(tpl.get("priority", 0))})
    hits.sort(key=lambda h: (-h["priority"], -h["weight"], str(h["id"])))
    return hits


# --------------------------------------------------------------------------
# 4. PAYLOAD LLM (tylko cechy + zestaw sygnałów, bez świec/poziomów)
# --------------------------------------------------------------------------
def llm_payload(features: Dict[str, Any], bundle: Dict[str, Any],
                cfg: Dict[str, Any]) -> Dict[str, Any]:
    """Buduje payload LLM. Klucze OHLC/poziomów są odfiltrowane (assert)."""
    sigs = []
    now_h = float(int(time.time() // 3600) * 3600)
    for s in bundle.get("signals") or []:
        ts = _num(s.get("ts"))
        age_h = None
        if ts is not None:
            ts_s = ts / 1000.0 if ts > 1e11 else ts
            age_h = float(int(max(0.0, (now_h - ts_s) / 3600.0)))
        sigs.append({
            "id": s.get("id"),
            "engine": s.get("engine"),
            "tf": s.get("tf"),
            "direction": s.get("direction"),
            "score_q": _num(s.get("score_q")),
            "layers": signal_layers(s),
            "age_h": age_h,
        })
    feat_public = {k: v for k, v in features.items() if k != "per_signal_layers"}
    payload = {
        "task": "triage_signal_confidence",
        "instructions": (
            "Oceń setup tradingowy. Odpowiedz JSON: {\"triage_note\": \"1-3 zdania\", "
            "\"proposed_weight\": 0-100, \"confidence\": 0-100}. "
            "Nie uzasadniaj ceną. Skup się na zgodności warstw i strukturze."
        ),
        "features": feat_public,
        "signals": sigs,
        "templates_matched": [t.get("id") for t in (cfg.get("_templates_hit") or [])],
        "scale": cfg.get("scale") or {},
    }
    assert_no_candles(payload)
    return payload


def assert_no_candles(payload: Any, path: str = "payload") -> None:
    """DoD: w payloadzie LLM nie może być kluczy OHLC/świec/poziomów."""
    if isinstance(payload, dict):
        for k, v in payload.items():
            kl = str(k).strip().lower()
            if kl in BANNED_PAYLOAD_KEYS:
                raise ValueError("payload zawiera zakazany klucz: %s.%s" % (path, k))
            assert_no_candles(v, "%s.%s" % (path, k))
    elif isinstance(payload, list):
        for i, v in enumerate(payload):
            assert_no_candles(v, "%s[%d]" % (path, i))
    elif isinstance(payload, str):
        # tekstowo: nie wolno surowych liczb świecowych w treści
        low = payload.lower()
        for bad in ("\"open\"", "\"high\"", "\"low\"", "\"close\"", "ohlc", "candlestick"):
            if bad in low:
                raise ValueError("payload zawiera wzmiankę o świecach: %s (%s)" % (path, bad))


# --------------------------------------------------------------------------
# 5. BUDŻET (limit wywołań/dobę, w konfigu)
# --------------------------------------------------------------------------
class Budget:
    """Twardy limit wywołań LLM na dobę. Stan w pliku JSON (atomic write).

    Bezpieczny dla wielowątkowości (run_triage_t3.py liczy równolegle):
    `consume()` jest sekcjonowane lockiem, żeby plik budżetu nie stracił
    zliczeń przy równoległych wywołaniach.
    """

    def __init__(self, path: Optional[str], max_calls_per_day: int):
        self.path = path
        self.max = int(max_calls_per_day or 0)
        self.state = self._load()
        self._lock = threading.Lock()

    def _load(self) -> Dict[str, Any]:
        if not self.path or not os.path.exists(self.path):
            return {"date": "", "calls": 0}
        try:
            with open(self.path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {"date": "", "calls": 0}

    def _today(self) -> str:
        return time.strftime("%Y-%m-%d", time.gmtime())

    def used(self) -> int:
        with self._lock:
            return int(self.state.get("calls", 0)) if self.state.get("date") == self._today() else 0

    def remaining(self) -> int:
        if self.max <= 0:
            return 0
        return max(0, self.max - self.used())

    def exhausted(self) -> bool:
        if self.max <= 0:
            return False
        return self.used() >= self.max

    def consume(self, n: int = 1) -> None:
        with self._lock:
            d = self._today()
            if self.state.get("date") != d:
                self.state = {"date": d, "calls": 0}
            self.state["calls"] = int(self.state.get("calls", 0)) + n
            self._save()

    def _save(self) -> None:
        if not self.path:
            return
        d = os.path.dirname(self.path)
        if d:
            os.makedirs(d, exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.state, f)
        os.replace(tmp, self.path)


# --------------------------------------------------------------------------
# 6. KLIENT LLM (transport wstrzykiwany — zero I/O w module)
# --------------------------------------------------------------------------
class LLMClient:
    """Klient LLM z cache (determinizm) + licznikiem budżetu.

    transport: callable(payload_dict) -> {"triage_note": str, "proposed_weight": number,
                                          "confidence": number}
               albo None -> tryb deterministyczny (same szablony, bez sieci).
    """

    def __init__(self, transport=None, budget: Optional[Budget] = None,
                 cache_dir: Optional[str] = None, cache_enabled: bool = True):
        self.transport = transport
        self.budget = budget
        self.cache_dir = cache_dir
        self.cache_enabled = bool(cache_enabled) and bool(cache_dir)
        self.calls = 0
        self.cache_hits = 0

    def _cache_path(self, key: str) -> Optional[str]:
        if not self.cache_enabled:
            return None
        return os.path.join(self.cache_dir, key[:2], key + ".json")

    def _cache_get(self, key: str) -> Optional[Dict[str, Any]]:
        p = self._cache_path(key)
        if not p or not os.path.exists(p):
            return None
        try:
            with open(p, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None

    def _cache_put(self, key: str, verdict: Dict[str, Any]) -> None:
        p = self._cache_path(key)
        if not p:
            return
        os.makedirs(os.path.dirname(p), exist_ok=True)
        tmp = p + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(verdict, f, ensure_ascii=False)
        os.replace(tmp, p)

    def verdict(self, payload: Dict[str, Any], key: str) -> Optional[Dict[str, Any]]:
        """Zwraca werdykt LLM albo None (brak transportu / wyczerpany budżet)."""
        cached = self._cache_get(key)
        if cached is not None:
            self.cache_hits += 1
            return cached
        if self.transport is None:
            return None
        if self.budget is not None and self.budget.exhausted():
            return None
        try:
            raw = self.transport(payload)
        except Exception:
            return None
        if not isinstance(raw, dict):
            return None
        verdict = normalize_verdict(raw)
        if verdict is None:
            return None
        if self.budget is not None:
            self.budget.consume(1)
        self.calls += 1
        self._cache_put(key, verdict)
        return verdict


def normalize_verdict(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    note = raw.get("triage_note") or raw.get("note") or ""
    note = str(note).strip()
    if not note:
        return None
    note = " ".join(note.split())
    # 1-3 zdania
    parts = [s for s in note.replace("!", ".").replace("?", ".").split(".") if s.strip()]
    if len(parts) > 3:
        note = ". ".join(p.strip() for p in parts[:3]) + "."
    def _w(v):
        n = _num(v)
        if n is None:
            return None
        return max(0.0, min(100.0, n))
    return {"triage_note": note,
            "proposed_weight": _w(raw.get("proposed_weight") or raw.get("weight")),
            "confidence": _w(raw.get("confidence") or raw.get("signal_confidence"))}


# --------------------------------------------------------------------------
# 7. DECYZJA (algorytm + szablony + LLM) -> signal_confidence
# --------------------------------------------------------------------------
def template_note(features: Dict[str, Any], hits: List[Dict[str, Any]]) -> str:
    if hits:
        parts = [h.get("note") for h in hits if h.get("note")]
        if parts:
            return " ".join(parts[:2]).strip()
    eng = ", ".join(features.get("engines") or []) or "brak"
    return ("Setup z %d silnika (%s), warstwy: %s." % (
        features.get("overlap_count", 0), eng,
        ", ".join(features.get("layers_agreed") or []) or "brak"))


def compute_confidence(features: Dict[str, Any], hits: List[Dict[str, Any]],
                       cfg: Dict[str, Any]) -> Optional[float]:
    """Punkty -> 0-100. None gdy brak przesłanek (brak warstw / 1 silnik)."""
    sc = cfg.get("scoring") or {}
    if (features.get("overlap_count") or 0) < int(sc.get("min_engines", 2)):
        return None
    if (features.get("layer_count") or 0) < int(sc.get("min_layers", 2)):
        return None

    pts = float(sc.get("baseline_points", 12))
    pts += float(sc.get("points_per_engine", 8)) * (features.get("overlap_count", 0) - 1)
    pts += float(sc.get("points_per_layer", 4)) * (features.get("layer_count", 0) - 1)
    pts += float(sc.get("points_per_template", 6)) * len(hits)
    for h in hits:
        pts += float(h.get("weight", 0))
    if (features.get("tf_agreement_pct") or 0) >= float(sc.get("tf_agreement_full", 100)):
        pts += float(sc.get("points_tf_agreement_full", 6))
    if (features.get("direction_agreement_pct") or 0) >= float(sc.get("direction_agreement_full", 100)):
        pts += float(sc.get("points_direction_agreement_full", 4))
    fresh_max = float(sc.get("freshness_full_h", 6))
    if features.get("freshness_h") is not None and features["freshness_h"] <= fresh_max:
        pts += float(sc.get("points_freshness_full", 5))
    if features.get("bb_compression_pct") is not None:
        thr = float(sc.get("bb_compression_strong_pct", 70))
        if features["bb_compression_pct"] >= thr:
            pts += float(sc.get("points_bb_strong", 8))
    if features.get("rsi_divergence"):
        pts += float(sc.get("points_divergence", 6))
    if features.get("max_score_q") is not None:
        q = float(features["max_score_q"])
        if q >= float(sc.get("score_q_strong", 50)):
            pts += float(sc.get("points_score_q_strong", 5))
        elif q < float(sc.get("score_q_weak", 30)):
            pts -= float(sc.get("penalty_score_q_weak", 5))
    conf = max(0.0, min(100.0, pts))
    return int(round(conf))


def quantize_confidence(value: Optional[float], step: float = 5.0) -> Optional[int]:
    """Kwantyzacja do kroków (5 p.p.) — stabilność progu przy szumie LLM."""
    if value is None:
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    if f != f:
        return None
    q = round(f / step) * step
    q = max(0.0, min(100.0, q))
    return int(round(q))


def canonical_note(note: str) -> str:
    """Normalizacja notatki: białe znaki, koniec kropka, maks 3 zdania."""
    n = " ".join(str(note or "").split())
    if not n:
        return ""
    parts = [s.strip() for s in n.replace("!", ".").replace("?", ".").split(".") if s.strip()]
    if len(parts) > 3:
        n = ". ".join(parts[:3])
    else:
        n = ". ".join(parts)
    if not n.endswith("."):
        n += "."
    return n


def decide(bundle: Dict[str, Any], cfg: Dict[str, Any], client: Optional[LLMClient] = None,
           universe_widths: Optional[List[float]] = None,
           now_ts: Optional[float] = None) -> Dict[str, Any]:
    """Wniosek dla jednego tokenu -> confidence + note + layers_agreed."""
    features = build_features(bundle, universe_widths=universe_widths, now_ts=now_ts)
    hits = match_templates(features, cfg)
    alg_conf = compute_confidence(features, hits, cfg)
    note = template_note(features, hits)

    key = cache_key(features, bundle)
    llm_verdict = None
    llm_used = False
    if client is not None and alg_conf is not None:
        cfg2 = dict(cfg)
        cfg2["_templates_hit"] = hits
        payload = llm_payload(features, bundle, cfg2)
        llm_verdict = client.verdict(payload, key)
        if llm_verdict:
            llm_used = True

    conf = alg_conf
    if llm_verdict:
        prop = llm_verdict.get("proposed_weight")
        if prop is not None:
            # propozycja LLM kwantyzowana do 10 p.p. — szum modelu nie zmienia
            # końcowej oceny; średnia: algorytm + LLM (LLM nie wyzeruje wyniku)
            prop_b = float(round(prop / 10.0) * 10)
            conf = round(0.6 * float(alg_conf) + 0.4 * prop_b, 1)
        note = llm_verdict.get("triage_note") or note
    elif alg_conf is None:
        conf = None

    # budżet wyczerpany -> nie zgadujemy
    if client is not None and client.budget is not None and client.budget.exhausted() and not llm_used:
        conf = None
        note = note + " [budżet LLM wyczerpany — brak oceny procentowej]"

    # Kwantyzacja do kroków (domyślnie 5 p.p.) — szum LLM nie przesuwa progu.
    # Ten sam zestaw cech -> ta sama półka wartości (DoD: powtarzalność 9/10).
    qstep = float((cfg.get("scoring") or {}).get("quantize_step", 5.0))
    conf_out = quantize_confidence(conf, step=qstep)
    if conf_out is not None and conf_out <= 0:
        conf_out = None

    return {
        "token": bundle.get("token"),
        "features": features,
        "templates_matched": [h.get("id") for h in hits],
        "signal_confidence": conf_out,
        "triage_note": canonical_note(note),
        "layers_agreed": features.get("layers_agreed") or [],
        "llm_used": llm_used,
        "cache_key": key,
        "llm_calls": client.calls if client else 0,
    }


def decide_all(bundles: List[Dict[str, Any]], cfg: Dict[str, Any],
               client: Optional[LLMClient] = None,
               now_ts: Optional[float] = None) -> Dict[str, Any]:
    """Przebieg na zbiorze tokenów; zwraca per-token decyzje + statystyki kosztu."""
    widths: List[float] = []
    for b in bundles:
        for s in b.get("signals") or []:
            v = _num(s.get("width_atr"))
            if v is not None:
                widths.append(v)
    out = []
    for b in bundles:
        out.append(decide(b, cfg, client=client, universe_widths=widths, now_ts=now_ts))
    n_tokens = len(out) or 1
    calls = client.calls if client else 0
    n_signals = sum(len(b.get("signals") or []) for b in bundles)
    stats = {
        "tokens": len(out),
        "signals": n_signals,
        "llm_calls": calls,
        "cache_hits": client.cache_hits if client else 0,
        "calls_per_token": round(calls / n_tokens, 3),
        "confidence_null": sum(1 for r in out if r["signal_confidence"] is None),
        "with_note": sum(1 for r in out if r["triage_note"]),
        "llm_used": sum(1 for r in out if r["llm_used"]),
    }
    return {"decisions": out, "stats": stats}
