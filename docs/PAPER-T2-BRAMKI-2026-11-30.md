# PAPER T2 — bramki jakości planu (R4 + sanity) i słownik `plan_state` (Z4)

**Karta:** `t_fa2250f4` (dev) · **Decyzja:** `t_b9c6f8ec`
(`[[DECYZJA-PAPER-T2-ALERT-POLITYKA-2026-11-30]]` §3/§7)
**Data wdrożenia:** 30.11.2026, ~12:50 CET (11:50 UTC) · **Wariant transportu:** 1
(triage → `candidates.context.plan`), bez zmian.

## 1. Co zmieniono (zakres Z1/Z2/Z3/Z4/Z5)

| # | plik | zmiana |
|---|---|---|
| Z1+R4 | `observations/run_observations.py` | bramka `rr_entry = \|TP − entry\| / \|entry − SL\| >= plan_core.MIN_RR_ENTRY (2,0)`, liczona **z geometrii planu, nie z `plan.rr`**; odrzucenie z powodem `rr<2.0 (rr_entry=X.XX)` |
| Z2 | `observations/run_observations.py` | `_paper_geom_ok()` — LONG `sl < entry < tp`, SHORT odwrotnie; naruszenie → powód `geometria niespojna` (fraza `plan_core.GEOMETRY_BAD`) |
| Z3 | `observations/run_observations.py` | jawny warunek `lv["entry_src"] == "v2"` — wejście musi być poziomem planu, fallback `entry=close` dla alertów nieosiągalny (gałąź `_paper_levels` nietknięta) |
| — | `observations/run_observations.py` | lejek z **rozróżnialnymi powodami** (`brak planu`, `brak entry (poziom planu)`, `brak sl`, `brak trigger`, `brak tp`, `plan nieaktywny (state=X)`, `geometria niespojna`, `rr<2.0 (rr_entry=X.XX)`, `nie aktywowane`, `nie wypelnione`, `poza TTL planu`, `token juz otwarty`, `plan juz wykorzystany`) + licznik `superseded` i pole w logu |
| Z4 | `observations/plan_core.py` | `ENGINE_STATE_MAP = {"WAIT": "CZEKA"}` + `normalize_state(state)` — jedno źródło słownika `PLAN_STATES` |
| Z4 | `observations/run_observations.py` | `build_context()`: górne `plan_state = plan_core.normalize_state(plan.state)`; surowy stan silnika zostaje w `plan.state` (tej ścieżki używa selekcja paper) + `plan.engine_state` do audytu |
| Z4 (dane) | `observations/backfill_plan_state.py` *(nowy)* | backfill istniejących wierszy: `WAIT → CZEKA` w górnym `plan_state`, `plan.state` i poziomy nietknięte, idempotentny (`--dry-run`) |
| Z5 | `observations/selftest.py` | 16 nowych testów jednostkowych (R4/RR geometryczne, Z2 LONG/SHORT, Z3, 6 seedów A3, A8 look-ahead, A9 idempotencja, Z4 `normalize_state` + backfill) |
| Z5 | `observations/test_paper_t2_integration.py` *(nowy)* | 5 testów integracyjnych na **kopii `obs.sqlite`** (A1/A2/A3/A6/A9/A10) |

**Nie zmieniono:** `INGEST_T2_SCORE = 45`, `INGEST_T1_SCORE = 40`, `rr_min` silnika (1,5),
selekcja/ocena triage, `PAPER_KINDS = ("alert",)`, schemat `candidates`/`obs.sqlite`,
`plan_ingest.refresh_plans` (poza Z4), zero ścieżek realnego handlu.

## 2. Decyzje projektowe

1. **R4 z geometrii, nie z `plan.rr`.** Na 36 alertach×T2 z 30.11 **4 wiersze**
   (`lilben_limit` 2h) mają `plan.rr ≥ 2,99` (WLFI 2,9993 · BIGTIME 3,574 · STX 3,8002 ·
   BLUR 3,6544), a geometryczne `|TP−entry|/|entry−SL|` = **1,50** każdy. Bramka na
   `plan.rr` przepuściłaby je; bramka geometryczna odrzuca. Próg = `plan_core.MIN_RR_ENTRY`
   (C3) — jedno źródło prawdy, brak nowej stałej.
