/**
 * state_selftest.mjs — test kontraktu /api/v1/state (SPEC-REDESIGN-SCREENER §4, §6.1).
 *
 * Uruchomienie:
 *   node backend/state_selftest.mjs                 # na VPS (realne dane <DATA_DIR>)
 *   DATA_DIR=<DATA_DIR> node backend/state_selftest.mjs
 *   STATE_SELFTEST_MISSING=1 ...                    # tylko sciezka "brak danych"
 *
 * Sprawdza:
 *  1. ksztalt kontraktu: regime, breadth{}, freshness{}, engines[], gaps[],
 *  2. ZAKAZ "-" jako wartosci (rekurencyjnie) — brak danych = null + missing_reason,
 *  3. kazde pole liczbowe ma ts i source,
 *  4. sciezka awaryjna: DATA_DIR bez danych => wszystko null + missing_reason (bez wyjatku).
 */
import path from 'path'
import fs from 'fs'
import os from 'os'
import { buildState, deriveRegime } from './stateRoutes.js'

let pass = 0
const fails = []
function ok(cond, msg) {
  if (cond) { pass++; return }
  fails.push(msg)
}

// --- 1. realne dane
const s = buildState()
ok(typeof s === 'object' && s !== null, 'state: obiekt')
ok(s.ts && s.source, 'state: ts + source na najwyzszym poziomie')
ok(['RISK-ON', 'RISK-OFF', 'MIXED'].includes(s.regime) || s.regime === null, `regime: ${s.regime}`)
ok(s.regime === null || typeof s.regime === 'string', 'regime: string albo null (nigdy "-")')
ok(s.breadth && 'pct_above_ema200_1d' in s.breadth && 'pct_pos_24h' in s.breadth, 'breadth: pola kontraktu')
ok(s.breadth.ts && (s.breadth.source || s.breadth.missing_reason), 'breadth: ts + source|missing_reason')
if (s.breadth.pct_above_ema200_1d == null) {
  ok(!!s.breadth.missing_reason, 'breadth null => missing_reason')
} else {
  ok(s.breadth.pct_above_ema200_1d >= 0 && s.breadth.pct_above_ema200_1d <= 100, 'breadth w 0..100')
  ok(s.breadth.universe_n > 0, 'breadth.universe_n > 0')
}
ok(s.freshness && 'max_lag_min' in s.freshness && s.freshness.per_engine, 'freshness: max_lag_min + per_engine')
ok(s.freshness.ts && (s.freshness.source || s.freshness.missing_reason), 'freshness: ts + source|missing_reason')
// 6 silnikow HL: forward_lilben, forward_3h (archived), ichimoku_rsi, bollinger_confirm,
// triage, observations. Spot wydzielony 30.11.2026 (karta t_b0d08565) — nie liczy sie do HL.
ok(Array.isArray(s.engines) && s.engines.length >= 6, `engines: ${s.engines && s.engines.length} (min 6)`)

