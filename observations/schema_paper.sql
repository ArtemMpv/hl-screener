-- schema_paper.sql — paper executor (karta t_b9bdc077 §4).
-- Jedna tabela: pozycje otwierane z obserwacji T2 (kind propozycja/plan).
-- Domyslnie NIC sie tu nie zapisuje: PAPER_AUTOTRADE=off.
-- Czesciowe zamkniecia (TP1 = 50 %) sa osobna odnoga (wiersz), a reszta
-- pozycji dostaje sl = entry (BE) i size_pct/2 — schemat bez dodatkowych kolumn.
CREATE TABLE IF NOT EXISTS paper_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  obs_id INTEGER NOT NULL,
  token TEXT NOT NULL, tf TEXT NOT NULL, side TEXT NOT NULL,
  entry REAL NOT NULL, sl REAL, tp1 REAL, tp2 REAL,
  size_pct REAL, opened_ts INTEGER NOT NULL,
  closed_ts INTEGER, exit_price REAL, exit_reason TEXT,
  pnl_pct REAL, fees_pct REAL DEFAULT 0.0, funding_pct REAL DEFAULT 0.0,
  r_multiple REAL,
  -- Karta t_bc2a2379 (D2/D2b/D5):
  --   risk_sl       — poziom SL z planu, NIEZMIENNY przez cale zycie pozycji.
  --                   Po TP1 `sl` idzie na entry (BE), wiec R liczone z `sl`
  --                   dawalo risk_pct=0 i `r_multiple=NULL` na polowie pozycji.
  --   leg           — 'entry' (pozycja pierwotna), 'tp1' (odnoga zamknieta na
  --                   TP1), 'rest' (reszta po TP1: SL=BE, tp1=NULL).
  --                   Reszta ma tez marker `;tp1=1` w `exit_reason`, zeby
  --                   wykonanie na BE zapisalo sie jako `be`, a nie `sl` (D1).
  --   funding_known — 1 = stawka z /hl-funding, 0 = brak zrodla (funding_pct
  --                   = 0.0). Bez tej flagi po fakcie nie odroznisz „stawka 0”
  --                   od „brak danych”. funding_pct jest KOSZTEM ze znakiem:
  --                   dodatni = wydatek, ujemny = przychod (short przy
  --                   dodatniej stawce dostaje funding — D5).
  risk_sl REAL, leg TEXT, funding_known INTEGER,
  -- Karta t_ffe9b0de (F1): `tp1_ts` = ts SWIECY, na ktorej padlo TP1 (tylko
  -- wiersze `leg='rest'`). Reszta pozycji testuje SL (BE) i TP2 dopiero od
  -- `ts > tp1_ts`; bez tego BE ladowalo na barze WEJSCIA (dla SHORT-a `high`
  -- bara fill jest >= entry), hold wychodzil 0 h, funding liczyl sie z 0 h,
  -- a runner nigdy nie dozywal TP2. Duplikat w `exit_reason` jako marker
  -- `;tp1ts=<ms>` (widoczny w dumpach/audycie). Wiersze sprzed wdrozenia:
  -- tp1_ts NULL -> fallback z `closed_ts` odnogi `leg='tp1'` (ten sam
  -- `obs_id` i `opened_ts`), bez backfillu danych historycznych.
  tp1_ts INTEGER,
  -- Karta t_7012a574 (MFE/MAE, zakres po amendmencie PM 30.11): DWIE liczby
  -- opisujace tor ceny od wejscia — odpowiedz na pytanie „czy TP byl realny".
  -- `mfe_pct` = maksymalny zasieg W NASZA strone od entry (>= 0),
  -- `mae_pct` = maksymalny zasieg PRZECIWKO nam od entry (<= 0; znak!).
  -- Kolumny sa ADDYTYWNE: nie zmieniaja decyzji (otwieranie/zamykanie liczy
  -- wylacznie paper_open / paper_manage). Wartosci liczy `paper_track` przy
  -- kazdym przebiegu crona ze swiec TF pozycji, od `opened_ts` do „teraz",
  -- i zapisuje je NARASTAJACO (maksima nigdy nie maleja).
  mfe_pct REAL, mae_pct REAL,
  -- Karta t_2a92cb29 (DRABINKA 3 POZYCJE — trzy OSOBNE pozycje z jednego
  -- setupu T2, nie jedna pozycja z odnogami). Kolumny ADDYTYWNE:
  --   `ladder_id`  — grupa nog jednego setupu (= str(obs_id)); NULL dla
  --                  wierszy sprzed drabinki i przy LADDER_N=1,
  --   `ladder_leg` — numer nogi 1..3 (1 = poziom planu, 2 = POI distal,
  --                  3 = 0.5*ATR_1d glebiej); NULL przy LADDER_N=1,
  --   `risk_pct`   — ZAPLANOWANE ryzyko nogi w % equity (budzet setupu
  --                  * waga nogi: 50/30/20). `size_pct` nogi drabinki jest
  --                  wtedy NOTIONALEM liczonym jako risk_pct / |entry-SL|,
  --                  a nie starym klipsem 0.1-2.0 %.
  ladder_id TEXT, ladder_leg INTEGER, risk_pct REAL,
  -- Karta t_08dfd4d8 (TTL -> BREAK EVEN, decyzja PM 30.11.2026): po
  -- `plan_core.BE_TIMEOUT_H` (8 h, zmierzone z hold_h zyskow) bez TP1 SL idzie
  -- na entry, a pozycja ZOSTAJE OTWARTA. Kolumny ADDYTYWNE, puste przy
  -- TTL_BE_MODE=off (domyslnie):
  --   `be_timeout` — 1 = BE uzbrojone czasem (wczesniej NULL/0),
  --   `be_ts`      — ts swiecy, od ktorej BE obowiazuje. `_simulate` testuje
  --                  BE od `ts > be_ts`, wiec bar uzbrojenia jeszcze sprawdza
  --                  plan SL (ta sama zasada co `tp1_ts` z F1). Powrot do
  --                  entry po BE zamyka pozycje z `exit_reason='be_timeout'`
  --                  (pnl = -koszty), dojscie do TP — normalnie (`tp1`/`tp2`).
  be_timeout INTEGER, be_ts INTEGER,
  -- be_reason — PROVENANCE uzbrojenia BE (karta t_43f6390e):
  --   'be_1r' = regula 1R position managera (MFE >= 1R => SL na entry),
  --   'be_timeout' = bezpiecznik czasowy (TTL_BE_MODE), 'be' = SL na entry po TP1.
  --   Bez tej kolumny uzbrojenie 1R zapisane jako be_timeout=1 wracalo z
  --   nastepnego przebiegu z etykieta 'be_timeout' i gubilo regule.
  be_reason TEXT,
  -- Karta t_c718addd: zrodlo decyzji. Na SWIEZEJ bazie kolumna powstaje tutaj;
  -- na istniejacej dokłada ja `_paper_migrate` (ALTER TABLE ADD COLUMN
  -- z DEFAULT 'auto' — historia zostaje jednoznacznie sciezka automatyczna).
  track TEXT NOT NULL DEFAULT 'auto',
  -- Karta t_3fa56d5e (P1): METRYKI setupu paper, nie bramki. Na swiezej bazie
  -- kolumna powstaje tutaj, na istniejacej dokłada ja `_paper_migrate`
  -- (PAPER_EXTRA_COLUMNS). Pierwsze i jedyne pole: `rr_entry` =
  -- |TP-entry| / |entry-risk_sl| z geometrii planu. Bramka RR jest WYLACZONA
  -- (`plan_core.MIN_RR_ENTRY = 0.0`, decyzja Bill t_817bd4fe pkt 3), wiec
  -- kolumna jest informacyjna: sluzy raportowi (WR/R po kubelkach RR,
  -- `stat_setupow.py`) i testowi predykcyjnemu przy >=100 rozstrzygnietych
  -- setupach. Wiersze sprzed wdrozenia maja NULL — bez backfillu historii.
  context_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_pp_open ON paper_positions(closed_ts);
