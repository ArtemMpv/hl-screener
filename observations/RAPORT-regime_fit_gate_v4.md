# Bramka regime_fit — PF per kierunek (karta t_536920d6)
Licznik: outcome_v2 (przebudowany 03.12 22:34 UTC). Premia = +15 w `triage_core.score_from_sources` dla strony zgodnej z `regime_dir` (SHORT gdy RISK-OFF).
**Koliniowość:** reżim stale RISK-OFF → premia +15 wyłącznie dla SHORT (kandydaci: 300 SHORT z premią / 0 LONG). Komórka „LONG z premią" nie istnieje — to struktura danych, nie defekt pomiaru.
| komórka (alert+propozycja) | n | WR | PF |
|---|---|---|---|
| LONG z premią | 0 | — | — (n_low, pusta) |
| LONG bez premii | 137 | 46,7 % | 1,14 |
| SHORT z premią | 123 | 61,0 % | 2,44 |
| SHORT bez premii | 13 | 7,7 % | 0,03 (n_low) |
Kontrola epoki: SHORT po 30.11 (z premią) PF 2,44 vs SHORT przed 30.11 (premii nie było) PF 0,03 — to różnica epoki/rynku, nie premii.
Marginalne (weszły do T2 wyłącznie dzięki +15): n=107, WR 62,6 %, PF 2,60 vs core n=16, WR 50 %, PF 1,64 (n_low) → premia nie wpuszcza gorszych setupów. Paper (realne zlecenia): SHORT n=95 WR 57,9 % PF 3,05; LONG n=3 (n_low).
T2 na dzisiejszych 573 kandydatach: W1 (z premią) 0 LONG/11 SHORT; neutralizacja 1 LONG/10 SHORT (9,1 % long) — wynik 8L/2S z 01.12 (karta t_791b5b9f) **nie replikuje się** na bieżącym zbiorze.
**WERDYKT: nie można orzec zysku premii per kierunek** (koliniowość + LONG z premią pusta + SHORT bez premii n=13 n_low), **ale rekomendacja: ZOSTAWIĆ, nie neutralizować** — neutralizacja nie odtwarza 8L/2S (daje 1L/10S), PF dla SHORT z premią 2,44 > LONG 1,14, a margines wpuszczony przez premię ma lepsze PF niż core. Realna kara to −15 dla LONG w `ichimoku_rsi/engine.py:1763` (plan_score), nie premia regime_fit.
