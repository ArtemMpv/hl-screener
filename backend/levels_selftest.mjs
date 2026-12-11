/**
 * levels_selftest.mjs — bramka modułu `/api/v1/levels` (karta t_9d29ffc9)
 *
 * Sprawdza KONTRAKT i BEZPIECZEŃSTWO PÓL. Nie dotyka produkcji:
 *   - fixture w katalogu tymczasowym (2 tokeny, jeden z `Y: null`, jeden k-PEPE),
 *   - prawdziwy `/root/data/levels/levels.json` tylko do ODCZYTU (jeśli istnieje).
 *
 * Uruchomienie:  node backend/levels_selftest.mjs
 * Kod wyjścia 1 przy dowolnym FAIL.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { buildLevelsPayload, setupLevelsRoutes, FORBIDDEN_FIELDS } from './levelsRoutes.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

let pass = 0
const fails = []
function check(name, cond, detail) {
  if (cond) { pass++; return true }
  fails.push(`${name}${detail ? ` — ${detail}` : ''}`)
  return false
}

/* ─────────────── fixture (kształt 1:1 z /root/data/levels/levels.json) ─────────────── */
const period = (pos, atr) => ({
  open: 100, high: 120, low: 80, close: 101,
  pos_in_range: pos, dist_open_pct: 0.01, dist_open_atr: atr,
  bucket_start: '2026-11-29T00:00:00Z', bucket_candles: 1,
  // pole "brudne" — musi zostać ODRZUCONE przez whitelistę:
  score: 999, tier: 'T2',
})
const pivot = (kind, price, touches, distAtrTf) => ({
  kind, price, touches,
  ts_utc: '2026-11-26T00:00:00Z',
  age_bars: 34,
  last_touch_utc: '2026-11-27T12:00:00Z',
  dist_pct: -0.02,
  dist_atr_tf: distAtrTf,
  dist_atr_1d: -0.56,
  atr14_tf: 835.2,
  signal: 'BUY', // musi zostać odrzucone
})

const FIXTURE = {
  generated_utc: '2026-11-30T09:55:00Z',
  source: 'fixture',
  price_definition: 'close ostatniej ZAMKNIETEJ swiecy 1d',
  as_of: '2026-11-30T00:00:00Z',
  atr_definition: 'ATR14 Wildera (1d)',
  definitions: { pos_in_range: '(price - P_low) / (P_high - P_low)' },
  pivot_definitions: { role: 'PIVOT = POZIOM ODNIESIENIA' },
  pivot_summary: { '1d': 2, '3h': 2, n_tokens_1d: 2, n_tokens_3h: 2 },
  n_tokens: 2,
  tokens: [
    {
      token: 'BTC', price: 60001.0, as_of: '2026-11-30T00:00:00Z',
      D: period(0.63, 0.23), W: period(0.38, -0.43), M: period(0.19, -6.05),
      Q: period(0.15, -8.15), Y: period(0.11, -9.54),
      pivots: {
        '3h': [pivot('high', 61643, 5, -1.97), pivot('low', 58735, 0, 1.51)],
        '1d': [pivot('high', 65475, 8, -1.89), pivot('low', 55170, 0, 1.66)],
      },
      score: 42, tier: 'T2', direction: 'LONG', signal: 'BUY',
    },
    {
      // k-token z MAŁYM "k" — pisownia kanoniczna musi przetrwać
      token: 'kPEPE', price: 0.0000123, as_of: '2026-11-30T00:00:00Z',
      D: period(0.5, 0.1), W: period(0.4, -0.2), M: period(0.3, -1.2),
      Q: period(0.2, -2.0), Y: null, // 26 tokenów w produkcji ma Y = null
      pivots: { '3h': [pivot('high', 0.0000125, 3, -0.5)], '1d': [] },
    },
  ],
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'levels_selftest_'))
const FIXTURE_PATH = path.join(TMP, 'levels.json')
fs.writeFileSync(FIXTURE_PATH, JSON.stringify(FIXTURE))

/* ─────────────── stub expressa ─────────────── */
function stubApp() {
  const routes = new Map()
  return {
    get(paths, fn) {
      for (const p of (Array.isArray(paths) ? paths : [paths])) routes.set(p, fn)
    },
    _call(urlPath, query = {}) {
      const fn = routes.get(urlPath)
      if (!fn) throw new Error(`brak trasy ${urlPath}`)
      let status = 200
      let body = null
      const res = {
        set() { return res },
        status(s) { status = s; return res },
        json(b) { body = b; return res },
      }
      fn({ query }, res)
      return { status, body }
    },
  }
}

