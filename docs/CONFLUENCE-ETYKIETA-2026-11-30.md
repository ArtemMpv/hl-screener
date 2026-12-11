# CONFLUENCE — etykieta „ekstremum na poziomie" (karta t_cdce25d6)

Data: 2026-11-30 · Właściciel: dev · Decyzja PM: Artem (30.11)
Tryb: **ETYKIETA w triage, ZERO zmian w score_q i tierach.** Waga wchodzi po pomiarze.

## 1. Co zostało wdrożone

Nowe pola w `candidates.context` (zapis do `/root/data/triage/triage.sqlite` →
`candidates.context`, odczyt przez `GET /api/v1/triage`, `schema_version` **1.0 bez zmian**):

```json
"levels": {                       // payload time_levels (D3) + etykieta confluence
  "token": "BTC", "price": 60001.0, "atr14_1d": 2895.7,
  "D": {...}, "W": {...}, "M": {...}, "Q": {...}, "Y": {...}, "pivots": {...},
  "label": "AT_LEVEL",            // AT_LEVEL | NEAR | VOID
  "nearest": {"type": "W_OPEN", "price": 61249.0, "dist_atr": 0.43, "tf": "1d"},
  "n_within_0_5atr": 2,
  "basis": "wmqy", "atr": 2895.7, "atr_tf": "atr14_1d", "price_used": 60001.0,
  "n_levels": 4
},
"bb_confluence": {"tf": "3h", "side": "SHORT", "ts": 1796029200000,
                  "pct_b": 0.04, "consec_out": 0, "delta_bars": -1.2,
                  "same_tf": true, "labels": [...]},
"trend": -27.21, "flow": 42.52, "extremity": -25.79,     // osie z /api/v1/score/batch
"extremity_tf": "1h", "axes_source": "score/batch",
"extremity_redundant": true      // extremity NIE jest drugim dowodem, gdy jest bb_confluence
```

Kod: `triage/triage_ingest.py` (`read_levels`, `level_candidates`, `level_proximity`,
`bb_confluence`, `read_score_axes`), `triage/run_triage.py` (jedna linia logu).

### Adapter levels.json — format produkcyjny
`levels.json` **nie jest** dictem `{token: {...}}`: top-level ma `tokens` = **lista** 179
obiektów `{token, price, as_of, atr14_1d, D/W/M/Q/Y, pivots}`; `pivots` to dict
`{"1d": [...], "3h": [...]}` (nie lista). `read_levels()` zwraca `{TOKEN: obj}` i toleruje
oba warianty kontenera. **ATR bierzemy z pliku** (`atr14_tf` per TF z pivotów, dalej
`atr14_1d`) — triage nie liczy ATR sam (D1/D3).

### Zbiór poziomów dla etykiety — decyzja i pomiar
`TRIAGE_LEVELS_BASIS` (env, domyślnie `wmqy`):

| basis | zbiór | rozkład na 457 ówczesnych kandydatach |
|---|---|---|
| `spec` (literalnie z karty) | openy D/W/M/Q/Y + wszystkie pivoty 1d i 3h | **AT_LEVEL 457 / NEAR 0** |
| `wmqy+pivots` | openy W/M/Q/Y + pivoty 1d (touches ≥ 3) | AT_LEVEL 345 / NEAR 92 / VOID 20 |
| **`wmqy` (domyślny)** | openy **W/M/Q/Y**, w ATR14(1d) | **AT_LEVEL 160 / NEAR 199 / VOID 98** |

Powód: `levels.json` publikuje **12 pivotów najbliższych cenie** na każdy TF — z definicji
leżą blisko ceny (mediana odległości 0.03 ATR), więc ich obecność czyni etykietę trywialną
(100% AT_LEVEL, dokładnie to samo przy każdym kandydacie). Decyzja PM z 30.11 nazywa wprost
`dist_w_pct/dist_m_pct/dist_q_pct w ATR` — dlatego domyślnym zbiorem są openy wyższych TF.
Przełączenie: `TRIAGE_LEVELS_BASIS=spec|wmqy+pivots|wmqy` (bez zmiany kodu).

Progi: `|Δ| ≤ 0.3 ATR` → `AT_LEVEL`, `≤ 1.0 ATR` → `NEAR`, dalej `VOID`;
`n_within_0_5atr` = ile poziomów mieści się w pasie ±0.5 ATR.

### BB confluence („ekstremum na poziomie")
Potwierdzony BB (`confirmed=true` z `/root/data/bollinger_confirm/latest.json`) w oknie
**±3 świec** liczonych w barach TF sygnału, dla **tego samego tokena i tej samej strony**,
na TF kandydata albo **jeden stopień wyżej** (`TF_LADDER`). `bb.ts` = czas otwarcia
zamkniętej świecy, więc okno liczone jest w barach (`delta_bars`).
Sama strona jest warunkiem: SHORT BB przy kandydacie LONG to sprzeczność, nie zbieżność.

