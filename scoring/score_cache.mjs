// HL Screener — warstwa przechowywania score (SQLite).
//
// ZERO matematyki wskaźników: ten moduł wyłącznie zapisuje i odczytuje
// liczby, które ktoś (scoring engine / refresh.mjs) już policzył.
// JEDYNY WYJĄTEK: agregacja trzech osi po TF — deleguje do `axes.mjs`
// (`aggregate`), żeby wzór wag 1/2/3/5 był w jednym miejscu.
//
// PRZYJĘTA SEMANTYKA
// ------------------
// 1. Wiersz w `score_cache` to WKŁAD jednego time-frame'u (`tf`) w score
//    tokenu, policzony dla konkretnej konfiguracji (`config_hash`).
//    ⚠️ DEPRECATED (karta t_481e93a8): kolumny `scalp` / `swing` są ZAMROŻONE.
//    Są wypełnione historycznie (tylko `15m`/`1h`, stan z 30.11.2026), puste dla
//    `3h`/`1d`, `refresh.mjs` ich NIE zapisuje i NIE odświeża. Czytamy je
//    wyłącznie po to, żeby stare UI nie dostało `null`; NIE są źródłem prawdy
//    i nie wolno na nich opierać nowych decyzji. Kanoniczny score to osie
//    `trend` / `extremity` / `flow` (−100…+100) liczone przez `computeAxes()`
//    z `axes-canonical.mjs` (re-eksport: `axes.mjs`).
//    Polityka: `upsertScore()` nie nadpisuje scalp/swing (COALESCE), a endpoint
//    `/api/v1/score/batch` zwraca je z jawnym opisem w `deprecated_columns`.
// 2. `getScore()` sumuje wkłady po czasie dla scalp/swing (jak dotąd),
//    a dla osi liczy ŚREDNIĄ WAŻONĄ unormowaną sumą wag obecnych TF
//    (`aggregate()`). Brakujący TF nie zaniża wyniku.
// 3. `ts` to mapa tf → `candle_ts` (ms) dla TF-ów, które faktycznie
//    wniosły wkład. `computed_ts` (ms) to czas obliczenia rekordów.
// 4. `stale` = true, gdy dane są nieaktualne: dla każdego TF bierzemy
//    `candle_ts` i porównujemy z długością świecy tego TF. Świeca
//    powinna być zamknięta; uznajemy ją za nieaktualną, gdy
//    `now - candle_ts > tfMs * 1.5`. Alternatywnie (i zawsze)
//    rekord jest stary, jeśli `now - computed_ts > maxAgeMs`
//    (domyślnie 15 min). Oba warunki są konfigurowalne.
//    Rekord bez `candle_ts` jest uznawany za stale.
// 5. Migracja kolumn osi jest IDEMPOTENTNA (`ensureAxesColumns`) i wołana
//    przy każdym `openDb()` — baza sprzed reformy dostaje kolumny sama.
//
// Ścieżka bazy: argument `path`, inaczej env `SCORE_DB`,
// domyślnie './data/scoring/score.sqlite'.

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate } from './axes.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_DB_PATH = './data/scoring/score.sqlite';
export const DEFAULT_WEIGHTS = { '15m': 1, '1h': 2, '3h': 3, '1d': 5 };
export const SCALP_TFS = ['15m', '1h'];
export const SWING_TFS = ['3h', '1d'];
export const TF_MS = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '3h': 3 * 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
};
export const DEFAULT_MAX_AGE_MS = 15 * 60 * 1000;

/** Kanoniczne osie score (reforma 3 osi, 30.11.2026). */
export const AXIS_COLUMNS = ['trend', 'extremity', 'flow'];

/**
 * Idempotentna migracja: dodaje kolumny osi, jeśli ich brakuje.
 * Sprawdza `PRAGMA table_info` — dwukrotne wywołanie nic nie zmienia.
 * @param {DatabaseSync} db
 * @returns {string[]} nazwy kolumn, które faktycznie dodano
 */
