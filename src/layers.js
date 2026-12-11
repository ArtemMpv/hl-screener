/**
 * layers.js — warstwy decyzyjne PLAN / BB / SEKTORY / SCORE (karta UI 2/2, 30.11.2026)
 *
 * ZASADA WYDAJNOŚCIOWA (DoD karty):
 *   tabela tokenów i Pulpit czytają dane z JEDNYCH batchy:
 *     GET /api/v1/score/batch?tokens=…      → osie trend/extremity/flow
 *     GET /api/v1/ichimoku-rsi/plans        → 716 wierszy planów (jeden request)
 *     GET /api/v1/bollinger-confirm         → sygnały BB (jeden request)
 *     GET /money-flow                       → 12 sektorów + przepływy 1d/7d/30d
 *   ŻADNYCH zapytań per token.
 *
 * Ten moduł jest czysty (bez Reacta) — komponenty tylko mapują wynik na wiersze.
 */

/** bazowy URL API: relatywnie ('' = ta sama domena co UI, nginx proxy /api) */
export const API_BASE = () => ''

async function getJSON(url, timeoutMs = 20000) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(API_BASE() + url, { signal: ctrl.signal })
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  } finally {
    clearTimeout(t)
  }
}

/* ───────────────────────────── PLANY ───────────────────────────── */

export async function fetchPlans() {
  const d = await getJSON('/api/v1/ichimoku-rsi/plans')
  if (!d) return { plans: [], regime: null, breadth: null, generated_at: null, ok: false }
  return {
    plans: Array.isArray(d.plans) ? d.plans : [],
    regime: d.regime ?? null,
    breadth: d.breadth_pct ?? null,
    summary: d.plan_summary ?? null,
    generated_at: d.generated_at ?? null,
    ok: true,
  }
}

/**
 * Jeden plan na token: najpierw wykonalny (actionable), potem najwyższy plan_score.
 * Karta: „PLAN — z najnowszego planu dla tokena … jeśli actionable=false → —”.
 * Wszystkie plany w odpowiedzi mają ten sam `ts` (jeden przebieg silnika),
 * więc „najnowszy” = najlepszy dla tokena w tym przebiegu.
 */
export function bestPlanByToken(plans) {
  const out = {}
  for (const p of plans || []) {
    const k = p?.token
    if (!k) continue
    const cur = out[k]
    const better = !cur
      || (!!p.actionable && !cur.actionable)
      || (!!p.actionable === !!cur.actionable && (p.plan_score ?? -1e9) > (cur.plan_score ?? -1e9))
    if (better) out[k] = p
  }
  return out
}

/** Poziomy: strona planu → trigger i TP1 dla tej strony */
export function planLegs(p) {
  if (!p) return { side: null, trigger: null, tp1: null, tp2: null }
  const up = String(p.near_side || '').toUpperCase() === 'UP'
  return {
    side: up ? 'LONG' : 'SHORT',
    arrow: up ? '↑' : '↓',
    trigger: up ? p.trigger_up : p.trigger_dn,
    tp1: up ? p.tp1_up : p.tp1_dn,
    tp2: up ? p.tp2_up : p.tp2_dn,
    invalidation: up ? p.invalidation_up : p.invalidation_dn,
  }
}

/* ───────────────────────────── BOLLINGER ───────────────────────────── */

export async function fetchBB() {
  const d = await getJSON('/api/v1/bollinger-confirm')
  if (!d) return { signals: [], last_run: null, ok: false }
  return {
    signals: Array.isArray(d.signals) ? d.signals : [],
    last_run: d.last_run ?? null,
    ok: true,
  }
}

/**
 * Najnowszy POTWIERDZONY sygnał na token (max 1 na token).
 * Karta: BB = „↑/↓ + TF”, np. „↓ 3h”.
 */
export function latestConfirmedBB(signals) {
  const out = {}
  for (const s of signals || []) {
    if (!s?.token) continue
    if (!(s.confirmed === 1 || s.confirmed === true)) continue
    const cur = out[s.token]
    if (!cur || (s.ts ?? 0) > (cur.ts ?? 0)) out[s.token] = s
  }
  return out
}

/* ───────────────────────────── TRIAGE (selektor) ───────────────────────────── */
/**
 * TRIAGE jako selektor przez API (karta t_878218c4).
 * Snapshot kandydatów: <REPO>/triage/run_triage.py w trybie ingest →
 * `/api/v1/triage` zwraca ostatni przebieg (max 200 z 541 kandydatów).
 * Jedno zapytanie na całą aplikację — zero zapytań per token.
 */
export async function fetchTriage() {
  const d = await getJSON('/api/v1/triage')
  if (!d) return { candidates: [], last_run: null, summary: null, ok: false }
  return {
    candidates: Array.isArray(d.candidates) ? d.candidates : [],
    last_run: d.last_run ?? null,
    summary: d.summary ?? null,
    truncated: !!d.truncated,
    ok: true,
  }
}

const TIER_RANK = { T2: 0, T1: 1, T0: 2, STALE: 3 }

/**
 * Jeden kandydat na token: najpierw najwyższy tier (T2 > T1 > T0 > STALE),
 * przy równym tierze wyższy score_q. Token może mieć kilka TFs — kolumna
 * TRIAGE pokazuje najlepszy z nich.
 */
export function triageByToken(candidates) {
  const out = {}
  for (const c of candidates || []) {
    const k = c?.token
    if (!k) continue
    const cur = out[k]
    const rank = TIER_RANK[c.tier] ?? 9
    const curRank = cur ? (TIER_RANK[cur.tier] ?? 9) : null
    const better = !cur
      || rank < curRank
      || (rank === curRank && (c.score_q ?? -1) > (cur.score_q ?? -1))
    if (better) out[k] = c
  }
  return out
}

