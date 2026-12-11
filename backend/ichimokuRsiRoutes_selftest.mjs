/**
 * ichimokuRsiRoutes_selftest.mjs — test liczników konfluencji (P0 29.11.2026).
 *
 * BUG, którego pilnujemy: `summary.confluence_tokens` liczyło WIERSZE tabeli
 * `confluence`, a ta zawiera też sygnały jednoramowe (tf_count = 1). Efekt:
 * UI pokazywało "konfluencje: 30", gdy realnie był 1 token z potwierdzeniem >= 2 TF.
 *
 * Testy (sztuczne bazy w katalogu tymczasowym, zero dotykania produkcji):
 *  1. DoD: 3 wiersze (2× tf_count=1, 1× tf_count=2) => konfluencje = 1, wiersze = 3.
 *  2. Regresja produkcji: 29× tf_count=1 + 1× tf_count=2 => konfluencje = 1 (NIE 30), wiersze = 30.
 *  3. Dedupe: ten sam token w dwóch wierszach z tf_count >= 2 => konfluencje = 1.
 *  4. Brak konfluencji: same wiersze tf_count=1 => konfluencje = 0, wiersze = N.
 *  5. Zgodność: summary.confluence_tokens == last_run.confluence_tokens (ta sama odpowiedź).
 *  6. Brak bazy => 0 / 0 + missing_reason (bez wyjątku).
 *
 * Uruchomienie:
 *   node --experimental-sqlite backend/ichimokuRsiRoutes_selftest.mjs
 *   (na VPS: node --experimental-sqlite <REPO>/backend/ichimokuRsiRoutes_selftest.mjs)
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'

let pass = 0
const fails = []
function ok(cond, msg, extra) {
  if (cond) { pass++ } else { fails.push(extra === undefined ? msg : `${msg} (${JSON.stringify(extra)})`) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ichi-selftest-'))

const SCHEMA = [
  `CREATE TABLE runs (
     id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, ts_iso TEXT, utc TEXT,
     duration_ms INTEGER, tokens_scanned INTEGER, signals_active INTEGER,
     confluence_tokens INTEGER, multi_tf_tokens INTEGER, engine_ver TEXT,
     rule_version TEXT, errors_count INTEGER, note TEXT)`,
  `CREATE TABLE signals (
     id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER, ts_iso TEXT, token TEXT,
     tf TEXT, direction TEXT, close_price REAL, tenkan REAL, kijun REAL,
     rsi_val REAL, rsi_signal_type TEXT, signal_score REAL, status TEXT)`,
  `CREATE TABLE confluence (
     id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER, ts_iso TEXT, token TEXT,
     direction TEXT, tf_count INTEGER, tfs_json TEXT, best_tf TEXT,
     max_signal_score REAL, confluence_score REAL, has_divergence INTEGER,
     close_price REAL, target_tenkan REAL, target_kijun REAL,
     dist_tenkan_pct REAL, dist_kijun_pct REAL)`,
]

/**
 * Buduje bazę silnika o zadanym rozkładzie wierszy `confluence`.
 * rows: [{token, direction, tf_count, tfs}]
 */