// --- 1a. REJESTR SILNIKOW: obecnosc wymaganych + brak usunietych v3x
const ENGINE_NAMES = (s.engines || []).map(e => e.name)
// spot NIE nalezy do HL — ma wlasne API (/api/v1/spot/*) i wlasna aplikacje
ok(!ENGINE_NAMES.some(n => /^spot_/.test(String(n))), `engines: brak wpisow spot_* (${ENGINE_NAMES.join(',')})`)
const REQUIRED_ENGINES = ['ichimoku_rsi', 'forward_lilben', 'triage', 'observations']
for (const n of REQUIRED_ENGINES) {
  ok(ENGINE_NAMES.includes(n), `engines: obecny ${n}`)
}
// v31/v32/v33 wylaczone 2026-11-29 (zastapione przez ichimoku_rsi)
for (const n of ['forward_v31', 'forward_v32', 'forward_v33']) {
  ok(!ENGINE_NAMES.includes(n), `engines: usuniety ${n} nie wystepuje`)
}
const ICHI = (s.engines || []).find(e => e.name === 'ichimoku_rsi')
if (ICHI) {
  ok(ICHI.label === 'Ichimoku + RSI', `engines: ichimoku_rsi label = ${ICHI.label}`)
  ok(ICHI.cron === '10 * * * *', `engines: ichimoku_rsi cron = ${ICHI.cron}`)
  // liczniki sa wypelniane tylko gdy baza istnieje — przy 'brak danych' sa null
  if (ICHI.status !== 'brak danych') {
    ok(ICHI.open_count != null, 'engines: ichimoku_rsi ma open_count')
    ok(ICHI.total_count != null, 'engines: ichimoku_rsi ma total_count')
    ok(ICHI.last_run_iso != null, `engines: ichimoku_rsi last_run_iso (${ICHI.last_run_iso})`)
    ok(ICHI.version != null, `engines: ichimoku_rsi version (${ICHI.version})`)
  } else {
    ok('open_count' in ICHI, 'engines: ichimoku_rsi ma pole open_count (null)')
    ok('total_count' in ICHI, 'engines: ichimoku_rsi ma pole total_count (null)')
  }
}
for (const e of s.engines || []) {
  ok(!!e.name, 'engine: name')
  // 'archived' = silnik wylaczony i zastapiony, ale zostawiony w rejestrze jako rekord
  // 'error' = job cron zakonczyl przebieg bledem / przerwal sie (journal.jsonl) — karta t_ca1693c8
  ok(['ok', 'stale', 'error', 'paused', 'archived', 'brak danych'].includes(e.status), `engine ${e.name}: status ${e.status}`)
  ok(e.status === 'brak danych' ? !!e.missing_reason : true, `engine ${e.name}: brak danych => missing_reason`)
  for (const k of ['version', 'last_run', 'open_positions', 'errors', 'md5']) {
    ok(k in e, `engine ${e.name}: pole ${k}`)
  }
  if (e.open_positions == null) ok(!!e.missing_reason, `engine ${e.name}: open_positions null => missing_reason`)
  // kontrakt: silnik, ktory dziala, MUSI miec realny `last_run` (nie null)
  if (e.status === 'ok' || e.status === 'stale' || e.status === 'paused') {
    ok(!!e.last_run, `engine ${e.name}: last_run niepuste przy statusie ${e.status}`)
    ok(!isNaN(Date.parse(e.last_run || '')), `engine ${e.name}: last_run parsowalny (${e.last_run})`)
  }
}
ok(Array.isArray(s.gaps), 'gaps: tablica (moze byc pusta)')
ok(s.alerts_today && ('sent' in s.alerts_today), 'alerts_today: sent')
ok(Array.isArray(s.missing), 'missing: tablica')

// --- 1c. bollinger_confirm (2026-11-29): nowy silnik zastepuje 3H BBO
const BBC = (s.engines || []).find(e => e.name === 'bollinger_confirm')
ok(!!BBC, 'engines: bollinger_confirm obecny w /api/v1/state')
if (BBC) {
  ok(BBC.label === 'Bollinger confirm', `engines: bollinger_confirm label = ${BBC.label}`)
  ok(BBC.cron === '*/15 * * * *', `engines: bollinger_confirm cron = ${BBC.cron}`)
  ok(BBC.interval_min === 15, `engines: bollinger_confirm interval_min = ${BBC.interval_min}`)
  ok(BBC.md5 != null, 'engines: bollinger_confirm md5 policzony')
  if (BBC.status !== 'brak danych') {
    ok(BBC.open_count != null, 'engines: bollinger_confirm open_count')
    ok(BBC.last_run_iso != null, `engines: bollinger_confirm last_run_iso (${BBC.last_run_iso})`)
  }
}
const F3H = (s.engines || []).find(e => e.name === 'forward_3h')
ok(!!F3H && F3H.status === 'archived', `engines: forward_3h archived (${F3H && F3H.status})`)
ok(!!F3H && /ARCHIVED/i.test(F3H.note || ''), 'engines: forward_3h note zawiera ARCHIVED')
ok((s.gaps || []).every(g => !String(g.engines || '').includes('forward_3h')),
   'gaps: archived forward_3h nie generuje luki danych')