-- Karta t_584a77b6: twardy guard na duplikaty — najwyzej JEDNA otwarta
-- pozycja per token. Guardy w kodzie (NOT IN / count per token) zostaja,
-- indeks jest ostatnia linia obrony. Czesciowe zamkniecia (TP1) tworza
-- DRUGI wiersz dla tego samego tokenu — dlatego warunek czesciowy
-- `WHERE closed_ts IS NULL` jest obowiazkowy (wiersz TP1 dostaje
-- closed_ts, wiec nie koliduje).
-- Karta t_2a92cb29: przy drabince token ma DOKLADNIE 3 otwarte wiersze
-- (L1/L2/L3), wiec klucz unikalny musi byc rozszerzony o noge. Wyrazenie
-- `COALESCE(ladder_leg,0)` jest konieczne: w SQLite NULL-e w indeksie
-- unikalnym sa ROZNE, wiec samo `(token, ladder_leg)` nie chroniloby
-- wierszy sprzed drabinki (ladder_leg IS NULL) przed duplikatem.
-- UWAGA: indeks tworzy `paper_init()` w Pythonie, PO migracji kolumn
-- (ALTER TABLE ladder_leg) — na bazie ze starym schematem CREATE INDEX tu,
-- w skrypcie, padalby na `no such column: ladder_leg` i UCINAL caly
-- executescript (nie powstalaby tabela paper_decisions).
--   CREATE UNIQUE INDEX ux_pp_open_token_leg
--     ON paper_positions(token, COALESCE(ladder_leg, 0)) WHERE closed_ts IS NULL;