/* ─────────────────── SETUPY OBSERWATORA (Pulpit, karta t_7dc24560) ─────────────────── */
/*
 * Pulpit pokazuje TOP 10/20 setupów Obserwatora ze WSZYSTKICH silników
 * (ichi-rsi, Lil Ben, BB) + TOP 2–3 per silnik.
 *
 * RANKINGU NIE LICZY UI — robi to backend jednym zapytaniem SQL:
 *   GET /api/v1/observations/setups?window_h=72&state=CZEKA&limit=20&per_engine=3
 * (score_final → score_q, 1 setup na token, stan planu CZEKA). Front tylko tnie
 * listę (TOP 10 vs 20) i formatuje. Wiersze bez znanego silnika (`triage` /
 * `triage_cand` z historii) są po stronie backendu pomijane i policzone
 * w `counts.skipped_no_engine` — nie zgadujemy źródła.
 */
export const SETUP_ENGINE_ORDER = ['ichimoku_rsi', 'forward_lilben', 'bollinger_confirm']

export const SETUP_ENGINE_LABEL = {
  ichimoku_rsi: 'ICHI-RSI',
  forward_lilben: 'LILBEN',
  bollinger_confirm: 'BB',
}

/** etykieta silnika; nieznany klucz zwracamy dosłownie (zero zgadywania) */
export function engineLabel(key) {
  const k = String(key || '').trim()
  if (!k) return 'brak danych'
  return SETUP_ENGINE_LABEL[k] || k
}

export async function fetchSetups(opts = {}) {
  const p = new URLSearchParams({
    window_h: String(opts.window_h ?? 72),
    // karta t_b202b0c2 (R1/R3): `fresh_h` = twardy filtr WIEKU rankingu (domyślnie
    // 3 h, min. 2 h). Backend liczy ocenę z NAJNOWSZEGO przebiegu selektora,
    // a `fresh_h` odsiewa wiersze starsze niż okno świeżości.
    fresh_h: String(opts.fresh_h ?? 3),
    limit: String(opts.limit ?? 20),
    per_engine: String(opts.per_engine ?? 3),
    state: opts.state || 'CZEKA',
  })
  const d = await getJSON(`/api/v1/observations/setups?${p.toString()}`)
  if (!d || !Array.isArray(d.top)) {
    return { top: [], by_engine: {}, counts: null, freshness: null, ok: false }
  }
  return {
    top: d.top,
    // A14-AGENT-AUTHOR-UI-2026-12-07: bramka backendu rozdziela setupy
    // agenta (top) od szkicow silnika (engine_drafts) + pokrycie.
    engine_drafts: Array.isArray(d.engine_drafts) ? d.engine_drafts : [],
    // A15-AGENT-WATCH-VS-DRAFT-2026-12-07: obserwacja agenta (watch) osobno
    // od szkicu silnika (brak werdyktu).
    agent_watch: Array.isArray(d.agent_watch) ? d.agent_watch : [],
    // karta t_b202b0c2 (R2): wiersze wykluczone z TOP (DONE_TP/DONE_SL/STALE/
    // NO_DATA) — sekcja „Archiwum/historia”.
    archived: Array.isArray(d.archived) ? d.archived : [],
    agent_coverage: d.agent_coverage || null,
    by_engine: d.by_engine || {},
    counts: d.counts || null,
    freshness: d.freshness || null,
    window_h: d.window_h ?? null,
    state: d.state ?? null,
    // karta t_4591b29c: znacznik świeżości listy — czas LOKALNY pobrania
    // (`fetched_at`) + czas serwera (`generated_at`); UI pokazuje „odświeżono HH:MM:SS”.
    fetched_at: Date.now(),
    generated_at: d.generated_at ?? null,
    ok: true,
  }
}

/** TOP n — backend odsyła listę posortowaną, UI tylko tnie (bez własnego rankingu) */
export function topSetups(list, n) {
  const arr = Array.isArray(list) ? list : []
  const k = Number(n)
  if (!Number.isFinite(k) || k <= 0) return arr
  return arr.slice(0, k)
}

/* ─── karta t_4591b29c: co się zmieniło między kolejnymi odświeżeniami ───
 * Porównanie w pamięci UI (bez historii w bazie). Klucz = obs_id (`id`).
 * Zwraca { [id]: { is_new, review_from, review_to, review_changed, score_delta } }
 *  - is_new         — wiersza nie było w poprzednim odświeżeniu,
 *  - review_changed — zmienił się `review_status` (stan przeglądu PM),
 *  - score_delta    — różnica oceny (nowa − stara), gdy realnie się zmieniła.
 * Brak zmian w wierszu => brak klucza (nic nie „krzyczy” na liście).
 */
export const SCORE_DELTA_EPS = 0.05

export function diffSetups(prevList, nextList) {
  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const prev = new Map()
  for (const s of Array.isArray(prevList) ? prevList : []) {
    const id = Number(s?.id)
    if (Number.isFinite(id)) prev.set(id, s)
  }
  const out = {}
  for (const s of Array.isArray(nextList) ? nextList : []) {
    const id = Number(s?.id)
    if (!Number.isFinite(id)) continue
    const p = prev.get(id)
    const to = s?.review_status ?? null
    if (!p) {
      out[id] = { is_new: true, review_from: null, review_to: to, review_changed: false, score_delta: null }
      continue
    }
    const from = p.review_status ?? null
    const a = numOrNull(p.score)
    const b = numOrNull(s.score)
    const delta = a != null && b != null ? b - a : null
    const scoreChanged = delta != null && Math.abs(delta) >= SCORE_DELTA_EPS
    if (from === to && !scoreChanged) continue
    out[id] = {
      is_new: false,
      review_from: from,
      review_to: to,
      review_changed: from !== to,
      score_delta: scoreChanged ? delta : null,
    }
  }
  return out
}

