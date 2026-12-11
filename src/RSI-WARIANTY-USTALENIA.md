# RSI — warianty do testowania

## Stan obecny
- Plik: `/root/src/rsi-stats.js`
- Obecne warianty: RSI Cross 50, RSI_Div_20, RSI_45, RSI_55
- Obecna logika: basic RSI(close, 14) bez prawdziwej implementacji wariantów

## Cel
Wszystkie warianty poniżej mają być zaimplementowane, przetestowane na 231 tokenach,
a ich mnożniki zapisane do rsi-stats.js.

Formula mnożnika: `mult = 1.0 + (WR - 50) * 0.05`

---

## Pełna lista wariantów RSI (~20)

### GRUPA A — THRESHOLD (progi RSI)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| A1 | `RSI_Cross_50` | RSI przecina 50 w górę | LONG |
| A2 | `RSI_Cross_50_Down` | RSI przecina 50 w dół | SHORT |
| A3 | `RSI_45` | RSI < 45 | LONG |
| A4 | `RSI_55` | RSI > 55 | SHORT |
| A5 | `RSI_30` | RSI < 30 (oversold) | LONG |
| A6 | `RSI_70` | RSI > 70 (overbought) | SHORT |
| A7 | `RSI_Oversold_Overbought` | RSI<30=LONG, RSI>70=SHORT | LONG/SHORT |
| A8 | `RSI_Extreme` | RSI<20=LONG, RSI>80=SHORT | STRONG LONG/SHORT |
| A9 | `RSI_Neutral` | RSI 45-55 = brak sygnału | NEUTRAL |

### GRUPA B — DYWERGENCJE JAWNE (klasyczne)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| B1 | `RSI_Div_Bullish` | Cena lower low, RSI higher low | LONG |
| B2 | `RSI_Div_Bearish` | Cena higher high, RSI lower high | SHORT |
| B3 | `RSI_Div_20` | Dywergencja bullish, window=20 (istniejący) | LONG |

### GRUPA C — DYWERGENCJE UKRYTE
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| C1 | `RSI_HDiv_Bullish` | Cena higher low, RSI lower low (kontynuacja UP) | LONG |
| C2 | `RSI_HDiv_Bearish` | Cena lower high, RSI higher high (kontynuacja DOWN) | SHORT |

### GRUPA D — MOMENTUM RSI
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| D1 | `RSI_Momentum` | RSI rośnie między świecami (RSI_t - RSI_t-1) | LONG/SHORT |
| D2 | `RSI_Slope` | Nachylenie RSI (rate of change) | LONG/SHORT |
| D3 | `RSI_Direction_Change` | RSI zmienia kierunek z - na + lub odwrotnie | LONG/SHORT |

### GRUPA E — WIELE OKIEN CZASOWYCH
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| E1 | `RSI_Window_7` | RSI(7) — szybki | LONG/SHORT |
| E2 | `RSI_Window_14` | RSI(14) — standard | LONG/SHORT |
| E3 | `RSI_Window_21` | RSI(21) — wolniejszy | LONG/SHORT |
| E4 | `RSI_Window_28` | RSI(28) — najwolniejszy | LONG/SHORT |
| E5 | `RSI_Multi_Window` | Zgoda RSI na wielu oknach jednocześnie | STRONG LONG/SHORT |

### GRUPA F — RSI vs ŚREDNIA WŁASNA
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| F1 | `RSI_MA_Cross_Up` | RSI przecina swoją EMA w górę | LONG |
| F2 | `RSI_MA_Cross_Down` | RSI przecina swoją EMA w dół | SHORT |
| F3 | `RSI_MA_Above` | RSI > swojej EMA | LONG |
| F4 | `RSI_MA_Below` | RSI < swojej EMA | SHORT |

### GRUPA G — RETEST + ROLLOVER
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| G1 | `RSI_Breakout_Retest` | RSI wybija poziom, potem retestuje | LONG/SHORT |
| G2 | `RSI_Rollover` | RSI wchodzi w strefę i zawraca (fakeout) | odwrotny |

---

## Wykluczone
- Stochastic RSI — Artem: "bez sensu"

## Implementacja
- Każdy wariant = osobna funkcja w sequencerze
- Sygnał: ciągły -1.0 do +1.0 (min ~0.2/-0.2, nigdy dokładnie 0)
- Aggregation TF: MAX
- Scalp: 15m + 1h + 3h
- Swing: 1h + 3h + 1d

## Następne kroki
1. Zaimplementować wszystkie warianty w sequencerze VPS
2. Uruchomić backtest na 231 tokenach
3. Wygenerować mnożniki -> rsi-stats.js
