#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
context_engine.py — WIELOWYMIAROWY SILNIK KONTEKSTU (referencja dla HL Screenera).

Cel: zamienić zerojedynkową decyzję ("score < 0 -> odrzuć") na CIĄGŁĄ ocenę
sytuacji, z jawnym rozkładem na osie, profilami rynkowymi i skalibrowanym
prawdopodobieństwem. Zero I/O, zero globalnego stanu — czysta funkcja + config.

Architektura (5 warstw, każda niezależna):
  L0  cechy        surowe liczby z geometrii/wskaźników (FEATURES)
  L1  kalibracja   bin -> lift log-odds, kurczony do bazy (shrinkage k)
  L2  osie         x_a in [-1,1] (kierunkowo do setupu) + reliability
  L3  profil       klasyfikacja reżimu setupu + wagi warunkowe profilu
  L4  werdykt      logit -> conviction 0..100, p_win, conflict, missing, veto

Decyzja NIE jest binarna: silnik zawsze zwraca wartość 0..100 i rozkład
wkładów. Twarde veto istnieje WYŁĄCZNIE dla błędnej geometrii (SL po złej
stronie, RR<=0), nie dla znaku score.

Autor: HL Dev (audyt M3, 2026-11-26)
"""

import json
import math
from dataclasses import dataclass, field, asdict
from typing import Any, Callable, Dict, List, Optional, Tuple

EPS = 1e-9
SHRINK_K = 12.0          # kurczenie komórek: n/(n+k)
TAU = 1.0                # skala tanh dla osi
MIN_CELL_N = 25          # komórka poniżej -> spada do szerszego binu
PROFILE_CONFLICT_X = 0.30  # próg |x| dla uznania osi za "mówiącą"


# ─────────────────────────────────────────────────────── L0: cechy
def _bins(value, edges: List[float]) -> str:
    """Dyskretyzacja. Zwraca etykietę binu ['<1','1-2','2-5','>=5']."""
    if value is None:
        return "brak"
    for i, e in enumerate(edges):
        if value < e:
            return ("<%.3g" % e) if i == 0 else ("%.3g-%.3g" % (edges[i - 1], e))
    return ">=%.3g" % edges[-1]


def _get(d: dict, *names, default=None):
    for n in names:
        if n in d and d[n] is not None:
            return d[n]
    return default


def feat_sweep(rec) -> Optional[str]:
    ctx = rec.get("ctx") or {}
    s = ctx.get("sweep")
    if isinstance(s, dict):
        return "sweep:%s" % (s.get("kind") or "tak")
    return "sweep:tak" if s else "sweep:nie"


def feat_entry_variant(rec) -> Optional[str]:
    return "variant:%s" % ((rec.get("ctx") or {}).get("entry_variant") or "brak")


def feat_bos_age(rec) -> Optional[str]:
    return "bos_age:" + _bins(_get(rec.get("ctx") or {}, "bos_age"), [1, 3, 6, 12])


def feat_unmitigated(rec) -> Optional[str]:
    return "unmit:" + ("tak" if (rec.get("ctx") or {}).get("unmitigated") else "nie")


def feat_width_atr(rec) -> Optional[str]:
    return "width_atr:" + _bins(_get(rec.get("ctx") or {}, "width_atr"), [0.5, 1.0, 1.5, 2.2])


def feat_sl_atr(rec) -> Optional[str]:
    return "sl_atr:" + _bins(_get(rec.get("ctx") or {}, "sl_atr"), [0.5, 1.0, 2.0, 3.0])


def feat_rr(rec) -> Optional[str]:
    return "rr:" + _bins(_get(rec.get("ctx") or {}, "rr"), [1.0, 2.0, 2.5, 3.5, 5.0])


def feat_stage(rec) -> Optional[str]:
    st = rec.get("stage")
    return "stage:%s" % ("brak" if st is None else int(st))


def feat_retrace(rec) -> Optional[str]:
    return "retrace:" + _bins(_get(rec.get("ctx") or {}, "retrace"), [0.25, 0.5, 0.75, 1.0, 2.0])


def feat_trend_align(rec) -> Optional[str]:
    ctx = rec.get("ctx") or {}
    td = ctx.get("trend_dir")
    if not td:
        return "trend:brak"
    same = str(td).upper()[:4] == str(rec.get("direction", ""))[:4]
    return "trend:" + ("zgodny" if same else "przeciwny")


def feat_context_score(rec) -> Optional[str]:
    return "ctx_score:" + _bins(_get(rec.get("ctx") or {}, "context_score"), [5.0, 6.5, 7.5])


def feat_div_score(rec) -> Optional[str]:
    return "div:" + _bins(_get(rec.get("ctx") or {}, "div_score"), [40, 60, 80])


def feat_funding(rec) -> Optional[str]:
    """Przepływ/pozycjonowanie: |funding| w jednostkach odchylenia (do zasilenia w P2)."""
    fz = _get(rec.get("ctx") or {}, "funding_z", "funding_abs")
    if fz is None:
        return "flow:brak"
    return "flow:" + _bins(abs(float(fz)), [0.5, 1.5, 3.0, 6.0])


def feat_indicator(rec) -> Optional[str]:
    """Konfluencja wskaźników jako PERCENTYL w kohorcie (nie surowa suma).

    rec['indicator_pct'] = percentyl 0..100 w danym przebiegu (cross-section),
    rec['indicator_align'] = czy znak score zgadza się z kierunkiem setupu.
    W produkcji wypełniane przez normalizator (P1); historycznie niedostępne.
    """
    pct = rec.get("indicator_pct")
    if pct is None:
        return "ind:brak"
    align = "zgodny" if rec.get("indicator_align") else "przeciwny"
    return "ind:%s:" % align + _bins(pct, [20, 40, 60, 80])


# Oś -> cechy. Kolejność ma znaczenie tylko dla czytelności.
AXES: Dict[str, List[Tuple[str, Callable]]] = {
    "structure": [
        ("sweep", feat_sweep),
        ("entry_variant", feat_entry_variant),
        ("bos_age", feat_bos_age),
        ("unmitigated", feat_unmitigated),
        ("zone_width_atr", feat_width_atr),
        ("sl_atr", feat_sl_atr),
        ("rr", feat_rr),
    ],
    "position": [
        ("stage", feat_stage),
        ("retrace", feat_retrace),
    ],
    "trend": [
        ("trend_align", feat_trend_align),
    ],
    "regime": [
        ("context_score", feat_context_score),
    ],
    "divergence": [
        ("div_score", feat_div_score),
    ],
    "indicator": [
        ("indicator_pct", feat_indicator),
    ],
    "flow": [
        ("funding_z", feat_funding),
    ],
}


# ─────────────────────────────────────────── L1/L2: kalibracja i osie
def logit(p: float) -> float:
    p = min(1 - 1e-6, max(1e-6, p))
    return math.log(p / (1 - p))


def sigmoid(z: float) -> float:
    if z >= 0:
        e = math.exp(-z)
        return 1.0 / (1.0 + e)
    e = math.exp(z)
    return e / (1.0 + e)


@dataclass
class CellStat:
    n: int
    wins: int
    lift: float      # log-odds vs base rate (po kurczeniu)
    conf: float      # n/(n+k)


def fit_cells(records: List[dict], base_rate: float, k: float = SHRINK_K) -> Dict[str, Dict[str, CellStat]]:
    """Zbiera komórki per cecha. `records` = [{'features': {feat: label}, 'win': 0/1}]."""
    out: Dict[str, Dict[str, CellStat]] = {}
    for fname in {f for feats in AXES.values() for f, _ in feats}:
        buckets: Dict[str, List[int]] = {}
        for r in records:
            lab = r["features"].get(fname)
            if lab is None:
                continue
            buckets.setdefault(lab, []).append(r["win"])
        cells: Dict[str, CellStat] = {}
        for lab, ys in buckets.items():
            if lab is None or str(lab).endswith("brak") or str(lab) == "brak":
                continue  # brak danych to NIE sygnał: nie tworzymy komórki kalibracyjnej
            n = len(ys)
            w = sum(ys)
            p = (w + k * base_rate) / (n + k)
            cells[lab] = CellStat(n=n, wins=w, lift=logit(p) - logit(base_rate), conf=n / (n + k))
        out[fname] = cells
    return out


def extract_features(rec: dict) -> Dict[str, Optional[str]]:
    feats = {}
    for feats_list in AXES.values():
        for fname, fn in feats_list:
            try:
                feats[fname] = fn(rec)
            except Exception:
                feats[fname] = None
    return feats


def axis_scores(features: Dict[str, Optional[str]], cells: Dict[str, Dict[str, CellStat]],
                tau: float = TAU) -> Dict[str, dict]:
    """L2: x in [-1,1], reliability = pokrycie * średnia pewność komórek."""
    out = {}
    for axis, feats in AXES.items():
        num = 0.0
        confs = []
        present = 0
        known = 0
        for fname, _ in feats:
            lab = features.get(fname)
            if lab is None:
                continue
            present += 1
            cell = cells.get(fname, {}).get(lab)
            if cell is None or cell.conf <= 0:
                continue
            known += 1
            num += cell.lift * cell.conf
            confs.append(cell.conf)
        x = math.tanh(num / tau) if known else 0.0
        coverage = (known / present) if present else 0.0
        reliability = coverage * (sum(confs) / len(confs) if confs else 0.0)
        out[axis] = {
            "x": round(x, 4),
            "reliability": round(reliability, 4),
            "coverage": round(coverage, 4),
            "raw_lift_sum": round(num, 4),
        }
    return out


# ─────────────────────────────────────────── L3: profile
PROFILE_RULES = [
    # (nazwa, warunek na osiach i rekordzie, mnożniki wag osi)
    ("REVERSAL_SWEEP", lambda r, a: bool((r.get("ctx") or {}).get("sweep")) and a["structure"]["x"] > 0.15,
     {"structure": 1.4, "indicator": 0.4, "trend": 0.5, "regime": 0.7, "position": 1.0, "divergence": 1.2}),
    ("LATE_CHASE", lambda r, a: (r.get("stage") is not None and int(r["stage"]) >= 4)
     or (_get(r.get("ctx") or {}, "retrace", 0) or 0) > 1.5,
     {"structure": 0.9, "indicator": 0.7, "trend": 0.6, "regime": 0.8, "position": 1.6, "divergence": 0.8}),
    ("TREND_CONTINUATION", lambda r, a: a["structure"]["x"] > 0.15 and a["trend"]["x"] > 0.1 and a["regime"]["x"] > -0.2,
     {"structure": 1.1, "indicator": 1.2, "trend": 1.3, "regime": 1.2, "position": 1.0, "divergence": 0.7}),
    ("COMPRESSION", lambda r, a: all(abs(a[k]["x"]) < 0.2 for k in ("structure", "position", "trend")),
     {k: 0.8 for k in AXES}),
]


def classify_profile(rec: dict, axes: Dict[str, dict]) -> dict:
    matched = []
    for name, cond, mult in PROFILE_RULES:
        try:
            if cond(rec, axes):
                matched.append((name, mult))
        except Exception:
            continue
    if not matched:
        primary, mult = "NEUTRAL", {k: 1.0 for k in AXES}
    else:
        primary, mult = matched[0]
    return {
        "kind": primary,
        "secondary": [m[0] for m in matched[1:]],
        "weight_multipliers": mult,
    }


# ─────────────────────────────────────────── L4: werdykt
DEFAULT_WEIGHTS = {"structure": 1.0, "position": 1.0, "trend": 0.3, "regime": 0.3,
                   "divergence": 0.4, "indicator": 0.6}


@dataclass
class EngineConfig:
    version: str = "ctx-1"
    weights: Dict[str, float] = field(default_factory=lambda: dict(DEFAULT_WEIGHTS))
    bias: float = 0.0
    base_rate: float = 0.25
    cells: Dict[str, Dict[str, dict]] = field(default_factory=dict)
    profile_conditional: bool = True
    tau: float = TAU
    # progi tylko do ETYKIET UI, nie do odrzucania
    bands: Dict[str, float] = field(default_factory=lambda: {
        "uwaga": 40, "obserwuj": 55, "mocny": 70, "elitarny": 85})

    def to_json(self) -> str:
        return json.dumps(asdict(self), ensure_ascii=False, sort_keys=True)

    @staticmethod
    def from_dict(d: dict) -> "EngineConfig":
        cells = {f: {lab: CellStat(**v) for lab, v in labs.items()} for f, labs in (d.get("cells") or {}).items()}
        return EngineConfig(
            version=d.get("version", "ctx-1"),
            weights=d.get("weights") or dict(DEFAULT_WEIGHTS),
            bias=d.get("bias", 0.0),
            base_rate=d.get("base_rate", 0.25),
            cells={f: {lab: {"n": c.n, "wins": c.wins, "lift": c.lift, "conf": c.conf} for lab, c in labs.items()}
                   for f, labs in cells.items()},
            profile_conditional=d.get("profile_conditional", True),
            tau=d.get("tau", TAU),
            bands=d.get("bands") or {},
        )


def _cells_from_config(cfg: EngineConfig) -> Dict[str, Dict[str, CellStat]]:
    return {f: {lab: CellStat(**v) for lab, v in labs.items()} for f, labs in cfg.cells.items()}


def geometry_veto(rec: dict) -> Optional[str]:
    """Twarde veto WYŁĄCZNIE dla niespójnej geometrii (nie dla znaku score)."""
    ctx = rec.get("ctx") or {}
    e, sl, tp = ctx.get("entry"), ctx.get("sl"), ctx.get("tp")
    d = str(rec.get("direction") or "").upper()
    if e and sl and tp and d in ("LONG", "SHORT"):
        if d == "LONG" and not (sl < e < tp):
            return "geometria: LONG wymaga sl < entry < tp"
        if d == "SHORT" and not (tp < e < sl):
            return "geometria: SHORT wymaga tp < entry < sl"
        if d == "LONG" and e - sl <= EPS:
            return "geometria: SL == entry"
    return None


def evaluate(rec: dict, cfg: EngineConfig) -> dict:
    """Główna funkcja: rekord rynku -> rekord oceny (schemat ctx-1)."""
    cells = _cells_from_config(cfg)
    features = extract_features(rec)
    axes = axis_scores(features, cells, tau=cfg.tau)
    profile = classify_profile(rec, axes)
    mult = profile["weight_multipliers"] if cfg.profile_conditional else {k: 1.0 for k in AXES}

    contributions = {}
    z = cfg.bias
    for axis in AXES:
        w = float(cfg.weights.get(axis, 0.0)) * float(mult.get(axis, 1.0))
        contrib = w * axes[axis]["x"] * axes[axis]["reliability"]
        contributions[axis] = round(contrib, 4)
        z += contrib

    p_raw = sigmoid(z)
    conviction = round(100.0 * p_raw, 1)
    # Ranking MUSI być niezależny od poziomu bazy (reżimu). Bias koduje
    # bazowy odsetek zwycięstw z okna kalibracji — po zmianie reżimu etykieta
    # "p_win" się starzeje, ale KOLEJNOŚĆ setupów nie. Do sortowania/filtrów
    # używamy conviction_pct (percentyl w bieżącej kohorcie, patrz rank_cohort).
    logit_rank = z - cfg.bias

    # konflikt: struktura vs konfluencja wskaźników, obie "mówiące"
    xs, xi = axes["structure"]["x"], axes["indicator"]["x"]
    conflict = 0.0
    if abs(xs) > PROFILE_CONFLICT_X and abs(xi) > PROFILE_CONFLICT_X and (xs > 0) != (xi > 0):
        conflict = round(min(1.0, min(abs(xs), abs(xi)) / 0.6), 3)

    bands = cfg.bands or {}
    if conviction >= bands.get("elitarny", 85):
        band = "elitarny"
    elif conviction >= bands.get("mocny", 70):
        band = "mocny"
    elif conviction >= bands.get("obserwuj", 55):
        band = "obserwuj"
    elif conviction >= bands.get("uwaga", 40):
        band = "uwaga"
    else:
        band = "brak"

    missing = [f for f, lab in features.items() if lab is None or lab.endswith("brak")]

    return {
        "v": "ctx-1",
        "engine_version": cfg.version,
        "token": rec.get("token"),
        "tf": rec.get("tf"),
        "direction": rec.get("direction"),
        "ts": rec.get("ts"),
        "axes": axes,
        "profile": profile,
        "logit": round(z, 4),
        "logit_rank": round(logit_rank, 4),
        "conviction": conviction,
        "band": band,
        "p_win": round(p_raw, 4),
        "conflict": conflict,
        "contributions": contributions,
        "veto": geometry_veto(rec),
        "missing": missing,
        "features": features,
        "base_rate": cfg.base_rate,
    }


# ─────────────────────────────────────────── FIT (kalibracja z danych)
def records_from_observations(rows: List[dict], win_fn=None) -> List[dict]:
    """Adapter: wiersze obs.sqlite (export JSONL) -> rekordy treningowe."""
    out = []
    for r in rows:
        if win_fn is not None:
            w = win_fn(r)
        else:
            w = 1 if (r.get("outcome_r") or 0) > 0 else 0
        if w is None:
            continue
        rec = dict(r)
        rec.setdefault("ctx", r.get("ctx") or {})
        out.append({"rec": rec, "features": extract_features(rec), "win": int(w)})
    return out


def fit_weights(records: List[dict], cells: Dict[str, Dict[str, CellStat]],
                iters: int = 3000, lr: float = 0.35, l2: float = 0.02) -> Tuple[Dict[str, float], float]:
    """Logistic regression (GD) na osiach x_a * reliability — uczy WAGI kombinacji."""
    xs = []
    ys = []
    for r in records:
        a = axis_scores(r["features"], cells)
        xs.append([a[k]["x"] * a[k]["reliability"] for k in AXES])
        ys.append(r["win"])
    n, m = len(xs), len(AXES)
    w = [0.0] * m
    b = 0.0
    for _ in range(iters):
        gw = [0.0] * m
        gb = 0.0
        for i in range(n):
            z = b + sum(w[j] * xs[i][j] for j in range(m))
            p = sigmoid(z)
            err = p - ys[i]
            for j in range(m):
                gw[j] += err * xs[i][j]
            gb += err
        for j in range(m):
            w[j] -= lr * (gw[j] / n + l2 * w[j])
        b -= lr * gb / n
    return {k: round(w[j], 4) for j, k in enumerate(AXES)}, round(b, 4)


def fit(rows: List[dict], win_fn=None, version: str = "ctx-1") -> Tuple[EngineConfig, dict]:
    records = records_from_observations(rows, win_fn=win_fn)
    if not records:
        raise ValueError("brak rekordów treningowych")
    base_rate = sum(r["win"] for r in records) / len(records)
    cells = fit_cells(records, base_rate)
    weights, bias = fit_weights(records, cells)
    cfg = EngineConfig(
        version=version, weights=weights, bias=bias, base_rate=base_rate,
        cells={f: {lab: asdict(c) for lab, c in labs.items()} for f, labs in cells.items()},
    )
    info = {"n_train": len(records), "base_rate": round(base_rate, 4)}
    return cfg, info


# ─────────────────────────────────────────── metryki
def auc(scores: List[float], labels: List[int]) -> float:
    pairs = sorted(zip(scores, labels), key=lambda p: p[0])
    n = len(pairs)
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        while j + 1 < n and pairs[j + 1][0] == pairs[i][0]:
            j += 1
        r = (i + j) / 2.0 + 1
        for k in range(i, j + 1):
            ranks[k] = r
        i = j + 1
    pos = sum(1 for _, l in pairs if l == 1)
    neg = n - pos
    if pos == 0 or neg == 0:
        return float("nan")
    sum_pos = sum(r for r, (_, l) in zip(ranks, pairs) if l == 1)
    return (sum_pos - pos * (pos + 1) / 2.0) / (pos * neg)


def rank_cohort(evals: List[dict]) -> List[dict]:
    """L4b: nadaje conviction_pct = percentyl w bieżącej kohorcie (przebiegu).

    To jest liczba, którą widzi trader w screenerze i po której filtruje —
    niezależna od reżimu, bo porównuje setup do reszty rynku TERAZ, a nie do
    bazowego odsetka z okna kalibracji.
    """
    if not evals:
        return evals
    order = sorted(range(len(evals)), key=lambda i: evals[i]["logit_rank"])
    n = len(order)
    for pos, i in enumerate(order):
        evals[i]["conviction_pct"] = round(100.0 * pos / max(1, n - 1), 1)
    return evals


if __name__ == "__main__":
    print("context_engine.py — moduł czysty; użyj validate_engine.py do walidacji.")
