# Architektura

## Przepływ danych

```
┌─────────────────────────────────────────────────────────────────────────┐
│ ŹRÓDŁA                                                                   │
│  Hyperliquid API  ·  CoinGlass (opcjonalnie)  ·  CryptoGamma (GEX)       │
│  lokalne JSON-y (świece, OI history, universe, sektory)                 │
└────────────────────────────────┬────────────────────────────────────────┘
                                 │
┌────────────────────────────────▼────────────────────────────────────────┐
│ WARSTWA DANYCH  (server.js + backend/snapshotRoutes.js)                 │
│  pobieranie · normalizacja · cache w pamięci · snapshoty na dysk        │
│  /root/data/<token>/perp/hyperliquid/<tf>/data.json  (świece)           │
│  /root/data/<token>/oi_history/data.json          (historia OI)         │
└────────────────────────────────┬────────────────────────────────────────┘
                                 │
        ┌────────────────────────┼────────────────────────┐
        │                        │                        │
┌───────▼────────┐  ┌───────────▼─────────┐  ┌───────────▼─────────┐
│ WSKAŹNIKI      │  │ SILNIKI (Python)    │  │ TRIAGE (Python)     │
│ 9 × 9 wariantów │  │ ichimoku_rsi        │  │ triage_core         │
│ src/*-stats.js  │  │ bollinger_confirm   │  │ lb_context          │
│ wskaźnik ← TF   │  │ gex_live            │  │ run_triage.py       │
└───────┬────────┘  └───────────┬─────────┘  └───────────┬─────────┘
        │                        │                        │
        └────────────────────────┼────────────────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │  SCORING                │
                    │  src/scoringCore.js     │
                    │  backend/scoringService │
                    │  → 3 osie: TREND /       │
                    │    EXTREMITY / FLOW      │
                    │  → score 0-100 + próg   │
                    └────────────┬────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │  SETUPY / PLANY         │
                    │  observations/           │
                    │   plan_core.py          │
                    │   soft_rules.py         │
                    │   geometry_sanity.py    │
                    │  → entry, SL, TP1, TP2, │
                    │    RR, TTL              │
                    └────────────┬────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │  API  (Express)         │
                    │  server.js + backend/*  │
                    │  106 tras                │
                    └────────────┬────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │  UI  (React)            │
                    │  src/layers.js → fetch   │
                    │  7 widoków               │
                    └─────────────────────────┘
```

## Warstwy i ich kontrakty

### 1. Warstwa danych

Pobiera z Hyperliquid (`https://api.hyperliquid.xyz/info`), normalizuje i cache'uje.
Kluczowe zachowania:

- **Single-flight** — równoległe requesty do tego samego zasobu łączą się w jeden (cache 60 s dla `metaAndAssetCtxs`).
- **Retry z backoffiem** — przy 429 pauza 5 s → 15 s → 30 s; przy innym błędzie 500 ms × 2ⁿ.
- **Stary dobry wynik zamiast błędu** — jeśli wyczerpały się próby i jest cache, zwracamy cache zamiast wywracać błąd.

### 2. Wskaźniki — 9 × 9 wariantów

Wskaźniki: `ADL, BB, OBV, PIVOT, PSAR, RSI, SMA, TD, VWAP`.

Każdy ma **9 wariantów** (różne parametry / definicje). Wariant jest wybierany **per token**,
nie globalnie — bo BTC i DOGE mają różną strukturę.

- Implementacja: `src/<wskaźnik>-stats.js` (frontend) + `backend/scoringService.js` (serwer)
- Opis wariantów: `src/<WSKAŹNIK>-WARIANTY-USTALENIA.md`
- Mnożniki per token: `src/<wskaźnik>-stats.js`

**Wariant VWAP**: odchylenie liczone jako **% ceny**, nie surowa odchylka standardowa —
surowa wartość jest bezużyteczna między tokenami o różnej cenie.

### 3. Scoring — 3 ortogonalne osie

9 wskaźników (silnie skorelowane) → **3 niezależne osie**:

| Oś | Co mierzy | Przykład |
|---|---|---|
| **TREND** | Siła i kierunek trendu | `(Close − EMA50) / ATR14`, znormalizowane `tanh` |
| **EXTREMITY** | Wyprzedanie / wykupienie | `0.6·BB%B + 0.4·RSI` |
| **FLOW** | Przepływ kapitału | Volume Z-Score + anomalia CVD |

