#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""llm_analyst.py — faza 1 pomiaru LLM jako analityka setupow (READ-ONLY).

Zadanie: karta t_200ebcb0. Dane juz sa w bazie (40 obserwacji z llm_ts=1796335580545).
Skrypt NIE wywoluje LLM, NIE pisze do bazy, NIE zmienia score/selektora/sizingu.
Tryb sqlite: file:...?mode=ro — baza jest otwierana tylko do odczytu.

Wejscie:
  <OBS_DIR>/obs.sqlite              — obserwacje z llm_confidence
  <DATA_DIR>/module_report/llm_analyst_usage_phase1.json (opcjonalnie)
        — koszt tokenow z oryginalnego przebiegu LLM (zapis sesji karty t_83102933).
        Brak pliku => koszt = "brak danych".

Wyjscie:
  <DATA_DIR>/module_report/llm_analyst_phase1.json
  <DATA_DIR>/module_report/llm_analyst_phase1.md
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

from __future__ import annotations

import json
import math
import os
import sqlite3
import statistics

DB = os.path.join(DATA_ROOT, "observations", "obs.sqlite")
OUT_DIR = os.path.join(DATA_ROOT, "module_report")
OUT_JSON = os.path.join(OUT_DIR, "llm_analyst_phase1.json")
OUT_MD = os.path.join(OUT_DIR, "llm_analyst_phase1.md")
USAGE = os.path.join(OUT_DIR, "llm_analyst_usage_phase1.json")
LLM_TS = 1796335580545  # 2026-12-03 22:06:20 UTC — jedyny przebieg LLM


# ------------------------------------------------------------------ helpers
def rank(v):
    """Ranking ze średnimi rang dla remisów (1-based)."""
    order = sorted(range(len(v)), key=lambda i: v[i])
    r = [0.0] * len(v)
    i = 0
    while i < len(order):
        j = i
        while j + 1 < len(order) and v[order[j + 1]] == v[order[i]]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        for k in range(i, j + 1):
            r[order[k]] = avg
        i = j + 1
    return r


def spearman(a, b):
    if len(a) < 3:
        return None
    ra, rb = rank(a), rank(b)
    ma, mb = sum(ra) / len(ra), sum(rb) / len(rb)
    num = sum((x - ma) * (y - mb) for x, y in zip(ra, rb))
    den = math.sqrt(sum((x - ma) ** 2 for x in ra) * sum((y - mb) ** 2 for y in rb))
    return round(num / den, 4) if den else None


def pearson(a, b):
    n = len(a)
    if n < 2:
        return None
    ma, mb = sum(a) / n, sum(b) / n
    num = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    den = math.sqrt(sum((x - ma) ** 2 for x in a) * sum((y - mb) ** 2 for y in b))
    return round(num / den, 4) if den else None


def kendall_tau(a, b):
    """Tau-a (bruteforce O(n^2), n<=1000)."""
    n = len(a)
    if n < 2:
        return None
    conc = disc = tie_a = tie_b = 0
    for i in range(n):
        for j in range(i + 1, n):
            da = a[i] - a[j]
            db = b[i] - b[j]
            if da == 0 and db == 0:
                tie_a += 1
                tie_b += 1
            elif da == 0:
                tie_a += 1
            elif db == 0:
                tie_b += 1
            elif (da > 0) == (db > 0):
                conc += 1
            else:
                disc += 1
    den = math.sqrt((n * (n - 1) / 2 - tie_a) * (n * (n - 1) / 2 - tie_b))
    return round((conc - disc) / den, 4) if den else None


# ------------------------------------------------------------------ load
def load_rows(db_path=DB):
    """Czyta obserwacje z llm_confidence (bez filtrowania po llm_ts na walecie,
    zeby zweryfikowac, ze istnieje dokladnie jeden przebieg)."""
    uri = "file:%s?mode=ro" % db_path
    con = sqlite3.connect(uri, uri=True)
    try:
        cur = con.cursor()
        raw = cur.execute(
            "SELECT id, ts, token, direction, stage, score_q, context_json "
            "FROM observations WHERE context_json LIKE '%llm_confidence%' "
            "ORDER BY id"
        ).fetchall()
    finally:
        con.close()
    out = []
    for r in raw:
        try:
            cj = json.loads(r[6])
        except Exception:
            continue
        conf = cj.get("llm_confidence")
        if conf is None:
            continue
        try:
            conf = float(conf)
        except Exception:
            continue
        out.append({
            "obs_id": r[0], "ts": r[1], "token": r[2], "direction": r[3],
            "stage": r[4], "score_q": r[5], "llm_confidence": conf,
            "llm_ts": cj.get("llm_ts"), "llm_model": cj.get("llm_model"),
            "rationale_len": len(cj.get("llm_rationale") or ""),
            "score_base": cj.get("score_base"), "score_final": cj.get("score_final"),
            "tier": cj.get("tier"),
        })
    return out


