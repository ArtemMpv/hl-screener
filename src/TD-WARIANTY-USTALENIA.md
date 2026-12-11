# TD Sequential — warianty do testowania

## Stan obecny
- Plik: `/root/src/td-stats.js`
- TD Sequential jest liczone PO STRONIE SERWERA (HyperLiquid API)
- td-stats.js: mnożniki dla 7 tokenów (0.98-2.56)
- Obecna logika w ScreenerTable.jsx: tdBuy ≥ 9 = BUY, tdSell ≥ 9 = SELL
- Używa: `ind.tdBuy` i `ind.tdSell` z serwera

## Cel
Wszystkie warianty poniżej mają być zaimplementowane, przetestowane na 177 tokenach,
a ich mnożniki zapisane do td-stats.js.

Formula mnożnika: `mult = 1.0 + (WR - 50) * 0.05`

---

## Pełna lista wariantów TD Sequential (~10)

### GRUPA A — Count thresholds
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| A1 | `TD_Buy_9` | tdBuy ≥ 9 = silny sygnał kupna | LONG |
| A2 | `TD_Sell_9` | tdSell ≥ 9 = silny sygnał sprzedaży | SHORT |
| A3 | `TD_Buy_5` | tdBuy ≥ 5 = wczesny sygnał kupna | weak LONG |
| A4 | `TD_Sell_5` | tdSell ≥ 5 = wczesny sygnał sprzedaży | weak SHORT |

### GRUPA B — Setup vs Countdown
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| B1 | `TD_Setup` | Setup (kierunek) vs Countdown (sygnał) | LONG/SHORT |
| B2 | `TD_Countdown` | Countdown = potwierdzenie setupu | potwierdzenie |

### GRUPA C — Risk/Confirmation
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| C1 | `TD_Risk_Reward` | TD setup + odległość do setup lows/highs | LONG/SHORT |
| C2 | `TD_Confirmation` | TD + potwierdzenie innym wskaźnikiem (RSI, BB) | CONFIRMED LONG/SHORT |

### GRUPA D — Aggression
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| D1 | `TD_Aggressive` | Krótszy TD (6-7-8 zamiast 9) | szybsze sygnały |
| D2 | `TD_Conservative` | Dłuższy TD (10-11-12) | mniej false positives |

### GRUPA E — MTF
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| E1 | `TD_MTF_Agree` | Zgoda TD setup na wielu TF jednocześnie | STRONG LONG/SHORT |

---

## Pełna lista wariantów TD (~10)

| Grupa | Count | Warianty |
|-------|-------|----------|
| A — Count thresholds | 4 | A1, A2, A3, A4 |
| B — Setup/Countdown | 2 | B1, B2 |
| C — Risk/Confirmation | 2 | C1, C2 |
| D — Aggression | 2 | D1, D2 |
| E — MTF | 1 | E1 |
| **RAZEM** | **11** | |

---

## Sygnały TD Sequential
- tdBuy ≥ 9 = przegrzanie niedźwiedzie → potencjalny reversal w górę
- tdSell ≥ 9 = przegrzanie bycze → potencjalny reversal w dół
- TD działa najlepiej na TF 1h+ jako filtr kierunkowy

## Implementacja
- Każdy wariant = osobna funkcja w sequencerze
- Sygnał: ciągły -1.0 do +1.0 (min ~0.2/-0.2, nigdy dokładnie 0)
- Aggregation TF: MAX
- Scalp: 15m + 1h + 3h
- Swing: 1h + 3h + 1d

## Następne kroki
1. Zaimplementować wszystkie warianty w sequencerze VPS
2. Uruchomić backtest na 177 tokenach
3. Wygenerować mnożniki → td-stats.js
4. Podłączyć td-stats.js do scoringu w sequencerze
