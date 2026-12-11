# Martwy kod — inwentaryzacja 03.12.2026 (karta t_24c8133d)

Wynik: **2 z 4 punktow z listy mialy bledne przeslanki** — to nie bylo martwe.
Pozostale oznaczono statusem ARCHIWUM (wzorzec `/root/arena/ARCHIVE.md`).
Nic nie zostalo wyburzone bez dowodu zerowej referencji.

## 1. `src/utils/sessionHelper.js` — NIE martwy, ZOSTAWIONY
Premisa listy ("importowany wylacznie przez wlasny test") jest **falszywa**.

Dowod:
- `grep -rn sessionHelper src/` = 2 trafienia: `src/components/StatusStrip.jsx:12`
  (import `getActiveSession`) + sam plik. Test `src/tests/sessionHelper.test.mjs`
  to **jeden** z dwoch konsumentow, nie jedyny.
- `src/components/StatusStrip.jsx` jest importowany w `src/App.jsx:15` i renderowany
  w `src/App.jsx:1029` (gorny pasek ekranu glownego).
- Potwierdzenie na wdrozenym bundle VPS `/root/dist/assets/index-CuQIjj9p.js`:
  `grep -o "Aktywna sesja"` = 1, `grep -o "Późna sesja"` = 1 — czyli helper
  (i jego sesje Azja/Londyn/NY/off) sa w produkcji.

Decyzja: **zostawiony, zostawiony bez zmian.** Nie usuwac.

## 2. Endpointy `/sessions/:symbol` i `/sessions-leaders` — NIE martwe, ZOSTAWIONE
Premisa listy ("sprawdz czy ktokolwiek z UI ich uzywa") — UI ich uzywa.

Dowod (lokalnie, `src/`):
- `src/ScreenerTable.jsx:882` — `fetch(API() + '/sessions/' + symbol.toUpperCase() + '?days=7')`
- `src/components/MarketDashboard.jsx:896` — `fetch(API() + '/sessions/' + symbol + '?days=9&force=true')`
- `src/components/MarketDashboard.jsx:897` — `fetch(API() + '/sessions-leaders?days=9')`

Na wdrozenym bundle VPS: `grep -o "/sessions/"` = 2, `grep -o "sessions-leaders"` = 1.
Backend `/root/server.js`: `app.get('/sessions-leaders', ...)` (linia 1656),
`app.get('/sessions/:symbol', ...)` (linia 5221).
Health po sprzataniu: `curl /sessions-leaders` = 200, `curl /sessions/BTC?days=7` = 200.

Decyzja: **zostawione.** To nie jest martwy kod — endpointy sa w petli UI.

## 3. Katalogi na VPS — statusy
| katalog | ref w cron | ref w pm2/systemd | ref w kodzie | decyzja |
|---|---|---|---|---|
| `triage_t3` | 0 | 0 | 3 skrypty diagnostyczne (`t3_facts*.py`, `t3_allfacts.py`) — tylko `ls`/`stat` | **ARCHIWUM w miejscu** (nie przeniesiony, bo skrypty odwoluja sie do sciezki) |
| `uniwersum_audit` | 0 | 0 | **0** | **ARCHIWUM** — przeniesiony do `/root/archive/uniwersum_audit/` |
| `wof-room` | 0 | **1 (pm2 `wof-room` ONLINE, 5d uptime)** | tak | **ZOSTAWIONY — zywy proces**, nie ruszac |
| `ver_drabinka` | 0 | 0 | 1 (`/root/verify_drabinka.py`, `WORK=`) | **ARCHIWUM w miejscu** (24 MB kopii sqlite) |

`arena` — nietkniete (ARCHIVE.md z 03.12, 15:17).

## 4. `session_pattern` — ARCHIWUM
Hipoteza odrzucona 0/5 bramek. Kod v1 (`/root/session_pattern/`) i JSON v1
w `/root/data/session_pattern/` oznaczone ARCHIVE.md.
**Wyjatek:** `session_pattern_v2.json` (zapis 03.12 15:59) to **zywy** wynik
pomiaru z karty t_a75ecfd9 — /root/data/session_pattern/ARCHIVE.md rozdziela
v1 (archiwum) od v2 (zywe). Nie kasowac v2.

## Pliki dozwolone do zmiany
- `/root/archive/ARCHIVE.md` (nowy, indeks archiwum)
- `/root/archive/uniwersum_audit/ARCHIVE.md` (nowy)
- `/root/triage_t3/ARCHIVE.md` (nowy)
- `/root/ver_drabinka/ARCHIVE.md` (nowy)
- `/root/session_pattern/ARCHIVE.md` (nowy)
- `/root/data/session_pattern/ARCHIVE.md` (nowy)
