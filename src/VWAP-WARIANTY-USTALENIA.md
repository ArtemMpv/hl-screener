# VWAP — warianty do testowania

## Stan obecny
- Plik: `/root/src/vwap-stats.js`
- Obecna logika: VWAP(close), cena vs VWAP ±1%, vol ratio
- Liczba wariantów: 1 (basic)

## Cel
Wszystkie warianty poniżej mają być zaimplementowane, przetestowane na 177 tokenach,
a ich mnożniki zapisane do vwap-stats.js.

Formula mnożnika: `mult = 1.0 + (WR - 50) * 0.05`

---

## Pełna lista wariantów VWAP (12)

### GRUPA A — CROSS (przecięcia)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| A1 | `VWAP_Cross_Up` | Cena przecina VWAP w górę | LONG |
| A2 | `VWAP_Cross_Down` | Cena przecina VWAP w dół | SHORT |

### GRUPA B — POZYCJA CIENY
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| B1 | `VWAP_Above` | Cena > VWAP | LONG |
| B2 | `VWAP_Below` | Cena < VWAP | SHORT |

### GRUPA C — BANDS (odchylenia std dev)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| C1 | `VWAP_Bands_1SD` | Cena poza pasmem 1 std dev | LONG/SHORT |
| C2 | `VWAP_Bands_2SD` | Cena poza pasmem 2 std dev | STRONG LONG/SHORT |

### GRUPA D — DEWIACJA (odległość)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| D1 | `VWAP_Deviation_Distance` | Odległość ceny od VWAP jako siła sygnału | ciągły -1/+1 |

### GRUPA E — ANCHORED VWAP (zakotwiczony)
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| E1 | `VWAP_Anchored_SwingLow` | VWAP zakotwiczony od ostatniego swing low (max lookback = wszystkie dostępne dane) | LONG |
| E2 | `VWAP_Anchored_SwingHigh` | VWAP zakotwiczony od ostatniego swing high (max lookback = wszystkie dostępne dane) | SHORT |
| E3 | `VWAP_Anchored_Event` | VWAP zakotwiczony od ostatniego gap / ważnego wydarzenia | LONG/SHORT |

### GRUPA F — MULTI-TF + RETEST
| ID | Nazwa | Logika | Sygnał |
|----|-------|--------|--------|
| F1 | `VWAP_Multi_TF` | Zgoda VWAP na wielu TF jednocześnie (15m + 1h + 3h) | STRONG LONG/SHORT |
| F2 | `VWAP_Retest` | Cena wraca do VWAP po wybiciu i retestuje | LONG/SHORT (RET) |

---

## Parametry implementacyjne
- Lookback swing detection: WSZYSTKIE dostępne dane na serwerze
- Bands: 1 SD + 2 SD (2 poziomy, potwierdzone)
- VWAP reset: od początku sesji (dzień)
- VWAP Retest: do 10 świec między wybiciem a retestem

## Implementacja
- Każdy wariant = osobna funkcja w sequencerze
- Sygnał: ciągły -1.0 do +1.0 (min ~0.2/-0.2, nigdy dokładnie 0)
- Aggregation TF: MAX
- Scalp: 15m + 1h + 3h
- Swing: 1h + 3h + 1d

## Następne kroki
1. Zaimplementować wszystkie warianty w sequencerze VPS
2. Uruchomić backtest na 177 tokenach
3. Wygenerować mnożniki -> vwap-stats.js
