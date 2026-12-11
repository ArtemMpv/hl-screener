-- ═══════════════════════════════════════════════════════════════════════
-- ctx_eval.sql — magazyn oceny kontekstu (ctx-1) dla HL Screenera.
--
-- Zasady:
--  1. Jeden wiersz = jedna ocena (token, tf) w jednym przebiegu (run_ts).
--  2. Każda oś ma wartość CIĄGŁĄ x (-1..1) oraz reliability (0..1).
--  3. NIE MA kolumny "signal 0/1". Werdykt to conviction_pct (percentyl)
--     + band (etykieta UI). Filtry buduje się na wartościach, nie na flagach.
--  4. veto jest wyłącznie geometryczne (patrz CHECK).
--  5. pm_label / pm_tags to wkład Artema — doklejany, nigdy nie nadpisuje
--     kolumn silnika (dzięki temu feedback jest audytowalny).
-- ═══════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS ctx_eval (
  run_ts           INTEGER NOT NULL,          -- ms, początek przebiegu (kohorty)
  token            TEXT    NOT NULL,
  tf               TEXT    NOT NULL,
  direction        TEXT    NOT NULL CHECK (direction IN ('LONG','SHORT')),
  candle_ts        INTEGER,                   -- ms zamknięcia świecy (NIE forming)
  engine_version   TEXT    NOT NULL,          -- hash konfiguracji wag (ctx_config)
  config_hash      TEXT    NOT NULL,

  -- osie: x w [-1,1] (kierunkowo), reliability w [0,1]
  x_structure      REAL, r_structure     REAL,
  x_position       REAL, r_position      REAL,
  x_indicator      REAL, r_indicator     REAL,
  x_regime         REAL, r_regime        REAL,
  x_trend          REAL, r_trend         REAL,
  x_divergence     REAL, r_divergence    REAL,
  x_flow           REAL, r_flow          REAL,

  profile          TEXT,                      -- TREND_CONTINUATION | REVERSAL_SWEEP | LATE_CHASE | COMPRESSION | NEUTRAL
  profile_secondary TEXT,                     -- CSV profili dodatkowych
  logit            REAL,
  logit_rank       REAL,                      -- do sortowania niezależnego od reżimu
  conviction       REAL NOT NULL,             -- 0..100, ciągła ocena
  conviction_pct   REAL NOT NULL,             -- percentyl w kohorcie run_ts
  band             TEXT,                      -- brak|uwaga|obserwuj|mocny|elitarny
  p_win            REAL,
  p_trigger        REAL,
  expectancy_r     REAL,
  conflict         REAL,                      -- 0..1 konflikt struktura vs konfluencja
  veto             TEXT,                      -- tylko geometria
  missing          TEXT,                      -- JSON: lista brakujących wejść
  contributions    TEXT,                      -- JSON: wkład osi w logit

  -- wkład Artema (feedback)
  pm_label         TEXT,                      -- A+ | OK | spozniony | odrzucony | nie_dotyczylo
  pm_tags          TEXT,
  pm_comment       TEXT,
  pm_ts            INTEGER,

  computed_ts      INTEGER NOT NULL,
  PRIMARY KEY (run_ts, token, tf, engine_version)
);

CREATE INDEX IF NOT EXISTS idx_ctx_token_ts   ON ctx_eval(token, run_ts DESC);
CREATE INDEX IF NOT EXISTS idx_ctx_conv       ON ctx_eval(run_ts, conviction_pct DESC);
CREATE INDEX IF NOT EXISTS idx_ctx_profile    ON ctx_eval(run_ts, profile, conviction_pct DESC);
CREATE INDEX IF NOT EXISTS idx_ctx_pm_label   ON ctx_eval(pm_label) WHERE pm_label IS NOT NULL;

-- ── Kalibracja: komórki cech (lift log-odds po kurczeniu) ──────────────
-- Ten sam wzorzec co src/bb-stats.js (mnożniki per wariant), ale dla osi.
CREATE TABLE IF NOT EXISTS ctx_cell (
  engine_version   TEXT NOT NULL,
  feature          TEXT NOT NULL,             -- 'sweep' | 'stage' | 'retrace' | 'bos_age' | ...
  bucket           TEXT NOT NULL,             -- etykieta binu
  n                INTEGER NOT NULL,
  wins             INTEGER NOT NULL,
  lift             REAL NOT NULL,             -- log-odds vs baza (po kurczeniu k)
  conf             REAL NOT NULL,             -- n/(n+k)
  fitted_ts        INTEGER NOT NULL,
  PRIMARY KEY (engine_version, feature, bucket)
);

CREATE TABLE IF NOT EXISTS ctx_weight (
  engine_version   TEXT NOT NULL,
  axis             TEXT NOT NULL,
  weight           REAL NOT NULL,
  profile          TEXT NOT NULL DEFAULT '*', -- mnożnik warunkowy profilu
  fitted_ts        INTEGER NOT NULL,
  PRIMARY KEY (engine_version, axis, profile)
);

CREATE TABLE IF NOT EXISTS ctx_config (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  engine_version   TEXT NOT NULL,
  config_json      TEXT NOT NULL,
  updated_ts       INTEGER NOT NULL
);

-- ── Wyniki: P(trigger) i wynik liczone OSOBNO ─────────────────────────
-- Kluczowa naprawa pomiaru: "invalidacja" (nie doszło do wejścia) to NIE
-- przegrana transakcja. Bez tego rozdzielenia każda kalibracja jest skażona.
CREATE TABLE IF NOT EXISTS ctx_outcome (
  obs_id           INTEGER PRIMARY KEY,
  token            TEXT NOT NULL,
  tf               TEXT NOT NULL,
  run_ts           INTEGER NOT NULL,
  triggered        INTEGER NOT NULL DEFAULT 0,  -- 0/1 czy doszło do wejścia
  trigger_ts       INTEGER,
  entry_price      REAL,
  plan_sl          REAL,
  plan_tp          REAL,
  plan_rr          REAL,
  mfe_r            REAL,      -- max favorable excursion w R (zawsze liczona)
  mae_r            REAL,      -- max adverse excursion w R
  realized_r       REAL,      -- wynik w R względem PLANU (nie względem ceny bieżącej)
  outcome          TEXT,      -- tp | sl | time_exit | invalidacja | unresolved
  resolved_ts      INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ctx_outcomes_run ON ctx_outcome(run_ts, outcome);

-- ── Widok roboczy: to, co czyta screener (jedno zapytanie, bez JOIN-ów w UI)
CREATE VIEW IF NOT EXISTS v_ctx_latest AS
SELECT e.*
FROM ctx_eval e
JOIN (SELECT token, tf, MAX(run_ts) AS mx FROM ctx_eval GROUP BY token, tf) l
  ON e.token = l.token AND e.tf = l.tf AND e.run_ts = l.mx;
