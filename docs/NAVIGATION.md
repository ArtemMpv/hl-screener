# Nawigacja po repo — od opisu do kodu

Dokument dla **agenta (albo nowego człowieka)**, który ma zrozumieć aplikację bez znajomości historii.
Trzy poziomy: **co to jest** → **gdzie to widać w UI** → **który plik to implementuje**.

---

## Poziom 1 — Co to jest

HL Screener analizuje rynek Hyperliquid (perp, ~179 tokenów) i produkuje **ranking setupów**.

Pipeline:

```
Hyperliquid API ──┐
CoinGlass (opc.) ─┤
cron / silniki ───┤──► warstwa danych ──► 9 wskaźników × 9 wariantów ──► scoring (3 osie)
pliki JSON/SQLite ┘         │                                                      │
                             ▼                                                      ▼
                      snapshoty / bazy                                    ranking tokenów
                                    │                                            │
                                    └────────────► UI (7 widoków) ◄─────────────┘
```

Trzy filary logiki:

| Filar | Gdzie | Co robi |
|---|---|---|
| **Wskaźniki i warianty** | `src/*-stats.js`, `src/indicators.jsx` | Liczy 9 wskaźników, każdy w 9 wariantach. Wariant wybierany per token. |
| **Scoring** | `src/scoringEngine.js`, `src/scoringCore.js`, `backend/scoringService.js` | Redukuje wskaźniki do 3 ortogonalnych osi (TREND, EXTREMITY, FLOW) → score 0–100. |
| **Setupy / obserwacje** | `observations/plan_core.py`, `observations/soft_rules.py`, `backend/observationsRoutes.js` | Zamienia setup w plan warunkowy: entry, SL, TP1, TP2, RR, TTL. |

---

## Poziom 2 — Widoki UI → kod

Nawigacja to deep-link w hash URL. Siedem widoków (`src/App.jsx`, `VIEW_IDS`):

| # | Hash | Nazwa | Komponent | Główne endpointy |
|---|---|---|---|---|
| 1 | `#rynek` | Pulpit / Terminal | `src/components/PulpitView.jsx` | `/api/v1/state`, `/api/v1/score`, `/health` |
| 2 | `#tokeny` | Tabela tokenów | `src/ScreenerTable.jsx` + `src/components/MarketDashboard.jsx` | `/screener`, `/api/v1/score/batch`, `/money-flow`, `/oi/:symbol` |
| 3 | `#obserwacje` | Obserwacje (feed) | `src/components/ObservationsView.jsx` | `/api/v1/obs/*`, `/api/v1/score` |
| 4 | `#makro` | Makro / rynek | `src/components/MarketDashboard.jsx` | `/money-flow`, `/dominance`, `/total-cap`, `/market-chart` |
| 5 | `#silniki` | Silniki | `src/components/EngineHealth.jsx` | `/api/v1/state`, `/api/v1/ichimoku-rsi/health`, `/api/v1/bollinger-confirm/health` |
| 6 | `#model` | Model scoringowy | `src/components/ModelScoringView.jsx` | `/api/scoring/config`, `/api/scoring/axes-profile`, `/api/v1/score` |
| 7 | `#v34` | Feed v3.4 | `src/components/V34FeedView.jsx` | `/api/v1/rotation`, `/sessions/:symbol` |

**Gdzie są zrzuty ekranu każdego widoku:** `docs/screenshots/`.

### Zagnieżdżone widoki (kliknięcie w wiersz tabeli)

| Co klikniesz | Otwiera | Plik |
|---|---|---|
| Token w tabeli | Setup / plan | `src/components/SetupView.jsx` |
| Wiersz obserwacji | Szczegóły + wykres planu | `src/components/ObservationsCompact.jsx`, `src/components/PlanChart.jsx` |
| Pasek boczny | Korekta poziomów (entry/SL/TP) | `src/components/SideChartPanel.jsx` |
| Ikona wykresu | Wykres świec | `src/components/CandleChart.jsx` |
| Top 10 na pulpicie | Podgląd wybranego sygnału | `src/components/PulpitView.jsx` |
| Chart sekora | Flow sekora | `src/components/SectorFlowChart.jsx` |

---

## Poziom 3 — Moduł po module

### Backend