const app = stubApp()
setupLevelsRoutes(app, { levelsPath: FIXTURE_PATH })
const GET = (q) => app._call('/api/v1/levels', q)

/** Rekurencyjne szukanie zakazanych pól w odpowiedzi API. */
function forbiddenPaths(obj, base = '', hits = []) {
  if (obj == null || typeof obj !== 'object') return hits
  for (const [k, v] of Object.entries(obj)) {
    const here = base ? `${base}.${k}` : k
    if (FORBIDDEN_FIELDS.includes(k)) hits.push(here)
    forbiddenPaths(v, here, hits)
  }
  return hits
}

/* ─────────────── 1. kontrakt ─────────────── */
const r1 = GET({})
const b1 = r1.body
check('1 status 200', r1.status === 200, `status=${r1.status}`)
check('2 schema_version = 1.0', b1.schema_version === '1.0', String(b1.schema_version))
check('3 as_of', b1.as_of === '2026-11-30T00:00:00Z', String(b1.as_of))
check('4 price_definition', typeof b1.price_definition === 'string' && b1.price_definition.length > 0)
check('4b as_of = ISO z wpisow tokenow', /^\d{4}-\d{2}-\d{2}T/.test(String(b1.as_of)), String(b1.as_of))
check('4c as_of_definition zachowany', typeof b1.as_of_definition === 'string' && b1.as_of_definition.length > 0)
check('4d as_of_variants = 0 (jeden przebieg)', b1.as_of_variants === 0, String(b1.as_of_variants))
check('5 levels dict (klucz = token)', !!b1.levels && !!b1.levels.BTC && !!b1.levels.kPEPE,
  Object.keys(b1.levels || {}).join(','))
check('6 levels[TOKEN] ma price,D,W,M,Q,Y', ['price', 'D', 'W', 'M', 'Q', 'Y'].every(k => k in b1.levels.BTC),
  Object.keys(b1.levels.BTC || {}).join(','))
check('7 pivots dict z 1d i 3h', Array.isArray(b1.pivots.BTC['1d']) && Array.isArray(b1.pivots.BTC['3h']))
check('8 pivot ma kind/price/touches/last_touch_utc/dist_atr_tf',
  ['kind', 'price', 'touches', 'last_touch_utc', 'dist_atr_tf'].every(k => k in b1.pivots.BTC['1d'][0]),
  Object.keys(b1.pivots.BTC['1d'][0]).join(','))
check('9 pivot_summary z 1d/3h', b1.pivot_summary && b1.pivot_summary['1d'] === 2 && b1.pivot_summary['3h'] === 2)

/* ─────────────── 2. Y = null NIE jest zerem ─────────────── */
check('10 Y null zostaje null', b1.levels.kPEPE.Y === null, JSON.stringify(b1.levels.kPEPE.Y))
check('11 Y null nie jest zerem ani obiektem z danymi',
  b1.levels.kPEPE.Y !== 0 && !(b1.levels.kPEPE.Y && typeof b1.levels.kPEPE.Y === 'object'),
  JSON.stringify(b1.levels.kPEPE.Y))
check('12 Y obecny dla BTC', b1.levels.BTC.Y && b1.levels.BTC.Y.pos_in_range === 0.11)

/* ─────────────── 3. bezpieczeństwo pól ─────────────── */
const hits = forbiddenPaths(b1)
check('13 brak pól score/tier/signal/direction (rekurencyjnie)', hits.length === 0, hits.join(', '))
check('14 whitelist odrzuca obce pola okresu', !('score' in b1.levels.BTC.D) && !('tier' in b1.levels.BTC.D),
  Object.keys(b1.levels.BTC.D).join(','))
check('15 whitelist odrzuca obce pola pivotu', !('signal' in b1.pivots.BTC['1d'][0]),
  Object.keys(b1.pivots.BTC['1d'][0]).join(','))

/* ─────────────── 4. filtry ─────────────── */
const r2 = GET({ tokens: 'BTC,kPEPE' })
check('16 ?tokens=BTC,kPEPE → 2 tokeny', r2.body.n_tokens === 2 && !!r2.body.levels.BTC && !!r2.body.levels.kPEPE,
  `n=${r2.body.n_tokens}`)