Wagi: **−1.0 … +1.0** na oś (ujemna = szukamy wyprzedania, dodatnia = momentum).
Progi kwalifikacji per profil:

- 🎯 **Reversal / Range (Lil Ben)** — wyprzedanie + odbicie
- 🚀 **Momentum / Trend** — kontynuacja trendu
- ⚡ **Breakout / Volatility** — wybicie z formacji

**Frontend i backend liczą identycznie.** Pilnuje tego selftest:
`backend/scoringService_selftest.mjs` — 46 punktów porównania, `max |diff| = 0.000000`.

### 4. Setupy i plany

Setup to **plan warunkowy**, nie sygnał. Zawiera:

| Pole | Znaczenie |
|---|---|
| `entry_trigger` | Warunek wejścia po cenie (np. zamknięcie powyżej poziomu) |
| `entry_limit` | Limit wejścia (cena maksymalna) |
| `sl` / `tp1` / `tp2` | Stop loss i dwa cele |
| `rr` | Stosunek zysku do ryzyka |
| `ttl` | Czas życia setupu (po tym setup wygasa) |
| `direction` | LONG / SHORT |
| `regime_fit` | Pasowanie do reżimu rynku |

**Bramka geometrii** (`observations/geometry_sanity.py`) odrzuca setup, w którym:
- RR ≤ 0
- SL po niewłaściwej stronie wejścia
- TP pod wejściem (LONG) / nad wejściem (SHORT)
- strefa za szeroka (disqualifikator ATR)
- BOS zbyt stary

**Reguły miękkie** (`observations/soft_rules.py`) — kary do score (nie odrzucają, tylko obniżają).

### 5. API

106 tras. Podział:

- **bez prefiksu** — zewnętrzne, dane rynkowe: `/screener`, `/candles/:symbol`, `/indicators/:symbol`, `/money-flow`, `/oi/:symbol`
- **`/api/v1/...`** — wewnętrzne, kontrakt aplikacji: `/api/v1/state`, `/api/v1/score`, `/api/v1/obs/*`, `/api/v1/ichimoku-rsi`, `/api/v1/bollinger-confirm`

Pełny spis: [`API.md`](API.md) (generowany automatycznie).

### 6. UI

`src/layers.js` — jedyna warstwa pobierania danych w frontendzie. Zawiera cache,
fallback i normalizację. Komponenty **nie wołają fetch bezpośrednio** — z wyjątkiem
endpointów „zewnętrznych" bez prefiksu `/api`.

Widoki (deep-link w hash): `rynek`, `tokeny`, `obserwacje`, `makro`, `silniki`, `model`, `v34`.
Mapa widok → komponenty → endpointy: [`NAVIGATION.md`](NAVIGATION.md).

---

## Przechowywanie danych

| Ścieżka (relatywna do katalogu danych) | Zawartość |
|---|---|
| `<token>/perp/hyperliquid/<tf>/data.json` | Świece |
| `<token>/oi_history/data.json` | Historia OI |
| `<token>/portfolio/…` | Dane portfela |
| `universe.json` | Lista tokenów (aktywne) |
| `sectors.json` | Podział na sektory |
| `scoring/score.sqlite` | Cache scoringu |
| `observations/obs.sqlite` | Obserwacje, plany, paper trading |
| `triage/` | Wyniki triage |
| `gex_history/YYYY-MM-DD.json` | Dzienna historia GEX |

Katalog danych: `DATA_DIR` (produkcja `/root/data`, lokalnie `./data`).
Baza obserwacji: `OBS_DB`. Katalog obserwacji: `OBS_DIR`.

---

## Silniki i cron

| Silnik | Częstotliwość | Wynik |
|---|---|---|
| `gex_live_job.py` | co 15 min | snapshot GEX + status |
| `ichimoku_rsi/engine.py` | co 10 min | konfluencje, magnesy |
| `bollinger_confirm/engine.py` | co 10 min | wybicia z Bollingera (4 TF) |
| `run_triage.py` | co 30 min | triage T0/T1/T2 |
| `run_observations.py` | co 15 min | nowe obserwacje + plany |
| `collect_incremental.mjs` | co 5 min | inkrementalny zbiór świec |
| `run_update_all.mjs` | wg harmonogramu | pełne odświeżenie |

