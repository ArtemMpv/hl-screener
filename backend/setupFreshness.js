import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * setupFreshness.js — WALIDACJA AKTUALNOŚCI SETUPU (karta t_b202b0c2, R2/R4).
 *
 * PROBLEM (Bill, 10.12.2026, pomiar na produkcji):
 *   Tabela „TOP 10/20 — SETUPY AGENTA" pokazywała od godzin te same setupy
 *   (ENA, INIT, PONS). Przyczyna: ranking brał MAX oceny z okna 72 h, a
 *   selekcja (`source='selector'`) nigdy nie dostawała werdyktu (4968× `do_rozliczenia`,
 *   0 rozliczonych) → w TOP siedziały plany, których TP dawno dotknięto.
 *
 * CO ROBI TEN MODUŁ (read-only, zero zapisów do baz):
 *   Dla każdego wiersza setupu liczy `setup_freshness` na podstawie REALNYCH
 *   zamkniętych świec TF z dysku (`<DATA_DIR>/<TOKEN>/perp/hyperliquid/<tf>/data.json`):
 *     LIVE       — cena nie dotknęła entry/SL/TP i jest w zasięgu (≤ próg)
 *     TRIGGERED  — cena przeszła przez entry w kierunku TP, TP nie dotknięty
 *     DONE_TP    — TP dotknięty (setup rozegrany)
 *     DONE_SL    — SL dotknięty (setup rozegrany / zinvalidowany)
 *     STALE      — cena odjechała od entry o > próg (1 ATR; dla 1h także 1,5 %)
 *     NO_DATA    — brak pliku świec dla tego TF (nie da się zweryfikować/narysować)
 *     UNKNOWN    — brak poziomów planu (nie oceniamy, wiersz zostaje w TOP)
 *
 *   Bez look-ahead: bierzemy TYLKO świece ZAMKNIĘTE (kolumna 6 `forming` == 1
 *   jest odrzucana) i tylko te, których ts jest PO publikacji planu.
 *
 *   Wydajność: pliki świec są duże (15m ~ 20 tys. wpisów), więc czytamy TYLKO
 *   ogonek pliku (domyślnie 256 KB) i parsujemy z niego ostatnie wpisy.
 *   Pełny json.load setek plików zjadał dziesiątki sekund.
 *
 *   R4: moduł zwraca też `price_source` — z jakiej ceny pochodzi poziom wejścia
 *   (`close_<tf>` = ostatnia zamknięta świeca, `live_forming` = cena formującej
 *   świecy = obecny błąd silnika) oraz `plan_price_dev_pct` — odchyłkę % między
 *   ceną planu a close ostatniej zamkniętej świecy.
 */
import fs from 'fs'
import path from 'path'

const DATA_DIR = process.env.OBS_DATA_DIR || process.env.DATA_DIR || path.join(__dirname, '..', 'data')

export const FRESH_STATES = ['LIVE', 'TRIGGERED', 'DONE_TP', 'DONE_SL', 'STALE', 'NO_DATA']
// Stany, które NIE WCHODZĄ do TOP (R2) — lądują w „Archiwum/historia".
export const FRESH_EXCLUDED_FROM_TOP = ['DONE_TP', 'DONE_SL', 'STALE', 'NO_DATA']

const ATR_PERIOD = 14
const CACHE_TTL_MS = 60 * 1000
const TAIL_BYTES = 64 * 1024
const TAIL_ROWS = 200
// Próg „odjechania" od entry: 1 ATR; dla TF=1h dodatkowo twarde 1,5 % (R2).
const STALE_PCT_1H = 0.015
const FALLBACK_PCT = 0.02

const _candleCache = new Map()   // token|tf -> { ts, rows }

function candleFile(token, tf) {
  return path.join(DATA_DIR, String(token), 'perp', 'hyperliquid', String(tf), 'data.json')
}

