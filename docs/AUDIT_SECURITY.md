# Bezpieczeństwo i hygiene repozytorium

Publiczne repozytorium — zasady, których pilnujemy przy każdym commicie.

## Reguła nadrzędna

**Żadna wartości uwierzytelniającej nie trafia do repo.**
Klucze API, tokeny, hasła, adresy VPS i ścieżki produkcyjne są zamieniane
na zmienne środowiskowe lub placeholdery.

## Co jest w repo, a co nie

| Kategoria | Stan | Gdzie |
|---|---|---|
| Klucze API | **nigdy** — tylko `process.env` / `os.environ` | `.env.example` (puste wartości) |
| Adres VPS | **nigdy** — `HL_VPS_HOST` / `src/config.js` | `.env.example` |
| Ścieżki `/root/...` | **nigdy** — `ROOT_DIR` / `DATA_DIR` / `OBS_DIR` | `docs/ARCHITECTURE.md` |
| Dane runtime (SQLite, cache, historie) | **nigdy** — `.gitignore` | `data/`, `cache/` |
| Notatki wewnętrzne | **nigdy** | usunięte (`.ref/`, `INBOX.md`) |
| Kod źródłowy | **tak** — w tym `observations/` | całe repo |

## Weryfikacja (przed commitem)

```bash
# 1. sekrety — skan plików w indeksie git
git ls-files | xargs grep -nE "(api[_-]?key|token|secret)['\"]?\s*[:=]\s*['\"][A-Za-z0-9_\-]{20,}"

# 2. adresy produkcyjne
git ls-files | xargs grep -n "195.20.241.103"

# 3. sciezki produkcyjne
git ls-files | xargs grep -n "'/root\|"/root"

# 4. podatnosci zaleznosci
npm audit

# 5. build + testy + selftest
npm ci --legacy-peer-deps && npm run build && npx vitest run
node backend/scoringService_selftest.mjs
```

## Zależności

Stan na `2026-12-11`: **`npm audit` → 0 podatności.**

- `overrides` w `package.json` wymuszają bezpieczne wersje zależności
  pośrednich (`ws`, `undici`, `tinypool`, `proxy-addr`, `body-parser`, `qs`…).
- `hyperliquid` 1.7.7 → jego `ethers` nie ma jeszcze fixu w upstream.
  Ryzyko ograniczone do SDK Hyperliquid (transport WebSocket), nie do
  obsługi kluczy prywatnych — aplikacja **nie** używa kluczy prywatnych.
- `npm ci` wymaga `--legacy-peer-deps` — npm 10.x ma znany bug
  w peer-resolution dla vitest 4 (`arborist edgesOut`).

## Zasady commitowania

1. Backup przed zmianą w produkcyjnym `server.js` / deploycie.
2. Zmiany w modelu scoringu → `backend/scoringService_selftest.mjs` musi
   dać 46/46 z `max |diff| = 0.000000`.
3. Refaktor logiki → `tools/parity/` (złote snapshoty) bez zmian wyników.
4. Publiczna kopia (`~/hl-screener-github`) to **osobny katalog** — kod
   pracujący (`~/hl-screener-vps-sources`) nie jest modyfikowany przez
   sanitizację.
