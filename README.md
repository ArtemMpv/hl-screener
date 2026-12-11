# HL Screener

**Analiza rynku kryptowalności dla Hyperliquid — ekran po ekranie, od surowych świec do rankingu setupów.**

Publiczna, okrojona kopia aplikacji. Zero sekretów, zero zahardkodowanych adresów produkcyjnych,
zero danych runtime. Wszystko, co tu jest, możesz uruchomić lokalnie.

---

## Czym to jest

HL Screener to aplikacja webowa, która:

1. **Pobiera dane** z Hyperliquid (świece, OI, funding, liquidacje, long/short ratio).
2. **Liczy 9 wskaźników** technicznych — każdy w **9 wariantach** (różne parametry, różne definicje).
3. **Ocenia** każdy setup w skali scoringu z ważoną osią kanoniczną.
4. **Pokazuje** ranking tokenów, wykresy, plan wejścia (entry / SL / TP1 / TP2) i feed obserwacji.
5. **Uczciwie mówi**, gdy czegoś nie wie — zamiast zmyślać liczbę, pokazuje „brak danych".

Filozofia jest jedna: **UI niczego nie liczy**. Wszystkie liczby pochodzą z API,
każda wartość ma swój wariant i swój kontrakt. Setupy są *planami warunkowymi*, nie sygnałami.

---

## Zrzuty ekranu

### Pulpit / Terminal — stan rynku

![Pulpit](docs/screenshots/01-rynek.png)

Regim rynku (RISK-OFF / NEUTRAL / RISK-ON), breadth, sesja, świeżość danych — wszystko
na jednym pasku, żeby operator wiedział, czy liczby w ogóle coś znaczą.

### Tabela tokenów — ranking

![Tabela tokenów](docs/screenshots/02-tabela-tokenow.png)

179 tokenów z Hyperliquid. Trend, Extremity, Flow, wolumen, OI, imbalance księgi zleceń,
funding, poziomy D/W/M — wszystko w jednym rzędzie.

### Model scoringowy — 3 ortogonalne osie

![Model scoringowy](docs/screenshots/03-model-scoring.png)

Model redukuje 9 wskaźników do **3 niezależnych osi**: TREND, EXTREMITY, FLOW.
Każda ma własny profil (Reversal / Momentum / Breakout), własne wagi (-1.0 … +1.0)
i własne progi kwalifikacji. Podgląd na żywo pokazuje, kto spełnia próg.

### Silniki — status i diagnostyka

![Silniki](docs/screenshots/04-silniki.png)

Status każdego silnika (`ok` / `stale` / `archived`), świeżość per silnik,
luki w danych. Aplikacja **nie udaje**, że wszystko działa — pokazuje, co jest opóźnione.

### Makro — panorama rynku

![Makro](docs/screenshots/05-makro.png)

Pełny pulpit makro: 3 osie rynku (EXTREMITY / TREND / FLOW), dominacja BTC
spot vs futures, wykres OI, skaner RSI+VOL, sesje (Azja/Londyn/NY) i przepływ
kapitału per sektor.

![Makro — dane szczegółowe](docs/screenshots/07-makro-dane.png)

### Silniki — tabela statusów

![Silniki — tabela](docs/screenshots/08-silniki-szczegoly.png)

Status 6 silników (wersja reguł, ostatni przebieg, liczba sygnałów, błędy,
suma kontrolna MD5, harmonogram cron) + karty szczegółowe
Ichimoku+RSI i Bollinger Confirm.

### Paper trading — dziennik pozycji

![Dziennik paper trading](docs/screenshots/06-dziennik-paper-trading.png)

Krzywa kapitału (equity curve), metryki PnL / fees / funding / max drawdown
i tabela otwartych pozycji z R-multiple, rozmiarem i wiekiem pozycji.

---

## Stack

| Warstwa | Technologia |
|---|---|
| Frontend | React 18 + Vite 7, własne renderery canvas (bez CDN) |
| Backend | Node.js 22 + Express 5 (ESM) |
| Rynek danych | Hyperliquid public API, CCXT, CoinGlass (opcjonalnie) |
| Wskaźniki | `technicalindicators`, własne implementacje wariantów |
| Silniki (Python) | `engines/` — GEX live, Ichimoku+RSI, forward replay, profile symboli |
| Baza | SQLite (obserwacje, scoring cache, decyzje) |
| Testy | Vitest 4 + własne selftesty (`.mjs` / `.py`) |