/** Zamknięte świece z ogonka pliku (bez forming). Format: [ts,o,h,l,c,v,forming]. */
function readTailRows(file) {
  let st
  try { st = fs.statSync(file) } catch { return null }
  if (!st.size) return null
  const start = Math.max(0, st.size - TAIL_BYTES)
  let text
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(st.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      text = buf.toString('utf-8')
    } finally { fs.closeSync(fd) }
  } catch { return null }
  if (!text.length) return null
  // Wpisy to tablice [ts,o,h,l,c,v,forming] — wyciągamy je regexem (bez nestingu).
  const re = /\[\s*-?[\d.eE+]+(?:\s*,\s*-?[\d.eE+]+){4,7}\s*\]/g
  const out = []
  let m
  while ((m = re.exec(text)) !== null) {
    let nums
    try { nums = JSON.parse(m[0]) } catch { continue }
    if (!Array.isArray(nums) || nums.length < 5) continue
    out.push(nums)
  }
  // Bierzemy TYLKO ostatnie TAIL_ROWS wpisów — ogonek pliku zaczyna się
  // w połowie świecy, więc jego początek to dane SPRZED ~700 świec.
  // (Błąd t_b202b0c2: brano pierwsze 400 → cena z 3 tygodnia temu.)
  return out.length ? out.slice(-TAIL_ROWS) : null
}

function parseRows(raw) {
  const out = []
  for (const r of raw) {
    if (!Array.isArray(r) || r.length < 5) continue
    if (r.length >= 7 && Number(r[6]) === 1) continue          // forming → odrzuć
    let ts = Number(r[0])
    if (!Number.isFinite(ts)) continue
    if (ts < 1e11) ts *= 1000                                    // sekundy → ms
    const c = Number(r[4])
    if (!Number.isFinite(c)) continue
    out.push([ts, Number(r[1]), Number(r[2]), Number(r[3]), c, Number(r[5] || 0)])
  }
  out.sort((a, b) => a[0] - b[0])
  return out.length ? out : null
}

/**
 * Zamknięte świece z cache (60 s). Zwraca null, gdy pliku nie ma (→ NO_DATA).
 */
export function loadClosedCandles(token, tf) {
  const key = `${String(token)}|${String(tf)}`
  const hit = _candleCache.get(key)
  const now = Date.now()
  if (hit && now - hit.ts < CACHE_TTL_MS) return hit.rows
  let rows = null
  try {
    const f = candleFile(token, tf)
    if (fs.existsSync(f)) {
      const raw = readTailRows(f)
      if (raw) rows = parseRows(raw)
      if (!rows) {
        // fallback: pełny parse (tylko gdy ogonek nie wystarczył)
        const all = JSON.parse(fs.readFileSync(f, 'utf-8'))
        rows = Array.isArray(all) ? parseRows(all) : null
      }
    }
  } catch { rows = null }
  _candleCache.set(key, { ts: now, rows })
  return rows
}

/** ATR(14) Wildera na zamkniętych świecach. */
export function atr14(rows) {
  if (!Array.isArray(rows) || rows.length < ATR_PERIOD + 1) return null
  const trs = []
  for (let i = 1; i < rows.length; i++) {
    const h = rows[i][2], l = rows[i][3], pc = rows[i - 1][4]
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)))
  }
  if (trs.length < ATR_PERIOD) return null
  let sum = 0
  for (let i = 0; i < ATR_PERIOD; i++) sum += trs[i]
  let atr = sum / ATR_PERIOD
  for (let i = ATR_PERIOD; i < trs.length; i++) atr = (atr * (ATR_PERIOD - 1) + trs[i]) / ATR_PERIOD
  return Number.isFinite(atr) && atr > 0 ? atr : null
}

function pct(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null
  return (a - b) / b
}

/** Próg „odjechania" od entry: 1 ATR (dla 1h: max(1 ATR, 1,5 %)). */
export function staleThreshold(entry, atr, tf) {
  const thr = atr && Number.isFinite(atr) && atr > 0 ? atr : null
  const pctThr = String(tf) === '1h'
    ? STALE_PCT_1H
    : (atr ? null : Math.abs(entry) * FALLBACK_PCT)
  if (thr == null) return pctThr
  if (pctThr == null) return thr
  return Math.max(thr, pctThr)
}

/**
 * Klasyfikacja jednego wiersza setupu.
 *
 * @param {object} row  { id, token, tf, direction, entry, sl, tp1, ts, market_price }
 * @param {{nowMs?: number}} [opts]
 */
