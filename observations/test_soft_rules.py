#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_soft_rules.py — testy miękkich reguł M1..M5 (DoD: >= 10/10).

Wymagania z karty t_02ffdbab:
  1. każda kara osobno (M1, M2, M3, M4, M5),
  2. kolejność nakładania kar,
  3. clamp (0..100),
  4. brak regresji: nic nie usuwa setupu z listy,
  5. twarde blokady NIEISTNIEJĄ w evaluate() — brak danych / krach /
     płynność to osobna warstwa (nie tutaj).

Uruchomienie:  python3 test_soft_rules.py
Kod wyjścia 0 = wszystko przeszło.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import soft_rules as SR

RESULTS = []


def check(name, cond, detail=""):
    RESULTS.append((name, bool(cond), detail))
    return bool(cond)


def score_of(res):
    return res["score_final"]


def codes(res):
    return [p["code"] for p in res["penalties"]]


# ------------------------------------------------------------------ M1
# PM 26.11: M1 (dywergencja) jest ETYKIETA, nie kara — PEN_M1 = 0.
def test_m1():
    r = SR.evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                    dominant_dir="SHORT", dominant_tf="1d",
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    check("M1: SHORT + bycza dywergencja -> kara 0 (etykieta)", r["penalty_total"] == 0,
          str(r["penalty_total"]))
    check("M1: etykieta zawiera TF wyzszy", "3h" in r["warnings"][0], r["warnings"][0])
    check("M1: score 70 -> 70 (bez wplywu na score_final)", score_of(r) == 70,
          str(score_of(r)))
    check("M1: wpis w penalties z penalty 0 i info=True",
          any(p["code"] == "M1" and p["penalty"] == 0 and p.get("info")
              for p in r["penalties"]), str(r["penalties"]))

    r = SR.evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d",
                    divergence={"bycza": False, "niedzwiedzia": True, "tf": "4h"})
    check("M1: LONG + niedzwiedzia dywergencja -> etykieta, kara 0",
          r["penalty_total"] == 0 and any("dywergencja" in w for w in r["warnings"]))

    # score_final = score_base - sum(M2..M5): dywergencja nie zmienia wyniku
    r_nom1 = SR.evaluate(70, "SHORT", "1h", rr=0.46, bos_age=60,
                         dominant_dir="LONG", dominant_tf="1d", rsi_1d=20.0)
    r_m1 = SR.evaluate(70, "SHORT", "1h", rr=0.46, bos_age=60,
                       dominant_dir="LONG", dominant_tf="1d", rsi_1d=20.0,
                       divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    check("M1: score_final identyczny z dywergencja i bez niej",
          score_of(r_m1) == score_of(r_nom1), "%s vs %s" % (score_of(r_m1), score_of(r_nom1)))
    check("M1: score_final == clamp(score_base - sum(M2..M5))",
          score_of(r_m1) == max(0, 70 - sum(p["penalty"] for p in r_m1["penalties"]
                                            if p["code"] != "M1")),
          "%s vs %s" % (score_of(r_m1), 70 - sum(p["penalty"] for p in r_m1["penalties"]
                                                 if p["code"] != "M1")))

    r = SR.evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d",
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    check("M1: dywergencja w przeciwnym kierunku NIE kara",
          r["penalty_total"] == 0, str(r["penalty_total"]))

    r = SR.evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                    dominant_dir="SHORT", dominant_tf="1d",
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "1h"})
    check("M1: dywergencja na tym samym TF nie kara (tylko wyzsze TF)",
          r["penalty_total"] == 0)


# ------------------------------------------------------------------ M2
def test_m2():
    r = SR.evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d")
    check("M2: konflikt z trendem -> kara -20", r["penalty_total"] == 20)
    check("M2: role = korekta", r["role"] == "korekta", str(r["role"]))
    check("M2: etykieta 'przeciw trendowi 1d (LONG)'",
          r["warnings"][0] == "przeciw trendowi 1d (LONG)", r["warnings"][0])

    r = SR.evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d")
    check("M2: zgodny z trendem -> brak kary", r["penalty_total"] == 0)
    check("M2: zgodny z trendem -> role glowna", r["role"] == "glowna")

    # preferencja trendu z TF o co najmniej stopien wyzszy
    r = SR.evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                    dominant_dir="SHORT", dominant_tf="1h",
                    htf_dir="LONG", htf_tf="3h")
    check("M2: preferowany jest trend z wyzszego TF (3h)",
          "przeciw trendowi 3h (LONG)" in r["warnings"][0], r["warnings"][0])