/* ─── TradingView: link do wykresu perpa dla tokena i TF (uzup. speca Billa) ───
 * TradingView nie zna nazw perpów Hyperliquid, więc linkujemy ODPOWIEDNIK na
 * Binance USDⓈ-M (rynek perpetual): `BINANCE:{SYMBOL}USDT.P`. Ten sam
 * instrument bazowy, wykres działa w nowej karcie. Gdy TradingView nie zna
 * symbolu — pokaże swój komunikat; UI nie ukrywa, jaki symbol otwiera
 * (pełny symbol jest w tooltipie linku).
 */
export const TV_INTERVAL = {
  '5m': '5', '15m': '15', '30m': '30', '1h': '60', '2h': '120',
  '3h': '180', '4h': '240', '8h': '480', '1d': 'D', '1w': 'W',
}

// Tokeny, których perp na Binance ma inny nominał niż nazwa na Hyperliquid
// (kontrakty „1000×” — zweryfikowane na liście Binance Futures).
export const TV_SYMBOL_OVERRIDE = {
  PEPE: '1000PEPE',
  SHIB: '1000SHIB',
  BONK: '1000BONK',
  FLOKI: '1000FLOKI',
}

/** token HL → symbol TradingView (BINANCE:XXXUSDT.P); null gdy brak tokena */
export function tvSymbol(token) {
  let s = String(token == null ? '' : token).trim()
  if (!s) return null
  // HL zapisuje k-tokeny z małym „k” (kPEPE, kBONK) — Binance nie ma prefiksu
  if (/^k[A-Z]/.test(s)) s = s.slice(1)
  s = s.toUpperCase()
  const mapped = TV_SYMBOL_OVERRIDE[s] || s
  return `BINANCE:${mapped}USDT.P`
}

/** link do wykresu TradingView dla tokena i TF (interwał tylko gdy znany) */
export function tvUrl(token, tf) {
  const symbol = tvSymbol(token)
  if (!symbol) return null
  const p = new URLSearchParams({ symbol })
  const iv = TV_INTERVAL[String(tf == null ? '' : tf).trim().toLowerCase()]
  if (iv) p.set('interval', iv)
  return `https://www.tradingview.com/chart/?${p.toString()}`
}

/* ───────────────────────────── SEKTORY ───────────────────────────── */

export async function fetchSectors() {
  const d = await getJSON('/money-flow', 60000)
  if (!d || !d.categories) return { categories: {}, unassigned: 0, built_at: null, ok: false }
  return {
    categories: d.categories,
    unassigned: d.unassigned_count ?? 0,
    unassigned_tokens: Array.isArray(d.unassigned) ? d.unassigned : [],
    built_at: d.built_at ?? null,
    sectors_source: d.sectors_source ?? null,
    ok: true,
  }
}

/** token → klucz sektora (np. „DEFI”), z list `categories[*].tokens` */
export function sectorByToken(categories) {
  const out = {}
  for (const [key, cat] of Object.entries(categories || {})) {
    for (const t of cat?.tokens || []) out[t] = key
  }
  return out
}

/**
 * flow_z sektora. /money-flow nie podaje jednej liczby „flow_z” — są trzy z-score
 * (zOi, zPrice, zVol) per okres. Rotacja = przepływ pozycji + ruch ceny, więc
 * liczymy średnią z zOi i zPrice (zVol zostaje jako osobna informacja).
 */
export function sectorFlowZ(cat, period = '7d') {
  const p = cat?.[period]
  if (!p) return null
  const zo = Number(p.zOi)
  const zp = Number(p.zPrice)
  if (!Number.isFinite(zo) || !Number.isFinite(zp)) return null
  return (zo + zp) / 2
}

/** kolor kafla/wiersza wg flow_z (spójny z resztą UI: zielony/czerwony/szary) */
export function flowZColor(z) {
  if (z == null || !Number.isFinite(z)) return '#6e7681'
  if (z >= 0.5) return '#3fb950'
  if (z <= -0.5) return '#f85149'
  return '#8b949e'
}

/* ───────────────────────── ROTACJA SEKTORÓW (/api/v1/rotation) ───────────────────────── */
/*
 * Karta t_96304170 (PM 30.11.2026): sekcja SEKTORY na Pulpicie to WYKRES, a nie kafle.
 * Źródło danych: WYŁĄCZNIE `GET /api/v1/rotation` — endpoint podaje gotowe
 * flow_z_1d/7d/30d, rs_vs_core_1d/7d/30d, label, state, oiChange_7d, priceChange_7d.
 * UI NIE liczy flow_z (zakaz z karty) — tylko czyta pola i formatuje.
 */

export const ROT_PERIODS = ['1d', '7d', '30d']

/** flow_z sektora dla horyzontu; brak/NaN => null (nigdy 0) */
export function rotationFlowZ(sector, period = '7d') {
  const v = sector ? sector[`flow_z_${period}`] : null
  return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v)
}

/** rs_vs_core sektora (pkt proc. względem CORE); brak => null */
export function rotationRs(sector, period = '7d') {
  const v = sector ? sector[`rs_vs_core_${period}`] : null
  return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v)
}

/** kolor słupka wg `label` z API — inflow zielony, outflow czerwony, neutral szary.
 *  Świadomie NIE zależy od znaku rs: „inflow, ale słabszy od BTC" dalej jest inflow. */