ok((s.freshness || {}).max_lag_min != null, 'freshness: max_lag_min policzony (archived pomijany)')

// --- 1b. sources[] — zrodla makro z trwalego <DATA_DIR>/update_status.json (R1)
// [t_e29ce620] GEX dolaczyl do sources[] jako 5. zrodlo (Deribit, cron 7 * * * *)
ok(Array.isArray(s.sources) && s.sources.length === 5, `sources: 5 zrodel (jest ${s.sources && s.sources.length})`)
const SRC_NAMES = ['oi', 'marketcap', 'orderbook', 'funding', 'gex']
// gex ma WLASNA semantyke staleness (prog 6 h + fallback + status joba),
// wiec reguly "ok <= 2x interwal" / "stale > 2x interwal" go nie dotycza.
const INTERVAL_RULE_SKIP = ['gex']
for (const src of s.sources || []) {
  ok(SRC_NAMES.includes(src.name), `source: nazwa ${src.name}`)
  ok(['ok', 'stale', 'brak danych'].includes(src.status), `source ${src.name}: status ${src.status}`)
  ok('age_min' in src && 'last_ok' in src, `source ${src.name}: last_ok + age_min`)
  ok(src.last_ok === null || !isNaN(Date.parse(src.last_ok)), `source ${src.name}: last_ok parsowalny (${src.last_ok})`)
  ok(src.interval_min > 0, `source ${src.name}: interval_min > 0`)
  if (src.age_min != null) ok(src.age_min >= 0, `source ${src.name}: age_min >= 0`)
  if (src.status === 'brak danych') ok(!!src.missing_reason, `source ${src.name}: brak danych => missing_reason`)
  if (!INTERVAL_RULE_SKIP.includes(src.name)) {
    if (src.status === 'ok') ok(src.age_min != null && src.age_min <= src.interval_min * 2, `source ${src.name}: ok => age <= 2x interwal`)
    if (src.status === 'stale') ok(src.age_min != null && src.age_min > src.interval_min * 2, `source ${src.name}: stale => age > 2x interwal`)
  }
}

// --- 1c. GEX (karta t_e29ce620): stale nie moze byc cichy/zielony
const GEX_SRC = (s.sources || []).find((x) => x.name === 'gex')
ok(!!GEX_SRC, 'gex: jest wpis sources.gex')
if (GEX_SRC) {
  ok(typeof GEX_SRC.is_stale === 'boolean', `gex: is_stale boolean (${GEX_SRC.is_stale})`)
  ok(GEX_SRC.stale_threshold_h > 0, `gex: stale_threshold_h > 0 (${GEX_SRC.stale_threshold_h})`)
  ok('age_hours' in GEX_SRC, 'gex: age_hours obecne')
  ok(!!GEX_SRC.assets && !!GEX_SRC.assets.BTC && !!GEX_SRC.assets.ETH, 'gex: assets.BTC/ETH obecne')
  if (GEX_SRC.status === 'stale') ok(GEX_SRC.is_stale === true, 'gex: status stale => is_stale true')
  if (GEX_SRC.status === 'ok') ok(GEX_SRC.is_stale === false, 'gex: status ok => is_stale false')
}
ok(!!s.gex && s.gex.name === 'gex', 'state.gex: sekcja top-level obecna')
ok(Array.isArray(s.stale), 'state: stale[] jest tablica')
ok((s.stale || []).every((x) => typeof x.field === 'string' && !!x.field), 'state: stale[] ma field')
if (GEX_SRC && GEX_SRC.status === 'stale') {
  ok((s.stale || []).some((x) => x.field === 'sources.gex'), 'stale[]: zawiera sources.gex gdy gex jest stale')
}
ok(SRC_NAMES.every((n) => (s.sources || []).some((x) => x.name === n)), 'sources: obecne oi/marketcap/orderbook/funding')

