#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""probe_score_vs_geometry.py — czy obecny scoring jest sprzeczny z geometrią?"""
import json, collections, statistics, datetime

rows = [json.loads(l) for l in open("obs_export.jsonl", encoding="utf-8")]
RESOLVED = {"tp", "sl", "invalidacja"}


def win(r):
    if r.get("outcome") not in RESOLVED or r.get("outcome_r") is None:
        return None
    return 1 if r["outcome_r"] > 0 else 0


def ctx(r):
    return r.get("ctx") or {}


lab = [r for r in rows if win(r) is not None]
print("rozliczone:", len(lab), "| z score_q:", sum(1 for r in lab if r.get("score_q") is not None))

print("\n== score_q: sweep vs bez sweepa ==")
for flag in (True, False):
    v = [r["score_q"] for r in lab if bool(ctx(r).get("sweep")) is flag and r.get("score_q") is not None]
    if v:
        print("   sweep=%-5s n=%3d  score_q med=%5.1f mean=%5.1f" % (flag, len(v), statistics.median(v), statistics.mean(v)))

print("\n== score_q: etap struktury ==")
for st in sorted({r["stage"] for r in lab}):
    v = [r["score_q"] for r in lab if r["stage"] == st and r.get("score_q") is not None]
    if v:
        print("   stage=%s n=%3d score_q med=%5.1f  win%%=%5.1f" % (
            st, len(v), statistics.median(v),
            100.0 * sum(win(r) for r in lab if r["stage"] == st) / max(1, len([r for r in lab if r["stage"] == st]))))

print("\n== score_q: entry_variant ==")
for var in {str(ctx(r).get("entry_variant")) for r in lab}:
    v = [r["score_q"] for r in lab if str(ctx(r).get("entry_variant")) == var and r.get("score_q") is not None]
    if v:
        print("   %-22s n=%3d score_q med=%5.1f" % (var, len(v), statistics.median(v)))

# percentyl score_q w bloku czasowym vs wynik
lab.sort(key=lambda r: r["ts"])
N = 5
blocks = [[] for _ in range(N)]
for i, r in enumerate(lab):
    blocks[int(i * N / len(lab))].append(r)


def pct_rank(vals):
    order = sorted(range(len(vals)), key=lambda i: vals[i])
    out = [0.0] * len(vals)
    for pos, i in enumerate(order):
        out[i] = 100.0 * pos / max(1, len(vals) - 1)
    return out


def auc(scores, labels):
    pairs = sorted(zip(scores, labels), key=lambda p: p[0])
    n = len(pairs); ranks = [0.0] * n; i = 0
    while i < n:
        j = i
        while j + 1 < n and pairs[j + 1][0] == pairs[i][0]:
            j += 1
        r = (i + j) / 2.0 + 1
        for k in range(i, j + 1):
            ranks[k] = r
        i = j + 1
    pos = sum(1 for _, l in pairs if l == 1); neg = n - pos
    if pos == 0 or neg == 0:
        return float("nan")
    return (sum(r for r, (_, l) in zip(ranks, pairs) if l == 1) - pos * (pos + 1) / 2.0) / (pos * neg)


sc, lb = [], []
for b in blocks:
    vals = [r["score_q"] or 0 for r in b]
    for r, p in zip(b, pct_rank(vals)):
        sc.append(p); lb.append(win(r))
print("\n== score_q PO NORMALIZACJI percentylowej (w bloku czasowym) ==")
print("   AUC = %.3f  (0.5 = brak informacji)" % auc(sc, lb))

# czy score_q jest sprzeczny z cechami, które realnie działają
print("\n== korelacja score_q z cechami o udokumentowanym efekcie ==")
pairs = {
    "sweep (tak=1)": lambda r: 1.0 if ctx(r).get("sweep") else 0.0,
    "post_sweep_reclaim": lambda r: 1.0 if ctx(r).get("entry_variant") == "post_sweep_reclaim" else 0.0,
    "role=korekta": lambda r: 1.0 if ctx(r).get("role") == "korekta" else 0.0,
    "retrace": lambda r: float(ctx(r).get("retrace") or 0),
}
for name, fn in pairs.items():
    xs = [(r["score_q"], fn(r)) for r in lab if r.get("score_q") is not None]
    mx = statistics.mean(x for x, _ in xs); my = statistics.mean(y for _, y in xs)
    cov = sum((x - mx) * (y - my) for x, y in xs) / len(xs)
    sx = statistics.pstdev([x for x, _ in xs]); sy = statistics.pstdev([y for _, y in xs])
    print("   corr(score_q, %-20s) = %+.3f" % (name + ")", cov / (sx * sy) if sx and sy else 0))