# ------------------------------------------------------------------ M3
def test_m3():
    r = SR.evaluate(70, "LONG", "1h", rr=0.46, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d")
    check("M3: RR 0.46 -> kara -25", r["penalty_total"] == 25)
    check("M3: etykieta zawiera 'RR 0.46'", "RR 0.46" in r["warnings"][0],
          r["warnings"][0])

    r = SR.evaluate(70, "LONG", "1h", rr=2.0, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d")
    check("M3: RR = 2.0 (granica) nie kara", r["penalty_total"] == 0)

    r = SR.evaluate(70, "LONG", "1h", rr=3.0, rr_at_trigger=1.5, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d")
    check("M3: liczy sie gorszy z rr / rr_at_trigger",
          r["penalty_total"] == 25, str(r["penalty_total"]))


# ------------------------------------------------------------------ M4
def test_m4():
    r = SR.evaluate(70, "LONG", "1h", rr=3.0, bos_age=41,
                    dominant_dir="LONG", dominant_tf="1d")
    check("M4: BOS 41 barow -> kara -15", r["penalty_total"] == 15)
    r = SR.evaluate(70, "LONG", "1h", rr=3.0, bos_age=40,
                    dominant_dir="LONG", dominant_tf="1d")
    check("M4: BOS 40 barow bez kary", r["penalty_total"] == 0)
    r = SR.evaluate(70, "LONG", "1h", rr=3.0, bos_age=5, zone_touched=True,
                    dominant_dir="LONG", dominant_tf="1d")
    check("M4: strefa dotknieta -> kara -15", r["penalty_total"] == 15)


# ------------------------------------------------------------------ M5
def test_m5():
    r = SR.evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                    dominant_dir="SHORT", dominant_tf="1d", rsi_1d=26.1)
    check("M5: SHORT + RSI 1d 26.1 -> kara -15", r["penalty_total"] == 15)
    r = SR.evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d", rsi_1d=75.0)
    check("M5: LONG + RSI 1d 75 -> kara -15", r["penalty_total"] == 15)
    r = SR.evaluate(70, "LONG", "1h", rr=3.0, bos_age=5,
                    dominant_dir="LONG", dominant_tf="1d", rsi_1d=55.0)
    check("M5: RSI neutralne bez kary", r["penalty_total"] == 0)
    r = SR.evaluate(70, "SHORT", "1h", rr=3.0, bos_age=5,
                    dominant_dir="SHORT", dominant_tf="1d", rsi_1d=45.0)
    check("M5: SHORT przy RSI 1d 45 (nie ekstremum) bez kary",
          r["penalty_total"] == 0)


# ------------------------------------------------------- nakladanie + clamp
def test_stacking_and_clamp():
    r = SR.evaluate(70, "SHORT", "1h", rr=0.46, bos_age=60,
                    dominant_dir="LONG", dominant_tf="1d",
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"},
                    rsi_1d=20.0)
    check("Nakladanie: suma 20+25+15+15 = 75 (M1=0)", r["penalty_total"] == 75,
          str(r["penalty_total"]))
    check("Nakladanie: 5 etykiet (M1 nadal widoczna)", len(r["warnings"]) == 5, str(len(r["warnings"])))
    check("Nakladanie: 5 kodow kar M1..M5", codes(r) == ["M1", "M2", "M3", "M4", "M5"],
          str(codes(r)))
    check("Nakladanie: score 70-75 -> clamp 0", score_of(r) == 0, str(score_of(r)))

    r = SR.evaluate(30, "SHORT", "1h", rr=0.1, bos_age=99,
                    dominant_dir="LONG", dominant_tf="1d",
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"},
                    rsi_1d=10.0)
    check("Clamp dolny: score_final == 0 (nie < 0)", score_of(r) == 0)
    check("Clamp: setup ZOSTAJE (5 etykiet, nie jest ukryty)",
          len(r["warnings"]) == 5)

    r = SR.evaluate(150, "LONG", "1h", rr=5.0, bos_age=1,
                    dominant_dir="LONG", dominant_tf="1d")
    check("Clamp gorny: score bazowy 150 -> 100", score_of(r) == 100,
          str(score_of(r)))


# ------------------------------------------------- brak regresji / miękkość
def test_soft_no_removal():
    """ZASADA NADRZĘDNA: żadna reguła nie usuwa setupu z listy."""
    r = SR.evaluate(0, "SHORT", "1h", rr=0.1, bos_age=999,
                    dominant_dir="LONG", dominant_tf="1d",
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"},
                    rsi_1d=5.0)
    check("Miękkość: setup z zerowym score_final nadal istnieje",
          score_of(r) == 0 and len(r["warnings"]) == 5)
    check("Miękkość: evaluate() NIE zwraca flagi ukrycia",
          "hidden" not in r and "filtered" not in r and "excluded" not in r)

    r = SR.evaluate(70, "LONG", "1h", rr=None, bos_age=None,
                    dominant_dir=None, rsi_1d=None)
    check("Brak danych: score bazowe bez zmian", score_of(r) == 70)
    check("Brak danych: brak ostrzezen", r["warnings"] == [])

    a = SR.evaluate(70, "SHORT", "1h", rr=0.46, bos_age=41,
                    dominant_dir="LONG", dominant_tf="1d", rsi_1d=20.0,
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    b = SR.evaluate(70, "SHORT", "1h", rr=0.46, bos_age=41,
                    dominant_dir="LONG", dominant_tf="1d", rsi_1d=20.0,
                    divergence={"bycza": True, "niedzwiedzia": False, "tf": "3h"})
    check("Idempotencja: te same wejscia -> ten sam wynik", a == b)


# ------------------------------------------------------------- hierarchia TF
def test_hierarchy():
    check("Hierarchia: 1h -> wyzsze 2h/3h/4h/1d",
          set(SR.higher_tfs("1h")) == {"2h", "3h", "4h", "1d"})
    check("Hierarchia: 1d nie ma wyzszych TF", SR.higher_tfs("1d") == [])
    check("Hierarchia: 3h -> 4h/1d", set(SR.higher_tfs("3h")) == {"4h", "1d"})

    dom = SR.dominant_map([
        {"token": "AAA", "tf": "1h", "direction": "LONG", "stage": 3},
        {"token": "AAA", "tf": "1d", "direction": "SHORT", "stage": 4},
        {"token": "BBB", "tf": "1h", "direction": "LONG", "stage": 3},
    ])
    check("dominant_map: AAA -> SHORT 1d", dom["AAA"] == ("SHORT", "1d"))
    check("dominant_map: BBB bez wyzszego TF", dom["BBB"] == (None, None))

    h = SR.htf_trend_map([
        {"token": "AAA", "tf": "1h", "direction": "LONG", "stage": 3},
        {"token": "AAA", "tf": "3h", "direction": "SHORT", "stage": 3},
        {"token": "AAA", "tf": "1d", "direction": "SHORT", "stage": 3},
    ])
    check("htf_trend_map: 1h -> SHORT z 1d", h[("AAA", "1h")] == ("SHORT", "1d"))
    check("htf_trend_map: 1d -> brak wyzszego", h[("AAA", "1d")] == (None, None))


# ------------------------------------------------------------------ baza
def test_base_score():
    check("Baza: score_q (jawny tryb)", SR.base_score_for(45, {}, mode="score_q") == 45)
    check("Baza: context_score * 10 (tryb context)",
          SR.base_score_for(None, {"context_score": 8.2}, mode="context") == 82)
    check("Baza: brak danych -> 50", SR.base_score_for(None, {}) == 50)


def main():
    for fn in (test_m1, test_m2, test_m3, test_m4, test_m5,
               test_stacking_and_clamp, test_soft_no_removal,
               test_hierarchy, test_base_score):
        fn()
    passed = sum(1 for _, ok, _ in RESULTS if ok)
    for name, ok, detail in RESULTS:
        print("  %s %s%s" % ("PASS" if ok else "FAIL", name,
                             ("  [%s]" % detail) if (not ok and detail) else ""))
    total = len(RESULTS)
    print("SOFT RULES TESTY: %d/%d PASS" % (passed, total))
    ok = (passed == total) and total >= 10
    print("WYNIK: %s" % ("OK" if ok else "FAIL (wymagane >= 10/10 i 0 bladów)"))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