export function labelColor(label) {
  if (label === 'inflow') return '#3fb950'
  if (label === 'outflow') return '#f85149'
  return '#8b949e'
}

/** +1,79σ / −1,06σ (pl-PL, minus typograficzny, sigma na końcu) */
export function fmtSigma(v) {
  if (v == null || !Number.isFinite(Number(v))) return MISSING
  const n = Number(v)
  const sign = n > 0 ? '+' : n < 0 ? '−' : ''
  return sign + Math.abs(n).toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + 'σ'
}

/** zdanie o przepływie z API — używane nad wykresem (summary.note) */
export async function fetchRotation() {
  const d = await getJSON('/api/v1/rotation', 30000)
  if (!d || !Array.isArray(d.sectors) || d.sectors.length === 0) {
    return { sectors: [], summary: null, built_at: null, sectors_tokens: null, ok: false }
  }
  return {
    sectors: d.sectors,
    summary: d.summary || null,
    built_at: d.built_at ?? d.ts ?? null,
    sectors_tokens: d.sectors_tokens ?? null,
    unassigned: d.unassigned_count ?? null,
    method: d.method || null,
    ok: true,
  }
}

/* ───────────────────────────── SCORE (osie) ───────────────────────────── */

export async function fetchScoreBatch(symbols) {
  if (!symbols?.length) return { rows: {}, ok: false }
  const url = '/api/v1/score/batch?tokens=' + encodeURIComponent(symbols.join(','))
  const d = await getJSON(url, 30000)
  if (!d || !d.rows) return { rows: {}, ok: false }
  return { rows: d.rows, ok: true }
}

/* ───────────────────────────── FORMATY ───────────────────────────── */

/** funding z /hl-funding jest ułamkiem (0.0000125) → pokazujemy w % */
export function fmtFundingPct(rate) {
  if (rate == null) return null
  const n = Number(rate)
  if (!Number.isFinite(n)) return null
  const pct = n * 100
  const digits = Math.abs(pct) >= 0.01 ? 4 : 5
  return (pct >= 0 ? '+' : '') + pct.toFixed(digits) + '%'
}

/** cena z 4–8 miejscami, bez zbędnych zer */
export function fmtPrice(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n === 0) return null
  if (n >= 1000) return n.toLocaleString('pl-PL', { maximumFractionDigits: 2 })
  if (n >= 1) return n.toFixed(3)
  if (n >= 0.01) return n.toFixed(5)
  return n.toFixed(7)
}

/* ───────────────────────────── POZIOMY (D/W/M/Q/Y + pivoty) ───────────────────────────── */

/**
 * POZIOMY — warstwa OPISOWA (karta t_9d29ffc9).
 * Źródło: `GET /api/v1/levels` (czyta gotowy `<DATA_DIR>/levels/levels.json`).
 * Jedno zapytanie na całą aplikację — zero zapytań per token.
 *
 * ZASADA: to poziom ODNIESIENIA, nie sygnał. Nic z tego nie wchodzi do score,
 * tier ani do żadnej bramki triage. Brak danych = `null` (UI pokazuje `—`),
 * nigdy „0”.
 */
export async function fetchLevels() {
  const d = await getJSON('/api/v1/levels', 30000)
  if (!d) return { byToken: {}, as_of: null, pivot_summary: null, ok: false }
  return {
    byToken: d.levels || {},
    pivots: d.pivots || {},
    as_of: d.as_of ?? null,
    pivot_summary: d.pivot_summary ?? null,
    price_definition: d.price_definition ?? null,
    n_tokens: d.n_tokens ?? 0,
    ok: true,
  }
}

/** token → wpis poziomów ({price, D, W, M, Q, Y, as_of}) — klucz kanoniczny z API (kPEPE) */
export function levelsByToken(levels) {
  const out = {}
  for (const [k, v] of Object.entries(levels || {})) if (k && v) out[k] = v
  return out
}

/** okresy kubla w kolejności od najkrótszego */
export const LEVEL_PERIODS = ['D', 'W', 'M', 'Q', 'Y']

/**
 * pos_in_range zapisane po polsku (przecinek dziesiętny), np. 0.63 → „0,63”.
 * `null`/NaN → null (UI rysuje `—`, NIGDY „0”).
 */
export function fmtPosInRange(v) {
  const n = Number(v)
  if (v == null || !Number.isFinite(n)) return null
  return n.toFixed(2).replace('.', ',')
}

/** dist_open_atr ze znakiem i przecinkiem: -6.0547 → „−6,05” (prawdziwy minus U+2212) */
export function fmtDistAtr(v) {
  const n = Number(v)
  if (v == null || !Number.isFinite(n)) return null
  const s = Math.abs(n).toFixed(2).replace('.', ',')
  return (n < 0 ? '−' : '+') + s
}

/* ───────────────────────── POZYCJE PAPER (Pulpit, karta t_b0192fc2) ───────────────────────── */
/*
 * ŹRÓDŁA (bez zmian w backendzie — dane już istnieją):
 *   GET /api/paper/positions?status=all&limit=…  → rows[] (otwarte + zamknięte)
 *   GET /api/v1/paper/stats                      → open/closed/avg_r/pnl_sum_pct
 * Ceny tokenów NIE są tu pobierane — Pulpit dostaje je z payloadu tokenów (App.jsx).
 */

export async function fetchPaper() {
  const [pos, st] = await Promise.all([
    getJSON('/api/paper/positions?status=all&limit=200'),
    getJSON('/api/v1/paper/stats'),
  ])
  const rows = Array.isArray(pos?.rows) ? pos.rows : []
  if (!pos && !st) return { rows: [], stats: null, ok: false }
  return { rows, stats: st || null, ok: true }
}

