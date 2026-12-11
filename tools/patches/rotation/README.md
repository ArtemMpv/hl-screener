# Rotacja sektorów (karta t_5858fe89, 30.11.2026)

Warstwa `/api/v1/rotation` + pola `rotation` / `rs_vs_core` / `summary` w `/money-flow` oraz
kontekst `rotation_label` w `/api/v1/triage`. **Zero zmian w matematyce przepływów**
(`mfDelta`, `mfNearest`, `mfLoadSeries`, `mfVolumeWindow`, `mfVolDelta`, `mfStd`, `mfInterpret`,
`mfLoadCandles` — md5 ciał funkcji zgodne przed/po, mierzone `fnmd5.mjs`).

## Definicje (te same w API, UI i triage)

| pole | wzór |
|---|---|
| `flow_z[TF]` | `(zOi + zPrice) / 2` — ta sama definicja co kolumna `flow_z` w UI (`src/layers.js::sectorFlowZ`) |
| `rs_vs_core[TF]` | `priceChange_sektora − priceChange_CORE` (pkt proc.), TF = 1d / 7d / 30d |
| `rotation.label` | `inflow` gdy `flow_z_7d ≥ +1`, `outflow` gdy `≤ −1`, inaczej `neutral` |
| `rotation.state` | z `zOi`/`zPrice` 7d: `NEW_LONGS` (+O,+P), `LONG_LIQ` (−O,−P), `SHORT_ADD` (+O,−P), `SHORT_COVER` (−O,+P) |
| `rotation.rank_inflow` | 1 = największy napływ (`flow_z_7d` malejąco), 12 = największy odpływ |
| `summary.risk_on_score` | średnia `flow_z_7d` ważona liczbą tokenów × 25, obcięta do [−100, 100] |
| `summary.note` | zdanie po polsku: skąd kapitał wychodzi i dokąd wchodzi (z nazwami sektorów i σ) |

## Wdrożenie

```bash
cd /root/rotation_patch && python3 patch_rotation.py <oczekiwany_md5_server.js>
# bramki: md5 pliku, mtime ≥ 15 min, idempotencja (mfBuildRotation w pliku => exit 0)
systemctl restart hl-server && sleep 6 && curl -s localhost:54450/health
cd /root && node precompute_snapshots.mjs      # odświeża /root/data/cache/money_flow.json
```

`triageRoutes.js` jest modułem w synchronizacji z repo → `scp` + `node --check` + restart.

## Bramki weryfikacyjne

```bash
node /root/rotation_patch/fnmd5.mjs /root/server.js        # md5 funkcji przepływów
curl -s localhost:54450/money-flow | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['summary'])"
curl -s localhost:54450/api/v1/rotation | head -c 400
curl -s "localhost:54450/api/v1/triage?limit=50" | python3 -c "import sys,json;print([(c['token'],c['context'].get('rotation_label')) for c in json.load(sys.stdin)['candidates'][:5]])"
python3 /root/verify/system_accept.py                      # G1, G2, H1 + J2 (baseline.md5)
```

## Pułapki zmierzone

- **Migawka sprzed wdrożenia nie ma `summary`** → `mfRotEnsure()` liczy rotację z jej `categories`
  (ta sama funkcja, ~1 ms), więc `/api/v1/rotation` działa poprawnie natychmiast po restarcie,
  bez czekania na cron precompute i bez 30-sekundowego przeliczania 179 tokenów.
- **`/root/verify/baseline.md5` trzeba odświeżyć w tej samej karcie**, która zmienia `server.js`,
  inaczej bramka J2 raportuje FAIL „ZMIENIONE: server.js" (archiwum starego baseline do `/root/backups/`).
- **`candidates.context` nie ma nazwy sektora** (tylko `sector_z`) → `rotation_label` przypisujemy
  po TOKENIE z migawki `money_flow.json`; brak migawki ⇒ fallback na próg `sector_z`
  (etykieta `sector_flow` liczona jak dotąd), nigdy `null`.
- **`sector_flow` ≠ `rotation_label`**: pierwsze to próg `sector_z` kandydata (poziom tokena),
  drugie to kierunek przepływu całego sektora w 7d. Rozjazd jest poprawny, nie „naprawiaj" go.