---

## Uruchomienie

### Backend

```bash
npm ci --legacy-peer-deps   # --legacy-peer-deps: npm 10.x ma bug w peer-resolution dla vitest 4
cp .env.example .env        # uzupełnij COINGLASS_API_KEY jeśli chcesz funding rates
node server.js              # backend na :54450
```

### Frontend

```bash
npm run dev               # vite dev server na :5175
npm run build             # build do dist/
```

Frontend w dev proxuje `/api/*` na backend (adres z `VITE_API_BACKEND`).
W produkcji nginx serwuje `dist/` i proxyje backend — wtedy frontend gada same-origin.

### Konfiguracja

Wszystkie adresy i klucze idą przez zmienne środowiskowe — patrz `.env.example`:

| Zmienna | Do czego |
|---|---|
| `VITE_API_BACKEND` | adres backendu (frontend) |
| `VITE_UI_ORIGIN` | adres UI (frontend) |
| `PORT` | port backendu |
| `DATA_DIR` | katalog na dane runtime (bazy, cache, historię) |
| `COINGLASS_API_KEY` | klucz CoinGlass (opcjonalny) |
| `UI_PUBLIC_ORIGIN` | publiczny origin UI w linkach panelu |
| `OBS_DIR` / `OBS_DB` | katalog i baza obserwacji |
| `ROOT_DIR` / `SYSTEM_STATE_PATH` | korzeń projektu i plik heartbeat |
| `HL_ROOT` / `HL_DATA` | ścieżki dla silników Python |

---

## Struktura repo

```
server.js              # backend HTTP (Express) — API, WS snapshoty, cron
src/                   # frontend React
  App.jsx              # główny kontener + nawigacja widoków
  ScreenerTable.jsx    # tabela rankingu tokenów (serce UI)
  layers.js            # warstwa pobierania danych (fetch + cache + fallback)
  scoringEngine.js     # silnik scoringu (warianty -> score)
  scoringCore.js       # wspólna logika scoringu (backend + frontend)
  *-stats.js           # statystyki per wskaźnik (adl, bb, obv, pivot, psar, rsi, sma, td, vwap)
  components/          # widoki: rynek, obserwacje, setup, silniki, model, v34
  config.js            # centralne adresy API (bez zahardkodowanych hostów)
backend/               # moduły tras HTTP (importowane przez server.js)
scoring/               # scoring service, cache, schema SQL
engines/               # silniki Python (GEX, Ichimoku+RSI, forward replay)
triage/                # triage setupów (warstwy, replay, self-testy)
tools/                 # narzędzia: parity, patche, raporty, synchronizacja
verify/                # weryfikacje produkcyjne (PF, poziomy, TTL, separacja)
docs/                  # dokumentacja, audyty, raporty fazowe
```

---

## Testy

```bash
npm test                                  # Vitest (src/tests)
node backend/scoringService_selftest.mjs  # selftesty backendu
python3 triage/selftest.py                # selftesty triage
```

Są też testy parzystości (`tools/parity/`) — złote snapshoty, które pilnują,
że refaktor nie zmienia wyników scoringu.

---

## Zasady projektu

**1. UI nic nie liczy.** Liczby przychodzą z API. Jeśli danych nie ma — pokazujemy „brak danych",
nie ostatnią znaną wartość.

**2. Setup to plan warunkowy, nie sygnał.** Każdy setup ma entry (trigger i/lub limit),
SL, TP1, TP2 i geometrię sprawdzoną przed publikacją (RR > 0, SL po właściwej stronie).

**3. Wariant jawnie.** Każdy wskaźnik ma 9 wariantów z jawnie opisanymi parametrami.
Scoring wybiera wariant per token; dokumenty `*-WARIANTY-USTALENIA.md` opisują każdy z nich.

**4. Walidacja świeżości.** Setup ma datę ważności. UI odrzuca setup, który silnik już odrzucił.

**5. Parzystość przed refaktorem.** Każda zmiana logiki musi przejść test parzystości
na złotych snapshotach — inaczej nie wchodzi.

---

## Licencja

MIT — patrz `LICENSE`.

Kod aplikacji jest udostępniony do wglądu i nauki. Dane rynkowe pochodzą z publicznych API
Hyperliquid / CoinGlass i podlegają własnym regulaminom dostawców.

---

## Kontakt

Projekt prywatny, rozwijany wewnętrznie. Pytania → issues w repo.
