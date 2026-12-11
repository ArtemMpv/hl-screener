# Indicator Continuous Scoring — Design Doc
**Date:** 2026-08-20
**Status:** W PROJEKCIE — wymaga implementacji

---

## Architektura sygnału ciągłego

Każdy wariant każdego wskaźnika zwraca sygnał w skali **ciągłej**:
- `+2.0` = silny LONG (nie "trochę byczy")
- `+0.2` = słaby LONG (minimalna tendencja)
- `0.0` = brak sygnału / neutralny
- `-0.4` = umiarkowany SHORT
- `-1.9` = silny SHORT (np. RSI=74)

**SKALA JEST OTWARTA** — nie ma clamp ±1.0. Sygnał może przekroczyć ±1.0.

---

## Formuły sygnałów per wskaźnik

### RSI (14okresów)
- **Strefa neutralna:** 30–70 (brak sygnału)
- **SHORT (RSI > 70):** `(RSI - 70) / 10` → RSI=74 → -0.4, RSI=80 → -1.0, RSI=90 → -2.0
- **LONG (RSI < 30):** `(30 - RSI) / 30` → RSI=20 → +0.33, RSI=10 → +0.67, RSI=5 → +0.83

### %B (Bollinger Bands pozycja)
- **Upper band (cena przy oporze) → SHORT:** `(percentB - 80) / 10` → percentB=90 → -1.0
- **Lower band (cena przy wsparciu) → LONG:** `(20 - percentB) / 10` → percentB=10 → +1.0
- **Strefa 20-80:** brak sygnału

### SMA
- **Golden Cross (SMA12 > SMA36) → LONG:** im większy spread tym silniejszy
- **Death Cross (SMA36 > SMA12) → SHORT:** analogicznie
- **Cena vs SMA:** `(cena - SMA) / (SMA * 0.02)` → ±2% = ±1.0

### VWAP
- **Cena powyżej VWAP → LONG:** `(cena - VWAP) / (VWAP * 0.01)` → ±1% = ±1.0
- **Cena poniżej VWAP → SHORT:** analogicznie

### TD Sequential
- **Buy count 1-9 → +0.11 per count** (9 counts = +1.0 max)
- **Sell count 1-9 → -0.11 per count**

### OBV / ADL
- **Nachylenie > 0 → LONG:** ciągłe, im większy slope tym silniejszy
- **Dywergencja jawna → ±0.8** (sygnał binarny ale ciągły)

### PSAR
- **Trend up + cena > PSAR → LONG:** +0.5 do +1.0
- **Trend down + cena < PSAR → SHORT:** -0.5 do -1.0

---

## Reguła: surowe wartości vs sygnały

Każda funkcja `calc*Variants` zwraca:
1. **Sygnały** — wartości w skali ciągłej, gotowe do scoringu
2. **Surowe wartości** — pomocnicze liczby (avg RSI, percentB raw) — NIE do scoringu

**calcTFScore musi filtrować surowe wartości:**
```js
// POMIJAJ w calcTFScore:
if (key === 'R12_AvgRsi') continue   // avg RSI = 58 — nie sygnał
if (key === 'percentB') continue      // raw %B = 72 — nie sygnał
```

---

## Znane bugi naprawione (2026-08-20)

1. **R12_AvgRsi** lądował w scoringu jako +58 buy (RSI=58) — POMINIĘTY
2. **percentB** lądował jako +72 buy (price at 72% of bands) — POMINIĘTY
3. **Clamp ±1.0** zaniżał sygnały ekstremalne — USUNIĘTY dla sygnałów ciągłych

---

## Stary vs Nowy scoring

| Aspekt | Stary (calcScore) | Nowy (calcTFScore) |
|---|---|---|
| Wagi | duże (3, 5, 8, 10) | znormalizowane (-1..+1) |
| Kierunek | binarny (LONG/SHORT) | ciągły |
| Skala | otwarta | otwarta |
| Struktura | jeden wskaźnik → jeden sygnał | jeden wskaźnik → wiele wariantów |

Nowy system = suma wszystkich wariantów ze wszystkich wskaźników.
Każdy wariant = sygnał ciągły × waga_wskaźnika × mnożnik_per_token.

---

## TODO

- [ ] Przepisać RSI variants z formułami ciągłymi
- [ ] Przepisać BB variants (C1-C4) z formułami ciągłymi
- [ ] Przepisać SMA variants z formułami ciągłymi
- [ ] Przepisać VWAP variants z formułami ciągłymi
- [ ] Przepisać TD, OBV, ADL, PSAR, PIVOT
- [ ] Zweryfikować na TURBO: stary=-27.9, nowy powinien dawać podobny rząd wielkości
- [ ] Uruchomić backtesty per wariant
