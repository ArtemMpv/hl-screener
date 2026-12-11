# API — spis tras

> Generowane automatycznie: `node tools/generate_api_docs.mjs`
> Źródło: `server.js` + `backend/*.js`. Liczba tras: **106**.

Kolejność w tabeli jest taka sama jak w kodzie — grupa = moduł właściciel.

| Metoda | Ścieżka | Moduł | Uwagi |
|---|---|---|---|

## Rdzeń aplikacji

_Dane rynkowe, wskaźniki, agregacja, cron, WebSocket._

| Metoda | Ścieżka | Plik | Uwagi |
|---|---|---|---|
| `GET` | `/aggregated/:symbol` | `server.js` |  |
| `GET` | `/api/v1/rotation` | `server.js` |  |
| `GET` | `/candidates/long` | `server.js` | Reguła B (momentum continuation): RSI14(1D) 50-65 AND ADX > 25 AND vol > avg20 |
| `GET` | `/candidates/short` | `server.js` |  |
| `GET` | `/candles/:symbol` | `server.js` |  |
| `GET` | `/cron-status` | `server.js` | Cron status endpoint - info o ostatnich zadaniach |
| `GET` | `/crypto-indices` | `server.js` |  |
| `GET` | `/data/:symbol` | `server.js` |  |
| `GET` | `/db-health` | `server.js` |  |
| `GET` | `/divergence` | `server.js` |  |
| `GET` | `/dominance` | `server.js` |  |
| `GET` | `/dominance/history` | `server.js` |  |
| `GET` | `/flush-test` | `server.js` | Manual test flush endpoint |
| `GET` | `/funding` | `server.js` |  |
| `GET` | `/funding-coinglass` | `server.js` | CoinGlass Funding Rates (before static!) |
| `GET` | `/funding-coinglass` | `server.js` |  |
| `POST` | `/generate-report` | `server.js` |  |
| `GET` | `/generate-report` | `server.js` |  |
| `GET` | `/gex-health` | `server.js` | Zwraca swiezosc BTC/ETH + status ostatniego przebiegu gex_live_job.py. |
| `GET` | `/gex-history` | `server.js` | GEX History endpoint — historical snapshots per day |
| `GET` | `/gex-proxy` | `server.js` | Replaces dead CryptoGlass/CoinGlass GEX with HL-derived market structure analysis |
| `GET` | `/gex-snapshot` | `server.js` |  |
| `GET` | `/health` | `server.js` |  |
| `GET` | `/hl-funding` | `server.js` |  |
| `GET` | `/hl-markets` | `server.js` |  |
| `GET` | `/hl/delisted` | `server.js` |  |
| `GET` | `/ichimoku-history/:symbol` | `server.js` | Ichimoku History Endpoint - dla backtestow |
| `GET` | `/indicators/:symbol` | `server.js` | Query params: timeframe=15m\|1h\|1d (default 1h) |
| `GET` | `/indicators/batch` | `server.js` | Processes tokens with small delay between batches to avoid rate limiting |
| `GET` | `/kronos-predictions` | `server.js` | Kronos predictions (dla ScreenerTable) |
| `GET` | `/live/:symbol` | `server.js` | Live price from WebSocket |
| `GET` | `/market-cap-groups` | `server.js` |  |
| `GET` | `/market-cap-history/:symbol` | `server.js` | MARKET CAP HISTORY - zwróć historię market cap dla symbolu |
| `GET` | `/market-cap-legacy/:symbol` | `server.js` | LEGACY - CoinGecko (disabled) |
| `GET` | `/market-cap/:symbol` | `server.js` | MARKET CAP - from local file |
| `GET` | `/market-chart` | `server.js` | MARKET CHART DATA - wykres ALT vs TOTAL % change |
| `GET` | `/market/stats2` | `server.js` |  |
| `GET` | `/metrics-bulk` | `server.js` | v3.21: VOL aggregated from ALL sources (binance, bybit, hyperliquid), not just Binance |
| `GET` | `/money-flow` | `server.js` |  |
| `GET` | `/ob-history/:symbol` | `server.js` | Full Orderbook History (imbalance) - all records |
| `GET` | `/ob/:symbol` | `server.js` |  |
| `GET` | `/oi-all` | `server.js` | OI dla wszystkich tokenów - z bazy (bez HL API) |
| `GET` | `/oi-chart` | `server.js` | OI CHART - wykres Open Interest (ALT vs TOTAL) |
| `GET` | `/oi/:symbol` | `server.js` | OI z historią - dla screenera |
| `GET` | `/predict/:symbol` | `server.js` | Kronos Prediction Endpoint |
| `GET` | `/price-avg/:symbol` | `server.js` | NEW: Aggregated average prices endpoint (with Unified Cache!) |
| `POST` | `/reaggregate-3h` | `server.js` | formatu z flaga forming. Nie zmienia danych zrodlowych (1h) — tylko pliki 3h. |
| `GET` | `/report-refresh` | `server.js` |  |
| `GET` | `/report-status` | `server.js` | Endpoint: List reports |
| `GET` | `/reports` | `server.js` |  |
| `GET` | `/reports/:filename` | `server.js` | Endpoint: Download report |
| `GET` | `/scanner/results/:jobId` | `server.js` |  |
| `POST` | `/scanner/start` | `server.js` |  |
| `GET` | `/scanner/status/:jobId` | `server.js` |  |
| `GET` | `/screener` | `server.js` | GET /screener — synchronous scanner endpoint (returns JSON, not HTML) |
| `GET` | `/sessions-leaders` | `server.js` |  |
| `GET` | `/sessions/:symbol` | `server.js` |  |
| `GET` | `/sma-scores/:symbol` | `server.js` |  |
| `GET` | `/sma-scores/all` | `server.js` |  |
| `GET` | `/sources` | `server.js` |  |
| `GET` | `/sources/:symbol` | `server.js` |  |
| `GET` | `/spaghetti-data` | `server.js` |  |
| `GET` | `/summary` | `server.js` |  |
| `GET` | `/system-state` | `server.js` | system-state read/write |
| `POST` | `/system-state` | `server.js` |  |
| `GET` | `/tokens` | `server.js` | Tokens (usunięto martwy /send-to-bill — decyzja 16.10: Bill pobiera dane sam, bez pusha) |
| `GET` | `/top-performers` | `server.js` | /flush-test duplicate removed (active one at /flush-test near line 4572) |
| `GET` | `/top-performers` | `server.js` |  |
| `GET` | `/total-cap` | `server.js` |  |
| `GET` | `/total-market-history` | `server.js` | TOTAL MARKET CAP HISTORY - zwróć historię dla wszystkich tokenów |
| `POST` | `/update` | `server.js` |  |
| `POST` | `/update-all` | `server.js` |  |
| `GET` | `/update-all-status` | `server.js` | Pola postepu (progress/total/updated) zostaja z pamieci biezacego procesu. |
| `GET` | `/volume-groups` | `server.js` |  |

