# M3 — Silnik kontekstu (audyt + referencyjna implementacja)

Data: 2026-11-26 · karta `t_acb15976` · wykonawca: @dev

Raport: **`AUDYT-M3-KONTEKST-2026-11-26.md`** (czytaj to pierwsze).

## Pliki

| Plik | Rola |
|---|---|
| `context_engine.py` | silnik: 7 osi, kurczenie komórek, profile, `conviction` 0–100, `conviction_pct` (percentyl kohorty), veto tylko geometryczne |
| `validate_engine.py` | walidacja out-of-fold (5 bloków czasowych) — AUC, kalibracja decylowa, presety |
| `validation_out.txt`, `validation_results.json` | wyniki (AUC: score_q 0,499 vs silnik 0,817) |
| `ctx_config.json` | wagi + komórki kalibracyjne (`engine_version = ctx-1-20261126`) |
| `selftest_engine.py` | 30 asercji: ciągłość oceny, rozkład wkładów, veto, percentyl, zgodność ze schematem |
| `live_snapshot.py` / `live_snapshot.csv` | snapshot „przed/po" na 179 tokenach (uruchamiany na VPS, czyta bazy read-only) |
| `schema/context_record.schema.json` | JSON Schema rekordu oceny `ctx-1` |
| `schema/ctx_eval.sql` | DDL: `ctx_eval`, `ctx_cell`, `ctx_weight`, `ctx_config`, `ctx_outcome`, widok `v_ctx_latest` |
| `probe_*.py`, `export_obs.py` | zapytania pomiarowe z raportu (odtwarzalne; `export_obs.py` uruchamiany na VPS) |

## Uruchomienie

```bash
# walidacja (potrzebuje obs_export.jsonl — patrz export_obs.py na VPS)
python3 -W ignore validate_engine.py

# testy silnika (bez danych produkcyjnych)
python3 -W ignore selftest_engine.py
```

Nic z tego nie jest wdrożone na produkcję — to materiał do P0–P6 z raportu.
