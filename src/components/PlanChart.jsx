/**
 * PlanChart.jsx — mini-wykres PLANU dla obserwacji (C1 + C2 zadania "PLAN WARUNKOWY").
 *
 * ZASADA: obserwacja = PLAN WARUNKOWY, nie sygnał.
 * Wykres pokazuje GDZIE BYŁOBY optymalne wejście w przyszłości:
 *   - świece japońskie (zielony/czerwony) z API,
 *   - strefa POI jako półprzezroczysty prostokąt,
 *   - linie poziome: entry_trigger / entry_limit / SL / TP / invalidation,
 *   - pasek RSI(14) pod wykresem.
 *
 * C2: lekki render w <canvas> — BEZ bibliotek zewnętrznych, bez CDN.
 *     Dane (świece + RSI) ZAWSZE z API — w UI niczego nie liczymy.
 *     (lightweight-charts z CandleChart.jsx NIE obsługuje strefy POI
 *      ani podpaski RSI, więc tu własny renderer ~250 linii.)
 *
 * Fallback danych (gdyby /api/v1/obs/:id/chart jeszcze nie było):
 *   1) /api/v1/obs/{id}/chart?bars=120&tf=<plan_tf>   (pełny kontrakt: candles+levels+zone+rsi)
 *   2) /api/candles/{SYMBOL}?timeframe=<tf>&limit=120 (same źródło: HL perp data.json)
 *   3) /api/indicators/{SYMBOL}?timeframe=<tf>        → rsiSeries (pasek RSI)
 */
import { API_BACKEND } from '../config'
import { useEffect, useRef, useState } from 'react'

const apiBase = () => {
  const o = window.location.origin || ''
  if (!o) return `${API_BACKEND}`
  if (o.includes(':3000') || o.includes(':54450')) return o   // nginx proxy / backend
  if (o.includes('localhost') || o.includes('127.0.0.1')) return ''  // vite dev: /api/* proxowany
  return `${API_BACKEND}`
}
const apiUrl = (p) => `${apiBase()}/api${p}`
// Endpointy BEZ prefiksu /api (/candles, /indicators) — produkcja: nginx :3000 proxy
// wszystko na backend. W dev (vite) /api/* jest proxowane, ale /candles nie — wtedy
// idziemy wprost na VPS backend (CORS jest włączony na serwerze).
const rawUrl = (p) => {
  const o = window.location.origin || ''
  if (o.includes(':3000') || o.includes(':54450')) return o + p
  return `${API_BACKEND}` + p
}

// odpowiedź SPA (index.html) ma status 200 — sprawdzamy zawartość, nie tylko status
async function fetchJson(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const ct = (res.headers.get('content-type') || '')
  const txt = await res.text()
  if (!ct.includes('json') && !txt.trim().startsWith('{') && !txt.trim().startsWith('[')) {
    throw new Error('endpoint nie zwrócił JSON')
  }
  try { return JSON.parse(txt) } catch (e) { throw new Error('zły JSON z API') }
}

// --- cache modułowy (C3: nie pobieraj drugi raz) ---------------------------
// Trzymamy OBIEYTNICE (Promise), nie tylko wynik — dzięki temu dwa wejścia
// do tego samego wykresu w tej samej milisekundzie NIE generują dwóch
// requestów do /api/v1/obs/:id/chart (drugi dołącza do lotniczego).
// Kolejność w Map = wiek (LRU): najstarszy wpis wypada przy przekroczeniu limitu.
const CHART_CACHE = new Map()
const CACHE_MAX = 60

export function clearPlanChartCache() { CHART_CACHE.clear() }

// --- kolory poziomów --------------------------------------------------------
// Kolejność = priorytet przy dedupe: rysujemy OD KONKRETNEGO do OGÓLNEGO.
// Dla wielu setupów `invalidation` == `sl` (ta sama cena) — jeśli szara linia
// byłaby rysowana pierwsza, zakryłaby czerwoną SL. Dlatego SL ma wyższy
// priorytet, a invalidation (gdy pokrywa się ze SL) jest pomijany.
export const LEVEL_STYLE = {
  entry_trigger: { color: '#f0b90b', dash: [6, 4], label: 'TRIGGER' },
  sl: { color: '#f85149', dash: [], label: 'SL' },
  entry_limit: { color: '#3fb950', dash: [], label: 'LIMIT' },
  tp: { color: '#56d364', dash: [6, 4], label: 'TP' },
  invalidation: { color: '#6e7681', dash: [3, 3], label: 'INVALID' },
}

