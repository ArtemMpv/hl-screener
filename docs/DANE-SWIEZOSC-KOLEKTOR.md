# Świeżość danych: kolektor przyrostowy 15m/1h + odrzucanie `forming`

Wdrożone 26.11.2026 (karta `t_aa8377bc`, decyzja PM: wariant A + naprawa `forming`).

## Problem (zmierzony przed wdrożeniem, 08:20 UTC)

| TF | mediana wieku ostatniej ZAMKNIĘTEJ świecy (od otwarcia) | tokeny z ostatnim bar` forming=1` |
|---|---|---|
| 15m | 58,6 min (max 478,6) | 154/179 |
| 1h | 133,6 min | 157/179 |
| 3h | 313,6 min | 159/179 |
| 1d | 1933,6 min | 175/179 |

Przyczyny (dwie, niezależne):

1. **Kadencja.** Pliki `/root/data/<TOKEN>/perp/hyperliquid/<tf>/data.json` odświeża wyłącznie
   `AUTO-UPDATE-ALL` (`setInterval` w `/root/server.js`, co 60 min, pełny przebieg ~515 s dla 179 tokenów).
   Crona kolektora OHLCV nie było — i nie da się go zrobić z pełnym przebiegiem co 15 min.
2. **`forming` wchodził do wskaźników.** `GET /indicators/:symbol` odrzucał niedomknięty bar
   tylko w gałęzi agregacji 3h (`dropForming`). Dla 15m/1h/1d RSI/SMA/EMA liczyły się z bara,
   którego close/high/low zmieniają się do końca interwału — łamało to SPEC §2
   („score zależy od zamkniętej świecy”).

## Co wdrożono

### 1. `/root/server.js` — `forming` odrzucany dla WSZYSTKICH TF (`/indicators/:symbol`)

Wstawka po agregacji 3h, przed liczeniem wskaźników: filtr po 7. polu wpisu **oraz** po czasie
(`ts + tfMs > now`) dla starych wpisów 6-polowych. Diagnostyka w odpowiedzi (pola z `_`):
`_candles_used`, `_forming_dropped`, `_last_candle_ts`.

Backup: `/root/backups/server-forming-alltf-<TS>/server.js`. `/root/server.js` jest utrzymywany
na VPS — **nie nadpisywać plikiem z repo**.

### 2. `/root/collect_incremental.mjs` (źródło: `tools/collect_incremental.mjs`)

Lekki kolektor przyrostowy: tylko `15m` + `1h`, tylko ostatnie `N=30` świec, uniwersum
`/root/data/universe.json`, wyłącznie tokeny, które **już mają** `data.json` (nie tworzy historii).

- 3 workery + **globalny** odstęp 0,25 s między requestami (zmierzony próg HL: 5 workerów => ~40 % 429),
  retry z backoffem na 429/5xx,
- merge po `ts` (klucz = otwarcie świecy) — **nowa wersja wygrywa**, więc domknięta świeca nadpisuje
  migawkę `forming`; plik zapisywany atomowo (`tmp` + `rename`),
- **ochrona historii**: nieczytelny `data.json` => wyjątek i ZERO zapisu (AUTO-UPDATE-ALL pisze
  `writeFileSync` bez `tmp`+`rename`, więc w trakcie jego przebiegu można trafić na plik w połowie zapisu;
  potraktowanie go jako pustego skasowałoby całą historię),
- lock `/root/data/.collect_incremental.lock` (cron nie nałoży się na własny przebieg),
- `--selftest` (15/15, bez sieci), `--dry-run`, `--tokens=`.
- Raport JSON: `per_tf.{added,replaced,invalid,gaps,last_closed_age_min{median,max},over_20min}`.

