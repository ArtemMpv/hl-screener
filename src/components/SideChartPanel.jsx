/**
 * SideChartPanel.jsx — WBU DOWANY BOCZNY WYKRES dla setupu (karta t_bc647a5f).
 *
 * CO ROBI (spec Billa + decyzja Artema):
 *   Po wybraniu setupu (Pulpit / Obserwacje) z boku otwiera się panel z
 *   interaktywnym wykresem świecowym na NASZYCH świecach
 *   (`data/<T>/perp/hyperliquid/<tf>/data.json` przez API) i automatycznie
 *   rysuje linie propozycji tradu: Entry/Trigger, Entry (limit), Stop Loss
 *   (invalidation), TP1, TP2 oraz aktualną cenę.
 *
 *   INTERAKTYWNOŚĆ (kluczowe): linie Entry, SL, TP1 i TP2 są PRZESUWALNE
 *   myszką bezpośrednio na wykresie. W trakcie przeciągania R:R przelicza się
 *   NA ŻYWO; puszczenie linii AUTO-ZAPISUJE skorygowane poziomy
 *   (POST /api/v1/obs/:id/levels → tabela obs_level_overrides + odbicie w
 *   observations.context_json), więc Bill i system widzą feedback Artema od razu.
 *
 * BIBLIOTEKA: TradingView Lightweight Charts v5 (Apache-2.0, już w
 *   dependencies). Reseach Billa (deleg_312adce4) wybrał ją na MVP:
 *   setData() dla świec + createPriceLine() na poziomy. LWC nie ma wbudowanego
 *   dragowania linii, dlatego nakładka DOM (handle) mapuje Y → cenę przez
 *   `series.coordinateToPrice()` i przesuwa `priceLine.applyOptions({price})`.
 *
 * ZASADY (spójne z resztą UI):
 *  - Świece, poziomy i cena teraz PRZYCHODZĄ z API. Backend:
 *      GET  /api/v1/obs/:id/chart?bars=&tf=   (świece + levels + targets + rr)
 *      GET  /api/v1/candles?token=&tf=&bars=  (gdy setup nie ma obs id)
 *      POST /api/v1/obs/:id/levels            (zapis korekty PM po drag)
 *  - R:R na żywo w trakcie przeciągania to PODGLĄD; wartość obowiązującą
 *    liczy backend i odsyła w odpowiedzi zapisu.
 *  - Korekta PM NIE zmienia planów silników ani paper tradingu (warstwa opinii).
 *  - Brak danych => "brak danych" (szary, kursywa). Nigdy wymyślona liczba.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createChart, CandlestickSeries, HistogramSeries, LineStyle, createSeriesMarkers,
} from 'lightweight-charts'
import { C, MONO, MISSING } from './ui-kit'
import { API_BASE } from '../layers'

/* ═══════════════════ część CZYSTA (testy: src/tests/sideChart.test.js) ═══════ */

const TF_CHOICES = ['15m', '1h', '3h', '1d']
const BARS_DEFAULT = 300
/** które linie można przeciągać na wykresie (spec Artema: Entry, SL, TP1, TP2) */
const DRAGGABLE = ['entry', 'sl', 'tp1', 'tp2']

/** cena z sensowną precyzją (bez zer końcowych) — 5 miejsc od 0,01; 7 niżej */
export function fmtPx(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n >= 1000) return n.toLocaleString('pl-PL', { maximumFractionDigits: 2 })
  const d = n >= 0.01 ? 5 : 7
  return String(Number(n.toFixed(d)))
}

/** % różnicy poziomu do ceny teraz (znak = gdzie poziom leży względem ceny) */
export function distPct(level, price) {
  const l = Number(level)
  const p = Number(price)
  if (!Number.isFinite(l) || !Number.isFinite(p) || l <= 0 || p <= 0) return null
  return ((l - p) / p) * 100
}

/**
 * R:R ze strony (podgląd na żywo i walidacja po stronie UI).
 * LONG: sl < entry < tp · SHORT: tp < entry < sl. Geometria odwrócona → null.
 */
export function localRr(direction, entry, sl, tp) {
  const e = Number(entry), s = Number(sl), t = Number(tp)
  if (![e, s, t].every(v => Number.isFinite(v) && v > 0)) return null
  const risk = Math.abs(e - s)
  if (!(risk > 0)) return null
  const short = String(direction || '').toUpperCase() === 'SHORT'
  const ok = short ? (t <= e && s > e) : (t >= e && s < e)
  if (!ok) return null
  return Math.abs(t - e) / risk
}

/** czy geometria jest poprawna dla strony (do blokady zapisu z UI) */
export function geometryOk(direction, entry, sl, tp1, tp2) {
  const e = Number(entry), s = Number(sl)
  if (![e, s].every(v => Number.isFinite(v) && v > 0)) return null   // brak danych do oceny
  const short = String(direction || '').toUpperCase() === 'SHORT'
  if (short ? !(s > e) : !(s < e)) return false
  const t1 = Number(tp1)
  if (Number.isFinite(t1) && t1 > 0) {
    if (short ? !(t1 <= e) : !(t1 >= e)) return false
    const t2 = Number(tp2)
    if (Number.isFinite(t2) && t2 > 0) {
      if (short ? !(t2 <= t1) : !(t2 >= t1)) return false
    }
  }
  return true
}

/**
 * Ograniczenie przeciąganej linii do geometrycznie POPRAWNYCH widełek.
 * Dzięki temu Artem nie da się przeciągnąć SL nad wejście (LONG) ani TP pod
 * wejście — korekta zawsze zostaje zapisywalna, a R:R na żywo nie oszukuje.
 * `levels` = aktualne poziomy (entry/sl/tp1/tp2), direction LONG/SHORT.
 * Zwraca cenę (sklamrowaną) — bez mutacji.
 */