export const PLAN_STATE_LABEL = {
  CZEKA: 'CZEKA',
  GOTOWE: 'GOTOWE',
  NIEAKTUALNE: 'NIEAKTUALNE',
}

export const PLAN_STATE_COLOR = {
  CZEKA: '#f0b90b',
  GOTOWE: '#3fb950',
  NIEAKTUALNE: '#6e7681',
  // C1: wiersz zastapiony nowsza obserwacja tej samej trojki (domyslnie
  // ukryty w liscie; widoczny przy ?include_superseded=1)
  SUPERSEDED: '#484f58',
}

// "CZEKA — wejdź gdy 64 575" / "GOTOWE — wejście aktywne" / "NIEAKTUALNE"
export function planStateText(state, trigger) {
  const s = (state || '').toUpperCase()
  const trig = trigger != null ? fmtPrice(trigger) : null
  if (s === 'GOTOWE') return 'GOTOWE — wejście aktywne'
  if (s === 'NIEAKTUALNE') return 'NIEAKTUALNE'
  if (s === 'CZEKA') return trig ? `CZEKA — wejdź gdy ${trig}` : 'CZEKA'
  return s || '—'
}

export function fmtPrice(x) {
  if (x == null || !isFinite(Number(x))) return '—'
  const n = Number(x)
  const abs = Math.abs(n)
  const digits = abs >= 1000 ? 0 : abs >= 10 ? 2 : abs >= 1 ? 3 : 6
  return n.toLocaleString('en-US', { maximumFractionDigits: digits })
}

// --- normalizacja świec -----------------------------------------------------
function normCandles(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map(c => {
      if (Array.isArray(c)) {
        return { t: Number(c[0]), o: +c[1], h: +c[2], l: +c[3], c: +c[4], forming: c.length > 6 ? +c[6] : 0 }
      }
      if (c && typeof c === 'object') {
        let t = Number(c.time ?? c.t ?? c.ts)
        // /candles zwraca czas w SEKUNDACH, /root/data/*/data.json w ms
        if (isFinite(t) && t > 0 && t < 1e11) t *= 1000
        return {
          t,
          o: Number(c.open ?? c.o), h: Number(c.high ?? c.h),
          l: Number(c.low ?? c.l), c: Number(c.close ?? c.c),
          forming: c.forming ? 1 : 0,
        }
      }
      return null
    })
    .filter(x => x && isFinite(x.t) && isFinite(x.o) && isFinite(x.h) && isFinite(x.l) && isFinite(x.c))
}

// --- pobieranie danych ------------------------------------------------------
async function fetchChart(obsId, symbol, tf, bars) {
  // 1) pełny kontrakt D3: /api/v1/obs/{id}/chart
  try {
    const j = await fetchJson(apiUrl(`/v1/obs/${obsId}/chart?bars=${bars}&tf=${encodeURIComponent(tf)}`))
    const candles = normCandles(j.candles)
    if (candles.length) {
      return {
        candles,
        rsi: Array.isArray(j.rsi) ? j.rsi : null,
        levels: j.levels || null,
        zone: j.zone || null,
        markers: j.markers || [],
        source: 'obs-chart',
      }
    }
  } catch (e) { /* fallback niżej */ }

  // 2) surowe świece z tego samego źródła (HL perp data.json)
  const j2 = await fetchJson(rawUrl(`/candles/${encodeURIComponent(symbol)}?timeframe=${encodeURIComponent(tf)}&limit=${bars}`))
  const raw = Array.isArray(j2) ? j2 : (j2.candles || j2.data || [])
  const candles = normCandles(raw)
  if (!candles.length) throw new Error('brak świec')

  // 3) RSI z API (indikatory) — nie liczymy w UI
  let rsi = null
  try {
    const j3 = await fetchJson(rawUrl(`/indicators/${encodeURIComponent(symbol)}?timeframe=${encodeURIComponent(tf)}`))
    if (Array.isArray(j3.rsiSeries) && j3.rsiSeries.length) {
      // wyrównanie do PRAWEJ krawędzi (seria z ostatnich N barów)
      const n = j3.rsiSeries.length
      const head = new Array(Math.max(0, candles.length - n)).fill(null)
      rsi = head.concat(j3.rsiSeries.map(Number))
      if (rsi.length > candles.length) rsi = rsi.slice(rsi.length - candles.length)
    }
  } catch (e) { /* RSI bez paska */ }

  return { candles, rsi, levels: null, zone: null, markers: [], source: 'candles+indicators' }
}

