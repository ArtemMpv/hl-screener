# scoring/ — warstwa przechowywania score (SQLite)

Warstwa **przechowywania** wyników scoringu HL Screenera. **Nie zawiera logiki liczenia
wskaźników** — moduł zapisuje i odczytuje liczby wyliczone wcześniej przez scoring engine,
tak aby score był dostępny natychmiast po wejściu w tabelę (bez setek żądań HTTP z frontu).

> **Reforma 3 osi (30.11.2026, decyzja PM):** kanoniczny score to `trend` / `extremity` / `flow`
> w zakresie **−100…+100**.
>
> ⚠️ **`scalp` / `swing` są DEPRECATED (karta t_481e93a8, 2026-12-01)** — kolumny ZAMROŻONE:
> `refresh.mjs` ich nie zapisuje ani nie odświeża, dane są historyczne (tylko 15m/1h, stan
> 30.11.2026; dla 3h/1d puste). Zostają wyłącznie dla zgodności starego UI i `/api/v1/score/batch`
> zwraca je z jawnym opisem w `deprecated_columns`. Nie wolno na nich opierać nowych decyzji.

## JEDNO ŹRÓDŁO PRAWDY (karta t_481e93a8, 2026-12-01)

Audyt powdrożeniowy wykrył trzy rozjazdy; wszystkie są zamknięte strukturalnie:

| Co | Wcześniej | Teraz |
|---|---|---|
| **Konfiguracja 3 osi** | dwa magazyny: `/api/v1/score/config` (`score_config` w SQLite, 26.11) **oraz** legacy `/api/scoring/config` (plik `/root/data/scoring-config.json`, profil `momentum`, 17.11) | wyłącznie **`score_config` (id=1) w `data/scoring/score.sqlite`** → `GET/POST /api/v1/score/config`. Legacy GET = 200 + `deprecated: true` + nagłówki `Deprecation`/`Sunset`, legacy **POST = 410 Gone** |
| **Wzory osi** | serwer `scoring/axes.mjs` i klient `src/scoringCore.js` (`calcThreeAxes`) miały INNE wzory: trend dzielony przez 1.5, flow `clamp(z,−3,3)/3`, własne fallbacki | jedna implementacja **`src/axes-canonical.mjs`**; `scoring/axes.mjs` to tylko re-eksport, a `calcThreeAxes()` jest adapterem normalizującym wejście `/indicators` → `computeAxes()`. Zero własnej matematyki w kliencie |
| **`config_hash`** | zmiana wag zmieniała hash → `score_cache` dawał 0 trafień do pełnego `refresh.mjs` | `rekeyCache()` przepina wiersze stare→nowy hash w jednej transakcji (osie nie zależą od wag), a `/api/v1/score/batch` przy pustym hashu serwuje ostatni wypełniony z `recomputing: true` + `pending_config_hash` |

Kontrola: `/root/verify/axes_parity.mjs` (grid wejść + 179 tokenów × 4 TF z PROD) oraz
`/root/verify/config_hash_guard.mjs` (zmiana konfiguracji i powrót do `default` — batch nigdy nie pusty).

## Pliki

| Plik | Rola |
|---|---|
| `schema.sql` | DDL: `score_cache` + `score_config` + indeksy (z kolumnami osi) |
| `axes.mjs` | **Re-eksport** kanonicznej matematyki osi z `../src/axes-canonical.mjs` (computeAxes/aggregate/TF_W/round2) — ten plik NIE zawiera już wzorów |
| `score_cache.mjs` | Moduł ESM: openDb / upsertScore / getScore / getBatch / getConfig / setConfig / hashConfig / ensureAxesColumns / purgeOutsideUniverse / **cacheStats / pickFilledHash / rekeyCache** |
| `score_cache_selftest.mjs` | Selftest (52 asercje), wypisuje `PASS n/n` |
| `refresh.mjs` | Cron (`*/5 … --changed-only`): liczy wskaźniki z zamkniętych świec i zapisuje osie |

Zero zależności npm — używa wbudowanego `node:sqlite` (`DatabaseSync`), dostępnego w Node ≥ 22.5
(w tym repo: Node v22.23.1, `node:sqlite` działa bez flagi).