## Silniki

_Ichimoku+RSI, Bollinger confirm, health silników._

| Metoda | Ścieżka | Plik | Uwagi |
|---|---|---|---|
| `GET` | `/api/v1/bollinger-confirm` | `backend/bollingerConfirmRoutes.js` |  |
| `GET` | `/api/v1/bollinger-confirm/health` | `backend/bollingerConfirmRoutes.js` |  |
| `GET` | `/api/v1/ichimoku-rsi` | `backend/ichimokuRsiRoutes.js` |  |
| `GET` | `/api/v1/ichimoku-rsi/health` | `backend/ichimokuRsiRoutes.js` | lekki health-check: nie czyta calej bazy, tylko existence + ostatni run |
| `GET` | `/api/v1/ichimoku-rsi/plans` | `backend/ichimokuRsiRoutes.js` | OPCJA C: tylko warstwa planu (lekki endpoint dla widoku PLAN) |

## Triage i kalibracja

_Triage T0/T1/T2, kalibracja score → WR/PF._

| Metoda | Ścieżka | Plik | Uwagi |
|---|---|---|---|
| `GET` | `/api/v1/reports/triage/calibration` | `backend/calibrationRoutes.js` |  |

## Paper trading i decyzje

_Decyzje, raporty, metryki paper tradingu._