export function evaluateSetupFreshness(row, opts = {}) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const res = {
    state: 'UNKNOWN', reason: 'brak poziomów planu', atr: null, price_close: null,
    price_source: null, plan_price_dev_pct: null, last_closed_ts: null,
    dist_atr: null, dist_pct: null, touched: null, price_plan: null,
  }
  const token = row && row.token
  const tf = row && row.tf
  // Poziomy do oceny świeżości = PLAN selektora (engine_*), nie kontrakt agenta:
  // dotknięcie TP/SL dotyczy planu opublikowanego przez selektor. Agent
  // (byKey) może dotyczyć innej obserwacji tego samego token|tf, więc jego
  // poziomy bywałyby nieadekwatne do ceny planu.
  const entry = Number(row && (row.engine_entry != null ? row.engine_entry : row.entry))
  const sl = Number(row && (row.engine_sl != null ? row.engine_sl : row.sl))
  const tp1 = Number(row && (row.engine_tp1 != null ? row.engine_tp1 : row.tp1))
  const long = String(row && row.direction || '').toUpperCase() === 'LONG'
  const ts = Number(row && row.ts)

  const candles = loadClosedCandles(token, tf)
  if (!candles) {
    res.state = 'NO_DATA'
    res.reason = `brak świec ${String(tf || '?')} dla ${String(token || '?')}`
    return res
  }
  const last = candles[candles.length - 1]
  res.price_close = last[4]
  res.last_closed_ts = last[0]
  res.price_source = `close_${String(tf || '')}`

  const planPrice = Number(row && (row.plan_price != null ? row.plan_price : row.market_price))
  if (Number.isFinite(planPrice) && planPrice > 0) {
    res.price_plan = planPrice
    res.plan_price_dev_pct = pct(planPrice, res.price_close)
    if (Math.abs(res.plan_price_dev_pct) > 0.005) res.price_source = 'live_forming'
  }

  if (!Number.isFinite(entry) || entry <= 0) {
    res.state = 'UNKNOWN'
    res.reason = 'brak entry w planie — nie oceniam'
    return res
  }

  const atr = atr14(candles)
  res.atr = atr
  const thr = staleThreshold(entry, atr, tf)
  const distPct = pct(res.price_close, entry)
  res.dist_pct = distPct
  res.dist_atr = (atr && distPct != null) ? (Math.abs(distPct) * entry) / atr : null

  // Świece PO publikacji planu (bez look-ahead) — sprawdzamy dotknięcia.
  const after = candles.filter(c => !Number.isFinite(ts) || c[0] > ts)
  let touched = null
  for (const c of after) {
    const h = c[2], l = c[3]
    const hitTp = Number.isFinite(tp1) && tp1 > 0 ? (long ? h >= tp1 : l <= tp1) : false
    const hitSl = Number.isFinite(sl) && sl > 0 ? (long ? l <= sl : h >= sl) : false
    const hitEntry = long ? h >= entry : l <= entry
    if (hitTp) { touched = { what: 'TP', ts: c[0] }; break }
    if (hitSl) { touched = { what: 'SL', ts: c[0] }; break }
    if (hitEntry) { touched = { what: 'ENTRY', ts: c[0] }; break }
  }
  res.touched = touched

  if (touched && touched.what === 'TP') {
    res.state = 'DONE_TP'
    res.reason = 'TP dotknięty po publikacji planu'
    return res
  }
  if (touched && touched.what === 'SL') {
    res.state = 'DONE_SL'
    res.reason = 'SL dotknięty po publikacji planu'
    return res
  }
  // STALE: cena odjechała od entry o więcej niż próg (setup poza zasięgiem).
  if (thr != null && distPct != null) {
    const away = Math.abs(distPct) * entry
    if (away > thr) {
      res.state = 'STALE'
      res.reason = `cena ${(distPct * 100).toFixed(2)} % od entry (próg ${thr.toFixed(6)})`
      return res
    }
  }
  if (touched && touched.what === 'ENTRY') {
    res.state = 'TRIGGERED'
    res.reason = 'cena przeszła przez entry w kierunku TP'
    return res
  }
  res.state = 'LIVE'
  res.reason = 'cena nie dotknęła entry/SL/TP, plan w zasięgu'
  return res
}

/**
 * Batch: liczy `setup_freshness` dla listy wierszy i dopina do każdego wiersza.
 */
export function annotateSetupFreshness(rows, opts = {}) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  for (const r of rows || []) {
    try {
      r.setup_freshness = evaluateSetupFreshness(r, { nowMs })
    } catch (e) {
      r.setup_freshness = {
        state: 'UNKNOWN', reason: `błąd oceny świeżości: ${e && e.message ? e.message : e}`,
        atr: null, price_close: null, price_source: null, plan_price_dev_pct: null,
        last_closed_ts: null, dist_atr: null, dist_pct: null, touched: null, price_plan: null,
      }
    }
  }
  return rows || []
}

export default { evaluateSetupFreshness, annotateSetupFreshness, loadClosedCandles, atr14 }