Wszystkie silniki zapisują **status** (md5, czas, błędy), a `GET /api/v1/state`
zbiera to w jeden obraz — dlatego UI może powiedzieć „stale" zamiast udawać świeżość.

---

## Bezpieczeństwo i bramki

- **`backend/agentGate.js`** — agent (LLM) nie może sam wyciskać poziomów.
  Poziomy zmienia **człowiek**; agent tylko proponuje.
- **Twarde reguły** (bramka geometrii) odrzucają setup — nie obniżają score.
- **Reguły miękkie** obniżają score — setup zostaje, ale z karą.
- **Świeżość** — setup ma TTL; UI odrzuca setup, który silnik już odrzucił.
- **`backend/planFreshness.js`** — pilnuje, żeby UI nie pokazał planu nieaktualnego.

---

## Weryfikacja

| Narzędzie | Co sprawdza |
|---|---|
| `npm test` (Vitest) | 196 testów — logika frontu |
| `backend/scoringService_selftest.mjs` | parzystość front ↔ serwer (46 pkt, diff 0) |
| `tools/parity/` | złote snapshoty — refaktor nie zmienia wyników |
| `observations/test_*.py` | geometria, cykl życia, paper ladder, TTL, soft rules |
| `triage/selftest.py` | triage |
| `verify/` | produkcyjne: PF, poziomy, separacja paper/live |
| `tools/check_sync.py` | rozjazd repo vs produkcja (md5) |


---

## Konfiguracja (zmienne środowiskowe)

Aplikacja **nie ma** zakodowanych adresów ani ścieżek produkcyjnych. Wszystko idzie przez env:

| Zmienna | Domyślnie lokalnie | Rola |
|---|---|---|
| `PORT` | `54450` | Port backendu |
| `DATA_DIR` | `./data` | Katalog danych runtime (świece, bazy, cache) |
| `OBS_DIR` | `./observations` | Katalog obserwacji / planów |
| `ROOT_DIR` | katalog repo | Korzeń projektu |
| `SYSTEM_STATE_PATH` | `$DATA_DIR/system-state.json` | Heartbeat systemu |
| `VITE_API_BACKEND` | `http://localhost:54450` | Adres API dla frontendu |
| `VITE_UI_ORIGIN` | `http://localhost:3000` | Adres UI (CORS) |
| `COINGLASS_API_KEY` | — | Opcjonalny klucz (GEX / dane CoinGlass) |
| `HL_ROOT` / `HL_DATA` / `OBS_DB` | — | Ścieżki dla silników Python |

Wzorce w kodzie: `path.join(DATA_DIR, …)`, `os.environ.get("HL_DATA", …)`.
Pełna lista: `.env.example`.

---

## Status repozytorium (publiczna kopia)

Kopia `~/hl-screener-github` jest **oddzielnym katalogiem** od kodu pracującego
(`~/hl-screener-vps-sources`). Różnice:

- klucze API → wyłącznie `process.env` / `os.environ`
- adresy VPS → wyłącznie env / `src/config.js`
- ścieżki `/root/…` → `ROOT_DIR` / `DATA_DIR` / `OBS_DIR`
- dane runtime (SQLite, cache, historie) → poza repo (`.gitignore`)
- notatki wewnętrzne (`.ref/`, `INBOX.md`, `deploy_decisions.sh`) → usunięte

Kod w `observations/`, `triage/`, `engines/` **jest** w repo — to kod źródłowy,
nie dane. `.gitignore` ignoruje tylko `observations/measure_reports/`, `__pycache__/`
i pliki SQLite.

### Znane ograniczenia publicznej kopii

| Element | Stan | Powód |
|---|---|---|
| Selftesty `backend/*_selftest.mjs` (poza scoringiem) | wymagają danych runtime | brak baz SQLite w repo |
| `tools/check_sync.py` | wymaga SSH do VPS | brak dostępu z publicznego kodu |
| `verify/*` | wymagają żywego serwera | j.w. |
| GEX live / CoinGlass | 401 bez klucza | `COINGLASS_API_KEY` nieudokumentowany |