| Metoda | Ścieżka | Plik | Uwagi |
|---|---|---|---|
| `GET` | `/` | `backend/decisionsRoutes.js` | Główny endpoint wołany przez DecisionsView: GET /api/v1/decisions |
| `GET` | `/anomalies` | `backend/decisionsRoutes.js` |  |
| `GET` | `/paper` | `backend/decisionsRoutes.js` |  |

## Poziomy, flow, rynek

_Poziomy D/W/M, likwidacje, spot, OI, flow sektorów._

| Metoda | Ścieżka | Plik | Uwagi |
|---|---|---|---|
| `GET` | `/api/v1/oi/summary` | `backend/oiSummaryRoutes.js` |  |
| `GET` | `/api/v1/spot` | `backend/spotRoutes.js` |  |
| `GET` | `/api/v1/spot/ignition` | `backend/spotRoutes.js` |  |
| `GET` | `/api/v1/spot/reversion` | `backend/spotRoutes.js` |  |
| `GET` | `/api/v1/spot/stats` | `backend/spotRoutes.js` |  |

## Scoring

_Ranking, konfiguracja modelu, profile reżimowe, backtest._

| Metoda | Ścieżka | Plik | Uwagi |
|---|---|---|---|
| `POST` | `/api/backtest/run` | `backend/scoringRoutes.js` | liczb do prezentacji. Zrodlo prawdy dla skutecznosci: observations/plan_log. |
| `GET` | `/api/scoring/axes-profile` | `backend/scoringRoutes.js` |  |
| `POST` | `/api/scoring/axes-profile` | `backend/scoringRoutes.js` |  |
| `GET` | `/api/scoring/config` | `backend/scoringRoutes.js` | 1. Pobierz aktywną konfigurację i listę presetów — ⚠️ DEPRECATED (patrz nagłówek). |
| `POST` | `/api/scoring/config` | `backend/scoringRoutes.js` | scoring-config.json, a /api/v1/score/batch czytał score_config z SQLite. |
| `POST` | `/api/scoring/evaluate` | `backend/scoringRoutes.js` | Zrodlo prawdy: GET /api/v1/score/batch -> osie {trend, extremity, flow} w -100..+100. |
| `GET` | `/api/v1/score` | `backend/scoreRoutes.js` |  |
| `GET` | `/api/v1/score/batch` | `backend/scoreRoutes.js` |  |
| `GET` | `/api/v1/score/config` | `backend/scoreRoutes.js` |  |
| `POST` | `/api/v1/score/config` | `backend/scoreRoutes.js` |  |
| `GET` | `/api/v1/score/status` | `backend/scoreRoutes.js` |  |

## Stan i pozostałe

_Stan systemu, snapshoty, konfiguracja, health._

| Metoda | Ścieżka | Plik | Uwagi |
|---|---|---|---|
| `GET` | `/` | `backend/stateRoutes.js` | :54450/ = JSON katalogu uslugi, NIE martwy index.html (SPEC §4) |
| `GET` | `/api/v1` | `backend/stateRoutes.js` |  |
| `GET` | `/api/v1/state` | `backend/stateRoutes.js` |  |
| `GET` | `/snapshot` | `backend/snapshotRoutes.js` |  |
| `POST` | `/snapshot/${def.name}` | `backend/snapshotRoutes.js` |  |
| `GET` | `/snapshot/funding` | `backend/snapshotRoutes.js` |  |
| `GET` | `/snapshot/status` | `backend/snapshotRoutes.js` |  |

---

## Konwencje

- Ścieżki bez prefiksu `/api` to **zewnętrzne** (dane rynkowe, historia, wykresy).
- Ścieżki `/api/v1/...` to **wewnętrzne** (kontrakt aplikacji: obserwacje, scoring, stan).
- Endpointy `/api/v1/state` i `/api/v1/score/health` są **źródłem prawdy o aktualności danych** —
  UI pokazuje „stale" / „brak danych" dokładnie wtedy, gdy one tego nie potwierdzają.