check('17 filtr nie gubi k-tokena', !!r2.body.levels.kPEPE)

const r3 = GET({ tokens: 'kpepe' })
check('18 ?tokens=kpepe (małe litery) → trafia w kPEPE, klucz kanoniczny', !!r3.body.levels.kPEPE && !r3.body.levels.kpepe,
  Object.keys(r3.body.levels).join(','))

const r4 = GET({ tokens: 'BTC,NIEISTNIEJE' })
check('19 nieznany token → missing_tokens, bez zmyslonych danych',
  r4.body.missing_tokens.includes('NIEISTNIEJE') && r4.body.n_tokens === 1,
  JSON.stringify(r4.body.missing_tokens))

const r5 = GET({ tf: '3h' })
check('20 ?tf=3h → tylko pivoty 3h', Array.isArray(r5.body.pivots.BTC['3h']) && !('1d' in r5.body.pivots.BTC),
  Object.keys(r5.body.pivots.BTC).join(','))

const r6 = GET({ tf: '1d' })
check('21 ?tf=1d → tylko pivoty 1d', Array.isArray(r6.body.pivots.BTC['1d']) && !('3h' in r6.body.pivots.BTC))

const r7 = GET({ tf: '4h' })
check('22 ?tf=4h → 400 bad_tf', r7.status === 400 && r7.body.error === 'bad_tf', `status=${r7.status}`)

/* ─────────────── 5. brak pliku => jawny powód, nie 500 ─────────────── */
const appMissing = stubApp()
setupLevelsRoutes(appMissing, { levelsPath: path.join(TMP, 'nie_ma.json') })
const r8 = appMissing._call('/api/v1/levels', {})
check('23 brak pliku → 200 + missing_reason', r8.status === 200 && !!r8.body.missing_reason && r8.body.n_tokens === 0,
  `status=${r8.status} reason=${r8.body.missing_reason}`)

/* ─────────────── 6. prawdziwy plik produkcyjny (tylko odczyt) ─────────────── */
const REAL = process.env.LEVELS_JSON || path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'levels', 'levels.json')
if (fs.existsSync(REAL)) {
  const raw = JSON.parse(fs.readFileSync(REAL, 'utf-8'))
  const real = buildLevelsPayload(raw, {})
  check('24 real: 179 tokenów', real.n_tokens === 179, `n=${real.n_tokens}`)
  const yNull = Object.values(real.levels).filter(v => v.Y === null).length
  check('25 real: dokladnie 26 tokenow z Y = null', yNull === 26, `n=${yNull}`)
  const ids = Object.keys(real.levels).filter(k => /^k[A-Z]/.test(k))
  check('26 real: k-tokeny zachowuja male "k"', ids.length >= 1 && real.levels.kPEPE !== undefined, ids.join(','))
  const allTfs = Object.values(real.pivots).every(p => Array.isArray(p['1d']) && Array.isArray(p['3h']))
  check('27 real: kazdy token ma pivoty 1d i 3h', allTfs)
  const maxPiv = Math.max(...Object.values(real.pivots).map(p => Math.max(p['1d'].length, p['3h'].length)))
  check('28 real: max 12 pivotow na TF', maxPiv <= 12, `max=${maxPiv}`)
  const rh = forbiddenPaths(real)
  check('29 real: zadnych pol score/tier/signal/direction', rh.length === 0, rh.slice(0, 5).join(', '))
  const posOk = Object.values(real.levels).every(v => ['D', 'W', 'M', 'Q'].every(k => v[k] && typeof v[k].pos_in_range === 'number'))
  check('30 real: D/W/M/Q maja pos_in_range (Y moze byc null)', posOk)
} else {
  check('24-30 real file obecny', false, `brak ${REAL} — uruchom na VPS`)
}

/* ─────────────── wynik ─────────────── */
fs.rmSync(TMP, { recursive: true, force: true })
const total = pass + fails.length
console.log(`\nlevels_selftest: ${pass}/${total} PASS`)
if (fails.length) {
  console.log('FAIL:')
  for (const f of fails) console.log(` - ${f}`)
  process.exit(1)
}
console.log('OK — kontrakt /api/v1/levels + zakaz pol score/signal')
