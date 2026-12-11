# Parity scoringu HL Screener — LEGACY (ScreenerTable.jsx) vs NEW (scoringEngine.js)

**Data:** 2026-11-26 · **Repozytorium:** `hl-screener-vps-sources` (branch `feat/scoring-engine-v2`)
**Harness:** `node tools/parity/score_snapshot.mjs` → `tools/parity/golden_before.json`
**Analiza atrybucji:** `node tools/parity/attribute_diff.mjs`

Wszystko offline: brak sieci, brak VPS-a, brak `Date.now()`/random w wynikach. Fixture'y to prawdziwe
odpowiedzi `/indicators` z produkcji (`tools/parity/fixtures/indicators.json`) oraz świece
(`tools/parity/fixtures/ohlcv_2400.json`, 600 barów/TF).

---

## 1. Wynik

| Metryka | Wartość |
|---|---|
| Tokeny w snapshocie | **23** (PEPE pominięty — `/indicators` zwraca 404, brak danych) |
| Porównania (token × typ) | **46** (scalp = 15m+1h, swing = 3h+1d) |
| Rozjazdy `\|diff\| > 0.01` | **46 / 46** (100%) |
| Tokeny z `\|diff\| > 0.01` | **23 / 23** (100%) |
| Średni `\|diff\|` | **47.78** |
| Max `\|diff\|` | **366.60** (TURBO, swing) |
| Średni diff ze znakiem | +5.76 |
| Zmiana znaku score (legacy → new) | **5 / 46** (BNB, ETH, LINK, SOL, TIA — wszystkie scalp) |

Trzy największe rozjazdy:

| # | Token | Typ | Legacy | New | diff | Główna przyczyna (wkład wskaźnika) |
|---|---|---|---|---|---|---|
| 1 | **TURBO** | swing | −2382.12 | −2748.72 | **−366.60** | VWAP −387.0, BB +34.4, SMA −29.1, RSI +14.6 |
| 2 | **0G** | swing | −4458.40 | −4660.17 | **−201.77** | VWAP −144.8, SMA −71.3, RSI +22.6, BB −12.7 |
| 3 | **APT** | swing | −4677.95 | −4830.92 | **−152.97** | VWAP −128.1, SMA −49.0, RSI +18.1, BB +6.1 |

Pełna tabela: stdout z `node tools/parity/score_snapshot.mjs`.

---

## 2. Hipoteza skąd rozjazd

Rozjazd **nie jest** błędem zaokrągleń ani losowości — to summa trzech niezależnych,
udokumentowanych różnic w semantyce obu silników. Atribucja policzona modelem
counterfactualnym (`tools/parity/attribute_diff.mjs`), który replikuje silnik nowy i po kolei
włącza cechy legacy. Model w wariancie N0 odtwarza `aggregateAllVariantsWithConfig`
**bit-exact** (sanity = 0), a w wariancie N4 (pełny legacy) odtwarza rozjazdy ze snapshotu
(`mean|d| = 47.778`, `max|d| = 366.60` — identycznie).

### 2.1 Mnożniki per-token vs wagi 1.0 z konfiguracji — główna przyczyna

Legacy używa mnożników z `src/*-stats.js` (`getBBMultiplier(symbol)`, `getRSIMultiplier(symbol)`,
`getSMAMultiplier(symbol)`, …), dobranych per token na podstawie historycznej win-rate.
Nowy silnik używa wag wskaźników z `DEFAULT_SCORING_CONFIG`, domyślnie **1.0 każdy**.

Waga 1.0 to nie „brak korekty", tylko **założenie neutralności**, które nie zachodzi. Przykładowo
`getSMAMultiplier` zwraca 0.76–0.93 dla większości tokenów (ETH 0.841, BTC 0.877, SEI 0.933),
a `getVWAPMultiplier` 0.856–1.025. To systematyczne zaniżenie całego bloku SMA/VWAP w legacy.

Wkład (suma `|signed diff|` po 46 porównaniach, ważone wagami TF):

| Wskaźnik | \|signed diff\| | signed diff | typ źródła |
|---|---|---|---|
| VWAP | 1112.3 | −737.0 | **mnożniki per-token** |
| BB | 1012.6 | +959.1 | **znak wariantów C2/C4** |
| SMA | 749.1 | −505.4 | **mnożniki per-token** |
| RSI | 537.9 | +537.9 | **kierunek / mapowanie wariantów** |
| ADL | 16.4 | +7.3 | mnożniki per-token |
| OBV / TD / PIVOT / PSAR | 11.4 / 14.2 / 1.3 / 1.2 | ≈0 | mnożniki per-token |