## Schemat

```sql
CREATE TABLE IF NOT EXISTS score_cache (
  token TEXT NOT NULL,
  tf TEXT NOT NULL,               -- '15m' | '1h' | '3h' | '1d'
  config_hash TEXT NOT NULL,      -- skrót konfiguracji scoringu
  scalp REAL,                     -- [HISTORIA] wkład TF w score scalpingowe
  swing REAL,                     -- [HISTORIA] wkład TF w score swingowe
  trend REAL,                     -- oś trendu, −100…+100
  extremity REAL,                 -- oś skrajności, −100…+100
  flow REAL,                      -- oś przepływu, −100…+100
  candle_ts INTEGER,              -- ms OTWARCIA ostatniej zamkniętej świecy użytej w obliczeniu
  computed_ts INTEGER NOT NULL,   -- ms kiedy policzono
  PRIMARY KEY (token, tf, config_hash)
);
CREATE INDEX IF NOT EXISTS idx_score_token   ON score_cache(token);
CREATE INDEX IF NOT EXISTS idx_score_computed ON score_cache(computed_ts);

CREATE TABLE IF NOT EXISTS score_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT,
  updated_ts INTEGER
);
```

Klucz główny `(token, tf, config_hash)` = jeden wkład jednego TF dla jednej wersji konfiguracji.
`config_hash` jest **kluczem cache, nie wersją wyniku**: wartości osi nie zależą od wag
(`computeAxes()` nie przyjmuje konfiguracji), dlatego zmiana wag **przepina** istniejące wiersze
(`rekeyCache(db, stary, nowy)` w jednej transakcji `BEGIN IMMEDIATE … COMMIT`) zamiast je
unieważniać. Dzięki temu po `POST /api/v1/score/config` endpoint `/api/v1/score/batch` odpowiada
natychmiast i nie ma okna „0 trafień”. Stare hashe mogą zostać w bazie (powrót do poprzednich wag
też jest wtedy natychmiastowy); `GET /api/v1/score/status` pokazuje listę hashy w polu `hashes`,
a statystyki liczy wyłącznie dla hashy realnie serwowanej.

Gdyby osie miały kiedyś zacząć zależeć od konfiguracji, `rekeyCache` NIE WOLNO wołać — trzeba
przeliczyć od zera (`refresh.mjs`).

**Migracja starych baz:** `ensureAxesColumns(db)` (wołane w `openDb()`) sprawdza
`PRAGMA table_info(score_cache)` i dodaje brakujące kolumny `trend`/`extremity`/`flow`
przez `ALTER TABLE … ADD COLUMN`. Idempotentne — drugie wywołanie nic nie zmienia.

## Osie (kanoniczny score)

`computeAxes({close, ema50, atr14, pctB, rsi14, vol, volSma20, volStd20})` → `{trend, extremity, flow}`:

| oś | wzór | sens |
|---|---|---|
| `trend` | `tanh((close − ema50) / atr14) × 100` | odchylenie od EMA50 w jednostkach ATR14 (nasycenie ±1 ATR ≈ ±76) |
| `extremity` | `clamp(0.6 × (pctB × 200 − 100) + 0.4 × (rsi14 − 50) × 2)` | 60 % pozycja w kanale BB(20, 2.0) + 40 % odchylenie RSI14 od 50 |
| `flow` | `clamp(((vol − volSma20) / volStd20) × 25)` | wolumen bieżącej świecy vs SMA20 w jednostkach σ (z-score) |

`aggregate([{tf, trend, extremity, flow}])` → średnia **ważona** wagami `TF_W = {15m:1, 1h:2, 3h:3, 1d:5}`
unormowana sumą wag **obecnych** TF (brakujący TF nie zaniża wyniku). Dla 1h+1d: `2/7` i `5/7`.

## Semantyka

- Wiersz `score_cache` to **wkład jednego TF**; osie są już w skali −100…+100 (bez wag),
  a `getScore()`/`getBatch()` liczą z nich agregat wagami `TF_W`.
