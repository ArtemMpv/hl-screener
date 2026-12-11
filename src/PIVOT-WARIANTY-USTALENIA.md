# PIVOT Points — warianty do testowania

## Stan obecny
- Plik: `/root/src/pivot-stats.js`
- Pivot JEST w ScreenerTable.jsx (linie 158-182, 269-278) — ale jako logika inline
- Pivot NIE jest jako osobna funkcja w indicators.jsx
- pivot-stats.js: mnożniki dla 7 tokenów (0.50-1.54)
- Obecna logika: tylko 15m i 1h, punkty za bliskość S1-S3 (buy) lub R1-R3 (sell)

## Cel
Wszystkie warianty poniżej mają być zaimplementowane, przetestowane na 177 tokenach,
a ich mnożniki zapisane do pivot-stats.js.

Formula mnożnika: `mult = 1.0 + (WR - 50) * 0.05`

---

## Pełna lista wariantów PIVOT (~13)

### GRUPA A — Classic Pivot Points (Standard)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| A1 | `Pivot_Approach` | Cena zbliża się do pivota | neutralny |
| A2 | `Pivot_Bounce_S` | Cena odbija od wsparcia S1/S2/S3 | LONG |
| A3 | `Pivot_Bounce_R` | Cena odbija od oporu R1/R2/R3 | SHORT |

### GRUPA B — Fibonacci Pivot
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| B1 | `Pivot_Fib_S` | Cena przy Fibonacci support (38.2%, 61.8%) | LONG |
| B2 | `Pivot_Fib_R` | Cena przy Fibonacci resistance | SHORT |
| B3 | `Pivot_Fib_Deep` | Cena przy 78.6% Fib (głęboki retracement) | LONG/SHORT |

### GRUPA C — Woodie's Pivot
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| C1 | `Pivot_Woodie_S` | Woodie's pivot + wsparcie | LONG |
| C2 | `Pivot_Woodie_R` | Woodie's pivot + opór | SHORT |

### GRUPA D — Depth (S1-S3 / R1-R3)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| D1 | `Pivot_Depth_S1` | Blisko S1 = słabe wsparcie | weak LONG |
| D2 | `Pivot_Depth_S2` | Blisko S2 = średnie wsparcie | medium LONG |
| D3 | `Pivot_Depth_S3` | Blisko S3 = silne wsparcie | strong LONG |
| D4 | `Pivot_Depth_R1` | Blisko R1 = słaby opór | weak SHORT |
| D5 | `Pivot_Depth_R2` | Blisko R2 = średni opór | medium SHORT |
| D6 | `Pivot_Depth_R3` | Blisko R3 = silny opór | strong SHORT |

### GRUPA E — Break / Retest
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| E1 | `Pivot_Break_R` | Wybicie przez R1 = kontynuacja w górę | LONG |
| E2 | `Pivot_Break_S` | Wybicie przez S1 = kontynuacja w dół | SHORT |
| E3 | `Pivot_Retest_R` | Retest R1 po wybiciu = niedźwiedzi | SHORT |
| E4 | `Pivot_Retest_S` | Retest S1 po wybiciu = byczy | LONG |

---

## Pełna lista wariantów PIVOT (~13)

| Grupa | Count | Warianty |
|-------|-------|----------|
| A — Classic | 3 | A1, A2, A3 |
| B — Fibonacci | 3 | B1, B2, B3 |
| C — Woodie | 2 | C1, C2 |
| D — Depth | 6 | D1, D2, D3, D4, D5, D6 |
| E — Break/Retest | 4 | E1, E2, E3, E4 |
| **RAZEM** | **18** | |

---

## Sygnały PIVOT
- Cena < Pivot = bearish (Pivot to opór)
- Cena > Pivot = bullish (Pivot to wsparcie)
- S3 = najsilniejsze wsparcie (cena poniżej = silny bearish)
- R3 = najsilniejszy opór (cena powyżej = silny bullish)

## Implementacja
- Każdy wariant = osobna funkcja w sequencerze
- Sygnał: ciągły -1.0 do +1.0 (min ~0.2/-0.2, nigdy dokładnie 0)
- Aggregation TF: MAX
- Scalp: 15m + 1h
- Swing: 1h + 3h + 1d (pivot działa na każdym TF)

## Następne kroki
1. Zaimplementować wszystkie warianty w sequencerze VPS
2. Uruchomić backtest na 177 tokenach
3. Wygenerować mnożniki → pivot-stats.js
4. Podłączyć pivot-stats.js do scoringu w sequencerze