export function ensureAxesColumns(db) {
  const existing = new Set(db.prepare('PRAGMA table_info(score_cache)').all().map((c) => c.name));
  const added = [];
  for (const col of AXIS_COLUMNS) {
    if (existing.has(col)) continue;
    db.exec(`ALTER TABLE score_cache ADD COLUMN ${col} REAL;`);
    added.push(col);
  }
  return added;
}

/**
 * Otwiera (lub tworzy) bazę i stosuje schema.sql.
 * @param {string} [path] ścieżka do pliku SQLite
 * @returns {DatabaseSync}
 */
export function openDb(path = process.env.SCORE_DB || DEFAULT_DB_PATH) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  const schema = readFileSync(join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);
  ensureAxesColumns(db);
  return db;
}

/**
 * Stabilny hash konfiguracji: posortowane klucze (rekurencyjnie) + sha256,
 * pierwsze 16 znaków hex. Kolejność kluczy w obiekcie nie ma znaczenia.
 * @param {unknown} obj
 * @returns {string}
 */
export function hashConfig(obj) {
  return createHash('sha256').update(stableStringify(obj)).digest('hex').slice(0, 16);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

/**
 * Zapisuje/aktualizuje wkład jednego TF dla tokenu.
 *
 * `trend` / `extremity` / `flow` są zapisywane zawsze (nowy score).
 * `scalp` / `swing` są zapisywane TYLKO gdy podane — wtedy zachowujemy
 * kompatybilność testów i możliwość backfillu; brak pola nie kasuje historii
 * (COALESCE z wartością już siedzącą w wierszu).
 *
 * @param {DatabaseSync} db
 * @param {{token:string, tf:string, configHash:string, scalp?:number|null, swing?:number|null,
 *          trend?:number|null, extremity?:number|null, flow?:number|null,
 *          candleTs?:number|null, computedTs?:number}} rec
 */
export function upsertScore(db, rec) {
  const { token, tf, configHash } = rec;
  if (!token) throw new Error('upsertScore: brak token');
  if (!tf) throw new Error('upsertScore: brak tf');
  if (!configHash) throw new Error('upsertScore: brak configHash');
  const computedTs = Number.isFinite(rec.computedTs) ? rec.computedTs : Date.now();
  db.prepare(
    `INSERT INTO score_cache (token, tf, config_hash, scalp, swing, trend, extremity, flow, candle_ts, computed_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(token, tf, config_hash) DO UPDATE SET
       scalp = COALESCE(excluded.scalp, score_cache.scalp),
       swing = COALESCE(excluded.swing, score_cache.swing),
       trend = excluded.trend,
       extremity = excluded.extremity,
       flow = excluded.flow,
       candle_ts = excluded.candle_ts,
       computed_ts = excluded.computed_ts`
  ).run(
    String(token),
    String(tf),
    String(configHash),
    numOrNull(rec.scalp),
    numOrNull(rec.swing),
    numOrNull(rec.trend),
    numOrNull(rec.extremity),
    numOrNull(rec.flow),
    numOrNull(rec.candleTs),
    computedTs
  );
  return { token, tf, configHash, computedTs };
}

function numOrNull(v) {
  return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
}

function rowToRecord(row) {
  return {
    tf: row.tf,
    scalp: row.scalp === null ? null : Number(row.scalp),
    swing: row.swing === null ? null : Number(row.swing),
    trend: row.trend === null || row.trend === undefined ? null : Number(row.trend),
    extremity: row.extremity === null || row.extremity === undefined ? null : Number(row.extremity),
    flow: row.flow === null || row.flow === undefined ? null : Number(row.flow),
    candleTs: row.candle_ts === null ? null : Number(row.candle_ts),
    computedTs: Number(row.computed_ts),
  };
}

/**
 * Agregat jednej osi po TF — średnia ważona (1/2/3/5) po TF, które MAJĄ wartość.
 * Zwraca `null`, gdy żaden TF nie ma policzonej osi (brak danych ≠ 0).
 * @param {Array<object>} recs
 * @param {'trend'|'extremity'|'flow'} key
 * @returns {number|null}
 */
function axisAgg(recs, key) {
  const rows = recs.filter((r) => Number.isFinite(r[key]));
  if (rows.length === 0) return null;
  return aggregate(rows.map((r) => ({ tf: r.tf, trend: 0, extremity: 0, flow: 0, [key]: r[key] })))[key];
}

const SELECT_COLS = 'token, tf, scalp, swing, trend, extremity, flow, candle_ts, computed_ts';

/**
 * @param {DatabaseSync} db
 * @param {string} token
 * @param {string} configHash
 * @param {{weights?:object, maxAgeMs?:number, now?:number}} [opts]
 * @returns {{token:string, configHash:string, scalp:number, swing:number,
 *            trend:number|null, extremity:number|null, flow:number|null,
 *            ts:object, stale:boolean, computedTs:number|null, parts:object}|null}
 */
export function getScore(db, token, configHash, opts = {}) {
  const weights = { ...DEFAULT_WEIGHTS, ...(opts.weights || {}) };
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : DEFAULT_MAX_AGE_MS;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();

  const rows = db
    .prepare(
      `SELECT ${SELECT_COLS}
         FROM score_cache
        WHERE token = ? AND config_hash = ?`
    )
    .all(String(token), String(configHash));

  if (!rows || rows.length === 0) return null;

  const parts = {};
  const ts = {};
  const recs = [];
  let scalp = 0;
  let swing = 0;
  let stale = false;
  let maxComputedTs = null;

  for (const row of rows) {
    const rec = rowToRecord(row);
    recs.push(rec);
    const w = Number(weights[rec.tf] ?? 0);
    parts[rec.tf] = {
      ...rec,
      weight: w,
      weightedScalp: rec.scalp === null ? null : rec.scalp * w,
      weightedSwing: rec.swing === null ? null : rec.swing * w,
    };
    ts[rec.tf] = rec.candleTs;
    if (rec.computedTs > (maxComputedTs ?? -Infinity)) maxComputedTs = rec.computedTs;

    if (SCALP_TFS.includes(rec.tf) && rec.scalp !== null) scalp += rec.scalp * w;
    if (SWING_TFS.includes(rec.tf) && rec.swing !== null) swing += rec.swing * w;

    if (rec.candleTs === null) {
      stale = true;
    } else {
      const tfMs = TF_MS[rec.tf] ?? maxAgeMs;
      if (now - rec.candleTs > tfMs * 1.5) stale = true;
    }
    if (now - rec.computedTs > maxAgeMs) stale = true;
  }

  return {
    token: String(token),
    configHash: String(configHash),
    scalp,
    swing,
    trend: axisAgg(recs, 'trend'),
    extremity: axisAgg(recs, 'extremity'),
    flow: axisAgg(recs, 'flow'),
    ts,
    stale,
    computedTs: maxComputedTs,
    parts,
  };
}

/**
 * Batchowy odczyt wielu tokenów (jedna kwerenda, potem agregacja w JS).
 * @param {DatabaseSync} db
 * @param {string[]} tokens
 * @param {string} configHash
 * @param {{weights?:object, maxAgeMs?:number, now?:number}} [opts]
 * @returns {Object<string, object>} token -> score (brak tokena = brak wpisu w mapie)
 */
export function getBatch(db, tokens, configHash, opts = {}) {
  const list = [...new Set((tokens || []).map(String))];
  const out = {};
  if (list.length === 0) return out;

  const placeholders = list.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT ${SELECT_COLS}
         FROM score_cache
        WHERE config_hash = ? AND token IN (${placeholders})`
    )
    .all(String(configHash), ...list);

  const byToken = new Map();
  for (const row of rows) {
    const t = String(row.token);
    if (!byToken.has(t)) byToken.set(t, []);
    byToken.get(t).push(row);
  }

  // agregacja taka sama jak w getScore(), ale na gotowych wierszach
  const weights = { ...DEFAULT_WEIGHTS, ...(opts.weights || {}) };
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : DEFAULT_MAX_AGE_MS;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();

  for (const [t, trows] of byToken) {
    const parts = {};
    const ts = {};
    const recs = [];
    let scalp = 0;
    let swing = 0;
    let stale = false;
    let maxComputedTs = null;
    for (const row of trows) {
      const rec = rowToRecord(row);
      recs.push(rec);
      const w = Number(weights[rec.tf] ?? 0);
      parts[rec.tf] = {
        ...rec,
        weight: w,
        weightedScalp: rec.scalp === null ? null : rec.scalp * w,
        weightedSwing: rec.swing === null ? null : rec.swing * w,
      };
      ts[rec.tf] = rec.candleTs;
      if (rec.computedTs > (maxComputedTs ?? -Infinity)) maxComputedTs = rec.computedTs;
      if (SCALP_TFS.includes(rec.tf) && rec.scalp !== null) scalp += rec.scalp * w;
      if (SWING_TFS.includes(rec.tf) && rec.swing !== null) swing += rec.swing * w;
      if (rec.candleTs === null) {
        stale = true;
      } else {
        const tfMs = TF_MS[rec.tf] ?? maxAgeMs;
        if (now - rec.candleTs > tfMs * 1.5) stale = true;
      }
      if (now - rec.computedTs > maxAgeMs) stale = true;
    }
    out[t] = {
      token: t,
      configHash: String(configHash),
      scalp,
      swing,
      trend: axisAgg(recs, 'trend'),
      extremity: axisAgg(recs, 'extremity'),
      flow: axisAgg(recs, 'flow'),
      ts,
      stale,
      computedTs: maxComputedTs,
      parts,
    };
  }

  return out;
}

/**
 * Usuwa z cache wiersze tokenów spoza uniwersum (decyzja PM: 179 tokenów).
 * `keep` = lista tokenów do ZACHOWANIA; pusta lista = nic nie rób (bezpieczeństwo).
 * @param {DatabaseSync} db
 * @param {string[]} keep
 * @returns {number} liczba usuniętych wierszy
 */
export function purgeOutsideUniverse(db, keep) {
  const list = [...new Set((keep || []).map((t) => String(t).trim()).filter(Boolean))];
  if (list.length === 0) return 0;
  const placeholders = list.map(() => '?').join(',');
  const res = db
    .prepare(`DELETE FROM score_cache WHERE token NOT IN (${placeholders})`)
    .run(...list);
  return Number(res.changes) || 0;
}

/**
 * Statystyka wierszy cache dla jednego `config_hash`.
 * @param {DatabaseSync} db
 * @param {string} configHash
 * @returns {{rows:number, tokens:number, lastComputedTs:number|null}}
 */
export function cacheStats(db, configHash) {
  try {
    const r = db
      .prepare(
        `SELECT COUNT(*) AS rows, COUNT(DISTINCT token) AS tokens, MAX(computed_ts) AS last_ts
           FROM score_cache WHERE config_hash = ?`
      )
      .get(String(configHash));
    return {
      rows: Number(r?.rows) || 0,
      tokens: Number(r?.tokens) || 0,
      lastComputedTs: r?.last_ts === null || r?.last_ts === undefined ? null : Number(r.last_ts),
    };
  } catch {
    return { rows: 0, tokens: 0, lastComputedTs: null };
  }
}

/**
 * Najlepszy INNY, wypełniony `config_hash` — kandydat na fallback, gdy aktywna
 * konfiguracja nie ma jeszcze ani jednego wiersza. Ranking: więcej tokenów,
 * potem świeższy `computed_ts`.
 *
 * @param {DatabaseSync} db
 * @param {string} [excludeHash] hash, którego NIE bierzemy pod uwagę
 * @returns {{hash:string, rows:number, tokens:number, lastComputedTs:number|null}|null}
 */
export function pickFilledHash(db, excludeHash = null) {
  try {
    const rows = db
      .prepare(
        `SELECT config_hash, COUNT(*) AS rows, COUNT(DISTINCT token) AS tokens, MAX(computed_ts) AS last_ts
           FROM score_cache
          WHERE config_hash IS NOT ? AND trend IS NOT NULL
          GROUP BY config_hash
          ORDER BY tokens DESC, last_ts DESC
          LIMIT 1`
      )
      .all(excludeHash === null ? null : String(excludeHash));
    const r = rows && rows[0];
    if (!r) return null;
    return {
      hash: String(r.config_hash),
      rows: Number(r.rows) || 0,
      tokens: Number(r.tokens) || 0,
      lastComputedTs: r.last_ts === null || r.last_ts === undefined ? null : Number(r.last_ts),
    };
  } catch {
    return null;
  }
}

/**
 * PRZEPIĘCIE CACHE na nowy `config_hash` (bez przeliczania) — likwiduje okno
 * „0 trafień” po zmianie konfiguracji (karta t_481e93a8).
 *
 * Dlaczego to jest POPRAWNE: od reformy 3 osi (30.11.2026) wiersze
 * `score_cache` trzymają wyłącznie `trend`/`extremity`/`flow` policzone
 * z zamkniętych świec przez `computeAxes()` — funkcję, która NIE przyjmuje
 * żadnego argumentu konfiguracji. Wagi w `score_config` wpływają tylko na
 * interpretację (profil/composite) i na wagi TF przy odczycie, nigdy na
 * wartości osi. `config_hash` jest więc kluczem cache, a nie „wersją wyniku”:
 * zmiana wag musi przenosić istniejące wiersze, a nie je unieważniać.
 *
 * Gdyby w przyszłości osie miały zależeć od konfiguracji, TEJ FUNKCJI NIE WOLNO
 * wołać — trzeba by przeliczać od zera (refresh.mjs).
 *
 * @param {DatabaseSync} db
 * @param {string} fromHash stary hash (źródło wierszy)
 * @param {string} toHash   nowy hash (cel)
 * @returns {number} liczba przepiętych wierszy
 */
export function rekeyCache(db, fromHash, toHash) {
  const from = String(fromHash);
  const to = String(toHash);
  if (!from || !to || from === to) return 0;
  let moved = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = db
      .prepare(
        `INSERT INTO score_cache
           (token, tf, config_hash, scalp, swing, trend, extremity, flow, candle_ts, computed_ts)
         SELECT token, tf, ?, scalp, swing, trend, extremity, flow, candle_ts, computed_ts
           FROM score_cache WHERE config_hash = ?
         ON CONFLICT(token, tf, config_hash) DO UPDATE SET
           scalp = COALESCE(excluded.scalp, score_cache.scalp),
           swing = COALESCE(excluded.swing, score_cache.swing),
           trend = excluded.trend,
           extremity = excluded.extremity,
           flow = excluded.flow,
           candle_ts = excluded.candle_ts,
           computed_ts = excluded.computed_ts`
      )
      .run(to, from);
    moved = Number(res.changes) || 0;
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  return moved;
}

/**
 * Odczyt aktywnej konfiguracji scoringu (wiersz id = 1).
 * @param {DatabaseSync} db
 * @returns {object|null}
 */
export function getConfig(db) {
  const row = db.prepare('SELECT config_json, updated_ts FROM score_config WHERE id = 1').get();
  if (!row || !row.config_json) return null;
  try {
    return JSON.parse(row.config_json);
  } catch {
    return null;
  }
}

/**
 * Zapisuje aktywną konfigurację scoringu (wiersz id = 1).
 * @param {DatabaseSync} db
 * @param {object} configObj
 * @returns {object} zapisany obiekt
 */
export function setConfig(db, configObj) {
  const json = JSON.stringify(configObj ?? null);
  const updatedTs = Date.now();
  db.prepare(
    `INSERT INTO score_config (id, config_json, updated_ts)
     VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       config_json = excluded.config_json,
       updated_ts = excluded.updated_ts`
  ).run(json, updatedTs);
  return configObj ?? null;
}

export default {
  openDb,
  upsertScore,
  getScore,
  getBatch,
  getConfig,
  setConfig,
  hashConfig,
  ensureAxesColumns,
  purgeOutsideUniverse,
  cacheStats,
  pickFilledHash,
  rekeyCache,
  AXIS_COLUMNS,
  DEFAULT_WEIGHTS,
  DEFAULT_DB_PATH,
};
