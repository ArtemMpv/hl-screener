# DIFF-BEHAVIOR — wpływ naprawy scoringu HL Screener na wynikowy score

**Data:** 2026-11-26 · **Repozytorium:** `hl-screener-vps-sources` (branch `feat/scoring-engine-v2`)
**Harness:** `node tools/parity/score_snapshot.mjs` (offline, bez sieci i bez VPS-a)
**Snapshot przed:** `tools/parity/golden_pre_fix.json` · **Snapshot po:** `tools/parity/golden_after.json`

Dokument opisuje **zmianę zachowania** silnika scoringowego wywołaną przez dwie naprawione
usterki. Nie jest to zmiana kroju API ani struktury — zmienia się wyłącznie *wartość* i
*kierunek* score dla danych wejściowych.

---

## 1. Co naprawiono

### USTERKA 1 — odwrócony znak Bollingera C2/C4 (backend vs JSX)

`src/indicator-scoring-backend.js`, funkcja `calcBBVariants`:

| Wariant | Przed | Po |
|---|---|---|
| `C2_LowerLong` | `(percentB - 20) / 20` (momentum) | `(20 - percentB) / 20` (mean-reversion) |
| `C4_PositionPercent` | `(percentB - 50) / 50` (momentum) | `(50 - percentB) / 50` (mean-reversion) |
| `C1_UpperShort` | `(80 - percentB) / 20` | bez zmian |
| `C3_MiddleNeutral` | `\|percentB−50\| < 10 → (10−d)/50` | bez zmian |

Semantyka po naprawie (zgodna z nazwami wariantów i z `src/ScreenerTable.jsx`):

- `C4_PositionPercent`: `percentB=100 → -1.0` (cena przy górnym paśmie = SHORT),
  `percentB=0 → +1.0` (cena przy dolnym paśmie = LONG), `percentB=50 → 0.0` (środek = neutral).
- `C2_LowerLong`: `percentB=20 → 0`, `percentB=0 → +1.0` (kup na dole).
- `C1_UpperShort` (mean-reversion) był i jest spójny z C2/C4 — wcześniej backend
  wewnętrznie przeczył sam sobie: C1 odpowiadał na `percentB=100` wartością `-1`
  (SHORT), a C2/C4 obok niego momentumem.

### USTERKA 2 — wymuszony kierunek BUY dla wszystkich wariantów RSI

`src/scoringEngine.js` (nowy silnik) oraz `src/indicator-scoring-backend.js` (`calcTFScore`):

| | Przed | Po |
|---|---|---|
| Kierunek wariantu RSI | mapa `RSI_VARIANT_KEY_MAP` → `RSI_STATS_KEY_MAP` zawsze `direction: 'BUY'` | `val >= 0 ? 'BUY' : 'SELL'` |
| `RSI_STATS_KEY_MAP` / `RSI_VARIANT_KEY_MAP` | używane do kierunku | **usunięte** (martwy kod) |
| `R12_AvgRsi` | pomijany | pomijany (bez zmian) |

Warianty zmapowane w `RSI_VARIANT_KEY_MAP` (`R1_Signal`, `R2_Above50`, `R3_Bearish`,
`R4_Bullish`, `R5/R6_Momentum`, `R7/R8_Aligned*`, `R9/R10_Slope*`, `R11/R14/R15/R16_*`)
trafiały **bezwzględnie** do `buy` — także wtedy, gdy sygnał był ujemny. To odwracało
np. `R3_Bearish` (RSI > 50 → sygnał ujemny = niedźwiedzi) w sygnał byczy.
Po naprawie kierunek wynika ze znaku wartości, tak jak w silniku legacy
(`tools/parity/legacyScore.mjs`, fallback `direction = val >= 0 ? 'BUY' : 'SELL'`).

---

## 2. Liczby: przed vs po

Pomiar: `node tools/parity/score_snapshot.mjs` (23 tokeny × 2 typy = 46 porównań
`legacy` vs `new`). Legacy = port `src/ScreenerTable.jsx`; new = `src/scoringEngine.js`.

| Metryka | Przed naprawą | Po naprawie | Δ |
|---|---|---|---|
| Rozjazdy `\|diff\| > 0.01` | **46 / 46** (100%) | **46 / 46** (100%) | — |
| Tokeny z `\|diff\| > 0.01` | 23 / 23 | 23 / 23 | — |
| Średni `\|diff\|` | **47.7785** | **37.7965** | **−9.98 (−20.9%)** |
| Max `\|diff\|` | 366.60 (TURBO, swing) | 410.89 (TURBO, swing) | +44.29 |
| Średni diff ze znakiem | +5.7563 | −24.4391 | — |
| **Znak score różny od legacy** | **5 / 46** | **0 / 46** | **−5** |
| Zmiana znaku score (new: przed → po) | — | **5 / 46** | BNB, ETH, LINK, SOL, TIA (wszystkie scalp) |

