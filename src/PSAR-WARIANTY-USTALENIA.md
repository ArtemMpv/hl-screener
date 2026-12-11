# PSAR (Parabolic SAR) — warianty do testowania

## Stan obecny
- Plik: `/root/src/psar-stats.js`
- Obecna logika: `ParabolicSAR(highs, lows, 0.02, 0.2)` → `{ sar, trend, signal }`
- psar-stats.js: mnożniki dla 7 tokenów (marginalne: 1.00-1.12)
- Liczba wariantów: 1 (tylko PSAR_Reversal)
- Używana biblioteka: własna implementacja w indicators.jsx

## Cel
Wszystkie warianty poniżej mają być zaimplementowane, przetestowane na 177 tokenach,
a ich mnożniki zapisane do psar-stats.js.

Formula mnożnika: `mult = 1.0 + (WR - 50) * 0.05`

---

## Pełna lista wariantów PSAR (~11)

### GRUPA A — Trend Direction
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| A1 | `PSAR_Trend` | PSAR trend UP = LONG, DOWN = SHORT | LONG/SHORT |
| A2 | `PSAR_Signal` | Cena powyżej PSAR = LONG, poniżej = SHORT | LONG/SHORT |

### GRUPA B — AF (Acceleration Factor)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| B1 | `PSAR_AF_Sens` | Niski AF (0.01) = większa czułość | szybkie sygnały |
| B2 | `PSAR_AF_Stnd` | Standard AF (0.02) | standard |
| B3 | `PSAR_AF_Slow` | Wysoki AF (0.05) = wolniejszy | mniej sygnałów |

### GRUPA C — Reversal
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| C1 | `PSAR_Reversal` | Zmiana PSAR trend = silny sygnał | STRONG LONG/SHORT |
| C2 | `PSAR_Reversal_Conf` | Reversal + potwierdzenie (np. RSI > 50) | CONFIRMED LONG/SHORT |

### GRUPA D — Distance
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| D1 | `PSAR_Distance` | Odległość ceny od PSAR = siła momentum | ciągły -1/+1 |
| D2 | `PSAR_Proximity` | Cena blisko PSAR = potential reversal | sygnal zbliżający |

### GRUPA E — MTF
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| E1 | `PSAR_MTF_Agree` | Zgoda trend PSAR na 15m + 1h + 3h | STRONG LONG/SHORT |

---

## Pełna lista wariantów PSAR (~11)

| Grupa | Count | Warianty |
|-------|-------|----------|
| A — Direction | 2 | A1, A2 |
| B — AF | 3 | B1, B2, B3 |
| C — Reversal | 2 | C1, C2 |
| D — Distance | 2 | D1, D2 |
| E — MTF | 1 | E1 |
| **RAZEM** | **10** | |

---

## Sygnały PSAR
- PSAR trend UP + cena powyżej = potwierdzenie LONG
- PSAR trend DOWN + cena poniżej = potwierdzenie SHORT
- Reversal (zmiana trendu) = silny sygnał kierunkowy
- AF = acceleration factor — im wyższy, tym szybszy SAR, więcej sygnałów ale więcej false positives

## Implementacja
- Każdy wariant = osobna funkcja w sequencerze
- Sygnał: ciągły -1.0 do +1.0 (min ~0.2/-0.2, nigdy dokładnie 0)
- Aggregation TF: MAX
- Scalp: 15m + 1h + 3h
- Swing: 1h + 3h + 1d

## Następne kroki
1. Zaimplementować wszystkie warianty w sequencerze VPS
2. Uruchomić backtest na 177 tokenach
3. Wygenerować mnożniki → psar-stats.js
4. Podłączyć psar-stats.js do scoringu w sequencerze