Pomiar: 179 tokenów × 2 TF = ~370-410 requestów, **124-213 s**. `timeout 480` w cronie
i wewnętrzny limit pracy 420 s (`COLLECT_MAX_RUNTIME_MS`) zostawiają zapas — 429 zdarzają się,
bo w to samo IP HL biją równolegle silniki `spot_*`, obserwacje i snapshoty; kolektor
spowalnia się adaptacyjnie (każde 429 +100 ms do 600 ms) i robi dogrywkę nieudanych zadań.

### 3. `3h` = pochodna z `1h`, liczona w kolektorze

Pliki `3h/data.json` odświeżała wyłącznie `AUTO-UPDATE-ALL` (60 min), więc ostatni
**zamknięty** kubel 3h miał medianę **190 min** i `/api/v1/score/batch` zwracał
`stale:true, stale_tfs:["3h"]` dla wszystkich 179 tokenów. Kolektor po pobraniu `1h`
przelicza 3h lokalnie (zero requestów): kubły UTC, `close` z ostatniego bara w kuble,
wolumen sumowany, `forming=1` gdy kubel otwarty **albo** zbudowany z nieutwierdzonej
świecy 1h — ta sama funkcja co `aggregate1hTo3hByTimestamp` w `/root/server.js`.
Liczony jest tylko ogon 130 barów 1h (~43 kubły) i scalany z istniejącym plikiem,
więc historia 3h nie jest przepisywana. Po wdrożeniu: mediana wieku 3h **190 → 11 min**.

### 4. Cron (dopisany, reszta crontabu nietknięta)

```
2,17,32,47 * * * * cd /root && timeout 480 node collect_incremental.mjs >> /var/log/collect_incremental.log 2>&1
```

Offset `:02` (a nie `:00`), bo o pełnej minucie świeca dopiero się domyka — `:02` gwarantuje,
że HL oddaje już bar zamknięty. Kadencja pozostaje 15-minutowa.
`AUTO-UPDATE-ALL` co 60 min **zostaje** jako pełny przebieg (siatka bezpieczeństwa + domykanie luk).

## Jak weryfikować

```bash
# 1. czy cron chodzi (raport JSON co 15 min)
tail -40 /var/log/collect_incremental.log

# 2. wiek ostatniej ZAMKNIĘTEJ świecy (age_close = od domknięcia, age_open = od otwarcia)
python3 - <<'PY'
import json,time
now=time.time()*1000
for t in ['BTC','ETH']:
    for tf,tfms in (('15m',900000),('1h',3600000)):
        d=json.load(open(f'/root/data/{t}/perp/hyperliquid/{tf}/data.json'))
        c=[x for x in d[-5:] if not (len(x)>6 and x[6]==1)][-1]
        print(t,tf,'age_close',round((now-(c[0]+tfms))/60000,1),'age_open',round((now-c[0])/60000,1))
PY

# 3. score bez forming + świeżość w API
curl -s 'http://127.0.0.1:54450/api/v1/score/batch?tokens=BTC,ETH' | python3 -m json.tool | grep -E 'stale|scalp'
```

## Progi interpretacji

- Wiek świecy liczy się **od domknięcia** (`candle_ts + tfMs`) — dopiero to jest „wiek danych".
  Liczony od otwarcia bar 15m ma legalnie 15–30 min, więc próg `<20 min` od otwarcia jest
  nieosiągalny przy kadencji 15 min.
- Kolektor co 15 min daje `age_close` 2–17 min dla 15m (17 min tuż przed kolejnym przebiegiem).
- Tokeny bez obrotu na HL (np. `SAGA` 26.11) nie dostaną nowych barów mimo wpisu w uniwersum —
  to nie błąd kolektora.

## Czego NIE robić

- Nie podnosić progu `stale` „na zapas" — po naprawie `forming` próg `max(kadencja, TF)` ma sens.
- Nie uruchamiać `POST /update-all` zamiast kolektora (to pełna historia, ~515 s).
- Nie ruszać silników `forward_*.py` przy okazji zmian w kolekcji danych.