// --- 2. ZAKAZ "-" jako wartosci (rekurencyjnie po wartosciach, nie po kluczach)
const bad = []
;(function walk(node, p) {
  if (node === '-') bad.push(`${p} = "-"`)
  else if (Array.isArray(node)) node.forEach((v, i) => walk(v, `${p}[${i}]`))
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, `${p}.${k}`)
})(s, 'state')
ok(bad.length === 0, `ZAKAZ "-": ${bad.slice(0, 5).join(', ')}`)

// --- 3. reguła rezimu (deterministyczna)
ok(deriveRegime(80) === 'RISK-ON', 'deriveRegime(80) = RISK-ON')
ok(deriveRegime(20) === 'RISK-OFF', 'deriveRegime(20) = RISK-OFF')
ok(deriveRegime(50) === 'MIXED', 'deriveRegime(50) = MIXED')
ok(deriveRegime(null) === null, 'deriveRegime(null) = null')

// --- 4. sciezka "brak danych" (izolowany proces, zeby nie zasmiecac cache)
const { spawnSync } = await import('node:child_process')
const { fileURLToPath } = await import('node:url')
const emptyDir = process.env.STATE_SELFTEST_EMPTY_DIR || '/tmp/state-selftest-empty'
// sciezka do stateRoutes.js wzgledem tego pliku (nie cwd — test dziala z katalogu dowolnego)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const STATE_ROUTES = path.join(HERE, 'stateRoutes.js')
const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
  import { buildState } from ${JSON.stringify(STATE_ROUTES)}
  const s = buildState()
  console.log(JSON.stringify({ regime: s.regime, b: s.breadth, missing: s.missing.length,
    engines: s.engines.map(e => e.status), sources: (s.sources || []).map(x => x.status) }))
`], { env: { ...process.env, DATA_DIR: emptyDir, HL_ROOT: emptyDir, UPDATE_STATUS_PATH: path.join(emptyDir, 'brak.json') }, encoding: 'utf8' })
let em = null
try { em = JSON.parse(String(r.stdout).trim().split('\n').pop()) } catch (e) { em = null }
ok(em !== null, `missing-path: parsowalny JSON (stderr: ${String(r.stderr).slice(0, 120)})`)
if (em) {
  ok(em.regime === null, 'missing-path: regime = null')
  ok(em.b === null || em.b.pct_above_ema200_1d === null, 'missing-path: breadth null')
  ok(em.b === null || !!em.b.missing_reason, 'missing-path: breadth missing_reason')
  ok(em.missing > 0, 'missing-path: missing[] niepuste')
  ok((em.engines || []).every((st) => st === 'brak danych'), 'missing-path: wszystkie silniki "brak danych"')
  ok(Array.isArray(em.sources) && em.sources.length === 5 && em.sources.every((st) => st === 'brak danych'),
    `missing-path: 5 zrodel "brak danych" (${JSON.stringify(em.sources)})`)
}

// --- 5. GEX STALE (symulacja): snapshot sprzed 48 h => sources.gex.status = 'stale'
// Karta t_e29ce620, DoD: "test symulujacy stale (> 6 h / fallback: true)".
const gexTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gex-stale-'))
const gexLiveDir = path.join(gexTmp, 'gex_live')
fs.mkdirSync(gexLiveDir, { recursive: true })
const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString()
fs.writeFileSync(path.join(gexLiveDir, 'latest.json'), JSON.stringify({
  BTC: { asset: 'BTC', spot: 60000, instrumentow: 700, netGamma: -116060735.79, callGamma: 1, putGamma: -2,
         bias: 'BEARISH', timestamp: oldIso, source: 'Deribit (live)', fallback: false },
  ETH: { asset: 'ETH', spot: 1600, instrumentow: 600, netGamma: -7914631.31, callGamma: 1, putGamma: -2,
         bias: 'BEARISH', timestamp: oldIso, source: 'Deribit (live)', fallback: false },
}))
fs.writeFileSync(path.join(gexLiveDir, 'status.json'), JSON.stringify({
  status: 'ok', last_start: oldIso, last_ok: oldIso, last_error: null, duration_s: 1.2, instrumentow: 1300,
}))
const rStale = spawnSync(process.execPath, ['--input-type=module', '-e', `
  import { buildState } from ${JSON.stringify(STATE_ROUTES)}
  const s = buildState()
  const g = (s.sources || []).find((x) => x.name === 'gex')
  console.log(JSON.stringify({ status: g && g.status, is_stale: g && g.is_stale, age_hours: g && g.age_hours,
    note: g && g.note, stale_arr: (s.stale || []).map((x) => x.field), missing: (s.missing || []).map((x) => x.field) }))
