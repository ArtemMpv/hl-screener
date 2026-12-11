# Money Flow — SEKTORY (sectors.json) · jedno źródło prawdy

Stan: **wdrożone 2026-11-29/30** (karta `t_7b849818`). Decyzja PM (Artem): taksonomia v1 = **12 sektorów / 179 tokenów**, każdy token uniwersum dokładnie w jednym sektorze.

## Pliki

| Co | Gdzie |
|---|---|
| mapowanie sektorów (dane) | VPS `/root/data/sectors.json`, repo `data/sectors.json` |
| uniwersum (179 tokenów) | VPS `/root/data/universe.json` |
| loader + walidacja | VPS `/root/mf_sectors.mjs`, repo `mf_sectors.mjs` / `backend/mf_sectors.mjs` |
| silnik przepływów | VPS `/root/server.js` → sekcja `MONEY FLOW v3` (`mfCompute`, `app.get('/money-flow')`) |
| UI | `src/components/MarketDashboard.jsx` → `MoneyFlowCard` (zakładka **Makro**) |
| raport nieprzypisanych | VPS `/root/data/money_flow_unassigned.json` |

Format `sectors.json`: `{ KLUCZ: { label: string, tokens: string[] } }`.
Sektory: `CORE, L1, L2, ALTY, DEFI, AI, MEMY, GAMING, RWA, INFRA, NFT, HL-ECO`.

## Walidacja przy starcie (`loadSectors`)

**BŁĄD GŁOŚNY** (banner `[MONEY-FLOW][SECTORS][FATAL]` na stderr + lista w `/money-flow → errors[]`):

- token w dwóch sektorach (także powtórzony w jednym),
- token spoza `universe.json`,
- `sectors.json` nieczytelny / sektor bez `label` albo `tokens[]`,
- brak `universe.json`.

**NIE jest błędem** (amendment PM 30.11): token z `universe.json` bez sektora → kosz **`INNE`** (`label: "Nieprzypisane (auto)"`, znacznik `auto: true`), flaga w UI **„nieprzypisane: N”**, dzienny raport `/root/data/money_flow_unassigned.json`. Silnik nigdy nie staje z powodu nowego tokena.

CLI walidator (exit 1 przy błędach):

```bash
node /root/mf_sectors.mjs /root/data
```

## Kontrakt `/money-flow` (bez zmian matematyki)

`categories[KLUCZ]` = `{ label, tokens[], coverage: "n/N", fundingAvg, fundingN, share, '1d'|'7d'|'30d': { oiChange, priceChange, volChange, zOi, zPrice, zVol, typical, flow, key, interpretation, color } }`.

Dodane pola odpowiedzi (metadata, nie matematyka): `sectors_source`, `sectors_count`, `sectors_tokens`, `unassigned[]`, `unassigned_count`, `errors[]`.

**Zakazane i niezmienione:** `mfDelta`, `mfNearest`, `mfLoadSeries`, `mfVolumeWindow` — md5 identyczne przed/po wdrożeniu (dowód w karcie). Zmiana grup nie może ruszać OI×cena, wolumenu USD, fundingu, z-score ani etykiet `long_liq`/`short_sqz`/`short_cov`/`longs_open`.

## Wydajność (zmierzone)

- 46 tokenów (8 grup): ~2,5 s `mfCompute`.
- 179 tokenów (12 sektorów): ~12 s `mfCompute`, pierwsze (zimne) żądanie ~16 s, kolejne z cache 5 min ≈ 0 s.
- Dlatego w `mfCompute` są `await new Promise(r => setImmediate(r))` co 20 tokenów (ładowanie) i co 256 punktów siatki (pętla TF) — bez zmian wyniku, tylko brak blokady event loopu.
- `/money-flow` ma **single-flight** (`mfInFlight`) — równoległe żądania nie liczą przepływów dwa razy (bez tego dwa wejścia dawały ~30 s).

## UI (Makro → MONEY FLOW)

- Etykiety sektorów pochodzą z API (`cat.label`), **zero hardkodowanych list** w komponencie (stara tablica `CATEGORIES` usunięta).
- Po rozwinięciu wiersza: lista tokenów z `cat.tokens` + `coverage`.
- Nagłówek pokazuje `nieprzypisane: N` (żółta ramka, tooltip = lista tokenów), tylko gdy `unassigned_count > 0`.
- Wiersze sortowane po `oiChange` — kolejność zależy od danych, nie od kolejności w `sectors.json`.