export function clampLevel(key, price, levels, direction) {
  const p = Number(price)
  if (!Number.isFinite(p) || p <= 0) return null
  const short = String(direction || '').toUpperCase() === 'SHORT'
  const e = Number(levels && levels.entry)
  const s = Number(levels && levels.sl)
  const t1 = Number(levels && levels.tp1)
  const t2 = Number(levels && levels.tp2)
  // margines: 1/100000 ceny — poziomy mogą się stykać, ale nie przecinać
  const eps = p * 1e-5
  const has = (v) => Number.isFinite(v) && v > 0
  if (key === 'entry') {
    let lo = null, hi = null
    if (short) {
      if (has(t1)) lo = t1 + eps
      if (has(s)) hi = s - eps
    } else {
      if (has(s)) lo = s + eps
      if (has(t1)) hi = t1 - eps
    }
    let out = p
    if (lo != null) out = Math.max(out, lo)
    if (hi != null) out = Math.min(out, hi)
    return out
  }
  if (key === 'sl') {
    if (!has(e)) return p
    return short ? Math.max(p, e + eps) : Math.min(p, e - eps)
  }
  if (key === 'tp1') {
    let out = p
    if (has(e)) out = short ? Math.min(out, e - eps) : Math.max(out, e + eps)
    if (has(t2)) out = short ? Math.max(out, t2) : Math.min(out, t2)
    return out
  }
  if (key === 'tp2') {
    if (!has(t1)) return p
    return short ? Math.min(p, t1) : Math.max(p, t1)
  }
  return p
}

/**
 * Świece z API ([ts_ms, o, h, l, c, v, ...]) → format Lightweight Charts.
 * LWC wymaga czasu w SEKUNDACH, rosnąco i BEZ duplikatów (inaczej rzuca
 * "data must be asc ordered by time"). Dedupe zostawia OSTATNI wpis dla ts
 * (kolektor potrafi dopisać bar ponownie).
 */
export function toChartCandles(candles) {
  const list = Array.isArray(candles) ? candles : []
  const byTime = new Map()
  for (const r of list) {
    if (!Array.isArray(r) || r.length < 5) continue
    const ts = Number(r[0])
    const o = Number(r[1]), h = Number(r[2]), l = Number(r[3]), c = Number(r[4])
    if (!Number.isFinite(ts) || ts <= 0) continue
    if (![o, h, l, c].every(Number.isFinite)) continue
    if (o <= 0 || h <= 0 || l <= 0 || c <= 0) continue
    const time = Math.floor(ts > 1e11 ? ts / 1000 : ts)   // ms → s (odporne na oba)
    byTime.set(time, { time, open: o, high: h, low: l, close: c })
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time)
}

/** świece + wolumen (histogram) w jednym przejściu */
export function toChartVolumes(candles) {
  const list = Array.isArray(candles) ? candles : []
  const byTime = new Map()
  for (const r of list) {
    if (!Array.isArray(r) || r.length < 5) continue
    const ts = Number(r[0])
    if (!Number.isFinite(ts) || ts <= 0) continue
    const time = Math.floor(ts > 1e11 ? ts / 1000 : ts)
    const c = Number(r[4])
    const v = Number(r[5] || 0)
    if (!Number.isFinite(c) || !Number.isFinite(v)) continue
    const up = Number(r[1]) <= c
    byTime.set(time, {
      time, value: v,
      color: up ? 'rgba(63,185,80,0.35)' : 'rgba(248,81,73,0.35)',
    })
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time)
}

/**
 * Payload API (/obs/:id/chart albo /candles) → lista linii poziomych.
 * KOLEJNOŚĆ ma znaczenie: najpierw entry, potem SL, na końcu TP.
 * Dedupe: jeśli dwa poziomy mają TĘ SAMĄ cenę, zostaje pierwszy (np. entry
 * == trigger przy planie "na triggerze"), żeby nie rysować dwóch linii w jednym
 * miejscu i nie dublować etykiety na osi.
 */
export function buildLevelLines(chart) {
  const lv = (chart && chart.levels) || {}
  const targets = Array.isArray(chart && chart.targets) ? chart.targets : []
  const tgtPrice = (i) => {
    const t = targets[i]
    const v = t ? Number(t.price) : NaN
    return Number.isFinite(v) && v > 0 ? v : null
  }
  const cands = [
    { key: 'entry', label: 'ENTRY/TRIGGER', value: lv.entry_trigger ?? lv.entry, color: C.accent, lineStyle: LineStyle.Solid, lineWidth: 2 },
    // gdy PM skorygował wejście, stary poziom planu zostaje jako ODNIESIENIE
    { key: 'entry_limit', label: chart && chart.override ? 'PLAN entry' : 'ENTRY (limit)', value: lv.entry_limit, color: 'rgba(88,166,255,0.65)', lineStyle: LineStyle.Dashed, lineWidth: 1 },
    { key: 'sl', label: 'SL', value: lv.sl ?? lv.invalidation, color: C.bad, lineStyle: LineStyle.Solid, lineWidth: 2 },
    { key: 'tp1', label: 'TP1', value: lv.tp1 ?? tgtPrice(0), color: C.ok, lineStyle: LineStyle.Solid, lineWidth: 1 },
    { key: 'tp2', label: 'TP2', value: lv.tp2 ?? tgtPrice(1), color: 'rgba(63,185,80,0.7)', lineStyle: LineStyle.Dashed, lineWidth: 1 },
  ]
  const out = []
  const seen = new Set()
  for (const c of cands) {
    const v = Number(c.value)
    if (!Number.isFinite(v) || v <= 0) continue          // brak poziomu = brak linii
    const rounded = Number(v.toPrecision(12))
    if (seen.has(rounded)) continue                       // ta sama cena dwa razy
    seen.add(rounded)
    out.push({ ...c, value: v, draggable: DRAGGABLE.includes(c.key) })
  }
  return out
}

/** "+2,31%" / "−0,84%" (prawdziwy minus, przecinek PL) */
export function fmtPct(v, digits = 2) {
  const n = Number(v)
  if (!Number.isFinite(n)) return null
  const s = Math.abs(n).toLocaleString('pl-PL', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  return (n < 0 ? '−' : '+') + s + '%'
}

/** R:R do wyświetlenia (2 miejsca, przecinek PL) */
export function fmtRr(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return null
  return n.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/**
 * Etykieta stanu TRIGGERA przy linii ENTRY/TRIGGER (karta t_c8ae21c9).
 *
 * UWAGA: to NIE jest `plan_state` (`CZEKA`/`GOTOWE`/`NIEAKTUALNE` z planu —
 * tam `GOTOWE` = trigger + sweep + RR). Tutaj chodzi WYŁĄCZNIE o to, czy knot
 * dotknął linii triggera po obserwacji: `trigger_hit_ts` z API.
 *   brak dotknięcia → CZEKA, dotknięcie → `ZALICZONY 12:35` (godzina lokalna).
 */
export function triggerStateLabel(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return { hit: false, text: 'CZEKA', ts: null }
  const hhmm = new Date(n).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })
  return { hit: true, text: `ZALICZONY ${hhmm}`, ts: n }
}