`], { env: { ...process.env, DATA_DIR: gexTmp, HL_ROOT: gexTmp, UPDATE_STATUS_PATH: path.join(gexTmp, 'brak.json') }, encoding: 'utf8' })
let gs = null
try { gs = JSON.parse(String(rStale.stdout).trim().split('\n').pop()) } catch (e) { gs = null }
ok(gs !== null, `gex-stale: parsowalny JSON (stderr: ${String(rStale.stderr).slice(0, 120)})`)
if (gs) {
  ok(gs.status === 'stale', `gex-stale: status = stale (jest ${gs.status})`)
  ok(gs.is_stale === true, 'gex-stale: is_stale = true')
  ok(gs.age_hours != null && gs.age_hours > 47 && gs.age_hours < 49, `gex-stale: age_hours ~48 (jest ${gs.age_hours})`)
  ok(/starsze|stale/i.test(String(gs.note)), `gex-stale: note wyjasnia powod (${gs.note})`)
  ok((gs.stale_arr || []).includes('sources.gex'), 'gex-stale: stale[] zawiera sources.gex')
  ok(!(gs.missing || []).includes('sources.gex'), 'gex-stale: stare dane NIE sa raportowane jako brak danych')
}

// --- 5b. GEX FALLBACK (symulacja): fallback=true ze swieza data => nadal stale
fs.writeFileSync(path.join(gexLiveDir, 'latest.json'), JSON.stringify({
  BTC: { asset: 'BTC', netGamma: 1, bias: 'BULLISH', timestamp: new Date().toISOString(), source: 'GexHistory', fallback: true },
  ETH: { asset: 'ETH', netGamma: 1, bias: 'BULLISH', timestamp: new Date().toISOString(), source: 'GexHistory', fallback: true },
}))
const rFb = spawnSync(process.execPath, ['--input-type=module', '-e', `
  import { buildState } from ${JSON.stringify(STATE_ROUTES)}
  const s = buildState()
  const g = (s.sources || []).find((x) => x.name === 'gex')
  console.log(JSON.stringify({ status: g && g.status, is_stale: g && g.is_stale, note: g && g.note, age_hours: g && g.age_hours }))