2. **Kolejność bramek w `paper_open`:** R1 (kind×tier) → C1 (`SUPERSEDED` = archiwum) →
   R2 (`plan` + `state='WAIT'` + `entry` z planu + `sl` + `trigger` + `tp`) → Z2 (geometria)
   → R4 (RR) → R3 (aktywacja → wypełnienie w oknie planu) → antyduplikat.
   Bramki statyczne **przed** skanem świec: odrzucony plan nie zużywa I/O i nie jest
   liczony jako „aktywowany”.
3. **Finer granularność lejka zamiast jednego koszyka.** Wcześniej brak kompletu poziomów
   zwijał się do `brak planu` liczonego jako `n_t2 − len(rows)`; A3 wymaga
   **rozróżnialnych** powodów, więc selekcja SQL zawęża się do `kind='alert' × tier='T2'`
   (plus `id NOT IN paper_positions`), a kompletność jest oceniana w Pythonie per wiersz.
   Zachowanie identyczne (żaden dodatkowy wiersz nie otwiera pozycji), zmienia się tylko
   etykieta powodu. `n_t2` nadal = T2 bez `SUPERSEDED`, więc lejek pozostaje porównywalny
   (`T2=… otwarto=… pominieto=…` + nowe `superseded=…`).
4. **`tp_ref` = TP1, a gdy brak — TP2.** R2 dopuszcza `tp1` ALBO `tp2`; geometrię i RR
   liczymy na pierwszym dostępnym celu (TP1 to pierwszy magnes, TP2 tylko gdy plan nie ma TP1).
5. **Z4 mapuje tylko górne pole.** `plan.state='WAIT'` **musi** zostać: selekcja paper
   (`json_extract(...,'$.plan.state')='WAIT'`) i audyt silnika opierają się na tej wartości.
   Górne `plan_state` (wystawiane przez `backend/observationsRoutes.js`) jest po mapowaniu
   w słowniku `PLAN_STATES`. Nieznane wartości nie są kasowane (kompatybilność wsteczna).
6. **`null` w górnym `plan_state` nie jest „naprawiane” na siłę.** 1913 wierszy nie ma
   stanu planu i tak zostaje — backfill zmienia wyłącznie wartości spoza słownika
   (60 × `WAIT → CZEKA`); nie wymyślamy stanów, których nie było.
7. **Zero dotykania źródłowych baz.** Testy integracyjne kopiują `obs.sqlite` (+ WAL/SHM)
   do katalogu tymczasowego i na koniec porównują md5 źródła
   (`test` nie może zmienić bazy). Świece są syntetyczne — fill na PROD to zdarzenie
   rynkowe, nie zmiana kodu; **nie fabrykujemy fillu**.

## 3. Jak uruchomić testy

```bash
cd /root/observations      # lub ~/hl-screener-vps-sources/observations

# 1) jednostkowe (97 testów; wcześniej 81, +16 nowych)
python3 selftest.py -v

# 2) integracyjne na KOPII bazy (test sam robi kopię; źródło pozostaje nietknięte)
OBS_DB_COPY=/root/data/observations/obs.sqlite python3 test_paper_t2_integration.py -v
#    lokalnie (po scp kopii):  OBS_DB_COPY=./data/obs_copy.sqlite python3 test_paper_t2_integration.py -v

# 3) pozostałe zestawy observations
python3 test_obs_lifecycle.py      # 19/19 PASS
python3 test_soft_rules.py         # 48/48 PASS

# 4) triage (bez zmian w tej karcie)
cd /root/triage && python3 selftest.py     # 82/82 PASS
```

**Backfill Z4** (idempotentny, `--dry-run` najpierw):

```bash
cd /root/observations
python3 backfill_plan_state.py --db /root/data/observations/obs.sqlite --dry-run
python3 backfill_plan_state.py --db /root/data/observations/obs.sqlite
```

**Lejek paper bez zapisu** (bezpieczny podgląd, `dry_run` nie wstawia wierszy):

```bash
cd /root/observations
PAPER_AUTOTRADE=on /root/venv_div/bin/python run_observations.py --paper --paper-dry-run
```

## 4. Wyniki wdrożenia (30.11.2026, ~11:55 UTC)

### 4.1 Testy

| zestaw | wynik |
|---|---|
| `observations/selftest.py` (lokalnie + VPS, `venv_div` 3.12.3 i system `python3`) | **97/97 OK** |
| `observations/test_paper_t2_integration.py` na kopii PROD | **5/5 OK** |
| `observations/test_obs_lifecycle.py` | 19/19 PASS |
| `observations/test_soft_rules.py` | 48/48 PASS |
| `triage/selftest.py` | **82/82 PASS** |

### 4.2 Z4 — przeciek `WAIT` zamknięty

