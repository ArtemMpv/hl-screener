# ADL (Accumulation/Distribution Line) — warianty do testowania

## Stan obecny
- Plik: `/root/src/adl-stats.js`
- Obecna logika: `calculateADL(highs, lows, closes, volumes)` → `{ value, divergence: 'BULLISH'/'BEARISH' }`
- adl-stats.js: mnożniki dla 7 tokenów (słabe: 0.50-1.54)
- Liczba wariantów: 1 (tylko podstawowa dywergencja)
- Używana biblioteka: własna implementacja (TI.ADL)

## Cel
Wszystkie warianty poniżej mają być zaimplementowane, przetestowane na 177 tokenach,
a ich mnożniki zapisane do adl-stats.js.

Formula mnożnika: `mult = 1.0 + (WR - 50) * 0.05`

---

## Pełna lista wariantów ADL (~11)

### GRUPA A — Direction (kierunek ADL)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| A1 | `ADL_Direction` | ADL rośnie → akumulacja = LONG, ADL spada → dystrybucja = SHORT | LONG/SHORT |
| A2 | `ADL_Slope` | Nachylenie ADL — siła akumulacji/dystrybucji | ciągły -1/+1 |

### GRUPA B — Dywergencje
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| B1 | `ADL_Div_Bull` | Cena spada, ADL rośnie → akumulacja = LONG | LONG |
| B2 | `ADL_Div_Bear` | Cena rośnie, ADL spada → dystrybucja = SHORT | SHORT |
| B3 | `ADL_Div_Hidden_Bull` | Cena rośnie, ADL spada → ukryta akumulacja | LONG |
| B4 | `ADL_Div_Hidden_Bear` | Cena spada, ADL rośnie → ukryta dystrybucja | SHORT |

### GRUPA C — Momentum
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| C1 | `ADL_Momentum` | ADL acceleration — czy akumulacja przyspiesza? | ciągły -1/+1 |
| C2 | `ADL_Threshold` | ADL przekracza X% własnej średniej | LONG/SHORT |

### GRUPA D — Money Flow Volume
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| D1 | `ADL_MFV_Strong` | Silny money flow volume (> X% średniej) = potwierdzenie | STRONG LONG/SHORT |
| D2 | `ADL_MFV_Weak` | Słaby money flow = brak potwierdzenia | neutral |

### GRUPA E — MTF
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| E1 | `ADL_MTF_Agree` | Zgoda ADL direction na 15m + 1h + 3h | STRONG LONG/SHORT |

---

## Pełna lista wariantów ADL (~11)

| Grupa | Count | Warianty |
|-------|-------|----------|
| A — Direction | 2 | A1, A2 |
| B — Dywergencje | 4 | B1, B2, B3, B4 |
| C — Momentum | 2 | C1, C2 |
| D — Money Flow | 2 | D1, D2 |
| E — MTF | 1 | E1 |
| **RAZEM** | **11** | |

---

## Sygnały ADL
- ADL rośnie + cena rośnie = potwierdzenie akumulacji (potwierdzenie LONG)
- ADL rośnie + cena spada = **dywergencja bycza** → akumulacja = LONG
- ADL spada + cena spada = potwierdzenie dystrybucji (potwierdzenie SHORT)
- ADL spada + cena rośnie = **dywergencja niedźwiedzia** → dystrybucja = SHORT

## Implementacja
- Każdy wariant = osobna funkcja w sequencerze
- Sygnał: ciągły -1.0 do +1.0 (min ~0.2/-0.2, nigdy dokładnie 0)
- Aggregation TF: MAX
- Scalp: 15m + 1h + 3h
- Swing: 1h + 3h + 1d

## Następne kroki
1. Zaimplementować wszystkie warianty w sequencerze VPS
2. Uruchomić backtest na 177 tokenach
3. Wygenerować mnożniki → adl-stats.js
4. Podłączyć adl-stats.js do scoringu w sequencerze