- Historyczne `scalp` / `swing` nadal sumowane po swoim schemacie:
  - `scalp = Σ_{tf∈{15m,1h}} scalp_tf · w(tf)`
  - `swing = Σ_{tf∈{3h,1d}} swing_tf · w(tf)`
- `ts` to mapa `tf → candle_ts`; `computedTs` to czas obliczenia rekordów.
- `stale = true`, gdy:
  - `now − candle_ts > długość świecy TF × 1.5` (świeca nie domknięta / nieaktualna), albo
  - `now − computed_ts > maxAgeMs` (domyślnie 15 min), albo
  - `candle_ts` jest `NULL`.
- `hashConfig(obj)` — stabilny hash: rekurencyjnie posortowane klucze → sha256 → pierwsze 16 znaków hex.
  Kolejność kluczy w obiekcie nie zmienia hasha.
- `purgeOutsideUniverse(db, keep)` — usuwa wiersze tokenów spoza listy (reforma: 179 tokenów
  z `/root/data/universe.json`). Pusta lista = nic nie robi (bezpiecznik).

## API

```js
import { openDb, upsertScore, getScore, getBatch, getConfig, setConfig, hashConfig,
         ensureAxesColumns, purgeOutsideUniverse } from './scoring/score_cache.mjs';

const db = openDb();                                   // env SCORE_DB lub ./data/scoring/score.sqlite
const cfgHash = hashConfig({ weights: {...} });

// nowy zapis: TYLKO osie (historia scalp/swing nietknięta)
upsertScore(db, { token: 'BTC', tf: '1h', configHash: cfgHash, trend: 12.5, extremity: -30, flow: 8, candleTs: Date.now() });

const s = getScore(db, 'BTC', cfgHash);
// → { trend, extremity, flow, scalp, swing, ts, stale, computedTs, parts }

const many = getBatch(db, ['BTC','ETH','SOL'], cfgHash);
// → { BTC: {…}, ETH: {…} }   (tokeny bez rekordu są pomijane)

setConfig(db, { mode: 'v2', weights: {...} });
getConfig(db); // → obiekt konfiguracji lub null
```

## Refresh (`refresh.mjs`)

Cron: `*/5 * * * * cd /root && node scoring/refresh.mjs --changed-only`.

- Czyta **tylko zamknięte świece** (`forming == 0`) z ogona
  `/root/data/<TOKEN>/perp/hyperliquid/<tf>/data.json` (bez HTTP, bez `parse` całej historii).
- Wskaźniki: EMA50 (seed SMA50), ATR14 Wilder, BB(20, 2.0) → pctB, RSI14 Wilder, volSma20/volStd20.
- Iteruje po `/root/data/universe.json` (**179 tokenów**, kanoniczna pisownia — `kPEPE`, nie `KPEPE`).
- `--changed-only` pomija TF, których świeca się nie zmieniła **i** osie są już policzone
  (wiersze po migracji mają osie `NULL` → zostaną przeliczone).
- Zapisywane pola: `trend`, `extremity`, `flow`, `candle_ts`, `computed_ts`. **`scalp`/`swing` nie.**

## Ścieżka bazy

`openDb(path)` używa kolejno: argument → `process.env.SCORE_DB` → `./data/scoring/score.sqlite`.
Katalog bazy jest tworzony automatycznie (`mkdir -p`).

```bash
SCORE_DB=/root/data/scoring/score.sqlite node scoring/score_cache_selftest.mjs
```

## Selftest

```bash
node scoring/score_cache_selftest.mjs
```

Tworzy bazę w katalogu tymczasowym, upsertuje rekordy, sprawdza sumowanie z wagami, stabilność
`hashConfig`, `getBatch`, `score_config`, wykrywanie `stale`, izolację po `config_hash`,
honorowanie `SCORE_DB`, a od reformy 3 osi także: `computeAxes` (neutralnie / clamp ±100 / znak),
`aggregate` (1 TF i wagi 2/7–5/7), zapis i odczyt osi, zachowanie historycznych `scalp`/`swing`
oraz idempotentność `ensureAxesColumns`. Kończy się linią `PASS 52/52` i kodem wyjścia 0
(przy błędzie: 1).