```
przed: WAIT 60 | SUPERSEDED 274 | NIEAKTUALNE 575 | CZEKA 778 | GOTOWE 2 | (null) 1913
po:    WAIT  0 | SUPERSEDED 274 | NIEAKTUALNE 575 | CZEKA 838 | GOTOWE 2 | (null) 1913
```
`plan.state='WAIT'` **nietknięte** (77 wierszy), `plan.engine_state='WAIT'` dopisane do 60
wierszy audytu, `observations = 3602` bez zmian, `paper_positions = 0` bez zmian,
`SUPERSEDED` nadal widoczne (274). Drugi przebieg backfillu: `0` zmian (idempotencja).

### 4.3 Lejek PROD (dry-run, ten sam przebieg co cron)

```
paper: T2=36 aktywowane=1 wypelnione=0 otwarto=0 pominieto=36 superseded=0
powody={'brak planu': 12, 'rr<2.0 (rr_entry=…)×17', 'nie aktywowane': 6, 'nie wypelnione': 1}
```
Z 36 alertów×T2: 12 bez planu, 17 odrzuconych przez R4 (w tym 4 × `lilben_limit` RR 1,50),
7 przechodzi bramki (6 bez aktywacji, 1 aktywowany bez wypełnienia) → **0 pozycji, bez
fabrykacji fillu**. `paper_positions = 0` pozostaje wynikiem poprawnym.

### 4.4 A1/A6 na kopii bazy (realne wiersze, świece syntetyczne)

* **A1:** `obs_id 3050 LIT 1h SHORT` (RR 2,07) → **dokładnie 1** wiersz `paper_positions`:
  `entry` = poziom V2 z planu, `sl`, `tp1`, `tp2` z planu, `opened_ts` = **bar wypełnienia**,
  `exit_reason='OPEN:entry=v2;act=<ts>'`, `opened_ts ≥ max(obs_ts, plan_ts)`.
  (7 z 36 T2 przechodzi bramki: LIT 2,07 · PYTH 2,09 · kPEPE 2,36 · ZEC 2,65 · ACE 2,11 ·
  MELANIA 3,11 · SEI 2,57.)
* **A6 (regresja):** `3488 WLFI` (`plan.rr` 2,9993 → geometria **1,50**), `3489 BIGTIME`
  (3,574), `3582 STX` (3,8002), `3583 BLUR` (3,6544) → **0 pozycji**, powód
  `rr<2.0 (rr_entry=1.50)`.
* **A3:** 8 seedów (sam `entry`, bez TP, bez planu, `state≠WAIT`, `SUPERSEDED`,
  `propozycja`, `T1`, `struktura`) → 0 pozycji, każdy z innym powodem (albo w liczniku
  `superseded`).
* **A9:** dwa przebiegi pod rząd → 1 wiersz, bez duplikatu.

### 4.5 Ingest end-to-end na kopii (nowa ścieżka Z4)

`OBS_DB=<kopia> run_observations.py --ingest --paper --paper-dry-run`:
`kandydatow=478 → utworzono 7`, po ingeście **0 wierszy z `plan_state='WAIT'`**,
`plan.engine_state='WAIT'` 60, `paper_positions = 0`. Nowe wiersze wchodzą już zmapowane.

## 5. Uwaga do kryterium A1 z decyzji (nie zmienia zakresu)

Przykład z decyzji — **BABY 3h `id 3435`** (`entry 0,009182`, `trigger 0,008604`,
`sl 0,00976`, `tp1 0,00821`) — ma **geometryczne RR 1,68**, więc po wdrożeniu R4
**jest odrzucany** (`rr<2.0 (rr_entry=1.68)`). To nie sprzeczność wdrożenia, tylko
konsekwencja własnego A6 decyzji (`rr_entry < 2,0 → 0 pozycji`). Kryterium A1 należy
czytać z wierszem, który przechodzi R2–R4 (np. LIT 3050, MELANIA 3247); lista 7 wierszy
jest w §4.4.

## 6. Rollback

```bash
B=/root/backups/paper-t2-gates-20261130-1246
cp $B/run_observations.py $B/plan_core.py $B/selftest.py /root/observations/
# dane: kopia bazy sprzed backfillu
cp $B/obs.sqlite /root/data/observations/obs.sqlite   # UWAGA: cofa też obserwacje z tego okna
```
Rollback kodu **nie** przywraca `WAIT` w istniejących wierszach (backfill danych jest
osobny i idempotentny — to zaleta: powrót do `WAIT` wymagałby świadomej decyzji).
