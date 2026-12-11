# Bollinger Bands — warianty do testowania

## Stan obecny
- Plik: `/root/src/bb-stats.js`
- Obecna logika: `BollingerBands(closes, 20, 2, 2)` — tylko wyświetlanie pasm
- bb-stats.js: mnożniki dla 7 tokenów (NIE są podłączone w scoringu!)
- Liczba wariantów: 0 (ZERO implementacji w sequencerze)
- Używana biblioteka: `TI.BollingerBands`

## Cel
Wszystkie warianty poniżej mają być zaimplementowane, przetestowane na 177 tokenach,
a ich mnożniki zapisane do bb-stats.js.

Formula mnożnika: `mult = 1.0 + (WR - 50) * 0.05`

---

## Pełna lista wariantów BB (~22)

### GRUPA A — SQUEEZE (ścisnięcie pasm)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| A1 | `BB_Squeeze_Classic` | Szerokość pasm < X% średniej historycznej | LONG/SHORT |
| A2 | `BB_Squeeze_1SD` | Pasmo upper-lower < 1 SD od średniej | LONG/SHORT |
| A3 | `BB_Squeeze_Proximity` | Cena blisko obu pasm jednocześnie | LONG/SHORT |

### GRUPA B — BREAKOUT (wybicia)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| B1 | `BB_Break_Upper` | Cena wybija górne pasmo | SHORT |
| B2 | `BB_Break_Lower` | Cena wybija dolne pasmo | LONG |
| B3 | `BB_Break_Both` | Wybicie górnego LUB dolnego | LONG/SHORT |
| B4 | `BB_Retest_Upper` | Retest górnego pasma po wybiciu | SHORT |
| B5 | `BB_Retest_Lower` | Retest dolnego pasma po wybiciu | LONG |

### GRUPA C — POZYCJA CENY W PASMACH
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| C1 | `BB_Position_Upper` | Cena w górnych 20% pasm | SHORT |
| C2 | `BB_Position_Lower` | Cena w dolnych 20% pasm | LONG |
| C3 | `BB_Position_Middle` | Cena blisko środkowej (SMA) | NEUTRAL |
| C4 | `BB_Position_Percent` | Pozycja % ceny w pasmach (0-100) | ciągły -1/+1 |

### GRUPA D — BANDWIDTH (szerokość pasm)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| D1 | `BB_BandWidth_Narrow` | BandWidth < historyczny percentyl 10 | VOLATILITY squeeze |
| D2 | `BB_BandWidth_Wide` | BandWidth > historyczny percentyl 90 | VOLATILITY expand |

### GRUPA E — %B (pozycja względem pasm)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| E1 | `BB_PctB_Above_100` | %B > 100 (ponad górnym pasmem) | SHORT |
| E2 | `BB_PctB_Below_0` | %B < 0 (poniżej dolnego pasmem) | LONG |
| E3 | `BB_PctB_Mid` | %B blisko 50 (środek pasm) | NEUTRAL |
| E4 | `BB_PctB_Extreme` | %B blisko 0 lub 100 | sygnal zbliżający się |

### GRUPA F — MULTI-TIMEFRAME
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| F1 | `BB_MTF_Agree` | Zgoda BB direction na 15m + 1h + 3h jednocześnie | STRONG LONG/SHORT |
| F2 | `BB_MTF_Momentum` | BB pozycja + RSI/VWAP momentum confirmation | STRONG LONG/SHORT |

### GRUPA G — BB + VWAP COMBO
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| G1 | `BB_VWAP_Upper_Short` | BB górne pasmo = opór + VWAP poniżej ceny | SHORT |
| G2 | `BB_VWAP_Lower_Long` | BB dolne pasmo = support + VWAP powyżej ceny | LONG |
| G3 | `BB_VWAP_Middle_Cross` | Cena przecina middle band + VWAP confirmation | LONG/SHORT |

### GRUPA H — BANDWIDTH RATE OF CHANGE
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| H1 | `BB_BW_Rate_Fast` | Szybka kontrakcja pasm (szybki squeeze) | zbliżające się wybicie |
| H2 | `BB_BW_Rate_Slow` | Wolna kontrakcja pasm | konsolidacja |
| H3 | `BB_BW_Expansion_Speed` | Szybkość rozszerzania po wybiciu | potwierdzenie momentum |

---

## Pełna lista wariantów BB (~22)

| Grupa | Count | Warianty |
|-------|-------|----------|
| A — Squeeze | 3 | A1, A2, A3 |
| B — Breakout | 5 | B1, B2, B3, B4, B5 |
| C — Pozycja | 4 | C1, C2, C3, C4 |
| D — BandWidth | 2 | D1, D2 |
| E — %B | 4 | E1, E2, E3, E4 |
| F — MTF | 2 | F1, F2 |
| G — BB+VWAP | 3 | G1, G2, G3 |
| H — BW Rate | 3 | H1, H2, H3 |
| **RAZEM** | **22** | |

---

## Priorytety grup BB

| Priorytet | Grupa | Nazwa |
|-----------|-------|-------|
| 🔴 **1. (PRIORITY)** | **C** | **Pozycja ceny w pasmach (support/resistance)** |
| 🟡 2. | B | Breakout |
| 🟡 3. | A | Squeeze (volatility) |
| 🟢 4. | D | BandWidth |
| 🟢 5. | E | %B |
| 🟢 6. | F | Multi-Timeframe |

**WSZYSTKIE grupy będą testowane** — użytkownik potwierdził że każda jest ważna.

## Sygnały grupowe
- Period: 20 (standard)
- StdDev: 2 (standard)
- Squeeze threshold: historyczny percentyl 10 dla danego tokena
- Retest: do 10 świec między wybiciem a retestem
- BandWidth lookback: maksymalna ilość dostępnych danych
- %B scale: 0-100 (0 = dolne pasmo, 100 = górne pasmo)

## Implementacja
- Każdy wariant = osobna funkcja w sequencerze
- Sygnał: ciągły -1.0 do +1.0 (min ~0.2/-0.2, nigdy dokładnie 0)
- Aggregation TF: MAX
- Scalp: 15m + 1h + 3h
- Swing: 1h + 3h + 1d

## Następne kroki
1. Zaimplementować wszystkie warianty w sequencerze VPS
2. Uruchomić backtest na 177 tokenach
3. Wygenerować mnożniki -> bb-stats.js
4. Podłączyć bb-stats.js do scoringu w sequencerze