/** czas zatwierdzenia (HH:MM) — do potwierdzenia „✓ uzbrojone" */
export function fmtTime(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return null
  return new Date(n).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** marker obserwacji/triggera z API → marker LWC (tylko gdy ts w zakresie świec) */
export function toChartMarkers(markers, candles) {
  const list = Array.isArray(markers) ? markers : []
  if (!list.length) return []
  const times = (Array.isArray(candles) ? candles : []).map(c => c.time)
  if (!times.length) return []
  const min = times[0], max = times[times.length - 1]
  const out = []
  for (const m of list) {
    const ts = Number(m && m.ts)
    if (!Number.isFinite(ts) || ts <= 0) continue
    let time = Math.floor(ts > 1e11 ? ts / 1000 : ts)
    if (time < min) time = min          // poza lewą krawędzią → przyklej do pierwszej
    if (time > max) time = max
    const isObs = String(m.type || '') === 'observation'
    out.push({
      time,
      position: isObs ? 'belowBar' : 'aboveBar',
      color: isObs ? C.purple : C.warn,
      shape: isObs ? 'circle' : 'arrowDown',
      text: isObs ? 'obs' : 'trigger',
    })
  }
  return out.sort((a, b) => a.time - b.time)
}

/* ═══════════════════════════════ widok ═══════════════════════════════════ */

const drawer = {
  position: 'fixed', top: 0, right: 0, bottom: 0, width: 560, maxWidth: '96vw',
  background: C.panel, borderLeft: `1px solid ${C.line}`, zIndex: 900,
  boxShadow: '-12px 0 28px rgba(0,0,0,0.55)', display: 'flex', flexDirection: 'column',
}

function LevelRow({ line, price, live, onChange, disabled, state, badge }) {
  const d = distPct(line.value, price)
  const dtxt = fmtPct(d)
  return (
    <div data-testid={`level-${line.key}`}
      style={{ display: 'flex', alignItems: 'baseline', gap: 6, fontFamily: MONO, fontSize: 11 }}>
      <span style={{ width: 9, height: 3, background: line.color, borderRadius: 1, display: 'inline-block' }} />
      <span style={{ color: C.dim, minWidth: 96, fontSize: 10 }}>{line.label}</span>
      <b style={{ color: line.color, minWidth: 82, textAlign: 'right' }}>{fmtPx(line.value) ?? MISSING}</b>
      <span style={{ color: d == null ? C.dim : d > 0 ? C.ok : C.bad, fontSize: 10, minWidth: 64, textAlign: 'right' }}>
        {dtxt ?? MISSING}
      </span>
      {state ? (
        <span data-testid="trigger-state"
          title={state.hit
            ? 'knot dotknął linii triggera po obserwacji — to NIE stan planu (CZEKA/GOTOWE)'
            : 'trigger nietknięty od obserwacji — czeka na cenę'}
          style={{
            fontSize: 9, fontFamily: MONO, padding: '0 5px', borderRadius: 3,
            border: `1px solid ${state.hit ? C.ok : C.line}`,
            color: state.hit ? C.ok : C.dim,
            background: state.hit ? 'rgba(63,185,80,0.12)' : 'transparent',
            whiteSpace: 'nowrap',
          }}>{state.text}</span>
      ) : null}
      {badge ? (
        <span data-testid={`level-badge-${line.key}`} title={badge.title || null}
          style={{
            fontSize: 9, fontFamily: MONO, padding: '0 5px', borderRadius: 3,
            border: `1px solid ${C.bad}`, color: C.bad,
            background: 'rgba(248,81,73,0.12)', whiteSpace: 'nowrap',
          }}>{badge.text}</span>
      ) : null}
      {line.draggable && !disabled ? (
        <span style={{ fontSize: 9, color: live ? C.warn : C.dim, minWidth: 60 }}
          title="Przeciągnij linię na wykresie (albo wpisz cenę tutaj) — zmiana zapisuje się automatycznie">
          {live ? '← przesuwasz' : '⠿ przeciągnij'}
        </span>
      ) : null}
      {line.draggable && !disabled ? (
        <input
          data-testid={`level-input-${line.key}`}
          type="number" step="any" defaultValue=""
          placeholder={fmtPx(line.value) ?? ''}
          onKeyDown={e => {
            if (e.key !== 'Enter') return
            const v = Number(e.currentTarget.value)
            if (Number.isFinite(v) && v > 0) onChange(line.key, v)
            e.currentTarget.value = ''
          }}
          style={{
            width: 84, fontSize: 10, fontFamily: MONO, padding: '1px 4px',
            background: C.panel2, color: C.txt, border: `1px solid ${C.line}`, borderRadius: 3,
          }} />
      ) : null}
    </div>
  )
}

/**
 * @param setup {{ id?, token, tf?, direction?, engine?, state?, score?, rr? } | null}
 *   `id` = id obserwacji → pełny payload z /api/v1/obs/:id/chart (levels z API)
 *   i możliwość zapisu korekty. Bez `id` → /api/v1/candles (tylko świece).
 * @param onClose () => void
 */
export default function SideChartPanel({ setup, onClose }) {
  const token = setup?.token || null
  const obsId = setup?.id ? Number(setup.id) : null
  const direction = setup?.direction || null
  const [tf, setTf] = useState(TF_CHOICES.includes(setup?.tf) ? setup.tf : '1h')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  // poziomy efektywne (po ewentualnej korekcie PM) — źródło prawdy dla linii
  const [levels, setLevels] = useState(null)
  const [dragging, setDragging] = useState(null)     // klucz aktualnie przeciąganej linii
  const [saving, setSaving] = useState(false)
  const [saveMsg, setSaveMsg] = useState(null)        // {ok, text}
  const [tick, setTick] = useState(0)                 // wymuszenie przeliczenia pozycji handle
  // ── „Akceptuję" (karta t_c8ae21c9): uzbrojenie limitu POST-ONLY ──
  const [paperOrder, setPaperOrder] = useState(null)   // {status, reviewed_ts, ...} z API
  const [acceptS, setAcceptS] = useState('idle')       // idle | busy | ok | error
  const [acceptMsg, setAcceptMsg] = useState(null)
  const [acceptTs, setAcceptTs] = useState(null)

  const boxRef = useRef(null)
  const overlayRef = useRef(null)
  const chartRef = useRef(null)
  const candleRef = useRef(null)
  const volRef = useRef(null)
  const linesRef = useRef({})          // key -> IPriceLine
  const handlesRef = useRef({})        // key -> DOM node (chip)
  const markersRef = useRef(null)
  const stateRef = useRef({ levels: null, dragging: null })
  stateRef.current = { levels, dragging }

  // zmiana setupu → wróć do TF setupu (inaczej 15m z poprzedniego tokenu)
  useEffect(() => {
    setTf(TF_CHOICES.includes(setup?.tf) ? setup.tf : '1h')
  }, [obsId, setup?.token, setup?.tf])

  /* ── dane: jedno miejsce decyduje o URL, UI nic nie liczy ── */
  useEffect(() => {
    if (!token) { setData(null); return }
    let alive = true
    const base = API_BASE()
    const url = obsId
      ? `${base}/api/v1/obs/${obsId}/chart?bars=${BARS_DEFAULT}&tf=${encodeURIComponent(tf)}`
      : `${base}/api/v1/candles?token=${encodeURIComponent(token)}&tf=${encodeURIComponent(tf)}&bars=${BARS_DEFAULT}`
    setLoading(true); setError(null); setSaveMsg(null)
    // Zmiana setupu/TF: czyścimy poprzedni payload, żeby nagłówek nowego tokenu
    // nie pokazywał przez chwilę ceny i poziomów POPRZEDNIEGO.
    setData(null); setLevels(null)
    fetch(url)
      .then(async r => {
        const txt = await r.text()
        let j = null
        try { j = JSON.parse(txt) } catch { j = null }
        if (!r.ok) throw new Error((j && (j.error || j.message)) || `HTTP ${r.status}`)
        if (!j) throw new Error('API nie zwróciło JSON')
        return j
      })
      .then(j => {
        if (!alive) return
        setData(j)
        const lv = j.levels || {}
        setLevels({
          entry: lv.entry_trigger ?? lv.entry ?? null,
          entry_trigger: lv.entry_trigger ?? lv.entry ?? null,
          entry_limit: lv.entry_limit ?? null,
          sl: lv.sl ?? lv.invalidation ?? null,
          tp1: lv.tp1 ?? null,
          tp2: lv.tp2 ?? null,
        })
        // stan zlecenia tego setupu (po ponownym otwarciu panelu od razu widać,
        // że setup jest już uzbrojony — bez tego PM klikałby drugi raz)
        const po = j && j.paper_order ? j.paper_order : null
        setPaperOrder(po)
        setAcceptS('idle'); setAcceptMsg(null)
        setAcceptTs(po && po.reviewed_ts ? Number(po.reviewed_ts) : null)
        setLoading(false)
      })
      .catch(e => { if (!alive) return; setError(String(e.message || e)); setData(null); setLoading(false) })
    return () => { alive = false }
  }, [token, tf, obsId])

  /* ── wykres: tworzony RAZ, dane podmieniane (bez migotania) ── */
  const ensureChart = useCallback(() => {
    if (chartRef.current || !boxRef.current) return chartRef.current
    const el = boxRef.current
    const chart = createChart(el, {
      width: el.clientWidth, height: Math.max(el.clientHeight, 200),
      layout: { background: { color: C.panel }, textColor: C.dim, fontSize: 10, attributionLogo: false },
      grid: { vertLines: { color: 'rgba(48,54,61,0.45)' }, horzLines: { color: 'rgba(48,54,61,0.45)' } },
      rightPriceScale: { borderColor: C.line, scaleMargins: { top: 0.06, bottom: 0.26 } },
      timeScale: { borderColor: C.line, timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { mode: 0 },
      localization: { locale: 'pl-PL', priceFormatter: (p) => fmtPx(p) ?? String(p) },
    })
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: C.ok, downColor: C.bad, borderVisible: false,
      wickUpColor: C.ok, wickDownColor: C.bad,
      priceLineVisible: true, priceLineColor: C.warn, priceLineStyle: LineStyle.Dotted,
      lastValueVisible: true,
    })
    const vol = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false,
    })
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } })
    chartRef.current = chart
    candleRef.current = candles
    volRef.current = vol
    try { markersRef.current = createSeriesMarkers(candles, []) } catch { markersRef.current = null }

    const ro = new ResizeObserver(() => {
      if (!chartRef.current || !boxRef.current) return
      chartRef.current.applyOptions({
        width: boxRef.current.clientWidth,
        height: Math.max(boxRef.current.clientHeight, 200),
      })
      setTick(t => t + 1)
    })
    ro.observe(el)
    chart._ro = ro
    // zoom/pan zmienia mapowanie cena→piksel, więc chipsy muszą wrócić na swoje miejsca
    const onRange = () => setTick(t => t + 1)
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange)
    chart._onRange = onRange
    return chart
  }, [])

  useEffect(() => () => {
    const chart = chartRef.current
    if (chart) {
      try { chart._ro && chart._ro.disconnect() } catch { /* ignore */ }
      try { chart._onRange && chart.timeScale().unsubscribeVisibleLogicalRangeChange(chart._onRange) } catch { /* ignore */ }
      try { chart.remove() } catch { /* ignore */ }
    }
    chartRef.current = null; candleRef.current = null; volRef.current = null
    markersRef.current = null; linesRef.current = {}; handlesRef.current = {}
  }, [])

  const chartCandles = useMemo(() => toChartCandles(data?.candles), [data])
  const levelLines = useMemo(() => {
    if (!data) return []
    const eff = { ...(data.levels || {}), ...(levels || {}) }
    return buildLevelLines({ ...data, levels: eff })
  }, [data, levels])
  const priceNow = useMemo(() => {
    const p = Number(data?.price_now)
    if (Number.isFinite(p) && p > 0) return p
    const last = chartCandles[chartCandles.length - 1]
    return last ? last.close : null
  }, [data, chartCandles])

  /* ── wstawienie DANYCH (świece + wolumen + markery) ── */
  useEffect(() => {
    if (!token) return
    ensureChart()
    const candles = candleRef.current
    const vol = volRef.current
    if (!candles) return
    candles.setData(chartCandles)
    if (vol) vol.setData(toChartVolumes(data?.candles))
    if (markersRef.current) {
      try { markersRef.current.setMarkers(toChartMarkers(data?.markers, chartCandles)) } catch { /* ignore */ }
    }
    if (chartCandles.length) chartRef.current?.timeScale().fitContent()
    setTick(t => t + 1)
  }, [token, chartCandles, data, ensureChart])

  /* ── POZIOMY: linie aktualizowane w miejscu (bez remove/recreate w trakcie
   *    przeciągania — inaczej każdy ruch myszy kasowałby linię) ── */
  useEffect(() => {
    const candles = candleRef.current
    if (!candles) return
    const want = new Map(levelLines.map(l => [l.key, l]))
    for (const key of Object.keys(linesRef.current)) {
      if (want.has(key)) continue
      try { candles.removePriceLine(linesRef.current[key]) } catch { /* ignore */ }
      delete linesRef.current[key]
    }
    for (const l of levelLines) {
      const existing = linesRef.current[l.key]
      if (existing) {
        try {
          existing.applyOptions({
            price: l.value, color: l.color, title: l.label,
            lineWidth: l.lineWidth, lineStyle: l.lineStyle,
          })
        } catch { /* ignore */ }
      } else {
        try {
          linesRef.current[l.key] = candles.createPriceLine({
            price: l.value, color: l.color, lineWidth: l.lineWidth,
            lineStyle: l.lineStyle, axisLabelVisible: true, title: l.label,
          })
        } catch { /* ignore */ }
      }
    }
  }, [levelLines])

  /* ── pozycjonowanie chipów (cena → piksel) po każdej zmianie skali/zoom ── */
  useEffect(() => {
    const candles = candleRef.current
    if (!candles) return
    const plotW = (() => {
      try {
        const ps = chartRef.current?.priceScale('right')
        const w = ps && typeof ps.width === 'function' ? ps.width() : null
        return Number.isFinite(w) && w > 0 ? w : 60
      } catch { return 60 }
    })()
    for (const line of levelLines) {
      const el = handlesRef.current[line.key]
      if (!el) continue
      const y = candles.priceToCoordinate(line.value)
      if (y == null || !Number.isFinite(y)) { el.style.display = 'none'; continue }
      el.style.display = 'flex'
      el.style.top = `${Math.round(y)}px`
      el.style.right = `${plotW + 6}px`
    }
  }, [levelLines, tick, data, chartCandles])

  /* ── zapis korekty (auto-save po puszczeniu linii / po wpisaniu ceny) ── */
  const saveLevels = useCallback(async (next, movedKey) => {
    if (!obsId) return
    const geo = geometryOk(direction, next.entry, next.sl, next.tp1, next.tp2)
    if (geo === false) {
      setSaveMsg({ ok: false, text: `nie zapisano — geometria ${String(direction).toUpperCase()} nieprawidłowa (SL/TP po złej stronie wejścia)` })
      return
    }
    setSaving(true)
    setSaveMsg(null)
    try {
      const body = { source: movedKey ? `chart_drag:${movedKey}` : 'chart_panel' }
      for (const k of ['entry', 'sl', 'tp1', 'tp2']) {
        const v = Number(next[k])
        if (Number.isFinite(v) && v > 0) body[k] = v
      }
      const res = await fetch(`${API_BASE()}/api/v1/obs/${obsId}/levels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) {
        setSaveMsg({ ok: false, text: `nie zapisano: ${j.error || 'HTTP ' + res.status}` })
        return
      }
      const lv = j.levels || {}
      setLevels({
        entry: lv.entry_trigger ?? lv.entry ?? next.entry,
        entry_trigger: lv.entry_trigger ?? lv.entry ?? next.entry,
        entry_limit: lv.entry_limit ?? next.entry_limit ?? null,
        sl: lv.sl ?? next.sl,
        tp1: lv.tp1 ?? next.tp1,
        tp2: lv.tp2 ?? next.tp2,
      })
      const t = new Date().toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })
      const rr = j.rr || {}
      // panel od razu wie, że setup ma korektę PM (badge + „↺ plan")
      setData(d => (d ? { ...d, override: j.override || { ts: Date.now() } } : d))
      setSaveMsg({
        ok: true,
        text: `zapisano ${t} · R:R TP1 ${fmtRr(rr.now_tp1) ?? MISSING} · TP2 ${fmtRr(rr.now_tp2) ?? MISSING}`,
      })
    } catch (e) {
      setSaveMsg({ ok: false, text: `nie zapisano: ${e.message || e}` })
    } finally {
      setSaving(false)
    }
  }, [obsId, direction])

  /* ── DRAG: pointer na chipie → cena z osi → przesunięcie linii ── */
  const onPointerDown = useCallback((key) => (e) => {
    if (!obsId) return
    const candles = candleRef.current
    const box = boxRef.current
    if (!candles || !box) return
    e.preventDefault()
    e.stopPropagation()
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    setDragging(key)
    setSaveMsg(null)

    const rect = box.getBoundingClientRect()
    const move = (ev) => {
      const y = Math.max(0, Math.min(rect.height, ev.clientY - rect.top))
      const raw = candles.coordinateToPrice(y)
      const cur = stateRef.current.levels || {}
      // klampowanie: linia nie może przeskoczyć na złą stronę wejścia (SL/TP)
      const p = clampLevel(key, raw, cur, direction)
      if (p == null) return
      const next = { ...cur, [key]: p }
      if (key === 'entry') next.entry_trigger = p     // entry == trigger w tym UI
      stateRef.current.levels = next
      setLevels(next)                                  // legenda + R:R na żywo
      const line = linesRef.current[key]
      if (line) { try { line.applyOptions({ price: p }) } catch { /* ignore */ } }
      const el = handlesRef.current[key]
      if (el) {
        const yy = candles.priceToCoordinate(p)
        if (yy != null && Number.isFinite(yy)) el.style.top = `${Math.round(yy)}px`
      }
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      setDragging(null)
      const final = stateRef.current.levels || {}
      saveLevels(final, key)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up, { once: true })
  }, [obsId, saveLevels, direction])

  const onInputChange = useCallback((key, value) => {
    const cur = stateRef.current.levels || {}
    const next = { ...cur, [key]: value }
    if (key === 'entry') next.entry_trigger = value
    stateRef.current.levels = next
    setLevels(next)
    saveLevels(next, `${key}:wpisane`)
  }, [saveLevels])

  /* ── „Akceptuję": uzbrojenie limitu POST-ONLY (karta t_c8ae21c9) ──
   * Wysyłamy AKTUALNE poziomy z linii (po ewentualnym dragu) — backend zrobi
   * walidację TĄ SAMĄ funkcją co korekta i zapisze `paper_orders.approved`.
   * Pozycji NIE otwieramy: wypełnienie robi Python (`paper_orders_fill`). */
  const doAccept = useCallback(async () => {
    if (!obsId || acceptS === 'busy') return
    const cur = stateRef.current.levels || levels || {}
    const body = { obs_id: obsId, reviewer: 'artem', note: 'panel boczny: Akceptuję' }
    for (const k of ['entry', 'sl', 'tp1', 'tp2']) {
      const v = Number(cur[k])
      if (Number.isFinite(v) && v > 0) body[k] = v
    }
    setAcceptS('busy'); setAcceptMsg('zatwierdzam…')
    try {
      const res = await fetch(`${API_BASE()}/api/v1/paper/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) {
        // 422 niesie KONKRETNĄ przyczynę walidacji geometrii (nie „błąd")
        setAcceptS('error')
        setAcceptMsg(String(j.error || `HTTP ${res.status}`))
        return
      }
      const o = j.order || null
      setPaperOrder(o)
      // karta t_4356016a: backend mógł uzbroić limit i OD RAZU odrzucić go jako
      // taker (post_only_cross). To nie jest sukces „w kolejce" — pokazujemy
      // konkretną przyczynę i pozwalamy poprawić Entry oraz kliknąć ponownie.
      if (j.warning) {
        setAcceptS('error')
        setAcceptTs(o && o.reviewed_ts ? Number(o.reviewed_ts) : null)
        setAcceptMsg(String(j.warning.message || j.warning.reason || 'limit po złej stronie rynku')
          + ' — popraw Entry i zatwierdź ponownie')
        return
      }
      // Karta t_4c158a63 §5: tor `artem_reviewed` NIE jest torem handlowym.
      // Backend zwraca `action='correct'` + `armed=false` — poziomy zapisane
      // w audycie (obs_level_overrides), BEZ zlecenia. Nie wolno wtedy
      // pokazywac "w kolejce post-only" (to by bylo klamstwo).
      if (j && j.armed === false && j.action === 'correct') {
        setAcceptS('corrected')
        setAcceptTs(o && o.reviewed_ts ? Number(o.reviewed_ts) : Date.now())
        setAcceptMsg(j.note || 'poziomy poprawione i zapisane w audycie — bez zlecenia')
        return
      }
      setAcceptS('ok')
      setAcceptTs(o && o.reviewed_ts ? Number(o.reviewed_ts) : Date.now())
      setAcceptMsg(null)
    } catch (e) {
      setAcceptS('error')
      setAcceptMsg(`nie zatwierdzono: ${e.message || e}`)
    }
  }, [obsId, levels, acceptS])

  /* ── Esc zamyka panel (klawiatura = interaktywność bez pułapek) ── */
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose?.() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  if (!token) return null

  const dir = String(direction || '').toUpperCase()
  const dirColor = dir === 'LONG' ? C.ok : dir === 'SHORT' ? C.bad : C.dim
  const headBits = [
    setup?.engine ? String(setup.engine).replace(/_/g, ' ') : null,
    setup?.state ? String(setup.state).toUpperCase() : null,
    setup?.score != null ? `ocena ${setup.score}` : null,
  ].filter(Boolean)

  // R:R: plan (z API) vs na żywo (po przeciągnięciu)
  const rrPlan = data?.rr || null
  const rrLive = levels ? {
    tp1: localRr(direction, levels.entry, levels.sl, levels.tp1),
    tp2: localRr(direction, levels.entry, levels.sl, levels.tp2),
  } : { tp1: null, tp2: null }
  const changed = !!data?.override
  const geoBad = levels ? geometryOk(direction, levels.entry, levels.sl, levels.tp1, levels.tp2) === false : false

  // ── stan triggera (etykieta przy linii ENTRY/TRIGGER) ──
  const trigState = data && obsId ? triggerStateLabel(data.trigger_hit_ts) : null
  // ── stan zlecenia / „Akceptuję" ──
  const orderStatus = paperOrder && paperOrder.status ? String(paperOrder.status) : null
  // Odrzucone PRZEZ post-only nie jest stanem końcowym: PM przesuwa Entry na
  // właściwą stronę rynku i zatwierdza ponownie (backend nadpisuje ten sam
  // wiersz `paper_orders` — karta t_4356016a).
  const postOnlyRejected = orderStatus === 'rejected'
    && String((paperOrder && paperOrder.reason) || '').startsWith('post_only_cross')
  const orderFinal = ['filled', 'rejected', 'expired', 'cancelled'].includes(orderStatus)
    && !postOnlyRejected
  const armed = orderStatus === 'approved' || orderStatus === 'pending_fill'
    || (acceptS === 'ok' && !postOnlyRejected)
  const queued = orderStatus === 'pending_review'
  const resolved = data ? data.outcome != null : false
  const geo = levels ? geometryOk(direction, levels.entry, levels.sl, levels.tp1, levels.tp2) : null

  // ── POST-ONLY pre-flight (karta t_4356016a) ──
  // Cenę referencyjną liczy backend (close ostatniej świecy DOMKNIĘTEJ przed
  // decyzją, TF obserwacji = TF zlecenia — ta sama reguła co skaner). UI tylko
  // porównuje z nią AKTUALNĄ linię Entry, więc drag od razu pokazuje, czy limit
  // byłby takerem.
  const poRef = data && data.post_only && data.post_only.known ? data.post_only : null
  const poEntry = Number(levels && levels.entry)
  const poPrice = poRef ? Number(poRef.price) : null
  const poTaker = !!poRef && Number.isFinite(poEntry) && poEntry > 0
    && Number.isFinite(poPrice)
    ? (poRef.side === 'LONG' ? poEntry >= poPrice : poEntry <= poPrice)
    : false
  const poDir = poRef ? String(poRef.side || '').toUpperCase() : ''
  const poMsg = poTaker
    ? `limit po złej stronie rynku: ${poDir} entry=${fmtPx(poEntry) ?? poEntry} `
      + `${poDir === 'LONG' ? '≥' : '≤'} cena=${fmtPx(poPrice) ?? poPrice} `
      + `(${poDir === 'LONG' ? 'limit kupna nad rynkiem' : 'limit sprzedaży pod rynkiem'}, `
      + `świeca ${poRef.tf || tf} domknięta)`
    : null
  const acceptBlock = !obsId
    ? 'brak obs_id — panel podglądu nie ma czego zatwierdzać'
    : resolved ? `obserwacja rozliczona (outcome=${data.outcome}) — nie da się zatwierdzić`
      : geo === false ? 'geometria nieprawidłowa — popraw SL/TP (muszą być po właściwej stronie wejścia)'
        : geo === null ? 'brak kompletu poziomów (entry + SL + TP1/TP2)'
          : armed ? 'już uzbrojone — limit POST-ONLY czeka na cenę (drugie kliknięcie nic nie tworzy)'
            : orderFinal ? `zlecenie w stanie ${orderStatus} — nie da się zatwierdzić`
              : null
  const canAccept = !acceptBlock && acceptS !== 'busy'

  return (
    <div style={drawer} data-testid="side-chart-panel" role="complementary" aria-label={`wykres ${token}`}>
      {/* ── nagłówek ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderBottom: `1px solid ${C.line}` }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
            <b data-testid="side-chart-token" style={{ fontFamily: MONO, fontSize: 15, color: C.strong }}>{token}</b>
            {dir ? <span style={{ color: dirColor, fontWeight: 700, fontSize: 12 }}>{dir === 'LONG' ? '↑' : '↓'} {dir}</span> : null}
            <span style={{ color: C.dim, fontFamily: MONO, fontSize: 11 }}>{tf}</span>
            <span style={{ flex: 1 }} />
            <span data-testid="side-chart-price" style={{ fontFamily: MONO, fontSize: 13, color: C.warn }}>
              {fmtPx(priceNow) ?? MISSING}
            </span>
          </div>
          <div style={{ fontSize: 9.5, color: C.dim, marginTop: 2, fontFamily: MONO }}>
            {headBits.length ? headBits.join(' · ') : 'setup Obserwatora'}
            {obsId ? ` · obs #${obsId}` : ' · bez obserwacji'}
            {changed ? <span style={{ color: C.purple }} title="poziomy skorygowane przez PM (drag na wykresie)"> · skorygowane PM</span> : null}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          {TF_CHOICES.map(t => {
            const on = t === tf
            return (
              <button key={t} onClick={() => setTf(t)} data-testid={`side-chart-tf-${t}`}
                title={`Świece ${t}`}
                style={{
                  fontSize: 10, padding: '2px 7px', borderRadius: 4, cursor: 'pointer', fontFamily: MONO,
                  border: `1px solid ${on ? C.accent : C.line}`,
                  background: on ? 'rgba(88,166,255,0.14)' : 'transparent',
                  color: on ? C.accent : C.dim, fontWeight: on ? 700 : 400,
                }}>{t}</button>
            )
          })}
        </div>
        <button onClick={onClose} data-testid="side-chart-close" title="Zamknij wykres (Esc)"
          style={{
            fontSize: 12, lineHeight: 1, padding: '4px 7px', borderRadius: 4, cursor: 'pointer',
            border: `1px solid ${C.line}`, background: 'transparent', color: C.dim,
          }}>✕</button>
      </div>

      {/* ── legenda poziomów (liczby z API; drag = korekta PM) ── */}
      <div style={{ padding: '6px 10px', borderBottom: `1px solid ${C.line2}`, display: 'flex', flexDirection: 'column', gap: 2 }}>
        {loading ? (
          <div style={{ fontSize: 11, color: C.dim, fontStyle: 'italic' }}>ładowanie świec…</div>
        ) : error ? (
          <div data-testid="side-chart-error" style={{ fontSize: 11, color: C.bad }}>wykres: {error}</div>
        ) : levelLines.length === 0 ? (
          <div data-testid="side-chart-nolevels" style={{ fontSize: 11, color: C.dim, fontStyle: 'italic' }}>
            poziomy: {MISSING} (setup bez geometrii w API)
          </div>
        ) : (
          levelLines.map(l => (
            <LevelRow key={l.key} line={l} price={priceNow} live={dragging === l.key}
              disabled={!obsId} onChange={onInputChange}
              state={l.key === 'entry' ? trigState : null}
              badge={l.key === 'entry' && poTaker && !armed
                ? { text: 'byłby taker', title: poMsg || 'limit po złej stronie rynku' }
                : null} />
          ))
        )}

        {/* R:R — na żywo z linii (po przeciągnięciu) vs RR planu silnika */}
        <div data-testid="side-chart-rr"
          style={{ display: 'flex', gap: 12, alignItems: 'baseline', marginTop: 3, fontFamily: MONO, fontSize: 10, flexWrap: 'wrap' }}>
          <span style={{ color: C.dim }}>R:R na żywo:</span>
          <span style={{ color: C.txt }}>TP1 <b style={{ color: rrLive.tp1 ? C.ok : C.dim }}>{fmtRr(rrLive.tp1) ?? MISSING}</b></span>
          <span style={{ color: C.txt }}>TP2 <b style={{ color: rrLive.tp2 ? C.ok : C.dim }}>{fmtRr(rrLive.tp2) ?? MISSING}</b></span>
          {setup?.rr != null ? (
            <span style={{ color: C.dim }}
              title="RR zapisany przez silnik (ta sama liczba co kolumna RR w tabeli) — silnik liczy go dla SWOJEGO TP, dlatego może różnić się od R:R policzonego z linii na wykresie">
              silnik RR {fmtRr(setup.rr) ?? MISSING}
            </span>
          ) : null}
          {changed && rrPlan ? (
            <span style={{ color: C.dim }}>
              plan (z linii): TP1 {fmtRr(rrPlan.plan_tp1) ?? MISSING} · TP2 {fmtRr(rrPlan.plan_tp2) ?? MISSING}
            </span>
          ) : null}
          <span style={{ flex: 1 }} />
          {changed ? (
            <button type="button" data-testid="side-chart-reset"
              onClick={() => {
                const pl = data?.plan_levels || {}
                const back = {
                  entry: pl.entry_trigger ?? pl.entry ?? null,
                  entry_trigger: pl.entry_trigger ?? pl.entry ?? null,
                  entry_limit: pl.entry_limit ?? null,
                  sl: pl.sl ?? pl.invalidation ?? null,
                  tp1: pl.tp1 ?? null,
                  tp2: pl.tp2 ?? null,
                }
                stateRef.current.levels = back
                setLevels(back)
                saveLevels(back, 'reset:plan')
              }}
              title="Przywróć poziomy z planu silnika (zapisuje powrót jako korektę)"
              style={{
                fontSize: 9, padding: '1px 6px', borderRadius: 3, cursor: 'pointer',
                border: `1px solid ${C.line}`, background: 'transparent', color: C.dim, fontFamily: MONO,
              }}>↺ plan</button>
          ) : null}
          {saving ? <span style={{ color: C.warn }}>zapisywanie…</span>
            : saveMsg ? (
              <span data-testid="side-chart-save" style={{ color: saveMsg.ok ? C.ok : C.bad }}>{saveMsg.text}</span>
            ) : null}
        </div>
        {geoBad ? (
          <div data-testid="side-chart-geo-warn" style={{ fontSize: 10, color: C.bad }}>
            geometria {dir || '?'} nieprawidłowa — popraw SL/TP przed zapisem (SL i TP muszą być po właściwej stronie wejścia)
          </div>
        ) : null}
        {poTaker && !armed ? (
          <div data-testid="side-chart-postonly-warn" style={{ fontSize: 10, color: C.bad }}>
            ⚠ {poMsg} — to byłby <b>taker</b>, nie post-only. Zlecenie poleci od razu na
            {' '}<code>rejected (post_only_cross)</code>; przesuń linię Entry na właściwą stronę rynku.
          </div>
        ) : null}

        {/* ── „Akceptuję" (karta t_c8ae21c9): jeden klik = limit POST-ONLY ── */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
          marginTop: 4, paddingTop: 5, borderTop: `1px dashed ${C.line2}`,
        }}>
          <button type="button" data-testid="accept-order"
            onClick={doAccept} disabled={!canAccept}
            title={acceptBlock || (poTaker
              ? `${poMsg} — uzbrojenie tego limitu skończy się od razu statusem rejected (post_only_cross)`
              : 'Popraw poziomy z linii → zapis korekty w audycie (obs_level_overrides). Tor artem_reviewed nie handluje — ekspozycje otwiera wyłącznie tor auto (karta t_4c158a63)')}
            style={{
              fontSize: 11, fontFamily: MONO, fontWeight: 700, padding: '3px 12px',
              borderRadius: 4, cursor: canAccept ? 'pointer' : 'not-allowed',
              border: `1px solid ${armed ? C.ok : canAccept ? C.accent : C.line}`,
              background: armed ? 'rgba(63,185,80,0.14)'
                : canAccept ? 'rgba(88,166,255,0.14)' : 'transparent',
              color: armed ? C.ok : canAccept ? C.accent : C.dim,
            }}>
            {acceptS === 'busy' ? 'zatwierdzam…'
              : acceptS === 'corrected' ? '✓ poprawiono poziomy'
                : armed ? '✓ w kolejce post-only' : 'Akceptuję'}
          </button>
          {armed && acceptTs ? (
            <span data-testid="accept-armed" style={{ fontSize: 9.5, color: C.ok, fontFamily: MONO }}>
              ✓ uzbrojone — limit post-only czeka na cenę · {fmtTime(acceptTs)}
            </span>
          ) : null}
          {!armed && queued ? (
            <span style={{ fontSize: 9.5, color: C.warn, fontFamily: MONO }}>
              propozycja czeka w kolejce przeglądu — zatwierdzenie uzbroi limit
            </span>
          ) : null}
          {postOnlyRejected && acceptS !== 'error' ? (
            <span data-testid="accept-postonly-hint" style={{ fontSize: 9.5, color: C.warn, fontFamily: MONO }}>
              zlecenie odrzucone: limit był po złej stronie rynku — popraw Entry i zatwierdź ponownie
            </span>
          ) : null}
          {acceptS === 'corrected' && acceptMsg ? (
            <span data-testid="accept-corrected" style={{ fontSize: 9.5, color: C.accent, fontFamily: MONO }}>
              {acceptMsg}
            </span>
          ) : null}
          {acceptS === 'error' && acceptMsg ? (
            <span data-testid="accept-error" style={{ fontSize: 9.5, color: C.bad, fontFamily: MONO }}>
              {acceptMsg}
            </span>
          ) : null}
          {acceptS === 'idle' && acceptBlock && !armed ? (
            <span style={{ fontSize: 9, color: C.dim, fontFamily: MONO }}>{acceptBlock}</span>
          ) : null}
        </div>
      </div>

      {/* ── wykres + nakładka z chipami do przeciągania ── */}
      <div ref={boxRef} data-testid="side-chart-canvas" style={{ flex: 1, minHeight: 220, position: 'relative' }}>
        <div ref={overlayRef} data-testid="side-chart-handles"
          style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 5 }}>
          {obsId ? levelLines.filter(l => l.draggable).map(l => (
            <div key={l.key} ref={el => { handlesRef.current[l.key] = el }}
              data-testid={`handle-${l.key}`}
              onPointerDown={onPointerDown(l.key)}
              title={`Przeciągnij: ${l.label} ${fmtPx(l.value) ?? ''} (puszczenie = automatyczny zapis)`}
              style={{
                position: 'absolute', top: 0, right: 60, left: 0, height: 14, marginTop: -7,
                display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 4,
                pointerEvents: 'auto', cursor: 'ns-resize', userSelect: 'none',
                fontFamily: MONO, fontSize: 9,
                color: dragging === l.key ? C.warn : C.txt,
                background: dragging === l.key ? 'rgba(210,153,34,0.16)' : 'transparent',
                whiteSpace: 'nowrap',
              }}>
              <span style={{
                background: dragging === l.key ? 'rgba(210,153,34,0.28)' : 'rgba(13,17,23,0.82)',
                border: `1px solid ${l.color}`, borderRadius: 3, padding: '0 4px',
                display: 'flex', alignItems: 'center', gap: 4,
              }}>
                <span>⠿</span>
                <span>{l.label}</span>
                <b style={{ color: l.color }}>{fmtPx(l.value) ?? ''}</b>
              </span>
            </div>
          )) : null}
        </div>
      </div>

      <div style={{ padding: '4px 10px', fontSize: 9, color: C.dim, borderTop: `1px solid ${C.line2}`, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <span>źródło: {obsId ? `/api/v1/obs/${obsId}/chart` : '/api/v1/candles'} · bars {chartCandles.length}</span>
        <span style={{ flex: 1 }} />
        <span>
          {obsId
            ? '⠿ przeciągnij linię = korekta PM (auto-zapis) · kółko = zoom · Esc = zamknij'
            : 'bez obs id — tylko podgląd, bez zapisu · kółko = zoom · Esc = zamknij'}
        </span>
      </div>
    </div>
  )
}