Izolacja wpływu (średni `|diff|` liczony względem silnika nowego):

| Wariant modelu | mean\|d\| | max\|d\| |
|---|---|---|
| N1 — tylko mnożniki per-token | **36.28** | 414.89 |
| N2 — tylko legacy RSI (mapowanie + `getRSIVariantStats`) | **11.75** | 23.47 |
| N3 — tylko legacy znak BB (C2/C4) | **21.09** | 36.58 |
| N4 — pełny legacy | 47.78 | 366.60 |

Leave-one-out z pełnego legacy: usunięcie mnożników obniża `mean|d|` o **15.63**,
usunięcie legacy RSI o **1.40**, usunięcie legacy znaku BB o **14.23**.

### 2.2 RSI — kierunek i mapowanie wariantów

To jest **najbardziej podejrzana** część, bo zmienia interpretację sygnału, nie tylko skalę:

1. **Nowy silnik mapuje warianty RSI do stałego `RSI_STATS_KEY_MAP`, w którym KAŻDY klucz ma
   `direction: 'BUY'`.** Skutek: dla wariantu z ujemną wartością (np. `R3_Bearish`, `R8_AlignedBear`,
   `R16_ExplicitBearish`) nowy silnik liczy `buy += Math.abs(score)` — czyli **ujemny sygnał
   niedźwiedzi trafia do BUY**. Legacy robi tu `sell += Math.abs(score)`.
   W danych: **309 z 369** zdarzeń RSI z ujemnym sygnałem zostało wymuszonych na BUY przez nowy
   silnik (suma `|score| = 87.2`).
2. **Mapowanie wariantów różni się.** Nowy: `R3_Bearish → Cross_50`, `R4_Bullish → Cross_50`,
   `R7/R8 → MA_Cross`. Legacy: `R3_Bearish` i `R4_Bullish` nie są mapowane wcale (fallback na znak
   wartości), a `R7/R8 → Div`. Legacy ma dodatkowo `R13_Position → Signal`, którego nowy silnik
   w ogóle nie mapuje.
3. **Legacy pomija warianty o słabej historii.** `getRSIVariantStats(symbol, wariant, tf)` zwraca
   `wr` (win rate); gdy `wr < 50`, wariant jest pomijany (`continue`, waga 0). Nowy silnik tego
   mechanizmu nie ma w ogóle.

Rozkład samego bloku RSI (średni `|diff|` vs legacy, liczony tylko na RSI):
`new` (mapa + zawsze BUY) = 11.75 · `nowa mapa, kierunek ze znaku` = 2.22 ·
`legacy mapa, bez stats` = 2.89 · `pełny legacy` = 0.
**Wniosek: zdecydowana większość rozjazdu RSI (11.75 → 2.22) to twarde `direction: 'BUY'` w
`RSI_STATS_KEY_MAP`, nie sama różnica mapowań.**

### 2.3 Bollinger Bands — odwrócony znak dwóch wariantów

`src/ScreenerTable.jsx` (legacy) liczy:

```
C2_LowerLong     = (20 - percentB) / 20      // percentB=0  → +1.0 (LONG)
C4_PositionPercent = (50 - percentB) / 50     // percentB=100 → -1.0
```

`src/indicator-scoring-backend.js` (używany przez nowy silnik) liczy odwrotnie:

```
C2_LowerLong     = (percentB - 20) / 20
C4_PositionPercent = (percentB - 50) / 50
```

To nie różnica skali, tylko **odwrócona semantyka**: legacy BB jest mean-reversion (kup na dole
bandu), nowy BB jest momentum (kup bliżej górnego bandu). `C1_UpperShort` i `C3_MiddleNeutral`
są zgodne. Sam `BB|C2_LowerLong` odpowiada za **+942.1** z łącznego rozjazdu BB.

### 2.4 Co jest zgodne

- **Wagi TF są identyczne**: legacy `{15m:1, 1h:2, 3h:3, 1d:5}` = `DEFAULT_SCORING_CONFIG.timeframes`.
- Struktura agregacji (`aggregateAllVariants`) jest 1:1: ta sama suma ważona po TF, to samo
  `Math.round(x*100)/100`.
