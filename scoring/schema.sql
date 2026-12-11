-- HL Screener — warstwa przechowywania score (bez logiki liczenia wskaźników).
--
-- score_cache: jeden wiersz = wkład jednego time-frame'u (tf) w score danego tokenu,
--               wyliczony dla konkretnej konfiguracji scoringu (config_hash).
-- score_config: aktywna konfiguracja scoringu (id = 1) zapisana jako JSON.
--
-- REFORMA 3 OSI (30.11.2026, decyzja PM): kanoniczny score to `trend` /
-- `extremity` / `flow`, każda w zakresie −100…+100.
--
-- ⚠️ DEPRECATED (karta t_481e93a8, 2026-12-01): kolumny `scalp` / `swing` są
-- ZAMROŻONE — `refresh.mjs` ich nie zapisuje ani nie odświeża, są wypełnione
-- tylko historycznie (15m/1h, stan 30.11.2026), a dla 3h/1d są puste. Nie są
-- źródłem prawdy; zostają wyłącznie dla zgodności starego UI i są zwracane
-- przez `/api/v1/score/batch` z opisem w polu `deprecated_columns`.
-- Bazy utworzone przed reformą dostają kolumny osi przez `ensureAxesColumns()`
-- (ALTER TABLE ADD COLUMN, idempotentnie, sprawdzane przez PRAGMA table_info).

CREATE TABLE IF NOT EXISTS score_cache (
  token TEXT NOT NULL,
  tf TEXT NOT NULL,               -- '15m' | '1h' | '3h' | '1d'
  config_hash TEXT NOT NULL,      -- klucz cache; zmiana wag PRZEPINA wiersze (rekeyCache), nie unieważnia
  scalp REAL,                     -- [DEPRECATED, ZAMROZONE] wkład TF w score scalpingowe
  swing REAL,                     -- [DEPRECATED, ZAMROZONE] wkład TF w score swingowe
  trend REAL,                     -- oś trendu, −100…+100 (tanh((close−EMA50)/ATR14))
  extremity REAL,                 -- oś skrajności, −100…+100 (BB pctB + RSI14)
  flow REAL,                      -- oś przepływu, −100…+100 (wolumen vs SMA20/σ20)
  candle_ts INTEGER,              -- ms zamknięcia ostatniej świecy użytej w obliczeniu
  computed_ts INTEGER NOT NULL,   -- ms kiedy policzono
  PRIMARY KEY (token, tf, config_hash)
);

CREATE INDEX IF NOT EXISTS idx_score_token ON score_cache(token);
CREATE INDEX IF NOT EXISTS idx_score_computed ON score_cache(computed_ts);

CREATE TABLE IF NOT EXISTS score_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT,
  updated_ts INTEGER
);
