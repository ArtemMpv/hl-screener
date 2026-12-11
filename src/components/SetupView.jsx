/**
 * SetupView.jsx — JEDEN EKRAN NA SETUP (karta t_62ec8d6b)
 *
 * Cel: po kliknięciu wiersza w Obserwacjach Artem widzi CAŁY setup w jednym
 * miejscu, bez przeskakiwania po zakładkach:
 *
 *   1. GEOMETRIA  — plan warunkowy: wejście (v2/limit), trigger (v1), SL, TP1/TP2,
 *                   RR (v2 i v1), unieważnienie, aktywacja, wygaśnięcie + odczyt struktury
 *   2. KONTEKST   — rynek 24h/vol/OI/vs BTC/sektor (/api/market/context),
 *                   osie score trend/extremity/flow (/api/v1/score/batch),
 *                   tier, dywergencja, trend 1d, kary score i ostrzeżenia
 *   3. POZIOMY    — D/W/M/Q/Y z context_json.levels (pos_in_range, dist_open_atr)
 *                   + najbliższy poziom i pivoty 1d/3h
 *   4. PŁYNNOŚĆ   — VPOC/VAH/VAL (30/90/365 dni), naked POC, POI
 *                   (/api/v1/liq-levels -> plik silnika liq_levels)
 *   5. HISTORIA   — poprzednie setupy tego tokenu z wynikiem: n, TP/SL/inwal/TTL,
 *                   WR, suma R, ostatnie 5 (z wczytanej listy obserwacji)
 *   6. OCENA PM   — status, etykiety PM, wątek komentarzy, akcje, formularz
 *
 * ZASADY (te same co w ObservationsView):
 *  - obserwacja ≠ rekomendacja, komentarz PM NIE zmienia liczb,
 *  - UI nic nie liczy poza statystyką historii (czyste zliczenie wierszy),
 *  - brak danych zawsze jawnie („brak danych" / „brak planu"), nigdy zero zamiast null,
 *  - dane rynkowe wyłącznie z API (żadnych obliczeń wskaźników w komponencie).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import PlanChart, { PLAN_STATE_COLOR, fmtPrice } from './PlanChart'
import {
  apiUrl, OBS_TAGS, TAG_LABEL, OUTCOME_LABEL, OUTCOME_COLOR, STATUS_LABEL, STATUS_COLOR,
  KIND_LABEL, fmtTs, fmtTime, fmtNum, fmtCtxValue, missingList, fmtUsd, fmtPct, signColor,
} from './obsLabels'
// Karta t_94f98662: badge widoczności niskiego score_final (etykieta, NIE filtr).
import { lowScoreBadge } from './lowScoreBadge'

const PERIODS = ['D', 'W', 'M', 'Q', 'Y']
const PERIOD_LABEL = { D: 'dzień', W: 'tydzień', M: 'miesiąc', Q: 'kwartał', Y: 'rok' }

/* ───────────────────────────── pomocnicze (czyste) ───────────────────────────── */

/**
 * Statystyka historii setupów jednego tokenu — liczy WYŁĄCZNIE wiersze, które
 * przyszły z API (żadnego modelowania). `wr` = tp / rozliczone.
 * `allRows` to lista obserwacji wczytana przez sekcję (limit 1000 najnowszych),
 * więc wynik opisuje tę listę, a nie całą bazę — komponent mówi to wprost.
 */
export function historyStats(allRows, { token, excludeId = null, tf = null, direction = null } = {}) {
  const rows = Array.isArray(allRows) ? allRows : []
  const rel = rows.filter(r => r && String(r.token) === String(token)
    && (excludeId === null || r.id !== excludeId)
    && (tf === null || r.tf === tf)
    && (direction === null || r.direction === direction))

  const by = { tp: 0, sl: 0, invalidacja: 0, wygasla_ttl: 0, nierozstrzygnieta: 0 }
  let resolved = 0
  let sumR = 0
  let nR = 0
  for (const r of rel) {
    if (!r.outcome) continue
    resolved += 1
    if (by[r.outcome] !== undefined) by[r.outcome] += 1
    if (r.outcome_r !== null && r.outcome_r !== undefined && isFinite(Number(r.outcome_r))) {
      sumR += Number(r.outcome_r)
      nR += 1
    }
  }
  const last = rel.slice().sort((a, b) => Number(b.ts) - Number(a.ts)).slice(0, 5)
  return {
    n: rel.length,
    resolved,
    open: rel.length - resolved,
    ...by,
    wr: resolved > 0 ? by.tp / resolved : null,
    sumR: nR > 0 ? sumR : null,
    avgR: nR > 0 ? sumR / nR : null,
    last,
  }
}

/**
 * Odległość ceny od poziomu w procentach (znak: poziom nad ceną = +).
 * null/undefined/pusty tekst => null (NIE 0 — inaczej brak poziomu dałby -100%).
 */
export function distPctTo(level, price) {
  if (level === null || level === undefined || level === '') return null
  if (price === null || price === undefined || price === '') return null
  const l = Number(level), p = Number(price)
  if (!isFinite(l) || !isFinite(p) || p === 0) return null
  return ((l - p) / p) * 100
}

/** Najbliższe pivoty (po |dist_atr_tf|); null gdy brak danych. */
export function nearestPivots(pivots, limit = 3) {
  const arr = Array.isArray(pivots) ? pivots.filter(x => x && isFinite(Number(x.price))) : []
  if (!arr.length) return []
  return arr.slice()
    .sort((a, b) => Math.abs(Number(a.dist_atr_tf ?? 0)) - Math.abs(Number(b.dist_atr_tf ?? 0)))
    .slice(0, limit)
}