- Warianty BB/SMA/VWAP/TD/OBV/ADL/PSAR/PIVOT — te same funkcje (backend jest kopią logiki JSX
  dla tych wariantów, poza BB `C2/C4`).
- Cena: oba silniki dostają tę samą cenę (ostatni close 15m). Rozbieżność względem ceny
  odtworzonej z `pivot`/`priceVsPivot` wynosi maks. **0.135%**, więc wybór źródła ceny nie jest
  źródłem rozjazdu (podmiana ceny zmienia `|diff|` o maks. 0.96 pkt przy wartościach rzędu setek).

---

## 3. Weryfikacja

- **Port legacy jest bit-exact wobec rzeczywistego JSX.** Wyodrębniono `calc*Variants`,
  `calcTFScore` i `aggregateAllVariants` wprost z `src/ScreenerTable.jsx` (linie 197, 1168, 1328,
  2333–2695) do modułu pomocniczego i porównano z `tools/parity/legacyScore.mjs`:
  **92/92 wywołania `calcTFScore` identyczne (buy/sell/total), 0 niezgodności agregacji**
  (23 tokeny × 4 TF + 23 × 2 typy).
- **Harness jest deterministyczny.** Dwa kolejne uruchomienia `score_snapshot.mjs` dają
  identyczny `golden_before.json` (`diff` pusty). Zero `Date.now()`/`random`.
- **Model atrybucyjny jest zweryfikowany.** N0 = 0 (model odtwarza silnik nowy bit-exact),
  N4 odtwarza rozjazdy ze snapshotu (47.778 / 366.60).

## 4. Pliki

| Plik | Rola |
|---|---|
| `tools/parity/legacyScore.mjs` | Wierny port `calc*Variants` + `calcTFScore` + `aggregateAllVariants` z `src/ScreenerTable.jsx`. Eksportuje `legacyCalcTFScore(ind, price, symbol, timeframe)` → `{buy, sell, total, details}` oraz `legacyAggregateAllVariants`. Mnożniki importowane z prawdziwych `src/*-stats.js`. |
| `tools/parity/score_snapshot.mjs` | Harness: ładuje oba fixture'y, liczy legacy vs new dla scalp/swing, zapisuje `golden_before.json`, wypisuje tabelę rozjazdów i podsumowanie. |
| `tools/parity/attribute_diff.mjs` | Atribucja rozjazdów (model counterfactual + rozkład per wskaznik/wariant). |
| `tools/parity/golden_before.json` | Złoty snapshot: `{TOKEN: {legacy:{scalp,swing}, new:{scalp,swing}, diff:{scalp,swing}}}`. |

**Nie zmieniono nic w `src/` ani `backend/`** — cała praca jest w `tools/parity/`.

## 5. Rekomendacja (do decyzji, nie zaimplementowano)

Rozjazdy są na tyle duże (średnio 47.8 pkt, do 366.6), że nie da się traktować obu silników jako
 równoważnych. Do rozstrzygnięcia potrzebna decyzja:

1. **Mnożniki per-token** — czy zastąpić wagi 1.0 w `DEFAULT_SCORING_CONFIG` na wartości
   historyczne per token (wymaga przeniesienia statystyk `src/*-stats.js` do configu, bo obecnie
   są per-token, a config jest globalny), czy świadomie porzucić korektę per token.
2. **RSI `direction: 'BUY'` w `RSI_STATS_KEY_MAP`** — to wygląda na błąd: ujemne sygnały
   niedźwiedzie (`R3_Bearish`, `R8_AlignedBear`, `R16_ExplicitBearish`) są doliczane do BUY.
   Powinno być `direction` wyprowadzane ze znaku wartości wariantu (jak w legacy) albo z `wr`.
3. **Znak `C2_LowerLong` / `C4_PositionPercent`** — legacy (mean-reversion) i backend (momentum)
   są sprzeczne. Trzeba zdecydować, która semantyka jest poprawna, i ujednolicić.
4. **Filtr `wr < 50`** dla wariantów RSI — legacy go stosuje, nowy nie; po wprowadzeniu go
   pojawi się dodatkowy rozjazd (niezależny od 1–3).