| Plik | Odpowiada za |
|---|---|
| `server.js` (~7900 linii) | HTTP, cron, WebSocket snapshoty, agregacja danych z Hyperliquid, twarde endpointy (`/screener`, `/candles`, `/indicators`, `/money-flow`, `/oi`) |
| `backend/observationsRoutes.js` (~4900 linii) | CRUD obserwacji, plany (entry/SL/TP), paper trading, portfel, korekty poziomów, feed |
| `backend/scoringService.js` | Serwerne wyliczanie score — **musi** zgadzać się z frontendem (pilnuje tego selftest parzystości) |
| `backend/scoringRoutes.js` | Konfigur scoringu, wagi osi, backtest, profile reżimowe |
| `backend/stateRoutes.js` | `/api/v1/state` — stan silników, świeżość, md5, health wszystkiego |
| `backend/ichimokuRsiRoutes.js` | Silnik Ichimoku + RSI (multi-TF), konfluencje, magnesy |
| `backend/bollingerConfirmRoutes.js` | Skaner wybić z Bollingera (4 TF) |
| `backend/levelsRoutes.js` | Poziomy D/W/M, struktura |
| `backend/triageRoutes.js` | Triage setupów (T0/T1/T2), replay |
| `backend/decisionsRoutes.js` | Decyzje, raporty, paper tracking |
| `backend/scoreRoutes.js` | Ranking, batch score, status |
| `backend/calibrationRoutes.js` | Kalibracja score → WR/PF |
| `backend/agentGate.js` | Bramka: agent nie może wyciskać poziomów sam (twarde reguły) |
| `backend/planFreshness.js`, `backend/setupFreshness.js` | Weryfikacja świeżości setupu |
| `backend/liqLevels.js` | Poziomy likwidacji (VPOC/NPOC/POI) |
| `backend/paperMetrics.js`, `backend/paperPf.js` | Metryki paper tradingu (PF zgodny z wierszami) |
| `backend/snapshotRoutes.js` | Snapshoty rynku (tanie odczyty) |
| `backend/spotRoutes.js` | Spot: ignition / reversion |
| `backend/oiSummaryRoutes.js` | Podsumowanie OI |

### Frontend

| Plik | Odpowiada za |
|---|---|
| `src/App.jsx` | Kontener: nawigacja, widoki, pasek statusu, globalny refresh |
| `src/ScreenerTable.jsx` | **Tabela tokenów** — kolumny, sortowanie, filtry (to największy plik UI) |
| `src/layers.js` | Warstwa pobierania danych: fetch + cache + fallback + normalizacja |
| `src/scoringEngine.js` | Silnik scoringu (frontend) |
| `src/scoringCore.js` | Logika wspólna frontend/backend |
| `src/indicators.jsx` | Renderowanie wskaźników, formatery |
| `src/*-stats.js` (9 plików) | Statystyki per wskaźnik: `adl`, `bb`, `obv`, `pivot`, `psar`, `rsi`, `sma`, `td`, `vwap` |
| `src/config.js` | **Jedyny** plik z adresami API (z env, bez zahardkodowanych hostów) |
| `src/api.js`, `src/utils.js`, `src/utils.jsx` | Klienci HTTP i narzędzia |
| `src/marketRegistry.js` | Rejestr rynków i profili symboli |
| `src/axes-canonical.mjs` | Osie kanoniczne scoringu |
| `src/utils/hlSdk.js` | Wrapper na Hyperliquid SDK |
| `src/components/ui-kit.jsx` | Wspólne elementy UI |

### Silniki (Python)

| Plik | Odpowiada za |
|---|---|
| `engines/ichimoku_rsi/engine.py` | Silnik Ichimoku + RSI — wyznacza konfluencje i magnesy |
| `engines/bollinger_confirm/engine.py` | Potwierdzenie wybicia z Bollingera |
| `engines/gex_live/gex_live_job.py` | GEX live (gamma exposure) — zapisuje snapshoty co 15 min |
| `engines/forward_lilben/forward_lilben.py` | Forward replay strategii wejścia (portfel 1x, MAX_OPEN 20) |
| `engines/sym_profiles/sym_profiles.py` | Profile symboli — batch scoring per profil |
| `engines/v34/` | Silniki v3.4 (lil_ben_engine, replay_3h, forward_3h) |

### Obserwacje i plany (Python) — `observations/`

| Plik | Odpowiada za |
|---|---|
| `observations/run_observations.py` (260 KB) | Orkiestrator: pobiera dane, buduje setupy, zapisuje |
| `observations/plan_core.py` | Rdzeń planu: entry / SL / TP1 / TP2 / RR / geometria |
| `observations/plan_build.py`, `plan_ingest.py`, `plan_apply.py` | Budowa, wczytywanie i aplikacja planów |
| `observations/soft_rules.py` | Kary i reguły miękkie (score → kara) |
| `observations/observations_core.py` | Rdzeń obserwacji (cykl życia: obserwacja → setup → zamknięcie) |
| `observations/observations_db.py` | Warstwa SQLite |
| `observations/observations_sources.py` | Źródła danych dla obserwacji |
| `observations/geometry_sanity.py` | Bramka geometrii (RR > 0, SL po właściwej stronie) |
| `observations/rule_registry.py`, `rules_versions.json` | Rejestr wersji reguł |
| `observations/stat_setupow.py` | Statystyki setupów |
| `observations/*.py` (test_*) | Testy: geometria, cykl życia, paper ladder, TTL, soft rules |