Te same 5 tokenów to dokładnie te, w których silnik nowy **sprzeczny był ze znakiem legacy**
przed naprawą — po naprawie wszystkie 5 zgadza się z legacy.

### Rozdzielenie wpływu obu napraw (model counterfactual, ten sam fixture)

| Wariant stanu | mean Δ vs „przed” | mean \|Δ\| | max \|Δ\| | zmiana znaku |
|---|---|---|---|---|
| Tylko naprawa BB (C2/C4) | −20.395 | 21.086 | 36.580 | 4 / 46 |
| Tylko naprawa RSI (kierunek ze znaku) | −9.801 | 9.801 | 24.010 | 1 / 46 |
| Obie naprawy | −30.195 | 30.195 | 47.320 | 5 / 46 |

### Skąd wziął się wzrost max |diff| (366.60 → 410.89)

Wzrost dotyczy **wyłącznie TURBO (swing)** i wynika z **działania ubocznego**, nie z błędu.
Rozjazd dla TURBO swing jest zdominowany przez warianty **VWAP** i **SMA**
(`VWAP|V1_AboveVwap` −370.01, `VWAP|V4_DistFromVwap` −370.01,
`SMA|S3_AboveSma98` −195.24, `SMA|S11_GoldenCross` −140.97) — czyli **mnożnikami
per-token z `src/*-stats.js`**, których silnik nowy celowo nie używa (wagi 1.0 z
konfiguracji). Waga TF 1d = 5 mnoży ten blok przez 5.

Przed naprawą odwrócony znak C2/C4 częściowo **maskował** ten rozjazd (dodawał ~+44
do wyniku, zbliżając go do legacy). Po naprawie BB zgadza się z legacy, więc ta
„kompensacja” zniknęła i rozjazd ujawnił się w pełni. **Średni |diff| spadł o 20.9%**,
a liczba rozjazdów złego znaku spadła z 5 do 0.

Pozostały rozjazd po naprawie jest w ~94% pochodzenia nie-usterkowego:
`bez mnożników per-token` → `mean|d| = 2.216` (vs 37.797 dla pełnego legacy),
czyli 35.58 z 37.80 pochodzi wyłącznie z braku mnożników per-token.
To osobny temat (dostosowanie wag konfiguracyjnych do per-token mnożników) — **poza
zakresem tego zadania**.

---

## 3. Tabela per token i typ

Score `legacy` jest referencyjny (silnik produkcyjny). Kolumny „Przed”/„Po” to score
silnika nowego (`src/scoringEngine.js`) przed i po naprawie.