/** otwarta = brak closed_ts (API zwraca też otwarte z exit_reason „OPEN:…”) */
export function isPositionOpen(r) {
  return !!r && r.closed_ts == null
}

/** początek dnia w czasie LOKALNYM (ms) — „zamknięte dziś” liczone po ludzku, nie po UTC */
export function startOfDayMs(now = Date.now()) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function isClosedToday(r, now = Date.now()) {
  if (!r || r.closed_ts == null) return false
  const ts = Number(r.closed_ts)
  return Number.isFinite(ts) && ts >= startOfDayMs(now) && ts <= now
}

/**
 * PnL% liczone z ŻYWEJ ceny (otwarte wiersze mają pnl_pct = null po stronie API).
 * LONG: (price − entry)/entry · SHORT: (entry − price)/entry. Brak ceny → null (UI: „brak danych”).
 */
export function livePnlPct(r, price) {
  const e = Number(r?.entry)
  const p = Number(price)
  if (!Number.isFinite(e) || e <= 0 || !Number.isFinite(p) || p <= 0) return null
  const dir = String(r?.side || '').toUpperCase() === 'LONG' ? 1 : -1
  return ((p - e) / e) * 100 * dir
}

/**
 * Ile % ruchu ceny ZOSTAŁO do TP1 (baza = cena teraz, gdy jest; inaczej entry).
 * > 0 → TP1 jeszcze przed nami; < 0 → cena już za TP1; null → brak tp1/ceny.
 * Zwraca { pct, base } albo null.
 */
export function pctToTp1(r, price) {
  const tp1 = Number(r?.tp1)
  if (!Number.isFinite(tp1) || tp1 <= 0) return null
  const dir = String(r?.side || '').toUpperCase() === 'LONG' ? 1 : -1
  const liveOk = Number.isFinite(Number(price)) && Number(price) > 0
  const base = liveOk ? Number(price) : Number(r?.entry)
  if (!Number.isFinite(base) || base <= 0) return null
  return { pct: ((tp1 - base) / base) * 100 * dir, base: liveOk ? 'price' : 'entry' }
}

/** etykieta wyniku bez metadanych: „tp1;entry=v2” → „tp1”, „OPEN:…” → null */
export function exitReasonLabel(r) {
  if (!r || r.closed_ts == null) return null
  const raw = String(r.exit_reason || '').split(';')[0].trim()
  return raw || null
}

/* ══════════ KOLUMNA PAPER w tabeli tokenów (karta t_046b9fdd) ══════════ */
/*
 * Jedno źródło prawdy dla kolumny „PAPER” (tabela tokenów, 179 wierszy).
 * Dane pochodzą z JEDNEGO payloadu /api/paper/positions?status=all (warstwa
 * `paperLayer` w App.jsx, odświeżana co 60 s) — zero zapytań per token.
 * Funkcje są czyste: (rows, now) → struktury gotowe do renderu/sortowania.
 */

/** klucz tokena: „xyz:TSLA” → „TSLA”, „xten” → „XTEN” (jak normSymbol w App.jsx) */
export function paperTokenKey(token) {
  return String(token || '').toUpperCase().replace(/^XYZ:/, '').trim()
}

/** cena z sensowną precyzją (0.0026575 → „0.0026575”, 2.84975 → „2.84975”) */
export function fmtPaperPx(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n >= 1000) return n.toLocaleString('pl-PL', { maximumFractionDigits: 2 })
  const d = n >= 0.01 ? 5 : 7
  return String(Number(n.toFixed(d)))
}

