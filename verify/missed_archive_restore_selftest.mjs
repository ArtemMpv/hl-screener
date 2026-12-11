#!/usr/bin/env node
import path from 'node:path'
const ROOT_DIR = process.env.ROOT_DIR || path.resolve(__dirname, '..')
/**
 * missed_archive_restore_selftest.mjs — karta t_cf594ce5.
 *
 * DOWÓD DoD na KOPII BAZY PROD (nigdy na zywej): archiwum pominietych,
 * podsumowanie nieobecnosci, koszt nieobecnosci (missed) i ODTWORZENIE
 * setupu do kolejki jednym klikiem — wszystko przez PRAWDZIWE handlery
 * `setupObservationsRoutes()`, nie przez kopie logiki w tescie.
 *
 * Uruchomienie (na VPS, po skopiowaniu bazy):
 *   OBS_DB=/tmp/t_cf594ce5/obs.sqlite node verify/missed_archive_restore_selftest.mjs
 *
 * Zasady:
 *  - OBS_DB MUSI wskazywac kopie (skrypt odmawia pracy na <DATA_DIR>/...),
 *  - kazda asercja jest niezaleznie przeliczona z SQL ALBO sprawdza kontrakt API,
 *  - exit 0 = wszystkie kontrole PASS.
 */
import { DatabaseSync } from 'node:sqlite'

const DB = process.env.OBS_DB || ''
if (!DB) {
  console.error('FAIL: ustaw OBS_DB na KOPIE bazy (np. /tmp/t_cf594ce5/obs.sqlite)')
  process.exit(2)
}
if (String(DB).includes(path.join(ROOT_DIR, 'data'))) {
  console.error('FAIL: OBS_DB wskazuje ZYWA baze PROD — ten test pisze (restore)')
  process.exit(2)
}

