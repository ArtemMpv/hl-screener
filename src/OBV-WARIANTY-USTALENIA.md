# OBV (On-Balance Volume) — warianty do testowania

## Stan obecny
- Plik: `/root/src/obv-stats.js`
- Obecna logika: `calculateOBV(closes, volumes)` → `{ value, divergence: 'BULLISH'/'BEARISH' }`
- obv-stats.js: mnożniki dla 7 tokenów (słabe: 0.50-1.54)
- Liczba wariantów: 1 (tylko podstawowa dywergencja)
- Używana biblioteka: `TI.OBV`

## Cel
Wszystkie warianty poniżej mają być zaimplementowane, przetestowane na 177 tokenach,
a ich mnożniki zapisane do obv-stats.js.

Formula mnożnika: `mult = 1.0 + (WR - 50) * 0.05`

---

## Pełna lista wariantów OBV (~12)

### GRUPA A — Direction (kierunek OBV)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| A1 | `OBV_Direction` | OBV rośnie → LONG, OBV spada → SHORT | LONG/SHORT |
| A2 | `OBV_Slope` | Nachylenie OBV — siła momentum | ciągły -1/+1 |

### GRUPA B — Dywergencje
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| B1 | `OBV_Div_Bull` | Cena spada, OBV rośnie → dywergencja bycza | LONG |
| B2 | `OBV_Div_Bear` | Cena rośnie, OBV spada → dywergencja niedźwiedzia | SHORT |
| B3 | `OBV_Div_Hidden_Bull` | Cena rośnie, OBV spada → ukryta bycza | LONG |
| B4 | `OBV_Div_Hidden_Bear` | Cena spada, OBV rośnie → ukryta niedźwiedzia | SHORT |

### GRUPA C — Momentum
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| C1 | `OBV_Momentum` | OBV acceleration — czy momentum rośnie? | ciągły -1/+1 |
| C2 | `OBV_Threshold` | OBV przekracza X% własnej średniej | LONG/SHORT |

### GRUPA D — Volume confirmation
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| D1 | `OBV_Vol_Confirm` | OBV direction + rosnący wolumen = potwierdzenie | STRONG LONG/SHORT |
| D2 | `OBV_Vol_Div` | OBV direction vs wolumen direction — dywergencja | LONG/SHORT |

### GRUPA E — MTF
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| E1 | `OBV_MTF_Agree` | Zgoda OBV direction na 15m + 1h + 3h | STRONG LONG/SHORT |

---

## Pełna lista wariantów OBV (~12)

| Grupa | Count | Warianty |
|-------|-------|----------|
| A — Direction | 2 | A1, A2 |
| B — Dywergencje | 4 | B1, B2, B3, B4 |
| C — Momentum | 2 | C1, C2 |
| D — Volume | 2 | D1, D2 |
| E — MTF | 1 | E1 |
| **RAZEM** | **11** | |

---

## Sygnały OBV
- OBV rośnie + cena rośnie = potwierdzenie trendu (neutral lub weak LONG)
- OBV rośnie + cena spada = **dywergencja bycza** → LONG
- OBV spada + cena spada = potwierdzenie trendu (neutral lub weak SHORT)
- OBV spada + cena rośnie = **dywergencja niedźwiedzia** → SHORT

## Implementacja
- Każdy wariant = osobna funkcja w sequencerze
- Sygnał: ciągły -1.0 do +1.0 (min ~0.2/-0.2, nigdy dokładnie 0)
- Aggregation TF: MAX
- Scalp: 15m + 1h + 3h
- Swing: 1h + 3h + 1d

## Następne kroki
1. Zaimplementować wszystkie warianty w sequencerze VPS
2. Uruchomić backtest na 177 tokenach
3. Wygenerować mnożniki → obv-stats.js
4. Podłączyć obv-stats.js do scoringu w sequencerze
