# Obserwowalność cronów — journal `start`/`end` + `jobs[]` w `/api/v1/state`

Karta: **t_ca1693c8** (P1). Wdrożone 2026-12-01.

## Po co

Dwa potwierdzone przypadki cichej awarii:

1. `forward_v34.py` — plik 0 B, cron chodził godzinami, nikt nie zauważył.
2. `forward_3h` — nie przebiegł od 2026-11-29 21:14 (`age_min` 2849), a `/api/v1/state`
   pokazywał `errors: null` zamiast błędu.

Wniosek: **cichy no-op musi być nieodróżnialny od zdrowego przebiegu tylko wtedy, gdy
nikt nie patrzy**. Każdy job cron zostawia teraz parę linii JSON (`start`, `end`), a stan
liczy z nich `last_exit`, `last_dur_s`, `age_min` i status `error`/`stale`.

## Architektura

```
cron ──> /root/tools/cronwrap.sh JOB [opcje] -- komenda
              │  1. tools/cron_log.py start --job JOB      ──> journal.jsonl {"event":"start"}
              │  2. timeout … komenda (stdout/stderr bez zmian, rc przeniesiony 1:1)
              └─ 3. tools/cron_log.py end   --job JOB --rc … ──> journal.jsonl {"event":"end"}
                                                                      │
                                        /root/data/cron_log/journal.jsonl
                                                                      │
                        backend/stateRoutes.js (readJournalTail) ──> /api/v1/state
                                                        jobs[] + engines[].last_exit/last_dur_s/errors
```

- **Zero zmian w logice silników.** Joby są tylko owinięte; wrapper zwraca dokładnie ten
  kod wyjścia, który dostał (cron/`flock`/`timeout` działają jak dotychczas).
- `dur_s` liczy `cron_log.py` z sidecara `start` (bez GNU `date +%s%N` — przenośne).
- `rows` = liczba przetworzonych wierszy, **tylko gdy job ją raportuje**
  (`--rows-from plik.json --rows-key klucz` albo `cron_log.set_rows(n)` z wnętrza joba).
  `rows: null` znaczy „job nie raportuje licznika" — nie „zero" (zasada: żadnych wymyślonych liczb).

## Schemat linii journalu

```json
{"job":"gex_live_job","event":"start","ts":"2026-12-01T20:52:17Z","ts_ms":1796158337757,
 "run_id":"20261201T205217-1990043","exit":null,"rc":null,"dur_s":null,"rows":null,
 "skipped":null,"note":null,"pid":1990047,"host":"ubuntu"}
{"job":"gex_live_job","event":"end","ts":"2026-12-01T20:52:18Z","ts_ms":1796158338005,
 "run_id":"20261201T205217-1990043","exit":0,"rc":0,"dur_s":0.247,"rows":1381,
 "skipped":null,"note":null,"pid":1990050,"host":"ubuntu"}
```

- `exit` = 0/1 (znormalizowany; `null` przy `start`), `rc` = surowy kod (`124` = timeout,
  `111` = `flock` — przebieg pominięty, wtedy `skipped: true`, `exit: 0`, a `last_end`
  **nie** jest odświeżany: job, który tylko skipuje, z czasem pokaże `stale`).
- Rotacja: 16 MB → `journal.jsonl.1`, `.2` (`CRON_LOG_MAX_BYTES`, `CRON_LOG_KEEP`).

## Co jest owinięte (crontab, 11 linii)

| job | cron | timeout | uwagi |
|---|---|---|---|
| `gex_live_job` | `7 * * * *` | 150 (+kill 15) | `rows` z `gex_live/status.json:instrumentow` |
| `forward_lilben` | `7 * * * *` | 900 | silnik `forward_lilben` |
| `forward_3h` | — (archived) | 900 | linia gotowa do re-enable, zakomentowana |
| `triage` | `25 * * * *` | 600 | `TRIAGE_MODE=ingest` |
| `run_observations` | `32 * * * *` | 760 | `flock`, `--skip-exit 111` |
| `paper_orders_fill` | `*/15` | 200 | `flock`, `--skip-exit 111` |
| `collect_incremental` | `2,17,32,47` | 480 | node |
| `ichimoku_rsi` | `10 * * * *` | 600 | `ICHI_1D_SOURCE=data` |
| `bollinger_confirm` | `*/15` | 600 | |
| `run_update_all` | `43 * * * *` | 1200 | node |
| `liq_levels` | `7 0 * * *` | — | bez timeoutu (jak dotychczas) |

## `/api/v1/state` (API 1.4.0)