-- Karta t_2a92cb29: REJESTR NOG DRABINKI. Potrzebny, bo noga, ktora NIE
-- wypelnila sie (limit nie zostal dotkniety), nie ma wiersza w
-- `paper_positions` — bez rejestru nie da sie policzyc FILL RATE per noga
-- („jak sie zachowuja trzy pozycje”: L1/L2/L3 wypelnialnosc, win rate, avg R).
--   status: 'pending'  — czeka na aktywacje/wypelnienie w oknie planu,
--           'filled'   — wypelniona, `position_id` wskazuje paper_positions,
--           'unfilled' — okno planu minelo bez dotkniecia poziomu,
--           'invalid'  — nogi nie dalo sie zbudowac (poziom poza SL/TP),
--   created_ts = poczatek skanu swiec (max(ts obserwacji, plan_ts)),
--   expires_ts = koniec okna planu (po nim 'unfilled'),
--   rr         = RR nogi do TP1 z jej WLASNEGO entry.
CREATE TABLE IF NOT EXISTS paper_ladder_legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ladder_id TEXT NOT NULL,
  leg INTEGER NOT NULL,
  obs_id INTEGER NOT NULL,
  token TEXT NOT NULL, tf TEXT NOT NULL, side TEXT NOT NULL,
  entry REAL, sl REAL, tp1 REAL, tp2 REAL, trigger REAL,
  risk_pct REAL, size_pct REAL, rr REAL,
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  created_ts INTEGER NOT NULL,
  expires_ts INTEGER,
  filled_ts INTEGER,
  position_id INTEGER,
  UNIQUE(ladder_id, leg)
);
CREATE INDEX IF NOT EXISTS ix_pladder_status ON paper_ladder_legs(status);
CREATE INDEX IF NOT EXISTS ix_pladder_obs ON paper_ladder_legs(obs_id);

-- Karta t_71b22ac7: AUDYT DECYZJI executora. Dotad kazde „dlaczego ten T2 nie
-- wszedl" zylo TYLKO w linii logu `[obs] paper: ... powody={...}`, a po rotacji
-- /var/log/observations.log slad ginal. Teraz kazda decyzja (open/skip) laduje
-- w bazie, w TEJ SAMEJ transakcji co insert pozycji.
--   * `decision`  — 'open' albo 'skip' (nic innego nie ma prawa tu trafic),
--   * `reason`    — fraza z lejka, DOKLADNIE ta sama, ktora idzie do logu
--                   ('brak planu', 'rr<2.0 (rr_entry=1.78)', 'nie aktywowane',
--                   'superseded' ...), NULL przy otwarciu,
--   * `detail`    — liczby/stan uzupelniajace powod (rr_entry, state, act_ts,
--                   bars, entry/sl/tp), NULL gdy nie ma czego dopisac,
--   * `token/tf/side/score_q` — kopia z wiersza obserwacji, zeby raport nie
--                   musial joinowac `observations`,
--   * `UNIQUE(obs_id, run_ts)` — jeden przebieg = najwyzej jedna decyzja na
--                   obserwacje; INSERT OR IGNORE, wiec powtorka przebiegu
--                   o tym samym run_ts nie mnozy wierszy.
-- HISTORII NIE BACKFILLUJEMY: stary log nie ma struktury (powody byly
-- sklejane w jeden string) — tabela startuje pusta od pierwszego przebiegu
-- po wdrozeniu.
CREATE TABLE IF NOT EXISTS paper_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  obs_id INTEGER NOT NULL,
  run_ts INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('open','skip')),
  reason TEXT,
  detail TEXT,
  token TEXT, tf TEXT, side TEXT, score_q REAL,
  -- Karta t_c718addd: ktora sciezka podjela decyzje ('auto'/'artem_reviewed').
  track TEXT NOT NULL DEFAULT 'auto',
  UNIQUE(obs_id, run_ts)
);
CREATE INDEX IF NOT EXISTS ix_pdec_run ON paper_decisions(run_ts);
CREATE INDEX IF NOT EXISTS ix_pdec_reason ON paper_decisions(reason);