/** liczba ze znakiem i przecinkiem (minus typograficzny): -0.02 → „−0,02”, 1.8447 → „1,84” */
export function fmtPaperNum(v, digits = 2) {
  const n = Number(v)
  if (v == null || !Number.isFinite(n)) return null
  const s = Math.abs(n).toLocaleString('pl-PL', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  return (n < 0 ? '−' : '') + s
}

/** procent ze znakiem i przecinkiem: 10.4636 → „+10,46%”, −1.31 → „−1,31%” */
export function fmtPaperPct(v, digits = 2) {
  const n = Number(v)
  if (v == null || !Number.isFinite(n)) return null
  const s = Math.abs(n).toLocaleString('pl-PL', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  return (n < 0 ? '−' : '+') + s + '%'
}

/**
 * Grupuje wiersze /api/paper/positions po tokenie.
 * Zwraca mapę: { XTEN: { open: [...], closedToday: [...], all: [...], primary } }
 * `primary` = wiersz do pokazania w kolumnie: najpierw otwarta, inaczej ostatnia zamknięta dziś.
 */
export function groupPaperByToken(rows, now = Date.now()) {
  const out = {}
  for (const r of Array.isArray(rows) ? rows : []) {
    const k = paperTokenKey(r?.token)
    if (!k) continue
    const rec = out[k] || (out[k] = { open: [], closedToday: [], all: [], primary: null })
    rec.all.push(r)
    if (isPositionOpen(r)) rec.open.push(r)
    else if (isClosedToday(r, now)) rec.closedToday.push(r)
  }
  for (const k of Object.keys(out)) {
    const rec = out[k]
    const opens = [...rec.open].sort((a, b) => Number(b.opened_ts || 0) - Number(a.opened_ts || 0))
    const closedToday = [...rec.closedToday].sort((a, b) => Number(b.closed_ts || 0) - Number(a.closed_ts || 0))
    rec.open = opens
    rec.closedToday = closedToday
    rec.primary = opens[0] || closedToday[0] || null
  }
  return out
}

/** stan komórki PAPER: 'open' (jest otwarta) · 'closed' (zamknięta dziś) · null (brak) */
export function paperCellState(rec) {
  if (!rec || !rec.primary) return null
  return isPositionOpen(rec.primary) ? 'open' : 'closed'
}

/**
 * Etykieta komórki: „OPEN” (otwarta) · „DZIŚ +10,46%” (zamknięta dziś) · null (brak → „—”).
 * Otwarta ma priorytet — nawet gdy ten sam token ma też pozycję zamkniętą dziś.
 */
export function paperCellLabel(rec) {
  const st = paperCellState(rec)
  if (st === 'open') return 'OPEN'
  if (st === 'closed') {
    const pct = fmtPaperPct(rec.primary.pnl_pct)
    return pct ? `DZIŚ ${pct}` : 'DZIŚ'
  }
  return null
}

/** ranga sortowania: 0 = otwarte (góra) · 1 = zamknięte dziś · 2 = brak pozycji */
export function paperSortRank(rec) {
  const st = paperCellState(rec)
  if (st === 'open') return 0
  if (st === 'closed') return 1
  return 2
}

/**
 * Pola do tooltipa i panelu rozwiniętego wiersza.
 * Zwraca [{ label, value }] — gotowe do wyświetlenia, bez formatowania w JSX.
 * Brak wartości → „—”.
 */
export function paperDetailFields(r) {
  if (!r) return []
  const dash = '—'
  const open = isPositionOpen(r)
  const side = String(r.side || '').toUpperCase()
  const exit = open ? null : exitReasonLabel(r)
  const tp1Txt = fmtPaperPx(r.tp1) || (open && r.leg === 'rest' ? 'TP1 ✓ (rest)' : dash)
  return [
    { label: 'strona', value: side ? `${side} ${r.tf || ''}`.trim() : dash },
    { label: 'entry', value: fmtPaperPx(r.entry) || dash },
    { label: 'sl', value: fmtPaperPx(r.sl) || dash },
    { label: 'tp1', value: tp1Txt },
    { label: 'tp2', value: fmtPaperPx(r.tp2) || dash },
    { label: 'size', value: r.size_pct == null ? dash : `${Number(r.size_pct)}%` },
    { label: 'MFE', value: fmtPaperPct(r.mfe_pct) || dash },
    { label: 'MAE', value: fmtPaperPct(r.mae_pct) || dash },
    { label: 'hold', value: r.hold_h == null ? dash : `${Number(r.hold_h)} h` },
    { label: 'wynik', value: open ? 'otwarta' : (exit || 'zamknięta') },
    { label: 'PnL', value: fmtPaperPct(r.pnl_pct) || dash },
    { label: 'R', value: fmtPaperNum(r.r_multiple) || dash },
  ]
}

/** tooltip (atrybut title) z tych samych pól — „entry 0.0026575 · sl …” */
export function paperTooltip(rec) {
  if (!rec || !rec.primary) return 'brak pozycji paper na tym tokenie'
  const f = paperDetailFields(rec.primary).map(x => `${x.label} ${x.value}`).join(' · ')
  const extraOpen = rec.open.length > 1 ? ` · +${rec.open.length - 1} otwartych` : ''
  return `paper: ${f}${extraOpen}`
}

/* ══════════ ZAKŁADKA „DECYZJE" — EXECUTOR OBSERWATORA (karta t_7475affc) ══════════ */
/*
 * CEL: domyślnym źródłem w zakładce „Decyzje" jest executor obserwatora
 * (paper_positions), a NIE martwe silniki historyczne (paper_dbs / lilben).
 * Wszystkie sumy „Zamknięte" liczymy z wierszy /api/paper/positions — nigdy
 * z `stats.paper_dbs`. Archiwum jest tylko do wglądu (lista rozwijana).
 */

/** wiersze otwarte (brak closed_ts — API zwraca je z exit_reason „OPEN:…") */
export function paperOpenRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter(isPositionOpen)
}

/** wiersze zamknięte (closed_ts != null) */
export function paperClosedRows(rows) {
  return (Array.isArray(rows) ? rows : []).filter(r => r && r.closed_ts != null)
}

/**
 * Podsumowanie zamkniętych pozycji obserwatora — LICZONE Z paper_positions.
 * win = pnl_pct > 0 · win_rate w % · avgR tylko z wierszy mających r_multiple.
 * Brak danych → null (UI rysuje „—"), nigdy 0.
 */
export function paperClosedSummary(rows) {
  const closed = paperClosedRows(rows)
  const n = closed.length
  if (!n) return { n: 0, wins: 0, winRate: null, sumPnl: null, avgR: null }
  let wins = 0, sumPnl = 0, sumR = 0, nR = 0, hasPnl = false
  for (const r of closed) {
    const p = r.pnl_pct == null ? NaN : Number(r.pnl_pct)   // Number(null) === 0 — nie licz jako 0%
    if (Number.isFinite(p)) { hasPnl = true; sumPnl += p; if (p > 0) wins++ }
    const R = r.r_multiple == null ? NaN : Number(r.r_multiple)
    if (Number.isFinite(R)) { sumR += R; nR++ }
  }
  return {
    n,
    wins,
    winRate: (wins / n) * 100,
    sumPnl: hasPnl ? sumPnl : null,
    avgR: nR ? sumR / nR : null,
  }
}

/* ═══════════════ SCIEZKI PAPER TRADINGU (karta t_c718addd) ═══════════════
 * Dwie sciezki na TYM SAMYM silniku i schemacie `paper_positions`:
 *   'auto'           — baseline executora (otwiera sam),
 *   'artem_reviewed' — post-only po przegladzie PM (kolejka `/api/v1/paper/review`),
 *   'agent'          — agent LLM jest AUTOREM zlecenia (paper, A19 07.12.2026).
 * Funkcje tutaj sa CZYSTE (testy: src/tests/paperTracks.test.js) — dzieki temu
 * UI nie musi znac ani schematu bazy, ani ksztaltu odpowiedzi API.
 */
export const PAPER_TRACKS = ['auto', 'artem_reviewed', 'agent']
export const PAPER_TRACK_LABEL = {
  auto: 'auto (baseline)',
  artem_reviewed: 'artem_reviewed (post-only)',
  agent: 'agent (LLM jako autor zlecenia, 700 USD)',
}
export const PAPER_TRACK_SHORT = { auto: 'AUTO', artem_reviewed: 'PM', agent: 'AGENT' }
export const PAPER_ORDER_STATUS_LABEL = {
  pending_review: 'czeka na przegląd',
  approved: 'zatwierdzone (sprawdzanie post-only)',
  pending_fill: 'limit post-only czeka',
  filled: 'wypełnione',
  rejected: 'odrzucone',
  cancelled: 'anulowane',
  expired: 'wygasło (okno planu)',
}

/** sciezka wiersza pozycji — brak kolumny = 'auto' (historia sprzed karty) */
export function paperTrackOf(row) {
  const t = String(row?.track || '').trim().toLowerCase()
  return PAPER_TRACKS.includes(t) ? t : 'auto'
}

export function paperTrackLabel(track) {
  const t = String(track || '').trim().toLowerCase()
  return PAPER_TRACK_LABEL[t] || PAPER_TRACK_LABEL.auto
}

/** skrot do badge'a; przyjmuje i nazwe sciezki, i wiersz pozycji */
export function paperTrackShort(track) {
  const t = typeof track === 'string'
    ? (PAPER_TRACKS.includes(track.trim().toLowerCase())
      ? track.trim().toLowerCase() : 'auto')
    : paperTrackOf(track)
  return PAPER_TRACK_SHORT[t] || PAPER_TRACK_SHORT.auto
}

/** filtr listy pozycji po sciezce; 'all'/brak = bez filtra */
export function filterByTrack(rows, track) {
  const list = Array.isArray(rows) ? rows : []
  const t = String(track || '').trim().toLowerCase()
  if (!PAPER_TRACKS.includes(t)) return list
  return list.filter(r => paperTrackOf(r) === t)
}

/**
 * Porownanie sciezek z `/api/v1/paper/stats` (`tracks[]`).
 * Zwraca wiersze do tabeli + delte (artem_reviewed − auto) dla metryk, ktore
 * maja sens odejmowac: win_rate [pp], avg_r [R], pnl_sum_pct [pp], pf.
 * `null` przy braku danych po ktorejkolwiek stronie — ZERO to nie "brak".
 */
export function paperTrackComparison(stats) {
  const tracks = Array.isArray(stats?.tracks) ? stats.tracks : []
  const by = {}
  for (const t of tracks) by[paperTrackOf(t)] = t
  const pick = (name) => {
    // API zawsze odsyla OBIE sciezki; brak wpisu traktujemy jak „zero pozycji"
    // (liczniki 0, metryki niemierzalne = null), bo pusty wiersz to informacja.
    const t = by[name] || { track: name, open: 0, closed: 0, pnl_sum_pct: 0 }
    return {
      track: name,
      label: paperTrackLabel(name),
      open: Number(t.open || 0),
      closed: Number(t.closed || 0),
      win_rate: t.win_rate == null ? null : Number(t.win_rate),
      avg_r: t.avg_r == null ? null : Number(t.avg_r),
      pnl_sum_pct: t.pnl_sum_pct == null ? null : Number(t.pnl_sum_pct),
      pf: t.pf == null ? null : Number(t.pf),
      avg_hold_h: t.avg_hold_h == null ? null : Number(t.avg_hold_h),
      fees_sum_pct: t.fees_sum_pct == null ? null : Number(t.fees_sum_pct),
      funding_sum_pct: t.funding_sum_pct == null ? null : Number(t.funding_sum_pct),
    }
  }
  const auto = pick('auto')
  const rev = pick('artem_reviewed')
  const delta = (a, b) => (a == null || b == null ? null : Number((b - a).toFixed(4)))
  return {
    rows: [auto, rev],
    delta: {
      closed: delta(auto.closed, rev.closed),
      win_rate: delta(auto.win_rate, rev.win_rate),
      avg_r: delta(auto.avg_r, rev.avg_r),
      pnl_sum_pct: delta(auto.pnl_sum_pct, rev.pnl_sum_pct),
      pf: delta(auto.pf, rev.pf),
    },
    // ile propozycji w ogole przeszlo przez kolejke (statusy z paper_orders)
    orders: stats?.orders || {},
    review_queue_enabled: stats?.review_queue_enabled !== false,
  }
}

/**
 * Poziomy do zatwierdzenia: `review_levels` z API (korekta PM z wykresu >
 * zatwierdzone w zleceniu > plan silnika), z bezpiecznym fallbackiem na
 * `plan`. Nigdy nie wymyslamy wartosci — brak = null (UI pokaze „brak danych").
 */
export function reviewLevels(order) {
  const rl = order?.review_levels || {}
  const plan = order?.plan || {}
  const pickLv = (k) => {
    const v = rl[k] != null ? rl[k] : (order?.[k] != null ? order[k] : plan[k])
    const n = Number(v)
    return v == null || !Number.isFinite(n) || n <= 0 ? null : n
  }
  return { entry: pickLv('entry'), sl: pickLv('sl'),
    tp1: pickLv('tp1'), tp2: pickLv('tp2') }
}

/** RR z poziomow: |TP−entry| / |entry−SL|; null gdy geometria niepelna */
export function rrFromLevels(side, levels) {
  const e = Number(levels?.entry), s = Number(levels?.sl)
  const t = Number(levels?.tp1 != null ? levels.tp1 : levels?.tp2)
  if (!Number.isFinite(e) || !Number.isFinite(s) || !Number.isFinite(t)) return null
  const risk = Math.abs(e - s)
  if (!(risk > 0)) return null
  const short = String(side || '').toUpperCase() === 'SHORT'
  const ok = short ? (t <= e && s > e) : (t >= e && s < e)
  if (!ok) return null
  return Math.abs(t - e) / risk
}

/**
 * Archiwum silników z `/api/v1/paper/stats` → `paper_dbs.dbs`.
 * „forward_lilben/lb.sqlite" → silnik „lilben". To DANE HISTORYCZNE nieaktywnych
 * silników — nie wchodzą do sum obserwatora, tylko do listy rozwijanej.
 *
 * Karta t_84b77d4f: każdy silnik niesie `engineStatus` (active/dead/unknown)
 * z backendu (crontab = źródło prawdy) + wiek ostatniej aktywności bazy.
 * `dead` = cron zatrzymany → NIE wchodzi do `historical_engines_pnl_pct`.
 */
export function archiveEnginesFromStats(stats) {
  const dbs = stats?.paper_dbs?.dbs
  if (!Array.isArray(dbs)) return []
  const out = []
  const seen = new Set()
  for (const d of dbs) {
    const engine = String(d?.db || '').split('/')[0].replace(/^forward_/, '').trim()
    if (!engine || seen.has(engine)) continue
    seen.add(engine)
    out.push({
      engine, db: d?.db || null, closed: Number(d?.closed) || 0,
      pnlSumPct: d?.pnl_sum_pct ?? null,
      status: d?.engine_status || 'unknown',
      statusReason: d?.engine_reason || null,
      lastActivityAgeH: d?.last_activity_age_h ?? null,
    })
  }
  return out.sort((a, b) => b.closed - a.closed)
}

/**
 * Karta t_84b77d4f: TRZY sumy paper tradingu, każda z JAWNĄ definicją.
 *   livePnlPct             — żywy tor paper (`live_track_pnl_pct` = auto +
 *                            artem_reviewed z paper_positions). To jest wynik,
 *                            który ma znaczenie na dashboardzie.
 *   historicalPnlPct       — silniki historyczne z ŻYWYM cronem
 *                            (`historical_engines_pnl_pct`), bez martwych.
 *   allEnginesHistorical…  — suma po WSZYSTKICH bazach silników, w tym
 *                            archiwalnych i martwych — WYŁĄCZNIE z jawną
 *                            etykietą („suma po wszystkich silnikach, w tym
 *                            archiwalnych"), nigdy jako wynik systemu.
 * Pole `sum_pnl_pct` na najwyższym poziomie usunięto w backendzie — mieszało
 * znak wyniku archiwum (+14,68 %) z żywym torem (−17,21 %). Jeśli trafi się
 * starszy backend z tym polem, NIE używamy go w UI (strażnik: test jednostkowy).
 */
export function paperSumsFromStats(stats) {
  const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v))
  const pdb = stats?.paper_dbs || {}
  const hist = stats?.historical_engines || {}
  // Fallback dla backendu sprzed karty: `pnl_sum_pct` przy track='all' to
  // dokładnie executor (auto + artem_reviewed), więc nadaje się na „live".
  const legacyLive = String(stats?.track || 'all') === 'all' ? num(stats?.pnl_sum_pct) : null
  return {
    livePnlPct: num(stats?.live_track_pnl_pct) ?? legacyLive,
    liveClosed: Number(stats?.live_track?.closed ?? stats?.closed ?? 0),
    liveLabel: String(stats?.live_track?.label || 'żywy tor paper (auto + artem_reviewed)'),
    historicalPnlPct: num(stats?.historical_engines_pnl_pct ?? pdb.historical_engines_pnl_pct),
    allEnginesHistoricalPnlPct: num(stats?.sum_pnl_pct_all_engines_historical
      ?? pdb.sum_pnl_pct_all_engines_historical),
    historicalClosed: Number(pdb.closed ?? hist.closed ?? 0),
    historicalLabel: String(pdb.label || hist.label
      || 'suma po wszystkich silnikach, w tym archiwalnych'),
    deadEngines: Array.isArray(hist.dead_engines) ? hist.dead_engines
      : (Array.isArray(pdb.dead_engines) ? pdb.dead_engines : []),
    definitions: stats?.pnl_definitions || {},
  }
}

/** etykieta odnogi pozycji: „entry" · „tp1" · „rest (po TP1)" · „tp2"
 *  Karta t_2a92cb29: wiersz drabinki ma dodatkowo numer nogi — „L2 · entry". */
export function paperLegLabel(r) {
  const leg = String(r?.leg || 'entry').toLowerCase()
  let base = 'entry'
  if (leg === 'tp1') base = 'tp1'
  else if (leg === 'rest') base = 'rest (po TP1)'
  else if (leg === 'tp2') base = 'tp2'
  const n = Number(r?.ladder_leg)
  return Number.isFinite(n) && n > 0 ? `L${n} · ${base}` : base
}

/** Karta t_2a92cb29: czy wiersz jest noga drabinki (L1/L2/L3)? */
export function isLadderLeg(r) {
  const n = Number(r?.ladder_leg)
  return Number.isFinite(n) && n > 0
}