function makeDb(name, { rows, runConfluenceTokens, runSignalsActive = rows.length, withSignals = true }) {
  const dir = path.join(TMP, name)
  fs.mkdirSync(dir, { recursive: true })
  const dbPath = path.join(dir, 'ichimoku_rsi.sqlite')
  const db = new DatabaseSync(dbPath)
  for (const sql of SCHEMA) db.exec(sql)
  db.prepare(
    `INSERT INTO runs (ts, ts_iso, utc, duration_ms, tokens_scanned, signals_active,
       confluence_tokens, multi_tf_tokens, engine_ver, rule_version, errors_count, note)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(Date.now(), '2026-11-29T15:16:56Z', '2026-11-29T15:16:56Z', 8706, 179,
    runSignalsActive, runConfluenceTokens, 0, 'ichi-rsi-v1', 'ichi-rsi-v1', 0, 'selftest')
  const runId = 1
  if (withSignals) {
    const ins = db.prepare(
      `INSERT INTO signals (run_id, ts_iso, token, tf, direction, close_price, tenkan,
         kijun, rsi_val, rsi_signal_type, signal_score, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    for (const r of rows) {
      const tfs = r.tfs || [r.tf_count >= 2 ? '1w' : '1d']
      for (const tf of tfs) {
        ins.run(runId, '2026-11-29T15:16:56Z', r.token, tf, r.direction, 1.0, 0.99, 0.98,
          50, 'turn', 10, 'ACTIVE')
      }
    }
  }
  const insConf = db.prepare(
    `INSERT INTO confluence (run_id, ts_iso, token, direction, tf_count, tfs_json, best_tf,
       max_signal_score, confluence_score, has_divergence, close_price, target_tenkan,
       target_kijun, dist_tenkan_pct, dist_kijun_pct)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  for (const r of rows) {
    const tfs = r.tfs || (r.tf_count >= 2 ? ['1w', '3h'] : ['1d'])
    insConf.run(runId, '2026-11-29T15:16:56Z', r.token, r.direction, r.tf_count,
      JSON.stringify(tfs), tfs[0], 10, 12, 0, 1.0, 0.99, 0.98, -0.5, -1.0)
  }
  db.close()
  return dbPath
}

/** Import modułu z osobną instancją per przypadek (DB_PATH czytane przy imporcie). */
let seq = 0
async function snapshotFor(dbPath) {
  process.env.ICHIMOKU_RSI_DB = dbPath
  seq += 1
  const mod = await import(`./ichimokuRsiRoutes.js?case=${seq}`)
  return mod.buildSnapshot()
}

// ── 1. DoD: 2× tf_count=1 + 1× tf_count=2 => konfluencje 1, wiersze 3 ───────
{
  const dbPath = makeDb('dod', {
    runConfluenceTokens: 1,
    rows: [
      { token: 'ALPHA', direction: 'LONG', tf_count: 1 },
      { token: 'BETA', direction: 'SHORT', tf_count: 1 },
      { token: 'LAYER', direction: 'LONG', tf_count: 2, tfs: ['1w', '3h'] },
    ],
  })
  const s = await snapshotFor(dbPath)
  ok(s.summary.confluence_tokens === 1, 'DoD: konfluencje = 1 (unikalne tokeny z tf_count>=2)', s.summary.confluence_tokens)
  ok(s.summary.confluence_rows === 3, 'DoD: wiersze = 3', s.summary.confluence_rows)
  ok(s.summary.confluence_tokens_runs === 1, 'DoD: runs.confluence_tokens = 1', s.summary.confluence_tokens_runs)
  ok(s.last_run && s.last_run.confluence_tokens === 1, 'DoD: last_run.confluence_tokens = 1', s.last_run)
  ok(s.summary.confluence_tokens === s.last_run.confluence_tokens,
    'DoD: summary == last_run', { summary: s.summary.confluence_tokens, last_run: s.last_run.confluence_tokens })
  ok(s.missing_reason === null, 'DoD: brak missing_reason dla poprawnej bazy', s.missing_reason)
}

// ── 2. Regresja produkcji: 29× tf_count=1 + 1× tf_count=2 => 1, NIE 30 ─────
{
  const rows = []
  for (let i = 0; i < 29; i++) rows.push({ token: `TOK${i}`, direction: 'LONG', tf_count: 1 })
  rows.push({ token: 'LAYER', direction: 'LONG', tf_count: 2, tfs: ['1w', '3h'] })
  const dbPath = makeDb('prod', { rows, runConfluenceTokens: 1 })
  const s = await snapshotFor(dbPath)
  ok(s.summary.confluence_tokens === 1,
    'regresja produkcji: konfluencje = 1 (błąd "30" nie może wrócić)', s.summary.confluence_tokens)
  ok(s.summary.confluence_rows === 30, 'regresja produkcji: wiersze = 30', s.summary.confluence_rows)
  ok(s.summary.confluence_tokens !== 30, 'regresja produkcji: NIE 30 konfluencji')
}

// ── 3. Dedupe: ten sam token w dwóch wierszach >= 2 TF => 1 ────────────────
{
  const dbPath = makeDb('dedupe', {
    runConfluenceTokens: 1,
    rows: [
      { token: 'LAYER', direction: 'LONG', tf_count: 2, tfs: ['1w', '3h'] },
      { token: 'LAYER', direction: 'SHORT', tf_count: 3, tfs: ['1w', '1d', '3h'] },
      { token: 'ALPHA', direction: 'LONG', tf_count: 1 },
    ],
  })
  const s = await snapshotFor(dbPath)
  ok(s.summary.confluence_tokens === 1, 'dedupe: ten sam token liczony raz', s.summary.confluence_tokens)
  ok(s.summary.confluence_rows === 3, 'dedupe: wiersze = 3', s.summary.confluence_rows)
}

// ── 4. Same sygnały jednoramowe => 0 konfluencji ───────────────────────────
{
  const dbPath = makeDb('single', {
    runConfluenceTokens: 0,
    rows: [
      { token: 'A', direction: 'LONG', tf_count: 1 },
      { token: 'B', direction: 'LONG', tf_count: 1 },
      { token: 'C', direction: 'SHORT', tf_count: 1 },
      { token: 'D', direction: 'SHORT', tf_count: 1 },
    ],
  })
  const s = await snapshotFor(dbPath)
  ok(s.summary.confluence_tokens === 0, 'same jednoramowe: konfluencje = 0', s.summary.confluence_tokens)
  ok(s.summary.confluence_rows === 4, 'same jednoramowe: wiersze = 4', s.summary.confluence_rows)
  ok(s.summary.confluence_tokens === s.last_run.confluence_tokens, 'same jednoramowe: summary == last_run')
}

// ── 5. Brak bazy => 0/0 + missing_reason ───────────────────────────────────
{
  const s = await snapshotFor(path.join(TMP, 'nie-ma-takiej-bazy.sqlite'))
  ok(s.summary.confluence_tokens === 0, 'brak bazy: konfluencje = 0', s.summary.confluence_tokens)
  ok(s.summary.confluence_rows === 0, 'brak bazy: wiersze = 0', s.summary.confluence_rows)
  ok(typeof s.missing_reason === 'string' && s.missing_reason.length > 0, 'brak bazy: missing_reason ustawione')
}

// ── raport ─────────────────────────────────────────────────────────────────
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}

if (fails.length === 0) {
  console.log(`PASS ${pass}/${pass} — liczniki konfluencji OK`)
  process.exit(0)
}
console.log(`FAIL ${fails.length} / ${pass + fails.length}`)
for (const f of fails) console.log(`  ✗ ${f}`)
process.exit(1)