`], { env: { ...process.env, DATA_DIR: gexTmp, HL_ROOT: gexTmp, UPDATE_STATUS_PATH: path.join(gexTmp, 'brak.json') }, encoding: 'utf8' })
let gf = null
try { gf = JSON.parse(String(rFb.stdout).trim().split('\n').pop()) } catch (e) { gf = null }
ok(gf !== null, 'gex-fallback: parsowalny JSON')
if (gf) {
  ok(gf.status === 'stale', `gex-fallback: fallback=true => status stale mimo swiezej daty (jest ${gf.status})`)
  ok(gf.is_stale === true, 'gex-fallback: is_stale = true')
  ok(/fallback/i.test(String(gf.note)), `gex-fallback: note wspomina fallback (${gf.note})`)
}
try { fs.rmSync(gexTmp, { recursive: true, force: true }) } catch (e) {}

// --- 6. JOURNAL CRON (karta t_ca1693c8): jobs[] z para start/end + last_exit/last_dur_s
ok(Array.isArray(s.jobs), 'jobs[]: tablica')
ok(Array.isArray(s.errors), 'state.errors: tablica (NIGDY null)')
ok(!!s.journal && typeof s.journal === 'object' && !!s.journal.path, 'state.journal: sekcja z path')
const J = s.jobs || []
ok(J.length >= 10, `jobs[]: min 10 jobow (jest ${J.length})`)
const REQUIRED_JOBS = ['collect_incremental', 'run_update_all', 'ichimoku_rsi', 'bollinger_confirm',
  'forward_lilben', 'forward_3h', 'triage', 'run_observations', 'liq_levels', 'gex_live_job']
for (const n of REQUIRED_JOBS) ok(J.some((j) => j.name === n), `jobs[]: obecny ${n}`)
for (const j of J) {
  ok(['ok', 'stale', 'error', 'archived', 'brak danych'].includes(j.status), `job ${j.name}: status ${j.status}`)
  ok('last_exit' in j && (j.last_exit === null || j.last_exit === 0 || j.last_exit === 1),
    `job ${j.name}: last_exit 0/1/null (jest ${JSON.stringify(j.last_exit)})`)
  ok('last_dur_s' in j, `job ${j.name}: pole last_dur_s`)
  ok('last_end' in j && 'last_start' in j, `job ${j.name}: pola last_start/last_end`)
  ok(j.interval_min == null || j.interval_min > 0, `job ${j.name}: interval_min > 0`)
  if (['error', 'stale', 'brak danych'].includes(j.status)) ok(!!j.reason, `job ${j.name}: status ${j.status} => reason`)
  if (j.status === 'ok') ok(j.last_exit === 0 && j.age_min != null, `job ${j.name}: ok => last_exit 0 + age_min`)
}
// kazdy silnik MUSI miec last_exit/last_dur_s i NUMERYCZNE errors (kontrakt karty)
for (const e of s.engines || []) {
  ok('last_exit' in e && 'last_dur_s' in e, `engine ${e.name}: pola last_exit/last_dur_s`)
  ok(typeof e.errors === 'number', `engine ${e.name}: errors liczba, nie null (jest ${JSON.stringify(e.errors)})`)
  ok(!!e.job, `engine ${e.name}: przypisany job cron (${e.job})`)
}
// brak wpisu `end` starszy niz 2x interwal => NIE moze byc 'ok'
for (const j of J) {
  if (j.status === 'ok' && j.age_min != null && j.interval_min) {
    ok(j.age_min <= j.interval_min * 2, `job ${j.name}: ok => age ${j.age_min} <= 2x ${j.interval_min}`)
  }
  if (j.status === 'stale') ok(j.last_exit === 0 || j.last_end == null, `job ${j.name}: stale => brak swiezego end`)
}

// --- 6a. SYMULACJA (DoD): job z `exit 1` MUSI pojawic sie jako blad w /api/v1/state
// Journal w tmp + rejestr dodatkowy (jobs_extra.json) — kod produkcyjny, dane sfalszowane.
const jTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-journal-'))
const jDir = path.join(jTmp, 'cron_log')
fs.mkdirSync(jDir, { recursive: true })
const nowS = Date.now()
const jline = (job, event, agoMin, extra = {}) => JSON.stringify({
  job, event, ts: new Date(nowS - agoMin * 60000).toISOString(), ts_ms: nowS - agoMin * 60000,
  run_id: `sim-${job}-${event}`, exit: extra.exit ?? null, rc: extra.rc ?? null,
  dur_s: extra.dur_s ?? null, rows: extra.rows ?? null, skipped: extra.skipped ?? null,
  note: extra.note ?? null, pid: 1, host: 'selftest',
})
fs.writeFileSync(path.join(jDir, 'journal.jsonl'), [
  jline('ichimoku_rsi', 'start', 3), jline('ichimoku_rsi', 'end', 2, { exit: 1, rc: 1, dur_s: 2.5, note: 'Traceback: boom' }),
  jline('gex_live_job', 'start', 3), jline('gex_live_job', 'end', 2, { exit: 0, rc: 0, dur_s: 1.1, rows: 1300 }),
  jline('cron_selftest_fail', 'start', 1), jline('cron_selftest_fail', 'end', 0, { exit: 1, rc: 1, dur_s: 0.2 }),
].join('\n') + '\n')
fs.writeFileSync(path.join(jDir, 'jobs_extra.json'),
  JSON.stringify([{ name: 'cron_selftest_fail', label: 'TEST zepsuty job', interval_min: 1, cron: '* * * * *' }]))
const rJ = spawnSync(process.execPath, ['--input-type=module', '-e', `
  import { buildState } from ${JSON.stringify(STATE_ROUTES)}
  const s = buildState()
  const jobs = Object.fromEntries((s.jobs || []).map((j) => [j.name, j]))
  const e = (s.engines || []).find((x) => x.name === 'ichimoku_rsi')
  console.log(JSON.stringify({
    journal_path: s.journal && s.journal.path,
    fail: jobs.cron_selftest_fail || null,
    ok_job: jobs.gex_live_job || null,
    ichi: e ? { status: e.status, last_exit: e.last_exit, errors: e.errors, errors_source: e.errors_source } : null,
    errors: (s.errors || []).map((x) => x.field),
    gaps: (s.gaps || []).map((g) => g.kind),
  }))
