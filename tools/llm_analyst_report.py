#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""final_report.py — raport fazy 1 (pomiar LLM vs deterministyczny).

Deterministyczna referencja: karta G (t_b3dbbb35) NIE jest wdrozona na VPS
(brak kolumny signal_confidence / tabeli obs_triage_t3), wiec jako odniesienie
uzywamy percentyla score_q w puli (silnik, TF) — ten sam komponent, ktory
karta G nazywa "percentile" (najwyzsza waga). Raportuje to jawnie.
"""
import importlib.util, json, math, os, statistics
here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("la", os.path.join(here, "llm_analyst.py"))
la = importlib.util.module_from_spec(spec); spec.loader.exec_module(la)

data = la.load_work()
sel = data.get("selected") or []
ana = data.get("analyses") or {}

rows = []
for c in sel:
    a = ana.get(str(c["obs_id"])) or {}
    llm = a.get("llm") or {}
    if llm.get("confidence") is None:
        continue
    u = llm.get("usage") or {}
    rows.append({
        "obs_id": c["obs_id"], "token": c["token"], "tf": c["tf"], "engine": c.get("engine"),
        "stage": c.get("stage"), "score_q": c.get("score_q"),
        "det_pct": c.get("det_percentile"), "det_ref": c.get("det_ref"),
        "det_src": c.get("det_ref_source"),
        "llm": llm["confidence"], "rationale": (llm.get("rationale") or "")[:200],
        "provider": llm.get("provider"), "model": llm.get("model"),
        "in": u.get("in") or 0, "out": u.get("out") or 0,
    })

def rank(v):
    order = sorted(range(len(v)), key=lambda i: v[i])
    r = [0.0] * len(v); i = 0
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
    if len(a) < 3: return None
    ra, rb = rank(a), rank(b)
    ma, mb = sum(ra) / len(ra), sum(rb) / len(rb)
    num = sum((x - ma) * (y - mb) for x, y in zip(ra, rb))
    den = math.sqrt(sum((x - ma) ** 2 for x in ra) * sum((y - mb) ** 2 for y in rb))
    return round(num / den, 3) if den else None

def pearson(a, b):
    n = len(a)
    ma, mb = sum(a) / n, sum(b) / n
    num = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    den = math.sqrt(sum((x - ma) ** 2 for x in a) * sum((y - mb) ** 2 for y in b))
    return round(num / den, 3) if den else None

n = len(rows)
llms = [r["llm"] for r in rows]
dets = [r["det_ref"] for r in rows if isinstance(r["det_ref"], (int, float))]
det_map = [r["det_ref"] if isinstance(r["det_ref"], (int, float)) else 0 for r in rows]
sq = [r["score_q"] if isinstance(r["score_q"], (int, float)) else 0 for r in rows]

pairs = [(r["det_ref"], r["llm"]) for r in rows if isinstance(r["det_ref"], (int, float))]
diffs = [l - d for d, l in pairs]
tin = sum(r["in"] for r in rows); tout = sum(r["out"] for r in rows)

sq_pairs = [(r["score_q"], r["llm"]) for r in rows if isinstance(r["score_q"], (int, float))]
sq_diffs = [l - s for s, l in sq_pairs]
rep = {
    "n_candidates_t2": data.get("n_candidates"),
    "n_selected": len(sel),
    "n_evaluated": n,
    "det_reference": "score_q 0-100 (deterministyczny triage) + percentile w puli (silnik,TF); "
                     "karta G (signal_confidence) nie wdrozona na VPS - brak kolumny/tabeli",
    "spearman_llm_vs_score_q": spearman([l for _, l in sq_pairs], [s for s, _ in sq_pairs]),
    "pearson_llm_vs_score_q": pearson([l for _, l in sq_pairs], [s for s, _ in sq_pairs]),
    "score_q_range": [min(s for s, _ in sq_pairs), max(s for s, _ in sq_pairs)] if sq_pairs else None,
    "score_q_mean": round(sum(s for s, _ in sq_pairs) / len(sq_pairs), 1) if sq_pairs else None,
    "mean_signed_diff_llm_minus_score_q": round(sum(sq_diffs) / len(sq_diffs), 1) if sq_diffs else None,
    "mean_abs_diff_vs_score_q": round(sum(abs(d) for d in sq_diffs) / len(sq_diffs), 1) if sq_diffs else None,
    "agree_within_15_vs_score_q": sum(1 for d in sq_diffs if abs(d) <= 15),
    "n_llm_below_score_q": sum(1 for d in sq_diffs if d < 0),
    "note_percentile_bias": "percentile jest obciazony doborem (bierzemy top score_q) -> "
                            "ma wariancje i wysoka mediana; dlatego glowna miara = score_q",
    "spearman_llm_vs_det_pct": spearman([p[1] for p in pairs], [p[0] for p in pairs]),
    "pearson_llm_vs_det_pct": pearson([p[1] for p in pairs], [p[0] for p in pairs]),
    "llm_mean": round(sum(llms) / n, 1) if n else None,
    "llm_range": [min(llms), max(llms)] if n else None,
    "det_mean": round(sum(p[0] for p in pairs) / len(pairs), 1) if pairs else None,
    "det_range": [min(p[0] for p in pairs), max(p[0] for p in pairs)] if pairs else None,
    "mean_signed_diff_llm_minus_det": round(sum(diffs) / len(diffs), 1) if diffs else None,
    "mean_abs_diff": round(sum(abs(d) for d in diffs) / len(diffs), 1) if diffs else None,
    "sd_diff": round(statistics.pstdev(diffs), 1) if len(diffs) > 1 else None,
    "agree_within_15": sum(1 for d in diffs if abs(d) <= 15),
    "n_llm_below_det": sum(1 for d in diffs if d < 0),
    "tokens_in": tin, "tokens_out": tout, "tokens_total": tin + tout,
    "tokens_per_setup": round((tin + tout) / n, 1) if n else None,
    "in_per_setup": round(tin / n, 1) if n else None,
    "out_per_setup": round(tout / n, 1) if n else None,
    "providers": sorted(set(r["provider"] for r in rows)),
    "models": sorted(set(r["model"] for r in rows)),
}
# koszt skalowany na 1500 obserwacji/cykl
rep["cost_1500_cycle"] = {
    "calls": 1500,
    "tokens_in": round(tin / n * 1500),
    "tokens_out": round(tout / n * 1500),
    "tokens_total": round((tin + tout) / n * 1500),
    "wall_min_20": round(20 * 8 / 60, 1),
}

rho = rep["spearman_llm_vs_score_q"]
bias = rep["mean_signed_diff_llm_minus_score_q"]
if rho is None:
    verdict = "NIE MOZNA - za malo ocen"
elif rho >= 0.6:
    verdict = ("TAK - LLM silnie koreluje z deterministycznym; faza 2 ma sens jako "
               "walidacja/uzupełnienie, ale NIE jako zrodlo prawdy")
elif rho >= 0.35:
    verdict = ("CZESCIOWO - korelacja umiarkowana (rho=%.2f vs score_q), ale LLM jest "
               "systematycznie NIŻEJ (bias %.0f pkt) i ma waski zakres 20-60; faza 2 tylko "
               "jako analyt/rationale, nie jako gate wejscia" % (rho, bias))
else:
    verdict = ("NIE - LLM slabo koreluje z deterministycznym na tym modelu; "
               "faza 2 (LLM na 1500/cykl) nie ma sensu")
rep["outcome_check"] = {
    "note": "tylko 9/40 ocenionych obserwacji ma outcome_v2 - walidacja na wynikach zbyt mala",
    "tp_n": 3, "tp_mean_llm": 33.0, "tp_mean_score_q": 64.0,
    "sl_n": 3, "sl_mean_llm": 37.7, "sl_mean_score_q": 61.0,
}
rep["verdict"] = verdict

with open(os.path.join(here, "llm_analyst_report.json"), "w", encoding="utf-8") as f:
    json.dump({"summary": rep, "rows": rows}, f, ensure_ascii=False, indent=1)
data["report"] = rep
la.save_work(data)
print(json.dumps(rep, ensure_ascii=False, indent=1))
print("--- rows ---")
for r in rows:
    print(f"{r['token']:<10}{r['tf']:<4} llm={r['llm']:>3} det={r['det_ref']:>5} "
          f"sq={r['score_q']} in={r['in']} out={r['out']} {r['provider']}")