| Token | Typ | Legacy | Przed | Po | Δ (po−przed) | Znak | \|diff\| legacy→przed | \|diff\| legacy→po |
|---|---|---|---|---|---|---|---|---|
| 0G | scalp | -386.32 | -369.75 | -397.28 | -27.53 | — | 16.57 | 10.96 |
| 0G | swing | -4458.40 | -4660.17 | -4672.81 | -12.64 | — | 201.77 | 214.41 |
| AAVE | scalp | -49.51 | -23.44 | -47.15 | -23.71 | — | 26.07 | 2.36 |
| AAVE | swing | -763.07 | -768.81 | -788.86 | -20.05 | — | 5.74 | 25.79 |
| ADA | scalp | -85.90 | -60.36 | -84.80 | -24.44 | — | 25.54 | 1.10 |
| ADA | swing | -1406.93 | -1428.86 | -1450.65 | -21.79 | — | 21.93 | 43.72 |
| APT | scalp | -232.15 | -196.50 | -229.17 | -32.67 | — | 35.65 | 2.98 |
| APT | swing | -4677.95 | -4830.92 | -4856.19 | -25.27 | — | 152.97 | 178.24 |
| ARB | scalp | 17.55 | 75.11 | 36.75 | -38.36 | — | 57.56 | 19.20 |
| ARB | swing | -1443.76 | -1456.80 | -1486.69 | -29.89 | — | 13.04 | 42.93 |
| ATOM | scalp | -87.22 | -78.98 | -87.84 | -8.86 | — | 8.24 | 0.62 |
| ATOM | swing | -1954.65 | -1985.34 | -1996.59 | -11.25 | — | 30.69 | 41.94 |
| AVAX | scalp | -74.30 | -26.54 | -61.72 | -35.18 | — | 47.76 | 12.58 |
| AVAX | swing | -1237.37 | -1257.67 | -1277.93 | -20.26 | — | 20.30 | 40.56 |
| BNB | scalp | -29.92 | 12.98 | -21.61 | -34.59 | **zmiana** | 42.90 | 8.31 |
| BNB | swing | -285.28 | -266.48 | -296.53 | -30.05 | — | 18.80 | 11.25 |
| BTC | scalp | 7.10 | 62.37 | 24.81 | -37.56 | — | 55.27 | 17.71 |
| BTC | swing | -391.36 | -379.72 | -410.12 | -30.40 | — | 11.64 | 18.76 |
| DOGE | scalp | -135.31 | -79.33 | -115.09 | -35.76 | — | 55.98 | 20.22 |
| DOGE | swing | -1510.45 | -1509.65 | -1539.69 | -30.04 | — | 0.80 | 29.24 |
| ETH | scalp | -47.24 | 5.23 | -32.79 | -38.02 | **zmiana** | 52.47 | 14.45 |
| ETH | swing | -561.64 | -566.98 | -594.39 | -27.41 | — | 5.34 | 32.75 |
| INJ | scalp | 30.39 | 63.94 | 37.01 | -26.93 | — | 33.55 | 6.62 |
| INJ | swing | -618.56 | -624.22 | -640.70 | -16.48 | — | 5.66 | 22.14 |
| LINK | scalp | -16.21 | 30.76 | -4.27 | -35.03 | **zmiana** | 46.97 | 11.94 |
| LINK | swing | -582.46 | -569.03 | -608.81 | -39.78 | — | 13.43 | 26.35 |
| LTC | scalp | -54.63 | -4.12 | -42.47 | -38.35 | — | 50.51 | 12.16 |
| LTC | swing | -719.81 | -671.31 | -718.63 | -47.32 | — | 48.50 | 1.18 |
| NEAR | scalp | 56.66 | 103.23 | 68.95 | -34.28 | — | 46.57 | 12.29 |
| NEAR | swing | -172.61 | -141.17 | -179.74 | -38.57 | — | 31.44 | 7.13 |
| OP | scalp | -181.79 | -143.17 | -177.00 | -33.83 | — | 38.62 | 4.79 |
| OP | swing | -6551.64 | -6595.58 | -6622.79 | -27.21 | — | 43.94 | 71.15 |
| SEI | scalp | -201.55 | -180.87 | -204.36 | -23.49 | — | 20.68 | 2.81 |
| SEI | swing | -4046.61 | -4141.74 | -4159.78 | -18.04 | — | 95.13 | 113.17 |
| SOL | scalp | -47.16 | 0.10 | -35.23 | -35.33 | **zmiana** | 47.26 | 11.93 |
| SOL | swing | -742.78 | -732.94 | -758.52 | -25.58 | — | 9.84 | 15.74 |
| SUI | scalp | -68.24 | -14.92 | -51.72 | -36.80 | — | 53.32 | 16.52 |
| SUI | swing | -1133.18 | -1133.95 | -1160.38 | -26.43 | — | 0.77 | 27.20 |
| TIA | scalp | -29.67 | 21.32 | -16.41 | -37.73 | **zmiana** | 50.99 | 13.26 |
| TIA | swing | -4136.63 | -4023.80 | -4055.02 | -31.22 | — | 112.83 | 81.61 |
| TURBO | scalp | -144.39 | -118.15 | -154.93 | -36.78 | — | 26.24 | 10.54 |
| TURBO | swing | -2382.12 | -2748.72 | -2793.01 | -44.29 | — | 366.60 | 410.89 |
| WIF | scalp | -100.05 | -44.57 | -84.92 | -40.35 | — | 55.48 | 15.13 |
| WIF | swing | -3555.85 | -3500.29 | -3539.86 | -39.57 | — | 55.56 | 15.99 |
| XRP | scalp | -89.34 | -55.08 | -84.45 | -29.37 | — | 34.26 | 4.89 |
| XRP | swing | -840.56 | -843.19 | -873.69 | -30.50 | — | 2.63 | 33.13 |


---

## 4. Podsumowanie

### Ile porównań zmieniło znak

- **5 / 46** porównań zmieniło znak własnego score (new: przed → po):
  **BNB, ETH, LINK, SOL, TIA** — wszystkie typu *scalp*.
  We wszystkich pięciu przypadkach znak score **zbliżył się do legacy** (z „przeciwny”
  na „zgodny”).
- Liczba porównań, w których znak score **różnił się od legacy**:
  **5 / 46 przed → 0 / 46 po**. To najważniejszy wynik naprawy: silnik nowy nie
  wskazuje już przeciwnego kierunku niż produkcyjny.

### Średnia i maksymalna zmiana score (now: przed → po)