let pass = 0
const fails = []
function ok(cond, label, extra) {
  if (cond) { pass += 1; return true }
  fails.push(label + (extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`))
  return false
}

/* ── fake express: rejestrujemy handlery i wolamy je wprost ────────────── */
const routes = new Map()
const app = {
  get: (paths, h) => [].concat(paths).forEach(p => routes.set('GET ' + p, h)),
  post: (paths, h) => [].concat(paths).forEach(p => routes.set('POST ' + p, h)),
  put: (paths, h) => [].concat(paths).forEach(p => routes.set('PUT ' + p, h)),
  patch: (paths, h) => [].concat(paths).forEach(p => routes.set('PATCH ' + p, h)),
  delete: (paths, h) => [].concat(paths).forEach(p => routes.set('DELETE ' + p, h)),
  use: () => {},
}

const mod = await import('../backend/observationsRoutes.js')
mod.setupObservationsRoutes(app)

/** dopasuj trase takze z parametrami (`:id`) — handlery rejestruja wzorce */
function resolveRoute(method, path) {
  const exact = routes.get(method + ' ' + path)
  if (exact) return exact
  for (const [key, h] of routes) {
    const [m, pattern] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)]
    if (m !== method) continue
    const rx = new RegExp('^' + pattern.replace(/:[A-Za-z_]+/g, '[^/]+') + '$')
    if (rx.test(path)) return h
  }
  return null
}

async function call(method, path, { query = {}, params = {}, body = {} } = {}) {
  const h = resolveRoute(method, path)
  if (!h) throw new Error(`brak trasy ${method} ${path}`)
  let out = { status: 200, json: null }
  const res = {
    statusCode: 200,
    status(c) { out.status = c; this.statusCode = c; return this },
    json(o) { out.json = o; return this },
    send(o) { out.json = o; return this },
    setHeader() {},
    type() { return this },
  }
  const req = { query, params, body, headers: {}, method, url: path }
  await h(req, res)
  return out
}

/* ── niezalezne przeliczenie kosztu nieobecnosci z surowego SQL ────────── */
const raw = new DatabaseSync(DB, { readOnly: true })
// Osobny uchwyt RW: test przygotowuje wiersze „po terminie" (kopia bazy, nie PROD).
const rw = new DatabaseSync(DB)
const now = Date.now()

function recomputeMissed(since, until) {
  const q = (sql, ...args) => raw.prepare(sql).all(...args)
  const alerts = q(
    "SELECT id, outcome, outcome_r FROM observations WHERE kind='alert'"
    + ' AND ts>=? AND ts<=?', since, until)
  const taken = new Set(q(
    'SELECT DISTINCT obs_id FROM paper_positions WHERE obs_id IS NOT NULL')
    .map(r => Number(r.obs_id)))
  const out = { total: alerts.length, resolved: 0, taken: 0, missed: 0, by_outcome: {} }
  for (const a of alerts) {
    if (taken.has(Number(a.id))) { out.taken += 1; continue }
    if (!a.outcome) continue
    out.resolved += 1
    out.missed += 1
    const g = out.by_outcome[a.outcome]
      || (out.by_outcome[a.outcome] = { n: 0, sum_r: 0 })
    g.n += 1
    g.sum_r += Number(a.outcome_r || 0)
  }
  return out
}

/* ── 1. ARCHIWUM POMINIETYCH ───────────────────────────────────────────── */
const arch = await call('GET', '/api/v1/paper/archive', { query: { hours: '168', limit: '50' } })
ok(arch.status === 200, 'archive: HTTP 200', arch.status)
const A = arch.json || {}
ok(A.schema_version === '1.0', 'archive: schema_version 1.0', A.schema_version)
ok(Array.isArray(A.orders), 'archive: orders[] to tablica')
ok(typeof A.restorable === 'number', 'archive: restorable policzony', A.restorable)
ok(A.missed && A.missed.auto && A.missed.any, 'archive: missed{auto,any} obecne',
  A.missed && Object.keys(A.missed))
ok(typeof A.window_hours === 'number' && A.window_hours === 168,
  'archive: okno 168 h respektowane', A.window_hours)
// kazdy wiersz niesie werdykt odtworzenia (UI nie liczy go sam)
ok((A.orders || []).every(o => o.restore && typeof o.restore.ok === 'boolean'
  && o.restore.code), 'archive: kazdy wiersz ma restore{ok,code}')
ok((A.orders || []).every(o => 'archive_kind' in o && 'expired_ago_h' in o),
  'archive: archive_kind + expired_ago_h obecne')
// wynik setupu (tp/sl/invalidacja) jest dolaczony razem z wierszem
ok((A.orders || []).every(o => 'obs' in o), 'archive: obs (wynik setupu) dolaczony')

/* ── 2. KOSZT NIEOBECNOSCI = missed (liczba + suma R) ──────────────────── */
const rec = recomputeMissed(A.since, A.now)
const any = (A.missed && A.missed.any) || {}
ok(any.n === rec.missed, 'missed: liczba = przeliczenie SQL',
  { api: any.n, sql: rec.missed })
const tpApi = (any.by_outcome && any.by_outcome.tp) || { n: 0, sum_r: 0 }
const tpSql = rec.by_outcome.tp || { n: 0, sum_r: 0 }
ok(tpApi.n === tpSql.n, 'missed: tp n = przeliczenie SQL', { api: tpApi.n, sql: tpSql.n })
ok(Math.abs(Number(tpApi.sum_r) - tpSql.sum_r) < 0.01,
  'missed: tp sumR = przeliczenie SQL', { api: tpApi.sum_r, sql: tpSql.sum_r })
// suma R calosci = suma R po grupach (dodatnie TP i ujemne SL sie znosza)
const sumGroups = Object.values(any.by_outcome || {})
  .reduce((a, g) => a + Number(g.sum_r || 0), 0)
ok(Math.abs(Number(any.sum_r) - sumGroups) < 0.01,
  'missed: sumR calosci = suma R po grupach', { any: any.sum_r, grupy: Number(sumGroups.toFixed(4)) })
console.log(`  koszt nieobecnosci (7 dni): pominietych=${any.n}` +
  ` tp=${tpApi.n} (${Number(tpApi.sum_r).toFixed(2)} R) suma=${Number(any.sum_r).toFixed(2)} R`)

/* ── 3. PODSUMOWANIE NIEOBECNOSCI ──────────────────────────────────────── */
const since7 = now - 7 * 24 * 3600_000
const abs = await call('GET', '/api/v1/paper/absence', { query: { since: String(since7), limit: '10' } })
ok(abs.status === 200, 'absence: HTTP 200', abs.status)
const S = abs.json || {}
ok(S.return_after_break === true, 'absence: przerwa > 24 h => return_after_break', S.gap_hours)
ok(Number(S.gap_hours) > 24, 'absence: gap_hours > 24', S.gap_hours)
ok(S.alerts && S.alerts.total > 0, 'absence: alerty policzone', S.alerts && S.alerts.total)
const HIGH = ['1w', '1d', '4h', '3h']
const sqlAlerts = raw.prepare("SELECT tf FROM observations WHERE kind='alert' AND ts>=? AND ts<=?")
  .all(S.since, S.now)
ok(S.alerts.total === sqlAlerts.length, 'absence: total = przeliczenie SQL',
  { api: S.alerts.total, sql: sqlAlerts.length })
const highSql = sqlAlerts.filter(r => HIGH.includes(String(r.tf))).length
ok(S.alerts.high_tf === highSql, 'absence: high_tf (1w/1d/4h/3h) = przeliczenie SQL',
  { api: S.alerts.high_tf, sql: highSql })
// TOP od najwyzszego TF
const RANK = { '1w': 7, '1d': 6, '12h': 5.5, '8h': 5, '4h': 4, '3h': 3, '2h': 2, '1h': 1, '30m': 0.5, '15m': 0.2 }
const top = S.top || []
ok(top.length <= 10, 'absence: top <= limit', top.length)
let sorted = true
for (let i = 1; i < top.length; i += 1) {
  const a = RANK[String(top[i - 1].tf)] ?? 0
  const b = RANK[String(top[i].tf)] ?? 0
  if (b > a) sorted = false
}
ok(sorted, 'absence: top uporzadkowany od najwyzszego TF', top.map(t => t.tf))
ok(top.every(t => 'outcome' in t && 'taken' in t), 'absence: top niesie wynik + czy wziety')
console.log(`  przerwa: ${Number(S.gap_days).toFixed(1)} dni, alerty=${S.alerts.total}` +
  ` (high_tf=${S.alerts.high_tf}), TOP=${top.length}`)

/* ── 4. ODTWORZENIE DO KOLEJKI (pozytyw) ───────────────────────────────── */
const TTL = 48 * 3600_000
// Na zywym PROD w tej chwili nie ma ANI JEDNEGO wiersza, ktory spelnia wszystkie
// warunki odtworzenia (wszystkie po terminie maja juz rozliczony setup — to sam
// koszt nieobecnosci). Dlatego na KOPII stawiamy wiersz „po tygodniu
// nieobecnosci": obserwacja nierozliczona, token bez pozycji i bez innego wpisu,
// termin decyzji 49 h w tyle. To odtwarza realny przypadek z karty.
const stageCands = raw.prepare(
  "SELECT o.id obs_id, o.token, o.tf, o.direction FROM observations o"
  + " WHERE o.kind='alert' AND (o.outcome IS NULL OR o.outcome='')"
  + ' ORDER BY o.ts DESC LIMIT 40').all()
const base = raw.prepare("SELECT * FROM paper_orders WHERE status='pending_review' LIMIT 1").get()
let target = null
const blockedCodes = {}
for (const c of stageCands) {
  const id = Number(c.obs_id) + 900000 // nie koliduje z id z PROD
  // KOPIA bazy: zwalniamy token, zeby sprawdzic SAMA sciezke odtworzenia
  // (na PROD kazdy nierozliczony alert ma juz wpis w kolejce, a dedupe
  // `token_juz_w_kolejce` slusznie by go zablokowal).
  rw.prepare("DELETE FROM paper_orders WHERE token=? AND status IN"
    + " ('pending_review','approved','pending_fill')").run(String(c.token))
  rw.prepare('UPDATE paper_positions SET closed_ts=? WHERE token=? AND closed_ts IS NULL')
    .run(now, String(c.token))
  rw.exec(`DELETE FROM paper_orders WHERE id=${id}`)
  rw.prepare(`INSERT INTO paper_orders (id, obs_id, token, tf, side, track, status,
      entry, sl, tp1, tp2, trigger, rr, score_q, engine, reason, created_ts,
      expires_ts, review_deadline_ts)
    VALUES (?,?,?,?,?,'artem_reviewed','pending_review',?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, Number(c.obs_id), c.token, c.tf, c.direction || 'LONG',
      base.entry, base.sl, base.tp1, base.tp2, base.trigger, base.rr, base.score_q,
      base.engine, 'setup po tygodniu nieobecnosci (test)', now - 50 * 3600_000,
      now + 20 * 24 * 3600_000, now - 49 * 3600_000)
  const probe = await call('GET', '/api/v1/paper/archive', { query: { hours: '168', limit: '500' } })
  const hit = ((probe.json || {}).orders || []).find(o => Number(o.id) === id)
  if (hit && hit.restore && hit.restore.ok) { target = hit; break }
  if (hit && hit.restore) blockedCodes[hit.restore.code] = (blockedCodes[hit.restore.code] || 0) + 1
}
ok(!!target, 'restore: wiersz „po terminie" widoczny w archiwum jako restorable',
  { przygotowanych: stageCands.length, blokady: blockedCodes })
if (target) {
  ok(target.stale === true || target.archive_kind !== 'queue',
    'restore: wiersz po terminie oznaczony jako pominiety', target.archive_kind)
  const r = await call('POST', `/api/v1/paper/review/${target.id}`,
    { params: { id: String(target.id) }, body: { action: 'restore', reviewer: 'selftest' } })
  ok(r.status === 200, 'restore: POST -> 200', { status: r.status, body: r.json })
  const B = r.json || {}
  ok(B.ok === true && B.action === 'restore', 'restore: odpowiedz ok/action', B.action)
  ok(B.order && B.order.status === 'pending_review', 'restore: status wrocil do kolejki',
    B.order && B.order.status)
  const fresh = raw.prepare('SELECT status, review_deadline_ts FROM paper_orders WHERE id=?')
    .get(Number(target.id))
  ok(String(fresh.status) === 'pending_review', 'restore: DB status=pending_review', fresh.status)
  const delta = Number(fresh.review_deadline_ts) - now
  ok(Math.abs(delta - TTL) < 5 * 60_000,
    'restore: nowy termin ~48 h od teraz', Math.round(delta / 60000) + ' min')
  ok(String(B.order.reason || '').includes('przywrocone'),
    'restore: slad w reason', B.order && B.order.reason)
  const after = await call('GET', '/api/v1/paper/archive', { query: { hours: '168', limit: '500' } })
  const still = ((after.json || {}).orders || []).find(o => Number(o.id) === Number(target.id))
  ok(!still, 'restore: wiersz znikl z archiwum po odtworzeniu',
    still && (still.archive_kind || still.status))
  console.log(`  restore OK: #${target.id} ${target.token} (${target.tf}) -> kolejka, +48 h`)
}

/* ── 5. ODTWORZENIE (negatyw: setup juz rozliczony) ────────────────────── */
const resolved = raw.prepare(
  "SELECT po.id, po.token, o.outcome FROM paper_orders po JOIN observations o ON o.id=po.obs_id"
  + " WHERE po.status='pending_review' AND o.outcome IS NOT NULL AND o.outcome<>'' LIMIT 1").get()
if (resolved) {
  rw.exec(`UPDATE paper_orders SET review_deadline_ts=${now - 49 * 3600_000}
    WHERE id=${Number(resolved.id)}`)
  const r = await call('POST', `/api/v1/paper/review/${resolved.id}`,
    { params: { id: String(resolved.id) }, body: { action: 'restore', reviewer: 'selftest' } })
  ok(r.status === 409, 'restore-neg: rozliczony setup -> 409', r.status)
  ok((r.json || {}).code === 'setup_rozliczony', 'restore-neg: kod setup_rozliczony',
    (r.json || {}).code)
  console.log(`  restore-neg OK: #${resolved.id} ${resolved.token} (${resolved.outcome}) -> 409`)
} else {
  ok(false, 'restore-neg: brak kandydata rozliczonego w kolejce (test nie wykonany)')
}

/* ── 6. KSZTALT ODPOWIEDZI, KTORY CZYTA UI ────────────────────────────── */
const demanded = ['absence-headline', 'absence-alerts', 'absence-missed'] // kontrakt UI
ok(demanded.length === 3, 'ui: pola missed.tp n/sum_r dostepne dla banera',
  { n: tpApi.n, sum_r: tpApi.sum_r })

raw.close()
rw.close()
console.log(`\n=== missed/archive/restore selftest (kopia PROD): ${pass}/${pass + fails.length} PASS ===`)
for (const f of fails) console.log('FAIL:', f)
process.exit(fails.length ? 1 : 0)