def load_usage(path=USAGE):
    if not os.path.exists(path):
        return {"tokens_in": None, "tokens_out": None, "tokens_total": None,
                "status": "brak danych",
                "note": "brak pliku %s (koszt z oryginalnego przebiegu nieodzyskany)" % path}
    try:
        d = json.load(open(path, encoding="utf-8"))
    except Exception as e:
        return {"tokens_in": None, "tokens_out": None, "tokens_total": None,
                "status": "brak danych", "note": "blad wczytywania %s: %s" % (path, e)}
    tin = d.get("tokens_in")
    tout = d.get("tokens_out")
    return {
        "tokens_in": tin, "tokens_out": tout,
        "tokens_total": (tin + tout) if (tin is not None and tout is not None) else None,
        "status": "ok",
        "source": d.get("source"),
        "providers": d.get("providers"),
        "models": d.get("models"),
        "per_setup_in": round(tin / d["n"], 1) if d.get("n") and tin is not None else None,
        "per_setup_out": round(tout / d["n"], 1) if d.get("n") and tout is not None else None,
        "per_setup_total": round((tin + tout) / d["n"], 1) if d.get("n") and tin is not None else None,
    }


# ------------------------------------------------------------------ main
def build_report():
    rows = load_rows()
    runs = sorted({r["llm_ts"] for r in rows})
    target = [r for r in rows if r["llm_ts"] == LLM_TS]
    if not target:
        target = rows
    n = len(target)

    llm = [r["llm_confidence"] for r in target]
    sq = [r["score_q"] for r in target if isinstance(r["score_q"], (int, float))]
    sq_map = [r["score_q"] if isinstance(r["score_q"], (int, float)) else 0 for r in target]

    # --- rozrzut / rozklad confidence
    mean_conf = round(statistics.fmean(llm), 2) if n else None
    median_conf = round(statistics.median(llm), 2) if n else None
    sd_pop = round(statistics.pstdev(llm), 2) if n > 1 else None
    sd_samp = round(statistics.stdev(llm), 2) if n > 1 else None
    rng = [min(llm), max(llm)] if n else None
    iqr = None
    if n > 1:
        q = statistics.quantiles(llm, n=4, method="inclusive")
        iqr = round(q[2] - q[0], 2)

    below30 = sum(1 for x in llm if x < 30)
    above70 = sum(1 for x in llm if x > 70)
    eq30 = sum(1 for x in llm if x == 30)
    eq70 = sum(1 for x in llm if x == 70)

    # --- zgodnosc kierunkowa z deterministycznym score_q
    # konwencja: obie wartosci powyzej mediany swojej serii (lub obie ponizej) = zgodne
    med_conf = statistics.median(llm) if n else 0
    med_sq = statistics.median(sq_map) if n else 0
    conc = disc = 0
    for c, s in zip(llm, sq_map):
        if c == med_conf or s == med_sq:
            continue
        if (c > med_conf) == (s > med_sq):
            conc += 1
        else:
            disc += 1
    agree_dir = conc
    agree_dir_pct = round(100.0 * conc / (conc + disc), 1) if (conc + disc) else None

    # --- pary zgodne wzgledem mediany + Kendall
    tau = kendall_tau(llm, sq_map)

    # --- ile setupow LLM ocenilo "wysoko" a det. score nisko itd.
    diffs = [c - s for c, s in zip(llm, sq_map)]
    within15 = sum(1 for d in diffs if abs(d) <= 15)
    below = sum(1 for d in diffs if d < 0)

    # --- top-k zgodnosc (top 10 wg score_q: czy LLM daje tam wysokie confidence)
    order = sorted(range(n), key=lambda i: sq_map[i], reverse=True)
    top10 = order[:10]
    top10_conf = [llm[i] for i in top10]
    rest_conf = [llm[i] for i in order[10:]]

    usage = load_usage()

    # --- werdykt
    rho = spearman(llm, sq_map)
    if rho is None:
        verdict = "NIE — za malo ocen, faza 2 nie ma sensu"
    elif rho >= 0.6:
        verdict = ("TAK — LLM silnie koreluje z deterministycznym score_q (rho=%s), "
                   "ale nadal NIE jako zrodlo prawdy, tylko walidacja/rationale" % rho)
    elif rho >= 0.35:
        verdict = ("CZESCIOWO — korelacja umiarkowana (rho=%s vs score_q), ale LLM jest "
                   "systematycznie nizej (bias %.0f pkt) i waski zakres %s-%s; faza 2 tylko "
                   "jako analityk/rationale, NIE jako gate wejscia" % (rho, mean_conf - statistics.fmean(sq_map), rng[0], rng[1]))
    else:
        verdict = ("NIE — LLM slabo koreluje z deterministycznym score_q (rho=%s); "
                   "faza 2 (LLM na 1500/cykl) nie ma sensu" % rho)

    rep = {
        "generated_at_utc": __import__("datetime").datetime.now(
            __import__("datetime").timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source_db": DB,
        "source_db_mode": "ro",
        "llm_ts_target": LLM_TS,
        "llm_ts_runs_present": runs,
        "n_observations_total_with_llm": len(rows),
        "n": n,
        "model": sorted({r["llm_model"] for r in target if r["llm_model"]}),
        "spearman_llm_confidence_vs_score_q": rho,
        "pearson_llm_confidence_vs_score_q": pearson(llm, sq_map),
        "kendall_tau_llm_confidence_vs_score_q": tau,
        "llm_confidence_mean": mean_conf,
        "llm_confidence_median": median_conf,
        "llm_confidence_sd_population": sd_pop,
        "llm_confidence_sd_sample": sd_samp,
        "llm_confidence_range": rng,
        "llm_confidence_iqr": iqr,
        "llm_confidence_below_30": below30,
        "llm_confidence_eq_30": eq30,
        "llm_confidence_above_70": above70,
        "llm_confidence_eq_70": eq70,
        "score_q_mean": round(statistics.fmean(sq_map), 2) if n else None,
        "score_q_range": [min(sq_map), max(sq_map)] if n else None,
        "mean_signed_diff_llm_minus_score_q": round(statistics.fmean(diffs), 2) if n else None,
        "mean_abs_diff_llm_minus_score_q": round(statistics.fmean([abs(d) for d in diffs]), 2) if n else None,
        "agree_within_15_vs_score_q": within15,
        "n_llm_below_score_q": below,
        "directional_agreement_n": agree_dir,
        "directional_agreement_pct": agree_dir_pct,
        "directional_agreement_definition":
            "para (llm_confidence, score_q) liczona jako zgodna, gdy obie wartosci leza "
            "po tej samej stronie mediany wlasnej serii (mediany: conf %.1f, score_q %.1f); "
            "remisy z medianą pominięte" % (med_conf, med_sq),
        "top10_by_score_q_conf_mean": round(statistics.fmean(top10_conf), 2) if top10_conf else None,
        "rest_conf_mean": round(statistics.fmean(rest_conf), 2) if rest_conf else None,
        "cost_tokens": usage,
        "verdict": verdict,
        "no_production_impact": True,
        "rows": target,
    }
    return rep


def write_reports(rep):
    os.makedirs(OUT_DIR, exist_ok=True)
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(rep, f, ensure_ascii=False, indent=1)
    c = rep["cost_tokens"]
    if c.get("status") == "ok":
        cost = ("in %s / out %s / razem %s tokenow (%s per setup)" % (
            c["tokens_in"], c["tokens_out"], c["tokens_total"], c.get("per_setup_total")))
    else:
        cost = "brak danych"
    md = "\n".join([
        "# LLM analityk setupow — faza 1 (pomiar, bez wplywu na produkcje)",
        "- n = %s obserwacji (llm_ts=%s), model: %s" % (
            rep["n"], rep["llm_ts_target"], ", ".join(rep["model"]) or "-"),
        "- Spearman(llm_confidence, score_q) = %s | Pearson = %s | Kendall tau = %s" % (
            rep["spearman_llm_confidence_vs_score_q"], rep["pearson_llm_confidence_vs_score_q"],
            rep["kendall_tau_llm_confidence_vs_score_q"]),
        "- llm_confidence: srednia %s, mediana %s, sd %s, zakres %s-%s, IQR %s" % (
            rep["llm_confidence_mean"], rep["llm_confidence_median"], rep["llm_confidence_sd_sample"],
            rep["llm_confidence_range"][0], rep["llm_confidence_range"][1], rep["llm_confidence_iqr"]),
        "- ile <30: %s | ile >70: %s (z 40 ocen)" % (
            rep["llm_confidence_below_30"], rep["llm_confidence_above_70"]),
        "- zgodnosc kierunkowa z deterministycznym score_q: %s/%s par (%s%%)" % (
            rep["directional_agreement_n"],
            rep["directional_agreement_n"] + (rep["n"] - rep["directional_agreement_n"]),
            rep["directional_agreement_pct"]),
        "- bias LLM-score_q: %s pkt (srednia); zgodne w +-15 pkt: %s; ponizej score_q: %s/%s" % (
            rep["mean_signed_diff_llm_minus_score_q"], rep["agree_within_15_vs_score_q"],
            rep["n_llm_below_score_q"], rep["n"]),
        "- score_q: srednia %s, zakres %s-%s" % (
            rep["score_q_mean"], rep["score_q_range"][0], rep["score_q_range"][1]),
        "- koszt tokenow (in/out): %s" % cost,
        "- WERDYKT: %s" % rep["verdict"],
        "- Zero zmian w score/selektorze/wejsciach/sizingu; baza tylko do odczytu (mode=ro).",
    ])
    with open(OUT_MD, "w", encoding="utf-8") as f:
        f.write(md + "\n")
    return md


if __name__ == "__main__":
    rep = build_report()
    md = write_reports(rep)
    print(md)
    print("JSON:", OUT_JSON, os.path.getsize(OUT_JSON), "B")
    print("MD:", OUT_MD, os.path.getsize(OUT_MD), "B")