- średnia zmiana **−30.20** (score przesunął się w dół — patrz: naprawa przywraca
  sygnały niedźwiedzie, które wcześniej trafiały do `buy`)
- średnia `|zmiana|` **30.20**
- maksymalna `|zmiana|` **47.32** (LTC, swing)
- wszystkie **46 / 46** porównań zmieniło score (żadne nie pozostało bez zmian);
  **0** porównań przesunęło się w górę, **46** w dół.

### RSI: ujemne sygnały liczone jako BUY

Pomiar na fixture produkcyjnym (23 tokeny × 4 interwały, 92 pary token×TF):

| | Wartość |
|---|---|
| Wszystkie ujemne sygnały RSI | **369** |
| Z nich wcześniej liczone jako **BUY** (wymuszony kierunek przez mapę) | **309** (83.7%) |
| Z nich wcześniej liczone jako **SELL** (wariant bez mapowania → fallback ze znaku) | **60** (16.3%) |
| Po naprawie: **wszystkie 309** ujemnych sygnałów z mapowanych wariantów idzie do **SELL** | 309 / 309 |
| Waga (suma `\|score\|` × waga TF) przeniesiona z `buy` do `sell` | **225.20** |

### Jednoznaczny wniosek

1. **Usterka 1 (odwrócony znak BB C2/C4)** — naprawiona. `calcBBVariants` w
   `src/indicator-scoring-backend.js` ma teraz znaki zgodne z nazwami wariantów
   (`C2_LowerLong`, `C4_PositionPercent`) i z `src/ScreenerTable.jsx`. Wpływ na score:
   średnia zmiana **−20.40**, `mean|Δ| = 21.09`, maks. **36.58**, 4/46 zmian znaku.
   Wariant `C2_LowerLong` był największym pojedynczym źródłem rozjazdu w całym snapshocie
   (signed `new−legacy` = **+942.05** przed naprawą → **+55.06** po naprawie).

2. **Usterka 2 (wymuszony BUY dla RSI)** — naprawiona. Kierunek wynika ze znaku sygnału
   (`src/scoringEngine.js` i `src/indicator-scoring-backend.js`); mapy kierunku zostały
   usunięte jako martwy kod. Wpływ na score: średnia zmiana **−9.80**,
   `mean|Δ| = 9.80`, maks. **24.01**, 1/46 zmian znaku. W atrybucji rozjazdu wkład
   wariantów RSI spadł z **+537.87** (signed `new−legacy`) do **+87.47**.

3. **Wypadkowo** usunięcie obu usterek wyeliminowało **wszystkie 5** przypadków, w których
   znak score silnika nowego różnił się od legacy (5/46 → **0/46**). To potwierdza, że
   diagnoza obu usterek była poprawna.

4. Pozostały rozjazd (`mean|Δ| = 37.80`) jest w ~94% pochodzenia **nie-usterkowego**:
   mnożniki per-token z `src/*-stats.js` (VWAP −737.05, SMA −505.44 signed
   `new−legacy`) vs wagi 1.0 z `DEFAULT_SCORING_CONFIG`. Po wyłączeniu tego źródła
   rozjazd spada do `mean|d| = 2.216`.

---

## 5. Pliki

| Plik | Status |
|---|---|
| `src/indicator-scoring-backend.js` | zmieniony (usterka 1 + usterka 2 w `calcTFScore`) |
| `dist/` | przebudowany przez `npm run build` (tracked artifact) |
| `src/scoringEngine.js` | zmieniony (usterka 2) |
| `tools/parity/attribute_diff.mjs` | zaktualizowany — model counterfactual odtwarza nowe zachowanie; opcja `bbJsx` → `bbFlipped` (backend przed naprawą), nowy tryb `rsiMode: 'forcedBuy'` |
| `tools/parity/golden_pre_fix.json` | nowy — snapshot **przed** naprawą (kopia stanu wejściowego) |
| `tools/parity/golden_after.json` | nowy — snapshot **po** naprawie |
| `tools/parity/golden_before.json` | przebudowany przez harness (teraz = stan po naprawie; stan sprzed naprawy w `golden_pre_fix.json`) |
| `docs/DIFF-BEHAVIOR.md` | nowy — ten raport |

**Nie zmieniono:** `src/ScreenerTable.jsx` (ujednolicenie silników to osobny etap WP3).
Nie wykonano commitów ani wdrożenia na VPS.

## 6. Reprodukcja

```bash
node tools/parity/score_snapshot.mjs     # zapisuje tools/parity/golden_before.json
cp tools/parity/golden_before.json tools/parity/golden_after.json
node tools/parity/attribute_diff.mjs     # atrybucja rozjazdu (N0 sanity musi być 0)
npm run build                            # ✓ built (vite 5.4.21)
```