// --- komponent --------------------------------------------------------------
export default function PlanChart({
  obsId,
  symbol,
  tf = '1d',
  bars = 120,
  levels = null,       // {entry_trigger, entry_limit, sl, tp, invalidation}
  zone = null,         // {low, high}
  planState = null,    // 'CZEKA' | 'GOTOWE' | 'NIEAKTUALNE'
  trigger = null,
  height = 200,
  rsiHeight = 60,
}) {
  const canvasRef = useRef(null)
  const wrapRef = useRef(null)
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    const key = `${obsId}:${tf}:${bars}`
    let entry = CHART_CACHE.get(key)

    if (entry) {
      // hit w cache: odśwież pozycję LRU i pokaż dane (bez requestu sieciowego)
      CHART_CACHE.delete(key); CHART_CACHE.set(key, entry)
      if (entry.data) { setData(entry.data); setLoading(false); setErr(null); return () => { alive = false } }
    } else {
      // miss: startujemy lotnicze POBIERANIE i trzymamy w cache obie promise,
      // żeby drugi komponent w tej samej chwili dołączył zamiast strzelać
      // drugi request do /api/v1/obs/:id/chart
      entry = { promise: fetchChart(obsId, symbol, tf, bars), data: null }
      CHART_CACHE.set(key, entry)
      if (CHART_CACHE.size > CACHE_MAX) {
        const oldest = CHART_CACHE.keys().next().value
        CHART_CACHE.delete(oldest)
      }
    }

    setLoading(true); setErr(null)
    entry.promise
      .then(d => {
        entry.data = d
        if (alive) setData(d)
      })
      .catch(e => {
        // błąd nie zostawia "zatrutego" wpisu w cache — kolejne otwarcie
        // ma prawo spróbować ponownie
        if (CHART_CACHE.get(key) === entry) CHART_CACHE.delete(key)
        if (alive) setErr(e.message || 'brak danych wykresu')
      })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [obsId, symbol, tf, bars])

  // rysowanie
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv || !data || !data.candles.length) return
    const wrap = wrapRef.current
    const W = Math.max((wrap && wrap.clientWidth) || 640, 240)
    const H = height + rsiHeight + 6
    const dpr = window.devicePixelRatio || 1
    cv.width = Math.round(W * dpr)
    cv.height = Math.round(H * dpr)
    cv.style.width = `${W}px`
    cv.style.height = `${H}px`
    const ctx = cv.getContext('2d')
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, W, H)

    const candles = data.candles
    const n = candles.length
    const padR = 68          // miejsce na etykiety cen po prawej
    const padL = 6
    const padT = 6
    const priceH = height
    const plotW = W - padL - padR

    // poziomy: preferujemy dane z endpointu (plan), fallback na props (context_json)
    const lv = { ...(levels || {}), ...(data.levels || {}) }
    const zn = { ...(zone || {}), ...(data.zone || {}) }
    const zoneObj = (zn.low != null && zn.high != null) ? zn : null

    // --- skala cen: świece + poziomy ---
    let lo = Infinity, hi = -Infinity
    for (const c of candles) { if (c.l < lo) lo = c.l; if (c.h > hi) hi = c.h }
    for (const k of Object.keys(LEVEL_STYLE)) {
      const v = Number(lv[k])
      if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v }
    }
    if (zoneObj) {
      const zl = Number(zoneObj.low), zh = Number(zoneObj.high)
      if (isFinite(zl) && zl < lo) lo = zl
      if (isFinite(zh) && zh > hi) hi = zh
    }
    if (!isFinite(lo) || !isFinite(hi) || hi <= lo) { hi = (lo || 1) * 1.01; lo = (lo || 1) * 0.99 }
    const span = hi - lo
    lo -= span * 0.06
    hi += span * 0.06
    const y = (p) => padT + (hi - p) / (hi - lo) * priceH

    const cw = plotW / n
    const bodyW = Math.max(1, Math.min(9, cw * 0.68))

    // --- strefa POI ---
    if (zoneObj) {
      const zl = Number(zoneObj.low), zh = Number(zoneObj.high)
      if (isFinite(zl) && isFinite(zh)) {
        const yTop = y(Math.max(zl, zh)), yBot = y(Math.min(zl, zh))
        ctx.fillStyle = 'rgba(88,166,255,0.13)'
        ctx.fillRect(padL, yTop, plotW, Math.max(2, yBot - yTop))
        ctx.strokeStyle = 'rgba(88,166,255,0.45)'
        ctx.setLineDash([4, 3]); ctx.lineWidth = 1
        ctx.strokeRect(padL + 0.5, yTop + 0.5, plotW - 1, Math.max(2, yBot - yTop) - 1)
        ctx.setLineDash([])
      }
    }

    // --- świece japońskie ---
    for (let i = 0; i < n; i++) {
      const c = candles[i]
      const up = c.c >= c.o
      const col = up ? '#26a69a' : '#ef5350'
      const x = padL + i * cw + cw / 2
      ctx.strokeStyle = col
      ctx.fillStyle = col
      ctx.globalAlpha = c.forming ? 0.45 : 1
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(Math.round(x) + 0.5, y(c.h))
      ctx.lineTo(Math.round(x) + 0.5, y(c.l))
      ctx.stroke()
      const yo = y(c.o), yc = y(c.c)
      const top = Math.min(yo, yc)
      const hgt = Math.max(1, Math.abs(yc - yo))
      ctx.fillRect(x - bodyW / 2, top, bodyW, hgt)
      ctx.globalAlpha = 1
    }

    // --- markery (obserwacja / sweep) ---
    if (Array.isArray(data.markers) && data.markers.length) {
      const t0 = candles[0].t, t1 = candles[n - 1].t
      for (const m of data.markers) {
        const mt = Number(m.ts)
        if (!isFinite(mt) || t1 <= t0) continue
        const idx = (mt - t0) / (t1 - t0) * (n - 1)
        if (idx < 0 || idx > n - 1) continue
        const x = padL + idx * cw + cw / 2
        const isObs = m.type === 'observation'
        ctx.strokeStyle = isObs ? 'rgba(240,185,11,0.75)' : 'rgba(163,113,247,0.75)'
        ctx.setLineDash(isObs ? [4, 3] : [2, 2])
        ctx.lineWidth = 1
        ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + priceH); ctx.stroke()
        ctx.setLineDash([])
        ctx.fillStyle = isObs ? '#f0b90b' : '#a371f7'
        ctx.beginPath()
        ctx.arc(x, padT + 5, 3, 0, Math.PI * 2)
        ctx.fill()
      }
    }

    // --- linie poziomów (dedupe: invalidation == sl → jedna linia, oba labele) ---
    ctx.textBaseline = 'middle'
    const drawn = []
    for (const key of Object.keys(LEVEL_STYLE)) {
      const v = Number(lv[key])
      if (!isFinite(v)) continue
      const st = LEVEL_STYLE[key]
      const hit = drawn.find(p => Math.abs(p.v - v) < Math.max(1e-9, Math.abs(v) * 1e-9))
      if (hit) {
        // ta sama cena (np. invalidation == sl) → dopisz alias do etykiety
        if (!hit.labels.includes(st.label)) hit.labels.push(st.label)
        continue
      }
      drawn.push({ v, labels: [st.label], style: st })
    }
    for (const d of drawn) {
      const st = d.style
      const yy = Math.round(y(d.v)) + 0.5
      ctx.strokeStyle = st.color
      ctx.lineWidth = d.labels.includes('TRIGGER') ? 2 : 1
      ctx.setLineDash(st.dash)
      ctx.beginPath()
      ctx.moveTo(padL, yy)
      ctx.lineTo(padL + plotW, yy)
      ctx.stroke()
      ctx.setLineDash([])
      // etykieta po prawej: "SL/INVALID 65 493"
      const label = `${d.labels.join('/')} ${fmtPrice(d.v)}`
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace'
      const tw = ctx.measureText(label).width
      const bx = padL + plotW + 4
      ctx.fillStyle = 'rgba(13,17,23,0.85)'
      ctx.fillRect(bx, yy - 7, Math.min(tw + 8, padR - 6), 14)
      ctx.fillStyle = st.color
      ctx.fillText(label, bx + 3, yy)
    }

    // --- cena bieżąca (ostatnia świeca) ---
    const lastC = candles[n - 1]
    if (lastC) {
      const yy = Math.round(y(lastC.c)) + 0.5
      ctx.strokeStyle = 'rgba(230,237,243,0.35)'
      ctx.setLineDash([2, 2]); ctx.lineWidth = 1
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke()
      ctx.setLineDash([])
      ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace'
      ctx.fillStyle = '#e6edf3'
      ctx.fillText(fmtPrice(lastC.c), padL + plotW + 4, yy)
    }

    // --- pasek RSI(14) ---
    if (Array.isArray(data.rsi) && data.rsi.length) {
      const rTop = padT + priceH + 6
      const rH = rsiHeight - 4
      ctx.fillStyle = '#0d1117'
      ctx.fillRect(padL, rTop, plotW, rH)
      // obszary 30/70
      const yR = (v) => rTop + (100 - v) / 100 * rH
      ctx.fillStyle = 'rgba(248,81,73,0.10)'
      ctx.fillRect(padL, rTop, plotW, yR(70) - rTop)
      ctx.fillStyle = 'rgba(63,185,80,0.10)'
      ctx.fillRect(padL, yR(30), plotW, rTop + rH - yR(30))
      // separator + poziome prowadnice 30/50/70
      ctx.setLineDash([3, 3])
      for (const lv of [30, 50, 70]) {
        ctx.strokeStyle = lv === 50 ? '#30363d' : '#21262d'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(padL, Math.round(yR(lv)) + 0.5)
        ctx.lineTo(padL + plotW, Math.round(yR(lv)) + 0.5)
        ctx.stroke()
      }
      ctx.setLineDash([])
      // etykiety 70/30 przy lewej krawędzi
      ctx.fillStyle = '#6e7681'
      ctx.font = '8px ui-monospace, monospace'
      ctx.fillText('70', padL + 2, yR(70) + 7)
      ctx.fillText('30', padL + 2, yR(30) - 2)

      // linia RSI
      ctx.beginPath()
      let started = false
      for (let i = 0; i < n; i++) {
        const v = data.rsi[i]
        if (v == null || !isFinite(Number(v))) { started = false; continue }
        const x = padL + i * cw + cw / 2
        const yy = yR(Number(v))
        if (!started) { ctx.moveTo(x, yy); started = true } else { ctx.lineTo(x, yy) }
      }
      ctx.strokeStyle = '#a371f7'; ctx.lineWidth = 1.5
      ctx.stroke()
      // ostatnia wartość
      let lastV = null
      for (let i = n - 1; i >= 0; i--) {
        const v = data.rsi[i]
        if (v != null && isFinite(Number(v))) { lastV = Number(v); break }
      }
      if (lastV != null) {
        ctx.fillStyle = '#a371f7'
        ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace'
        ctx.fillText(`RSI ${lastV.toFixed(1)}`, padL + plotW + 4, rTop + 8)
      }
      ctx.fillStyle = '#8b949e'
      ctx.font = '9px ui-monospace, monospace'
      ctx.fillText('RSI(14)', padL + 2, rTop + 8)
    }
  }, [data, levels, zone, height, rsiHeight])

  // etykieta stanu nad wykresem
  const stateTxt = planStateText(planState, trigger)
  const stateCol = PLAN_STATE_COLOR[(planState || '').toUpperCase()] || '#8b949e'

  return (
    <div ref={wrapRef} style={{ width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
        <span style={{
          color: stateCol, border: `1px solid ${stateCol}`, borderRadius: '10px',
          padding: '1px 9px', fontSize: '11px', fontWeight: 'bold', background: `${stateCol}18`,
        }}>{stateTxt}</span>
        <span style={{ color: '#8b949e', fontSize: '11px' }}>
          {symbol} · {tf} · {bars} świec
        </span>
      </div>
      {loading && <div style={{ color: '#8b949e', fontSize: '11px', padding: '12px 0' }}>⏳ Ładowanie wykresu…</div>}
      {err && <div style={{ color: '#ff7b72', fontSize: '11px', padding: '12px 0' }}>⚠️ wykres niedostępny: {err}</div>}
      {!loading && !err && (
        <canvas ref={canvasRef} style={{ display: 'block', width: '100%' }} />
      )}
    </div>
  )
}