### Osie stanu (amendament PM 30.11)
`trend` / `flow` / `extremity` czytane z `/api/v1/score/batch` (jedno źródło prawdy, DEDUP) —
per TF kandydata z `axes{tf}`, z fallbackiem na wartość zbiorczą. Gdy kandydat ma
`bb_confluence`, `extremity` (0.6×%B) NIE jest drugim dowodem → `extremity_redundant=true`.
Brak endpointu → pola `None` + `missing: score_axes`; **nie** trafia do `stale_sources`
(tamta lista wchodzi do składnika `freshness` → zmieniłaby score).

## 2. Dowód „score_q bez zmian"

1. **Ten sam stan rynku, stary vs nowy moduł** (dwa `build_candidates()` w jednym procesie,
   sekundy po sobie; `plan_run` 36/36): **498/498 kandydatów** ma identyczne
   `score_q` + `tier` + `components`. Zero różnic.
2. **Test równoważności** (jeden przebieg, kontekst z etykietami vs kontekst po usunięciu
   wszystkich nowych kluczy): `score_from_sources` identyczny **498/498**.
3. Zrzut `--dry` przed wdrożeniem (`conf_before.json`) i po (`conf_after.json`) — ta sama
   liczba kandydatów i `plan_run`; jedyne różnice w `components.freshness` wynikły z tego,
   że w pierwszym przebiegu `/hl-funding` odpowiedział timeoutem (`stale_sources: ["funding"]`),
   a w drugim nie — fluktuacja źródła, nie kod (potwierdzone punktem 1).

## 3. Weryfikacja na produkcji (2026-11-30, run_id 36)

```
[triage] tryb: ingest · plany 349 · bb 108 · lilben 37 · kandydaci 498 · T2 10 · T1 50
[triage] T0 438 · STALE 0 · plan_run 36 · regime RISK-OFF · geometria planu 406
[triage] confluence: levels {'NEAR': 191, 'AT_LEVEL': 159, 'VOID': 148} (basis wmqy)
        · bb_confluence 108 · extremity_redundant 108
```

- 100% kandydatów ma `context.levels.label` (498/498), `n_levels=0`: 0.
- Rozkład per TF: 15m {AT 24, NEAR 20, VOID 8} · 1h {44, 53, 37} · 2h {6, 8, 8} ·
  3h {22, 32, 47} · 1d {60, 64, 41} · 1w {3, 14, 7}.
- `bb_confluence` u **108** kandydatów; AT_LEVEL **i** bb_confluence jednocześnie: **38**.
- `GET /api/v1/triage` (top 200): NEAR 74 / AT_LEVEL 64 / VOID 62, `bb_confluence` 23,
  osie `trend/flow/extremity` 200/200, `schema_version` = 1.0 (bez zmian).
- `selftest.py`: **82/82 PASS**.
- md5 `observations/*.py`, `server.js`, `engines/*/*.py`: **bez zmian**
  (`/root/backups/confluence-20261130-1423/MD5-BEFORE.txt` vs `MD5-AFTER.txt` —
  jedyna różnica to dopisane do BEFORE md5 dwóch plików triage).
- `levels.json`, silniki, `observations/*` — nietknięte (zero zapisów).

### Obserwacja do pomiaru (nie defekt)
Etykieta `bb_confluence` wystąpiła wyłącznie u kandydatów T0 (108/438), **0** w T1/T2.
Powód: kandydaci z samego BB mają `plan_quality = 0` (plan_score), więc nie wchodzą do
top 10%. Przy pomiarze wagi trzeba to uwzględnić — inaczej `bb_confluence` będzie
skorelowane z niskim score z definicji.

## 4. Rollback

```bash
cp /root/backups/confluence-20261130-1423/triage_ingest.py /root/triage/
cp /root/backups/confluence-20261130-1423/run_triage.py    /root/triage/
cd /root/triage && python3 run_triage.py --dry   # sanity
# (opcjonalnie) TRIAGE_MODE=ingest python3 run_triage.py   # nadpisze candidates run_id
```
Bez rollbacku można też wyłączyć samą etykietę: `TRIAGE_LEVELS_BASIS` (env) — ale etykieta
jest addytywna i nie wpływa na score.

## 5. Pliki

- `triage/triage_ingest.py` — adaptery + etykieta (md5 VPS `4c915412acc84409f613c4b582617662`)
- `triage/run_triage.py` — linia logu konfluencji (md5 VPS `18b6cb6cf62f70b2e405529bf47a412a`)
- `docs/CONFLUENCE-ETYKIETA-2026-11-30.md` — ten dokument
- backup: `/root/backups/confluence-20261130-1423/`
- skrypty weryfikacyjne (scratch na VPS): `/root/_scratch_confluence/{triage_snapshot,verify_confluence,compare_modules}.py`