-- ===========================================================================
-- Karta t_c718addd — DWIE SCIEZKI PAPER TRADINGU na TYM SAMYM silniku:
--
--   * `track='auto'`            — baseline: executor otwiera pozycje sam
--                                 (paper_open, bez udzialu czlowieka),
--   * `track='artem_reviewed'`  — post-only po przegladzie PM: propozycja
--                                 (PLAN/WAIT z geometria planu) laduje w
--                                 `paper_orders` jako `pending_review`,
--                                 PM ja zatwierdza (albo koryguje Entry/SL/
--                                 TP1/TP2 z wykresu bocznego t_bc647a5f),
--                                 a dopiero potem powstaje zlecenie LIMIT
--                                 POST-ONLY czekajace na cene. Wypelnienie
--                                 tworzy wiersz `paper_positions` z tym
--                                 samym schematem co sciezka 'auto'.
--
-- Kolumna `track` jest ADDYTYWNA (ALTER TABLE w `_paper_migrate`): stare
-- wiersze dostaja 'auto' z DEFAULT, wiec historia zostaje nietknieta i NIE
-- jest backfillowana. Indeks unikalny jednej otwartej pozycji per token jest
-- rozszerzony o `track` (paper_init), zeby obie sciezki mogly miec JEDNOCZESNIE
-- otwarta pozycje na tym samym tokenie — inaczej porownanie jest niemozliwe.
-- ===========================================================================

-- ZLECENIA SCIEZKI 'artem_reviewed' (kolejka przegladu + zlecenia post-only).
--   status:
--     'pending_review' — propozycja czeka na decyzje PM (nie istnieje zlecenie),
--     'approved'       — PM zatwierdzil, poziomy sa w wierszu; jeszcze nie
--                        sprawdzono, czy limit nie przecina rynku,
--     'pending_fill'   — limit POST-ONLY stoi i czeka na cene (maker),
--     'filled'         — wypelnione, `position_id` -> paper_positions,
--     'rejected'       — PM odrzucil ALBO post-only odrzucone ('post_only_cross'
--                        = cena juz za poziomem, wejscie byloby takerem),
--     'cancelled'      — anulowane przez system (np. token juz otwarty),
--     'expired'        — okno planu minelo bez dotkniecia limitu (unfilled),
--   `entry/sl/tp1/tp2` to poziomy PO korekcie PM (NULL = jeszcze nie ma
--   zatwierdzonych; `plan_*` trzyma wartosci z planu silnika dla porownania),
--   `expires_ts` = koniec okna planu (po nim 'expired'),
--   `reviewed_by`/'reviewed_ts'/'review_note' = slad decyzji czlowieka,
--   `override_id` = wiersz `obs_level_overrides`, z ktorego wziete sa poziomy
--   (korekta z wykresu) — NULL gdy PM zatwierdzil poziomy planu bez zmian.
CREATE TABLE IF NOT EXISTS paper_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  obs_id INTEGER NOT NULL,
  token TEXT NOT NULL, tf TEXT NOT NULL, side TEXT NOT NULL,
  track TEXT NOT NULL DEFAULT 'artem_reviewed',
  status TEXT NOT NULL DEFAULT 'pending_review',
  entry REAL, sl REAL, tp1 REAL, tp2 REAL, trigger REAL,
  plan_entry REAL, plan_sl REAL, plan_tp1 REAL, plan_tp2 REAL,
  rr REAL, score_q REAL, engine TEXT,
  reason TEXT,
  created_ts INTEGER NOT NULL,
  reviewed_ts INTEGER, reviewed_by TEXT, review_note TEXT,
  override_id INTEGER,
  expires_ts INTEGER,
  fill_scan_ts INTEGER,
  filled_ts INTEGER,
  position_id INTEGER,
  -- Karta t_758c3505: zegar KOLEJKI przegladu (48 h od `created_ts`), osobny
  -- od `expires_ts` (okno planu). Kolumny dokladane tez migracja (ALTER) dla
  -- baz zalozonych przed ta karta: `PAPER_ORDER_EXTRA_COLUMNS` w
  -- run_observations.py + migracja w backend/observationsRoutes.js.
  review_deadline_ts INTEGER,
  expired_reason TEXT,
  expired_ts INTEGER,
  UNIQUE(obs_id)
);
CREATE INDEX IF NOT EXISTS ix_porders_status ON paper_orders(status);
CREATE INDEX IF NOT EXISTS ix_porders_token ON paper_orders(token, status);