Nowe sekcje:

- `jobs[]` — po jednym wpisie na job z rejestru `JOB_DEFS` (+ `<CRON_LOG_DIR>/jobs_extra.json`):
  `name, label, cron, interval_min, engine, last_start, last_end, last_exit, last_dur_s,
  last_rc, rows, age_min, runs_24h, failures_24h, skips_24h, unfinished_starts, note,
  status, reason, source, ts`.
- `journal` — `path, exists, size_bytes, lines_parsed, bad_lines, truncated, oldest_ts,
  newest_ts, jobs_seen, undeclared[]` (joby piszące do journalu poza rejestrem — nie giną cicho).
- `errors[]` — **zawsze tablica, nigdy `null`**: `{field, engine, reason, last_end, last_exit, ts}`.
- `engines[]` — nowe pola: `job, last_exit, last_dur_s, last_start, last_end, rows,
  errors_db, errors_source, job_status, job_reason`. **`errors` jest teraz liczbą**
  (przebiegi z `exit != 0` w 24 h; stara wartość z bazy = `errors_db`).
- `gaps[]` — nowe rodzaje: `job_failed`, `job_stale`.
- `stale[]` — wpisy `jobs.<nazwa>`.

Reguły statusu joba (z journalu, nie z bazy silnika):

| warunek | status | reason |
|---|---|---|
| brak jakiegokolwiek wpisu | `brak danych` | brak wpisu start/end w journal.jsonl |
| `start` bez `end` starszy niż 2× interwał | `error` | job przerwał się w trakcie (timeout/kill) |
| ostatni `end` z `exit != 0` | `error` | ostatni przebieg exit=N (rc=…) |
| ostatni `end` starszy niż 2× interwał | `stale` | brak zdrowego end od N min |
| tylko przebiegi pominięte (`skipped`) | `stale` | tylko przebiegi pominięte (flock) |
| świeży `end` z `exit 0` | `ok` | — |

Status silnika = najgorszy z (baza silnika, journal). Journal wygrywa: baza może mieć
świeży wiersz po jobie, który padł, i stary wiersz przy cichym no-opie.

## Dodanie nowego joba

1. owiń linię crona: `/root/tools/cronwrap.sh NAZWA [--timeout S] [--skip-exit 111] -- komenda…`,
2. dopisz `{name:'NAZWA', label:…, cron:…, interval_min:…, engine?:…}` do `JOB_DEFS`
   w `backend/stateRoutes.js` (albo bez deployu: do `/root/data/cron_log/jobs_extra.json`),
3. `systemctl restart hl-server` (tylko przy zmianie `JOB_DEFS`).

## Weryfikacja

```bash
/root/tools/cron_log.py tail -n 20                     # ostatnie linie journalu
python3 /root/tools/cron_log.py tail --job ichimoku_rsi -n 4
node /root/backend/state_selftest.mjs                  # kontrakt + symulacja zepsutego joba
curl -s "http://127.0.0.1:54450/api/v1/state?force=1" | python3 -m json.tool | head -40
```

Symulacja awarii bez czekania na cron:

```bash
cd /root && /root/tools/cronwrap.sh cron_selftest_fail -- bash -c 'exit 1'
echo '[{"name":"cron_selftest_fail","interval_min":1}]' > /root/data/cron_log/jobs_extra.json
curl -s "http://127.0.0.1:54450/api/v1/state?force=1" | python3 -c 'import json,sys;s=json.load(sys.stdin);print([ (j["name"],j["status"],j["last_exit"]) for j in s["jobs"] if j["status"]=="error"], s["errors"])'
rm /root/data/cron_log/jobs_extra.json               # sprzątanie
```

## Pułapki

- **`--` jest obowiązkowe** przed komendą; wrapper nie zgaduje, gdzie kończą się opcje.
- Joby z `flock` muszą dostać `--skip-exit 111`, inaczej pominięty przebieg wygląda jak błąd.
- Redirecty (`>> /var/log/x.log 2>> errors.log`) przenosimy **za** całe wywołanie wrappera —
  linie `start`/`end` idą wtedy do logu joba i są tam widoczne obok wyjścia silnika.
- `nohup … &` przez `sshpass` się zawija (patrz `hl-screener-deploy`) — wsady manualne
  uruchamiać w tle przez `setsid`/cron, nie „nohup &" w jednej sesji SSH.
- `stateRoutes.js` liczy `errors` z journalu; po deployu **przed pierwszym przebiegiem**
  joby pokazują `brak danych` — to nie błąd, to uczciwy brak dowodu przebiegu.