/** Płynność: spłaszczone okna profilu + najbliższe POI (posortowane po |dist_atr_1d|). */
export function liqSummary(entry, price) {
  if (!entry || typeof entry !== 'object') return null
  const profiles = entry.profiles || {}
  const windows = Object.keys(profiles).map(w => {
    const p = profiles[w] || {}
    return {
      window: w,
      VPOC: p.VPOC ?? null,
      VAH: p.VAH ?? null,
      VAL: p.VAL ?? null,
      dVPOC: distPctTo(p.VPOC, price),
      dVAH: distPctTo(p.VAH, price),
      dVAL: distPctTo(p.VAL, price),
      n_candles: p.n_candles ?? null,
      inValueArea: (p.VAL != null && p.VAH != null && isFinite(Number(price)))
        ? (Number(price) >= Number(p.VAL) && Number(price) <= Number(p.VAH))
        : null,
    }
  })
  const poi = (Array.isArray(entry.poi) ? entry.poi : []).slice()
    .sort((a, b) => Math.abs(Number(a.dist_atr_1d ?? 0)) - Math.abs(Number(b.dist_atr_1d ?? 0)))
    .slice(0, 3)
  const naked = (Array.isArray(entry.naked_pocs) ? entry.naked_pocs : []).slice()
    .sort((a, b) => Math.abs(Number(distPctTo(a.price, price) ?? 0)) - Math.abs(Number(distPctTo(b.price, price) ?? 0)))
    .slice(0, 3)
  return { windows, poi, naked, price: entry.price ?? null, atr14_1d: entry.atr14_1d ?? null }
}

/* ───────────────────────────── małe klocki UI ───────────────────────────── */

function Kv({ k, v, color, title }) {
  return (
    <div style={S.kv} title={title || undefined}>
      <span style={S.k}>{k}</span>
      <span style={{ ...S.v, color: color || S.v.color }}>{v}</span>
    </div>
  )
}

function Block({ no, title, hint, children, error }) {
  return (
    <div style={S.card}>
      <div style={S.cardHead}>
        <span style={S.cardNo}>{no}</span>
        <span style={S.cardTitle}>{title}</span>
        {hint ? <span style={S.cardHint} title={hint}>ⓘ</span> : null}
      </div>
      {error ? <div style={S.blockErr}>{error}</div> : children}
    </div>
  )
}

/** pasek położenia ceny w przedziale okresu (0 = low, 1 = high) */
function RangeBar({ pos }) {
  const p = Number(pos)
  if (!isFinite(p)) return <span style={{ color: '#6e7681' }}>brak danych</span>
  const pct = Math.max(0, Math.min(1, p)) * 100
  return (
    <span style={S.barWrap} title={`pozycja w przedziale: ${(p * 100).toFixed(0)}%`}>
      <span style={{ ...S.barFill, left: `${pct}%` }} />
    </span>
  )
}

/* ───────────────────────────── cache zapytań (60 s) ───────────────────────────── */

const Q_CACHE = new Map()
const Q_TTL = 60000
function cachedGet(url, key) {
  const hit = Q_CACHE.get(key)
  if (hit && (Date.now() - hit.ts) < Q_TTL) return Promise.resolve(hit.data)
  return fetch(url)
    .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
    .then(j => { Q_CACHE.set(key, { ts: Date.now(), data: j }); return j })
}

/* ───────────────────────────── główny komponent ───────────────────────────── */

