# API perf: `/api/v1/oi/summary`, gzip, precompute `/money-flow` + `/metrics-bulk`

Wdrożone 30.11.2026 (karta `t_da16a501`). Cel: każdy z trzech endpointów **< 300 ms**,
`oi/summary` < 50 KB.

## Zmierzone przed / po

| Endpoint | Przed | Po (gzip, zewn.) | Rozmiar przed → po |
|---|---|---|---|
| `/api/v1/oi/summary` (nowy) | — (404) | **0,07 s** | — → **5,4 KB** (22,9 KB raw) |
| `/oi-all` | 12,8 s · 95 852 531 B | **0,17 s** · tryb summary | 95,8 MB → **24,4 KB** |
| `/money-flow` | 0,16 s ciepły / ~17 s zimny | **0,07–0,09 s** | 11,3 KB → 3,1 KB (gzip) |
| `/metrics-bulk` | 6,76 s · 93,8 KB | **0,04–0,19 s** | 93,8 KB → 21,1 KB (gzip) |
| `/api/v1/ichimoku-rsi` | 1,13 MB bez kompresji | 1,13 MB → gzip | `Content-Encoding: gzip` |

Pomiar (zewnętrzny, `Accept-Encoding: gzip`):
```bash
for u in "/api/v1/oi/summary" "/money-flow" "/metrics-bulk"; do
  curl -s -o /dev/null -H 'Accept-Encoding: gzip' \
    -w "$u http=%{http_code} t=%{time_total}s size=%{size_download}B\n" \
    "http://${VPS_HOST}:54450$u"
done
```

## 1. `GET /api/v1/oi/summary` (nowy)

Moduł: `/root/backend/oiSummaryRoutes.js` (repo: `backend/oiSummaryRoutes.js`), rejestracja
w `/root/server.js` przez `setupOiSummaryRoutes(app, { dataDir: DATA_DIR })`.

Kontrakt — **dokładnie 7 pól** na token:
```json
{ "built_at": "...", "count": 179,
  "tokens": [{ "token": "BTC", "oi": 35842.689, "oiUSD": 2152350000,
               "price": 60050, "pctFromAvg": -6.81, "d24h_pct": -2.68, "d7d_pct": -8.36 }] }
```

Jak liczy:
- czyta `<dataDir>/<TOKEN>/oi_history/data.json` przez `fs.promises.readFile`, **8 równolegle**,
- **cache w pamięci 60 s + stale-while-revalidate** — stare dane wracają natychmiast,
  przeliczenie leci w tle (żądanie nigdy nie czeka na parsowanie 131,5 MB),
- **inkrementalnie**: plik liczony ponownie tylko gdy zmienił się `mtime` (kolektor dopisuje
  OI co 15 min), więc odświeżenie to zwykle same `stat`-y,
- migawka `cache/oi_summary.json` (atomowo `tmp`+`rename`) — po restarcie serwer odpowiada
  natychmiast (zmierzone: 4,7 ms na zimnym procesie).

### ⚠️ Zmiana liczbowa vs legacy `/oi-all`
Legacy liczył okna w **sekundach**, a `time` w `oi_history` jest w **ms**:
`monthAgoSec`/`dayAgoSec` były ~1000× mniejsze od `r.time`, więc `avgOI`/`pctFromAvg` dotyczyły
**całej historii**, a `oi1d` zawsze wychodziło `null`. Nowy endpoint liczy okna poprawnie:
`pctFromAvg` = 30 dni, `d24h_pct`/`d7d_pct` = najbliższy punkt ≤ `ref − 24h/7d`
(`ref` = ostatni punkt OI, nie `Date.now()` — stabilne dla plików, które stanęły).
Wartości `pctFromAvg` mogą się więc różnić od starych o kilka pp — to zamierzone.

## 2. `/oi-all` — deprecacja, nie usunięcie

- nagłówki: `Deprecation: true`, `Link: </api/v1/oi/summary>; rel="successor-version"`,
  `Warning: 299 - "..."`,
