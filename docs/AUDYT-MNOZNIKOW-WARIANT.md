# Audyt mnożników wariantowych `src/*-stats.js`

Data: 2026-11-26 · Źródło: skrypt parsujący 9 plików `src/*-stats.js` (wpisy `{ mult, wr, n }`)

## 1. Co jest w plikach

| plik | wpisów wariantowych | `n < 30` | `mult` ujemny | min `mult` | max `mult` |
|---|---:|---:|---:|---:|---:|
| `adl-stats.js` | 2 244 | 0 | 0 | 0,407 | 1,337 |
| `bb-stats.js` | 4 488 | 6 | 1 | −0,041 | 2,586 |
| `obv-stats.js` | 2 805 | 1 | 0 | 0,378 | 2,100 |
| `pivot-stats.js` | 4 711 | 290 | 60 | −1,800 | 3,220 |
| `psar-stats.js` | 3 927 | 0 | 0 | 0,282 | 1,491 |
| `rsi-stats.js` | 7 204 | 412 | 68 | −1,800 | 3,208 |
| `sma-stats.js` | 4 460 | 137 | 188 | −1,800 | 2,312 |
| `td-stats.js` | 3 851 | 506 | 68 | −1,179 | 3,200 |
| `vwap-stats.js` | 3 317 | 618 | 46 | −1,800 | 3,200 |
| **RAZEM** | **37 007** | **1 970 (5,3 %)** | **431 (1,16 %)** | | |

## 2. Co jest faktycznie czytane

| warstwa | czytana? | gdzie |
|---|---|---|
| mnożnik **per token** (`_sdata_*`, 187 tokenów × 9 wskaźników) | **TAK** | `getBBMultiplier(symbol)` … `getPIVOTMultiplier(symbol)` → `src/scoringCore.js` |
| statystyki wariantowe **RSI** (`rsiStats` po kluczu `SYM_RSI_wariant_tf`) | **TAK — ale tylko `wr` i `direction`** | `getRSIVariantStats()` → `src/scoringCore.js` (pomijanie `wr < 50`, kierunek) |
| statystyki wariantowe **8 pozostałych wskaźników** | **NIE** | brak czytelnika (0 wywołań po kluczu wariantowym) |
| pole `mult` w statystykach RSI | **NIE** | `getRSIVariantStats` zwraca `mult`, ale rdzeń go nie używa |

**Wniosek główny:** z 37 007 wpisów wariantowych realnie pracuje **7 204** (RSI), i to wyłącznie jako źródło `wr`/`direction`. Pozostałe **29 803 wpisy to martwe dane** — leżą w bundlu i zwiększają jego rozmiar, nie wpływając na score.

## 3. Jakość statystyk

- **1 970 wpisów (5,3 %) ma `n < 30`** — przy takiej próbie win-rate jest szumem. Najwięcej w `vwap` (618), `td` (506), `rsi` (412), `pivot` (290).
- **431 wpisów (1,16 %) ma `mult` ujemny** — to warianty kontrariańskie. Skoro warstwa nie jest czytana poza RSI, nie mają żadnego wpływu na score; gdyby warstwę włączyć bez filtra, 431 wariantów zaczęłoby odwracać sygnał.

## 4. Rekomendacja

**NIE włączać warstwy mnożników wariantowych w obecnej formie.** Powody:

1. **5,3 % wpisów jest statystycznie bezużyteczna** (`n < 30`) — włączenie bez progu `n >= 30` wprowadza szum.
2. **431 wariantów odwraca znak** — to zmiana zachowania, nie wzmocnienie; wymaga osobnego pomiaru IC/PF na danych historycznych, a nie wdrożenia „bo są w plikach".
3. **Warstwa byłaby czwartym źródłem prawdy** obok mnożnika per token, wagi konfiguracji i polityki RSI. Każde dodatkowe piętro mnożników utrudnia odpowiedź na pytanie „dlaczego ten token ma score +40".

**Co zrobić zamiast tego (kolejność):**

1. Zostawić jak jest — mnożnik per token + statystyki RSI wystarczają do parytetu 0,0000 z pomiarem historycznym.
2. Jeśli warstwa ma wejść, to **najpierw pomiar**: dla każdego wariantu policzyć IC (korelacja sygnału z wynikiem forward 1/3/7 świec) na 196 perpach, i dopiero warianty z `|IC| > 0,03` i `n >= 30` dopuścić jako *opcjonalny* mnożnik w konfiguracji (domyślnie 1,0).
3. Martwe pliki zostawić do pomiaru, ale **nie włączać ich do bundla** — 29 803 wpisy generują ~5 MB kodu, który nic nie robi. Przeniesienie ich do `/root/data/scoring/` (poza bundle) jest zadaniem na osobny etap.

## 5. Czego ten audyt NIE stwierdza

- Nie mierzy, czy warianty są **dobre** — tylko czy są **czytane** i jakiej jakości mają próbę.
- Nie rozstrzyga, czy `wr < 50 → pomiń` (decyzja A z 16.10.2026) jest optymalne. To polityka legacy, odtworzona dla parytetu. Jej własna skuteczność wymaga osobnego pomiaru.