### Triage

| Plik | Odpowiada za |
|---|---|
| `triage/triage_core.py` | Rdzeń triage — etapy struktury (0–6), scoring jakościowy |
| `triage/lb_context.py` | Warstwa kontekstu strukturalnej (TF-agnostyczna) |
| `triage/run_triage.py` | Runner — skan po TF, zapis do bazy |
| `triage/triage_ingest.py` | Wczytywanie wyników do obserwacji |
| `triage/selftest.py` | Selftesty triage |

### Narzędzia i weryfikacja

| Plik | Odpowiada za |
|---|---|
| `tools/parity/` | Testy parzystości — złote snapshoty, pilnują że refaktor nie zmienia wyników |
| `tools/check_sync.py` | Wykrywa rozjazd repo vs produkcja (md5) |
| `tools/llm_analyst*.py` | Analityk LLM setupów (faza 1: pomiar korelacji ze score) |
| `tools/run_update_all.mjs` | Pełne odświeżenie danych (lock + status) |
| `tools/collect_incremental.mjs` | Inkrementalny zbiór świec |
| `verify/` | Weryfikacje produkcyjne: PF, poziomy, TTL, separacja paper/live |
| `scoring/` | Scoring service, cache, schema SQL |

---

## Kontrakt API (skrót)

97 endpointów. Najważniejsze:

| Endpoint | Zwraca |
|---|---|
| `GET /api/v1/state` | Stan silników, świeżość danych, md5, health — **źródło prawdy o tym, czy liczby są aktualne** |
| `GET /api/v1/score` | Ranking tokenów ze scoringiem |
| `GET /api/v1/score/batch` | Batch scoring (wiele tokenów naraz) |
| `GET /api/v1/score/config` | Aktualna konfiguracja scoringu (wagi osi, progi) |
| `GET /api/scoring/config` | Konfiguracja modelu + warianty |
| `GET /api/scoring/axes-profile` | Profile reżimowe (Reversal / Momentum / Breakout) |
| `GET /screener` | Tabela tokenów (pełne wiersze) |
| `GET /indicators/:symbol` | Wskaźniki dla symbolu (warianty!) |
| `GET /candles/:symbol` | Świece |
| `GET /money-flow` | Flow sektorów i tokenów |
| `GET /api/v1/obs/*` | Obserwacje i plany |
| `GET /api/v1/ichimoku-rsi` | Konfluencje i magnesy |
| `GET /api/v1/bollinger-confirm` | Wybicia z Bollingera |
| `GET /health` | Health serwera |

Pełna lista: `docs/API.md`.

---

## Jak czytać ten kod

**Zacznij od:**

1. `README.md` — czym to jest
2. `docs/ARCHITECTURE.md` — przepływ danych
3. `src/App.jsx` → `VIEW_IDS` — mapa widoków
4. `src/layers.js` — jak frontend pobiera dane
5. `src/scoringCore.js` — jak liczy się score
6. `observations/plan_core.py` — jak powstaje setup

**Zasady, które trzymają kod w ryzach:**

1. **UI nic nie liczy.** Wszystko z API. Brak danych → „brak danych", nigdy ostatnia znana wartość.
2. **Frontend i backend liczą tak samo.** Pilnuje tego `backend/scoringService_selftest.mjs` (46 punktów, max |diff| = 0).
3. **Setup = plan warunkowy**, nie sygnał. Zawsze ma geometrię: RR > 0, SL po właściwej stronie.
4. **Wariant jawnie.** Każdy wskaźnik ma 9 wariantów; opisy w `src/*-WARIANTY-USTALENIA.md`.
5. **Świeżość.** Setup ma datę ważności; UI odrzuca setup, który silnik już odrzucił.
6. **Parzystość przed refaktorem.** Zmiana logiki musi przejść `tools/parity/`.

---

## Gdzie są odpowiedzi na pytania

| Pytanie | Plik |
|---|---|
| Jak wyliczany jest konkretny wskaźnik? | `src/<wskaźnik>-stats.js` + `src/<WSKAŹNIK>-WARIANTY-USTALENIA.md` |
| Jak wyliczany jest score? | `src/scoringCore.js` |
| Jak powstaje setup? | `observations/plan_core.py` |
| Jakie są reguły miękkie? | `observations/soft_rules.py` |
| Co to znaczy „stale"? | `backend/stateRoutes.js` + `backend/setupFreshness.js` |
| Jakie są endpointy? | `docs/API.md` |
| Co zmieniło się w ostatnich pracach? | `docs/` (audyty i raporty fazowe) |
| Jak uruchomić? | `README.md` → „Uruchomienie" |