- bez `?full=1` → **mapa per token** (`{BTC: {...}, ...}`, 8 pól, w tym `trend` dla
  `/api/market/context`) ≈ 24 KB,
- z `?full=1` → stare, surowe serie 95,8 MB (bez zmian).

Mapa (a nie tablica) jest celowa: `/root/backend/observationsRoutes.js` czyta
`snap.oi[token].oiUSD/pctFromAvg/trend` — dzięki temu `/api/market/context` działa bez zmian.

## 3. gzip (`compression`)

`npm i compression` w `/root` (serwer to `/root/server.js`, więc moduł musi być w
`/root/node_modules`; `/root/backend/node_modules` nie istnieje) → `app.use(compression({ threshold: 1024 }))`
**przed trasami**.

HEAD nie ma ciała, więc `compression` nie ustawia `Content-Encoding` przy `curl -sI`.
Dodane lustro nagłówków dla HEAD (tylko `HEAD` + `Accept-Encoding: gzip` + `Content-Length > 1024`):
`Content-Encoding: gzip`, `Vary: Accept-Encoding`, `Content-Length` usunięty (długość po gzipie nieznana).

```bash
curl -H 'Accept-Encoding: gzip' -sI http://${VPS_HOST}:54450/api/v1/ichimoku-rsi | grep -i content-encoding
# Content-Encoding: gzip
```

## 4. Precompute (cron `*/5`)

`/root/precompute_snapshots.mjs` (repo: `tools/precompute_snapshots.mjs`):

```
*/5 * * * * cd /root && timeout 600 /usr/bin/node /root/precompute_snapshots.mjs >> /var/log/precompute_snapshots.log 2>&1
```

- woła **te same trasy** co UI (`127.0.0.1:54450/money-flow?refresh=1`,
  `/metrics-bulk?refresh=1`) — zero duplikacji matematyki przepływów/sektorów,
- zapisuje `cache/money_flow.json` i `cache/metrics_bulk.json` z `built_at` (atomowo),
- lock `cache/.precompute.lock` (stale po 15 min) — dwa przebiegi nie nachodzą na siebie.

Endpointy: `readSnapshot(name)` serwuje plik, jeśli młodszy niż **10 min**; inaczej liczą
dotychczasową ścieżką (`?refresh=1` zawsze liczy).

Zmierzone koszty precompute: `money_flow` 17–18 s, `metrics_bulk` 5–6 s na przebieg.
Uwaga: `/metrics-bulk` czyta pliki synchronicznie, więc w trakcie precompute event loop
może się na chwilę zablokować — dlatego okno świeżości (10 min) jest 2× dłuższe niż kadencja crona.

### `built_at` vs `updated` (money-flow / metrics-bulk)

`built_at` = czas **zapisu migawki** przez precompute, `updated` = czas **przeliczenia**
po stronie serwera. `/money-flow` ma własny cache w pamięci 5 min, więc `?refresh=1`
pomija tylko plik-migawkę — jeśli cache serwera jest świeży, odpowiedź wraca z cache
(`built_at` świeży, `updated` do ~5 min stary). Efektywny wiek danych money-flow ≤ ~10 min;
`updated` w odpowiedzi jest jedynym uczciwym znacznikiem świeżości przeliczenia.

## 5. UI

`src/App.jsx`: `fetch(API() + '/oi-all')` → `fetch(API() + '/api/v1/oi/summary')` +
mapowanie `tokens[]` → obiekt po `token`, żeby `row.oi.pctFromAvg` działało bez zmian.
Bundle: `index-D6scZ2qA.js` (zielecony na `:3000`), tabela 179 wierszy, kolumna „OI %”
wypełniona, zero błędów JS.

## Rollback

- `server.js`: `/root/backups/server-api-perf-20261130-001933/server.js` (przed patchem 1)
  i `/root/backups/server-api-perf-20261130-002103/server.js` (przed patchem HEAD).
- `crontab`: `/root/backups/crontab.pre-apipref-20261130-002152`.
- Skrypty patchujące (idempotentne): `tools/patches/patch_server_api_perf.py`,
  `tools/patches/patch_head_gzip.py`.