export default function SetupView({
  o, detail, allRows, onStatus, onCommentSaved, onClose, onTokenClick,
}) {
  const [det, setDet] = useState(detail || null)
  const [err, setErr] = useState(null)
  const [mkt, setMkt] = useState(null)
  const [mktErr, setMktErr] = useState(null)
  const [axes, setAxes] = useState(null)
  const [liq, setLiq] = useState(null)
  const [liqErr, setLiqErr] = useState(null)

  const ctx = (det && det.context_json) || o.context_json || {}
  const plan = ctx.plan || null
  const comments = (det && det.comments) || []
  const [lvl, setLvl] = useState(null)   // fallback POZIOMY, gdy obserwacja nie ma levels

  useEffect(() => { setDet(detail || null) }, [detail])

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(apiUrl(`/observations/${o.id}`))
      if (!res.ok) return
      setDet(await res.json())
    } catch { /* panel zostaje z ostatnim stanem */ }
  }, [o.id])

  useEffect(() => {
    let alive = true
    cachedGet(apiUrl('/market/context?token=' + encodeURIComponent(o.token)), 'mkt:' + o.token)
      .then(j => { if (alive) { setMkt(j); setMktErr(null) } })
      .catch(e => { if (alive) setMktErr(e.message) })
    cachedGet(apiUrl('/v1/score/batch?tokens=' + encodeURIComponent(o.token)), 'score:' + o.token)
      .then(j => { if (alive) setAxes((j.rows || {})[o.token] || null) })
      .catch(() => { if (alive) setAxes(null) })
    cachedGet(apiUrl('/v1/liq-levels?tokens=' + encodeURIComponent(o.token)), 'liq:' + o.token)
      .then(j => {
        if (!alive) return
        const row = (j.tokens || {})[o.token] || null
        if (!row) {
          setLiq(null)
          setLiqErr(j.missing_reason || `brak wpisu płynności dla ${o.token} (plik: ${j.file?.mtime_iso || 'brak'})`)
        } else {
          setLiq({ ...liqSummary(row, mkt?.price ?? row.price), as_of_1d: j.as_of_1d, generated_utc: j.generated_utc })
          setLiqErr(null)
        }
      })
      .catch(e => { if (alive) { setLiq(null); setLiqErr(e.message) } })
    return () => { alive = false }
  }, [o.token, mkt?.price])

  // POZIOMY: obserwacje T2 niosą D/W/M/Q/Y w context_json.levels, ale nie wszystkie.
  // Gdy ich nie ma, bierzemy tę samą warstwę z /api/v1/levels (levels.json) —
  // jedno źródło prawdy, dopisane jawnie jako „źródło: levels.json".
  useEffect(() => {
    if (ctx.levels) { setLvl(null); return }
    let alive = true
    cachedGet(apiUrl('/v1/levels?tf=1d&tokens=' + encodeURIComponent(o.token)), 'lvl:' + o.token)
      .then(j => {
        if (!alive) return
        setLvl({
          levels: (j.levels || {})[o.token] || null,
          pivots: ((j.pivots || {})[o.token] || {})['1d'] || [],
          as_of: j.as_of || null,
        })
      })
      .catch(() => { if (alive) setLvl(null) })
    return () => { alive = false }
  }, [ctx.levels, o.token])


  const hist = useMemo(() => historyStats(allRows, { token: o.token, excludeId: o.id }),
    [allRows, o.token, o.id])
  const histSame = useMemo(() => historyStats(allRows, {
    token: o.token, excludeId: o.id, tf: o.tf, direction: o.direction,
  }), [allRows, o.token, o.id, o.tf, o.direction])

  const dirColor = o.direction === 'LONG' ? '#7ee787' : '#ff7b72'
  const planState = (o.plan_state || ctx.plan_state || '').toUpperCase() || null
  const planColor = PLAN_STATE_COLOR[planState] || '#6e7681'
  const missing = missingList(ctx)
  // POZIOMY: najpierw to, co przyszło z triage w obserwacji; fallback = levels.json
  const lvSrc = ctx.levels || (lvl && lvl.levels) || null
  const lvFromFile = !ctx.levels && !!(lvl && lvl.levels)
  const lvPivots = (ctx.levels && ctx.levels.pivots && ctx.levels.pivots['1d']) || (lvl && lvl.pivots) || []
  const price = mkt?.price ?? plan?.price ?? (lvSrc && lvSrc.price) ?? null

  // geometria: plan warunkowy ma pierwszeństwo, ctx.* jest fallbackiem
  const entryLimit = plan?.entry ?? o.entry_limit ?? ctx.entry ?? null
  const entryTrigger = plan?.entry_trigger ?? o.entry_trigger ?? ctx.entry_trigger ?? null
  const sl = plan?.sl ?? o.invalidation ?? ctx.sl ?? null
  const tp1 = plan?.tp1 ?? ctx.tp1 ?? null
  const tp2 = plan?.tp2 ?? ctx.tp2 ?? null
  const rrV2 = plan?.rr_v2 ?? plan?.rr ?? o.rr_entry ?? ctx.rr ?? null
  const rrV1 = plan?.rr_v1 ?? null
  const c = (v) => (v === null || v === undefined ? 'brak danych' : fmtCtxValue(v))

  return (
    <div style={S.wrap} onClick={e => e.stopPropagation()} data-testid="setup-view">
      {/* ─── nagłówek: kim jest ten setup + szybkie przejścia ─── */}
      <div style={S.head}>
        <span style={S.tok}>{o.token}</span>
        <span style={{ ...S.pill, color: dirColor, borderColor: dirColor }}>{o.direction || '—'}</span>
        <span style={S.meta}>{o.tf || '—'}</span>
        <span style={S.meta}>etap <b style={{ color: '#e6edf3' }}>{o.stage ?? '—'}/6</b></span>
        <span style={S.meta}>{KIND_LABEL[o.kind] || o.kind || '—'}</span>
        <span style={{ ...S.pill, color: '#d29922', borderColor: '#d29922' }}
          title={`score bazowy ${o.score_base ?? '—'} − kary ${o.score_penalty_total ?? 0} = ${o.score_final ?? o.score_q ?? '—'}`}>
          score {o.score_final ?? o.score_q ?? '—'}
        </span>
        {/* Karta t_94f98662: widoczność niskiego score_final — etykieta, NIE filtr. */}
        {lowScoreBadge(o) ? (
          <span data-testid="setup-low-score" title={lowScoreBadge(o).title}
            style={{ ...S.pill, color: '#ff7b72', borderColor: '#ff7b72' }}>
            ⚠ niski score_final
          </span>
        ) : null}
        {planState && <span style={{ ...S.pill, color: planColor, borderColor: planColor }}>plan {planState}</span>}
        {o.outcome && (
          <span style={{ ...S.pill, color: OUTCOME_COLOR[o.outcome], borderColor: OUTCOME_COLOR[o.outcome] }}>
            {OUTCOME_LABEL[o.outcome] || o.outcome}{o.outcome_r != null ? ` (${fmtNum(o.outcome_r, 2)}R)` : ''}
          </span>
        )}
        <span style={{ flex: 1 }} />
        {typeof onTokenClick === 'function' && (
          <button type="button" style={S.btn} onClick={() => onTokenClick(o.token)}
            title="pokaż token w tabeli tokenów">→ tabela tokenów</button>
        )}
        {typeof onClose === 'function' && <button style={S.btn} onClick={onClose} title="zamknij widok setupu">✕</button>}
      </div>

      <div style={S.subhead}>
        <span style={S.meta}>ts <b style={{ color: '#e6edf3' }}>{fmtTs(o.ts)}</b></span>
        <span style={S.meta}>źródło <b style={{ color: '#e6edf3' }}>{o.source || '—'}</b></span>
        <span style={{ ...S.pill, color: STATUS_COLOR[det?.status || o.status] || '#8b949e', borderColor: STATUS_COLOR[det?.status || o.status] || '#8b949e' }}>
          {STATUS_LABEL[det?.status || o.status] || det?.status || o.status}
        </span>
        {plan?.plan_run_id != null && <span style={S.meta}>plan run <b style={{ color: '#e6edf3' }}>{plan.plan_run_id}</b></span>}
        <span style={S.meta}>tier <b style={{ color: ctx.tier === 'T2' ? '#7ee787' : '#e6edf3' }}>{ctx.tier || '—'}</b></span>
        <span style={S.missingStrip} title="czego brakuje wg silnika — komentarz PM tego nie zmienia">
          brakuje: {missing === null ? 'brak danych'
            : (missing.length ? missing.join(' · ') : 'brak — struktura kompletna')}
        </span>
      </div>

      {err && <div style={S.blockErr}>{err}</div>}

      {/* ─── 6 bloków: wszystko widoczne naraz ─── */}
      <div style={S.grid}>
        {/* 1 · GEOMETRIA */}
        <Block no="1" title="GEOMETRIA" hint="plan warunkowy: entry v2 (limit) vs trigger v1; liczby z plan_log — czytamy, nie liczymy">
          {!plan && <div style={S.warnBox}>brak planu w context_json (plan_state: {c(ctx.plan_state)}) — pokazuję geometrię z obserwacji</div>}
          <div style={S.kvGrid}>
            <Kv k="wejście (v2)" v={fmtPrice(entryLimit)} color="#58a6ff" title="limit — plan_variant v2" />
            <Kv k="trigger (v1)" v={fmtPrice(entryTrigger)} title="poziom aktywacji planu" />
            <Kv k="SL" v={fmtPrice(sl)} color="#ff7b72" />
            <Kv k="TP1" v={fmtPrice(tp1)} color="#7ee787" />
            <Kv k="TP2" v={fmtPrice(tp2)} color="#7ee787" />
            <Kv k="RR v2" v={fmtNum(rrV2, 2)} color={Number(rrV2) >= 2 ? '#7ee787' : '#ffa657'} />
            <Kv k="RR v1" v={fmtNum(rrV1, 2)} />
            <Kv k="plan_score" v={c(plan?.plan_score ?? ctx.plan_score)} />
            <Kv k="wariant" v={c(plan?.variant ?? ctx.plan_variant ?? ctx.variant)} />
            <Kv k="do triggera" v={ctx.dist_to_trigger_pct != null ? fmtPct(ctx.dist_to_trigger_pct, 2) : 'brak danych'} />
            <Kv k="unieważnienie" v={fmtPrice(o.invalidation ?? ctx.invalidation)} color="#ffa657" />
            <Kv k="aktywacja" v={c(ctx.activation_cond)} />
            <Kv k="wygasa" v={plan?.plan_expires_ts ? fmtTs(plan.plan_expires_ts) : c(ctx.plan_expires_ts && fmtTs(ctx.plan_expires_ts))} />
            <Kv k="plan policzony" v={o.plan_calc_ts ? fmtTime(o.plan_calc_ts) : 'brak danych'} />
          </div>
          <div style={S.subTitle}>odczyt struktury</div>
          <div style={S.kvGrid}>
            <Kv k="sweep" v={c(ctx.sweep)} />
            <Kv k="retrace" v={c(ctx.retrace)} />
            <Kv k="szer. strefy" v={ctx.width_atr != null ? `${fmtNum(ctx.width_atr, 2)} ATR` : 'brak danych'} />
            <Kv k="BOS wiek" v={ctx.bos_age != null ? `${ctx.bos_age} bar` : 'brak danych'} />
            <Kv k="HTF" v={c(ctx.htf)} />
            <Kv k="entry wariant" v={c(ctx.entry_variant)} />
          </div>
          {o.plan_reason && <div style={S.note}>plan: {o.plan_reason}</div>}
        </Block>

        {/* 2 · KONTEKST */}
        <Block no="2" title="KONTEKST" hint="rynek: /api/market/context; osie: /api/v1/score/batch; dywergencja i trend z triage">
          {mktErr && <div style={S.warnBox}>kontekst rynkowy: N/A ({mktErr})</div>}
          {!mkt && !mktErr && <div style={S.metaGray}>ładowanie kontekstu…</div>}
          {mkt && (
            <div style={S.kvGrid}>
              <Kv k="24h" v={fmtPct(mkt.change24h)} color={signColor(mkt.change24h)} />
              <Kv k="vol 24h" v={fmtUsd(mkt.vol24h)} color="#d29922" />
              <Kv k="OI zmiana" v={fmtPct(mkt.oiPct, 1)} color={signColor(mkt.oiPct)} />
              <Kv k="vs BTC 1h" v={fmtPct(mkt.vsBtc1h)} color={signColor(mkt.vsBtc1h)} />
              <Kv k="vs BTC 7d" v={fmtPct(mkt.vsBtc7d)} color={signColor(mkt.vsBtc7d)} />
              <Kv k="sektor" v={mkt.sectorLabel || 'N/A'} color="#58a6ff" />
            </div>
          )}
          {mkt && mkt.vsBtc1h !== null && mkt.vsBtc1h !== undefined && (() => {
            const ok = o.direction === 'SHORT' ? Number(mkt.vsBtc1h) <= 0 : Number(mkt.vsBtc1h) >= 0
            return <div style={{ ...S.interp, color: ok ? '#7ee787' : '#ffa657' }}>
              {ok ? 'setup zgodny z rynkiem' : 'setup pod prąd'} (vs BTC {fmtPct(mkt.vsBtc1h)})
            </div>
          })()}
          <div style={S.subTitle}>osie score (trend / ekstremum / przepływ)</div>
          {axes ? (
            <div style={S.kvGrid}>
              <Kv k="trend" v={fmtNum(axes.trend, 1)} color={signColor(axes.trend)} />
              <Kv k="ekstremum" v={fmtNum(axes.extremity, 1)} color={signColor(axes.extremity)} />
              <Kv k="flow" v={fmtNum(axes.flow, 1)} color={signColor(axes.flow)} />
              <Kv k="scalp / swing" v={`${fmtNum(axes.scalp, 1)} / ${fmtNum(axes.swing, 1)}`} />
            </div>
          ) : <div style={S.metaGray}>osie score: brak danych</div>}
          <div style={S.subTitle}>struktura i score</div>
          <div style={S.kvGrid}>
            <Kv k="trend" v={ctx.trend_dir ? `${ctx.trend_dir} (${ctx.trend_tf || '—'})` : 'brak danych'} />
            <Kv k="dywergencja" v={ctx.divergence?.kind
              ? `${ctx.divergence.kind}${ctx.divergence.tf ? ' · ' + ctx.divergence.tf : ''}`
              : 'brak'} />
            <Kv k="RSI 1d" v={c(ctx.rsi_1d)} />
            <Kv k="score" v={`${o.score_base ?? '—'} − ${o.score_penalty_total ?? 0} = ${o.score_final ?? o.score_q ?? '—'}`} />
          </div>
          {Array.isArray(o.warnings) && o.warnings.length > 0 && (
            <div style={S.warnRow}>
              {o.warnings.map((w, i) => <span key={i} style={S.warnChip}>⚠ {w}</span>)}
            </div>
          )}
        </Block>

        {/* 3 · POZIOMY */}
        <Block no="3" title="POZIOMY" hint="D/W/M/Q/Y: context_json.levels (triage) albo /api/v1/levels (levels.json) — warstwa opisowa, zero wpływu na score">
          {lvFromFile && <div style={S.note}>źródło: levels.json ({lvl.as_of ? fmtTs(Date.parse(lvl.as_of)) : 'as_of brak'}) — obserwacja nie niosła poziomów</div>}
          {!lvSrc && <div style={S.warnBox}>brak poziomów D/W/M/Q/Y (ani w obserwacji, ani w levels.json)</div>}
          {lvSrc && (
            <>
              <div style={S.kvGrid}>
                <Kv k="cena" v={fmtPrice(lvSrc.price ?? price)} />
                {lvSrc.label && <Kv k="poziom ceny" v={lvSrc.label} color={lvSrc.label === 'AT_LEVEL' ? '#7ee787' : '#e6edf3'} />}
                {lvSrc.nearest && (
                  <Kv k="najbliższy" v={`${lvSrc.nearest.type || '?'} ${fmtPrice(lvSrc.nearest.price)} (${fmtNum(lvSrc.nearest.dist_atr, 2)} ATR)`} />
                )}
                {lvSrc.n_levels != null && (
                  <Kv k="poziomy ≤0.5 ATR" v={`${lvSrc.n_within_0_5atr ?? '—'} / ${lvSrc.n_levels}`} />
                )}
              </div>
              <div style={S.subTitle}>przedziały okresów (pozycja ceny)</div>
              <div style={S.periods}>
                {PERIODS.map(p => {
                  const lv = lvSrc[p]
                  if (!lv) return <div key={p} style={S.periodRow}>
                    <span style={S.periodName}>{p}</span>
                    <span style={S.metaGray}>brak danych</span>
                  </div>
                  return (
                    <div key={p} style={S.periodRow} title={`${PERIOD_LABEL[p]}: low ${fmtPrice(lv.low)} · high ${fmtPrice(lv.high)}`}>
                      <span style={S.periodName}>{p}</span>
                      <RangeBar pos={lv.pos_in_range} />
                      <span style={{ ...S.periodPct, color: signColor(Number(lv.dist_open_atr)) }}>
                        {lv.dist_open_atr != null ? `${fmtNum(lv.dist_open_atr, 2)} ATR` : '—'}
                      </span>
                    </div>
                  )
                })}
              </div>
              {Array.isArray(lvPivots) && lvPivots.length > 0 && (
                <>
                  <div style={S.subTitle}>najbliższe pivoty 1d</div>
                  <div style={S.pivotList}>
                    {nearestPivots(lvPivots, 3).map((p, i) => (
                      <div key={i} style={S.pivotRow}>
                        <span style={{ color: p.kind === 'high' ? '#ff7b72' : '#7ee787' }}>
                          {p.kind === 'high' ? '▲' : '▼'} {fmtPrice(p.price)}
                        </span>
                        <span style={S.meta}>{fmtNum(p.dist_atr_tf, 2)} ATR</span>
                        <span style={S.meta}>{p.touches != null ? `${p.touches} dotknięć` : ''}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </Block>

        {/* 4 · PŁYNNOŚĆ */}
        <Block no="4" title="PŁYNNOŚĆ" hint="VPOC/VAH/VAL, naked POC, POI — silnik liq_levels, /api/v1/liq-levels">
          {liqErr && <div style={S.warnBox}>płynność: brak danych ({liqErr})</div>}
          {!liq && !liqErr && <div style={S.metaGray}>ładowanie profilu…</div>}
          {liq && (
            <>
              <div style={S.kvGrid}>
                <Kv k="as_of 1d" v={liq.as_of_1d ? fmtTs(Date.parse(liq.as_of_1d)) : 'brak danych'} />
                <Kv k="ATR 1d" v={fmtNum(liq.atr14_1d, 4)} />
              </div>
              {/* 3 okna profilu w jednej linii każde — czytelniej i bez przewijania karty */}
              <div style={S.liqTable}>
                <div style={S.liqHead}>
                  <span />
                  <span>VPOC</span>
                  <span>VAH</span>
                  <span>VAL</span>
                </div>
                {liq.windows.map(w => (
                  <div key={w.window} style={S.liqLine}
                    title={`${w.window}: VPOC ${fmtPrice(w.VPOC)} · VAH ${fmtPrice(w.VAH)} · VAL ${fmtPrice(w.VAL)}`
                      + ` · ${w.inValueArea === null ? 'value area: brak danych' : (w.inValueArea ? 'cena W value area' : 'cena POZA value area')}`}>
                    <span style={S.liqWinName}>{w.window.replace('VP_', '')}</span>
                    <span style={S.liqCell}>{fmtPrice(w.VPOC)}
                      <i style={{ ...S.liqDist, color: signColor(w.dVPOC) }}>{w.dVPOC != null ? fmtPct(w.dVPOC, 1) : '—'}</i></span>
                    <span style={S.liqCell}>{fmtPrice(w.VAH)}
                      <i style={{ ...S.liqDist, color: signColor(w.dVAH) }}>{w.dVAH != null ? fmtPct(w.dVAH, 1) : '—'}</i></span>
                    <span style={S.liqCell}>{fmtPrice(w.VAL)}
                      <i style={{ ...S.liqDist, color: signColor(w.dVAL) }}>{w.dVAL != null ? fmtPct(w.dVAL, 1) : '—'}</i></span>
                  </div>
                ))}
              </div>
              <div style={S.meta}>
                {(() => {
                  const inVA = liq.windows.filter(w => w.inValueArea === true).map(w => w.window.replace('VP_', ''))
                  const outVA = liq.windows.filter(w => w.inValueArea === false).map(w => w.window.replace('VP_', ''))
                  const parts = []
                  if (inVA.length) parts.push(`cena w value area: ${inVA.join(', ')}`)
                  if (outVA.length) parts.push(`poza: ${outVA.join(', ')}`)
                  return parts.length ? parts.join(' · ') : 'value area: brak danych'
                })()}
              </div>
              {liq.naked.length > 0 && (
                <>
                  <div style={S.subTitle}>naked POC (niedomknięte)</div>
                  <div style={S.pivotList}>
                    {liq.naked.map((n, i) => {
                      const d = distPctTo(n.price, liq.price ?? price)
                      return (
                        <div key={i} style={S.pivotRow}>
                          <span style={{ color: '#d29922' }}>◆ {fmtPrice(n.price)}</span>
                          <span style={{ ...S.meta, color: signColor(d) }}>{d != null ? fmtPct(d, 2) : '—'}</span>
                          <span style={S.meta}>{n.age_days != null ? `${fmtNum(n.age_days, 0)} dni` : ''}</span>
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
              {liq.poi.length > 0 && (
                <>
                  <div style={S.subTitle}>POI (zbieżność źródeł)</div>
                  <div style={S.pivotList}>
                    {liq.poi.map((p, i) => {
                      const d = distPctTo(p.price, liq.price ?? price)
                      return (
                        <div key={i} style={S.pivotRow}>
                          <span style={{ color: '#58a6ff' }}>◎ {fmtPrice(p.price)}</span>
                          <span style={{ ...S.meta, color: signColor(d) }}>{d != null ? fmtPct(d, 2) : '—'}</span>
                          <span style={S.meta} title={(p.sources || []).join(' · ')}>
                            siła {p.strength ?? '—'}{(p.sources || []).length ? ` (${p.sources.length} źr.)` : ''}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </Block>

        {/* 5 · HISTORIA */}
        <Block no="5" title="HISTORIA" hint="poprzednie setupy tego tokenu z wczytanej listy obserwacji (limit 1000 najnowszych)">
          <div style={S.kvGrid}>
            <Kv k="setupów" v={hist.n} />
            <Kv k="rozliczonych" v={hist.resolved} />
            <Kv k="otwartych" v={hist.open} />
            <Kv k="TP / SL" v={`${hist.tp} / ${hist.sl}`} color={hist.tp >= hist.sl ? '#7ee787' : '#ff7b72'} />
            <Kv k="inwal. / TTL" v={`${hist.invalidacja} / ${hist.wygasla_ttl}`} />
            <Kv k="WR" v={hist.wr != null ? `${(hist.wr * 100).toFixed(0)}%` : 'brak danych'}
              color={hist.wr != null ? (hist.wr >= 0.5 ? '#7ee787' : '#ff7b72') : '#8b949e'} />
            <Kv k="suma R" v={hist.sumR != null ? fmtNum(hist.sumR, 2) : 'brak danych'} color={signColor(hist.sumR)} />
            <Kv k="średnio R" v={hist.avgR != null ? fmtNum(hist.avgR, 2) : 'brak danych'} color={signColor(hist.avgR)} />
          </div>
          <div style={S.subTitle}>
            ta sama trójka (token · {o.tf} · {o.direction}): {histSame.n} setupów,
            WR {histSame.wr != null ? `${(histSame.wr * 100).toFixed(0)}%` : 'brak danych'},
            suma R {histSame.sumR != null ? fmtNum(histSame.sumR, 2) : 'brak danych'}
          </div>
          <div style={S.pivotList}>
            {hist.last.length === 0 && <div style={S.metaGray}>brak wcześniejszych setupów tego tokenu w liście.</div>}
            {hist.last.map(r => (
              <div key={r.id} style={S.histRow}>
                <span style={S.meta}>{fmtTime(r.ts)}</span>
                <span style={{ color: r.direction === 'LONG' ? '#7ee787' : '#ff7b72' }}>{r.direction}</span>
                <span style={S.meta}>{r.tf}</span>
                <span style={S.meta}>{KIND_LABEL[r.kind] || r.kind}</span>
                <span style={{ color: OUTCOME_COLOR[r.outcome] || '#6e7681' }}>
                  {r.outcome ? (OUTCOME_LABEL[r.outcome] || r.outcome) : 'otwarty'}
                  {r.outcome_r != null ? ` ${fmtNum(r.outcome_r, 2)}R` : ''}
                </span>
              </div>
            ))}
          </div>
        </Block>

        {/* 6 · OCENA PM */}
        <PmBlock
          o={o} det={det} comments={comments} onStatus={onStatus} refresh={refresh}
          onCommentSaved={onCommentSaved} setErr={setErr}
        />
      </div>

      {/* wykres planu — ten sam renderer co dotąd (C1/C2), tylko opisany jako część widoku */}
      <div style={S.chartWrap}>
        <div style={S.cardHead}>
          <span style={S.cardNo}>7</span>
          <span style={S.cardTitle}>WYKRES PLANU</span>
          <span style={S.cardHint}>świece + strefa POI + linie entry/SL/TP + RSI — dane z /api/v1/obs/:id/chart</span>
        </div>
        <PlanChart
          obsId={o.id}
          symbol={o.token}
          tf={ctx.plan_tf || o.tf}
          bars={120}
          height={140}
          planState={planState}
          trigger={entryTrigger}
          levels={{
            entry_trigger: entryTrigger,
            entry_limit: entryLimit,
            sl,
            tp: tp2 ?? tp1,
            invalidation: o.invalidation ?? ctx.invalidation,
          }}
          zone={ctx.zone_low != null && ctx.zone_high != null ? { low: ctx.zone_low, high: ctx.zone_high } : null}
        />
      </div>
    </div>
  )
}

/* ───────────────────────────── blok 6: OCENA PM ───────────────────────────── */

function PmBlock({ o, det, comments, onStatus, refresh, onCommentSaved, setErr }) {
  const [body, setBody] = useState('')
  const [tags, setTags] = useState([])
  const [busy, setBusy] = useState(false)
  const [localErr, setLocalErr] = useState(null)
  const id = o.id
  const status = det?.status || o.status

  const tagCounts = useMemo(() => {
    const m = new Map()
    for (const cm of comments) for (const t of (cm.tags || [])) m.set(t, (m.get(t) || 0) + 1)
    return Array.from(m.entries())
  }, [comments])

  const lastWithTag = useMemo(() => {
    const arr = comments.filter(cm => (cm.tags || []).length > 0 || cm.body)
    return arr.length ? arr[arr.length - 1] : null
  }, [comments])

  const toggleTag = t => setTags(s => (s.includes(t) ? s.filter(x => x !== t) : [...s, t]))

  const submit = async () => {
    if (!body.trim() && !tags.length) return
    setBusy(true); setLocalErr(null)
    try {
      const res = await fetch(apiUrl(`/observations/${id}/comments`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ author: 'pm', body: body.trim(), tags }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`)
      setBody(''); setTags([])
      await refresh()
      if (onCommentSaved) onCommentSaved()
    } catch (e) {
      setLocalErr('Nie udało się zapisać komentarza: ' + e.message)
      if (setErr) setErr('Nie udało się zapisać komentarza: ' + e.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Block no="6" title="OCENA PM" hint="status i etykiety PM — komentarz NIE zmienia poziomów ani score">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '6px' }}>
        <button style={S.btnSmall} onClick={() => onStatus(id, 'obejrzana')}>👁 obejrzane</button>
        <button style={S.btnSmall} onClick={() => onStatus(id, 'zaakceptowana')}>✅ akceptuję</button>
        <button style={S.btnSmall} onClick={() => onStatus(id, 'odrzucona')}>❌ odrzucam</button>
        <button style={S.btnSmall} onClick={() => onStatus(id, 'wygasla')}>⌛ wygasła</button>
      </div>
      <div style={S.kvGrid}>
        <Kv k="status" v={STATUS_LABEL[status] || status || '—'} color={STATUS_COLOR[status] || '#8b949e'} />
        <Kv k="komentarzy" v={comments.length} />
      </div>
      <div style={S.subTitle}>etykiety PM</div>
      {tagCounts.length === 0
        ? <div style={S.metaGray}>brak etykiet — PM nie ocenił tego setupu.</div>
        : <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
          {tagCounts.map(([t, n]) => (
            <span key={t} style={S.tagBadge}>{TAG_LABEL[t] || t}{n > 1 ? ` ×${n}` : ''}</span>
          ))}
        </div>}
      {lastWithTag && (
        <div style={S.note}>
          ostatnio: <b>{lastWithTag.author || 'pm'}</b> {fmtTs(lastWithTag.ts)}
          {lastWithTag.body ? ` — ${lastWithTag.body}` : ''}
        </div>
      )}
      {o.outcome && tagCounts.length > 0 && (
        <div style={S.note}>
          PM vs rynek: {tagCounts.map(([t]) => TAG_LABEL[t] || t).join(', ')} → wynik <b style={{ color: OUTCOME_COLOR[o.outcome] }}>
            {OUTCOME_LABEL[o.outcome] || o.outcome}{o.outcome_r != null ? ` (${fmtNum(o.outcome_r, 2)}R)` : ''}</b>
        </div>
      )}
      {comments.length > 0 && (
        <div style={S.commentsBox}>
          {comments.map(cm => (
            <div key={cm.id} style={S.comment}>
              <div style={S.commentHead}>
                <b>{cm.author}</b>
                <span style={S.meta}>{fmtTime(cm.ts)}</span>
              </div>
              {cm.body && <div style={S.commentBody}>{cm.body}</div>}
              {(cm.tags || []).length > 0 && (
                <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '2px' }}>
                  {cm.tags.map(t => <span key={t} style={S.tagBadge}>{TAG_LABEL[t] || t}</span>)}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <textarea
        style={S.textarea}
        rows={2}
        placeholder="Komentarz PM (etykietuje setup, nie zmienia liczb)"
        value={body}
        onChange={e => setBody(e.target.value)}
      />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', margin: '5px 0' }}>
        {OBS_TAGS.map(t => (
          <button key={t} style={{ ...S.tagBtn, ...(tags.includes(t) ? S.tagBtnActive : {}) }}
            onClick={() => toggleTag(t)}>{TAG_LABEL[t] || t}</button>
        ))}
      </div>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
        <button style={S.btn} onClick={submit} disabled={busy || (!body.trim() && !tags.length)}>
          💬 zapisz komentarz
        </button>
        {localErr && <span style={{ color: '#ff7b72', fontSize: '10px' }}>{localErr}</span>}
      </div>
    </Block>
  )
}

/* ───────────────────────────── style ───────────────────────────── */

const S = {
  wrap: { padding: '10px 12px 12px', background: '#0b0f14', borderTop: '1px solid #30363d', color: '#c9d1d9', fontSize: '12px' },
  head: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' },
  tok: { fontSize: '16px', fontWeight: 'bold', color: '#e6edf3' },
  subhead: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '8px' },
  meta: { color: '#8b949e', fontSize: '11px' },
  metaGray: { color: '#6e7681', fontSize: '11px' },
  pill: { border: '1px solid', borderRadius: '10px', padding: '1px 8px', fontSize: '10px', fontWeight: 'bold' },
  missingStrip: { color: '#ffa657', fontSize: '10px', background: '#1c1512', border: '1px solid #9e6a03', borderRadius: '6px', padding: '2px 8px' },
  btn: { background: '#21262d', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '6px', padding: '3px 9px', cursor: 'pointer', fontSize: '11px' },
  btnSmall: { background: '#21262d', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '6px', padding: '2px 7px', cursor: 'pointer', fontSize: '10px' },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px', alignItems: 'start' },
  card: { background: '#161b22', border: '1px solid #30363d', borderRadius: '8px', padding: '8px 9px', maxHeight: '300px', overflowY: 'auto' },
  cardHead: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' },
  cardNo: { background: '#1f6feb', color: '#fff', borderRadius: '4px', padding: '0 5px', fontSize: '10px', fontWeight: 'bold' },
  cardTitle: { fontSize: '11px', color: '#e6edf3', textTransform: 'uppercase', letterSpacing: '0.5px', fontWeight: 'bold' },
  cardHint: { color: '#6e7681', fontSize: '10px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  kvGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 10px' },
  kv: { display: 'flex', justifyContent: 'space-between', gap: '6px', padding: '1px 0', borderBottom: '1px dotted #21262d' },
  k: { color: '#8b949e', fontSize: '10px' },
  v: { color: '#e6edf3', fontSize: '11px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
  subTitle: { marginTop: '6px', marginBottom: '3px', color: '#8b949e', fontSize: '10px', textTransform: 'uppercase', letterSpacing: '0.4px' },
  warnBox: { color: '#ffa657', fontSize: '10px', background: '#1c1512', border: '1px solid #9e6a03', borderRadius: '6px', padding: '3px 6px', marginBottom: '4px' },
  blockErr: { color: '#ff7b72', fontSize: '11px', background: '#3d1418', border: '1px solid #f85149', borderRadius: '6px', padding: '4px 8px', marginBottom: '6px' },
  interp: { fontSize: '10px', fontWeight: 'bold', marginTop: '4px' },
  warnRow: { display: 'flex', flexWrap: 'wrap', gap: '3px', marginTop: '5px' },
  warnChip: { fontSize: '9px', color: '#d29922', background: 'rgba(210,153,34,0.15)', border: '1px solid rgba(210,153,34,0.35)', borderRadius: '8px', padding: '0 5px' },
  note: { marginTop: '5px', color: '#8b949e', fontSize: '10px', whiteSpace: 'pre-wrap' },
  periods: { display: 'flex', flexDirection: 'column', gap: '2px' },
  periodRow: { display: 'grid', gridTemplateColumns: '18px 1fr 56px', alignItems: 'center', gap: '6px' },
  periodName: { color: '#8b949e', fontSize: '10px', fontWeight: 'bold' },
  periodPct: { fontSize: '10px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
  barWrap: { position: 'relative', height: '6px', background: '#21262d', borderRadius: '3px', display: 'block' },
  barFill: { position: 'absolute', top: '-1px', width: '2px', height: '8px', background: '#58a6ff', borderRadius: '1px' },
  pivotList: { display: 'flex', flexDirection: 'column', gap: '1px' },
  pivotRow: { display: 'flex', gap: '8px', alignItems: 'baseline', fontSize: '10px' },
  histRow: { display: 'grid', gridTemplateColumns: '92px 44px 30px 66px 1fr', gap: '4px', fontSize: '10px', alignItems: 'baseline' },
  liqTable: { marginTop: '4px' },
  liqHead: { display: 'grid', gridTemplateColumns: '30px repeat(3, 1fr)', gap: '4px', fontSize: '9px', color: '#6e7681', textAlign: 'right' },
  liqLine: { display: 'grid', gridTemplateColumns: '30px repeat(3, 1fr)', gap: '4px', alignItems: 'baseline', borderTop: '1px dotted #21262d', paddingTop: '1px' },
  liqWinName: { fontSize: '10px', fontWeight: 'bold', color: '#8b949e' },
  liqCell: { fontSize: '10px', color: '#e6edf3', textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  liqDist: { fontSize: '9px', fontStyle: 'normal', marginLeft: '3px' },
  liqWinHead: { display: 'flex', justifyContent: 'space-between', gap: '6px', fontSize: '10px' },
  liqRow: { display: 'grid', gridTemplateColumns: '38px 1fr 62px', gap: '4px', fontSize: '10px' },
  liqK: { color: '#8b949e' },
  liqV: { color: '#e6edf3', fontVariantNumeric: 'tabular-nums' },
  commentsBox: { maxHeight: '96px', overflowY: 'auto', marginTop: '5px', borderTop: '1px dotted #21262d', paddingTop: '4px' },
  comment: { borderLeft: '2px solid #30363d', paddingLeft: '6px', marginBottom: '5px' },
  commentHead: { display: 'flex', gap: '6px', alignItems: 'baseline', fontSize: '10px' },
  commentBody: { fontSize: '10px', whiteSpace: 'pre-wrap', color: '#c9d1d9' },
  tagBadge: { background: '#1f2937', border: '1px solid #30363d', borderRadius: '10px', padding: '0 6px', fontSize: '9px', color: '#c9d1d9' },
  textarea: { width: '100%', boxSizing: 'border-box', marginTop: '5px', background: '#0d1117', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '6px', padding: '4px 6px', fontSize: '11px', fontFamily: 'inherit', resize: 'vertical' },
  tagBtn: { background: '#0d1117', color: '#8b949e', border: '1px solid #30363d', borderRadius: '10px', padding: '1px 6px', fontSize: '9px', cursor: 'pointer' },
  tagBtnActive: { background: '#1f6feb', color: '#fff', borderColor: '#1f6feb' },
  chartWrap: { marginTop: '8px', background: '#0d1117', border: '1px solid #30363d', borderRadius: '8px', padding: '8px 9px' },
}