`], { env: { ...process.env, CRON_LOG_DIR: jDir }, encoding: 'utf8' })
let sj = null
try { sj = JSON.parse(String(rJ.stdout).trim().split('\n').pop()) } catch (e) { sj = null }
ok(sj !== null, `journal-sim: parsowalny JSON (stderr: ${String(rJ.stderr).slice(0, 200)})`)
if (sj) {
  ok(String(sj.journal_path || '').includes('cron-journal-'), `journal-sim: state czyta journal z CRON_LOG_DIR (${sj.journal_path})`)
  ok(!!sj.fail, 'journal-sim: jobs_extra.json zarejestrowal joba testowego')
  if (sj.fail) {
    ok(sj.fail.status === 'error', `journal-sim: zepsuty job => status error (jest ${sj.fail.status})`)
    ok(sj.fail.last_exit === 1, `journal-sim: zepsuty job => last_exit 1 (jest ${sj.fail.last_exit})`)
    ok(typeof sj.fail.last_dur_s === 'number', 'journal-sim: zepsuty job => last_dur_s policzone')
  }
  if (sj.ok_job) {
    ok(sj.ok_job.status === 'ok', `journal-sim: zdrowy job => status ok (jest ${sj.ok_job.status})`)
    ok(sj.ok_job.rows === 1300, `journal-sim: zdrowy job => rows z journalu (${sj.ok_job.rows})`)
  }
  ok((sj.errors || []).includes('jobs.cron_selftest_fail'), `journal-sim: errors[] zawiera jobs.cron_selftest_fail (${JSON.stringify(sj.errors)})`)
  ok((sj.gaps || []).includes('job_failed'), 'journal-sim: gaps[] zawiera job_failed')
  // silnik z exit=1 => status error + errors>0 (tylko gdy baza silnika istnieje)
  const ichiDb = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'ichimoku_rsi/ichimoku_rsi.sqlite')
  if (fs.existsSync(ichiDb)) {
    ok(!!sj.ichi && sj.ichi.status === 'error', `journal-sim: silnik z exit=1 => status error (jest ${sj.ichi && sj.ichi.status})`)
    ok(!!sj.ichi && sj.ichi.last_exit === 1, 'journal-sim: silnik => last_exit 1')
    ok(!!sj.ichi && typeof sj.ichi.errors === 'number' && sj.ichi.errors > 0, `journal-sim: silnik => errors > 0 (${sj.ichi && sj.ichi.errors})`)
  }
}
try { fs.rmSync(jTmp, { recursive: true, force: true }) } catch (e) {}

// --- wynik
const total = pass + fails.length
console.log(`\n=== state selftest: ${pass}/${total} PASS, ${fails.length} FAIL`)
for (const f of fails) console.log('  FAIL:', f)
process.exit(fails.length ? 1 : 0)
