/**
 * DecisionsView.jsx — zakładka „Decyzje" (karta t_7475affc).
 *
 * ZMIANA (30.11.2026, decyzja PM): zakładka pokazywała MARTWY silnik LilBen
 * (28 zamkniętych, 0 aktywnych, +28,21%) i sugerowała, że to nasz executor.
 * Teraz DOMYŚLNYM źródłem jest EXECUTOR OBSERWATORA:
 *   GET /api/paper/positions?status=all  → wiersze paper_positions (obs.sqlite)
 *   GET /api/v1/paper/stats              → open/closed/win_rate/avg_r +
 *                                          live_track_pnl_pct (żywy tor paper,
 *                                          karta t_84b77d4f — archiwum silników
 *                                          NIE wchodzi do liczby na wierzchu)
 * Silniki historyczne (lilben/v31/v32/v33/3h) żyją dalej, ale wyłącznie w liście
 * rozwijanej „Archiwum silników" (dane z paper_dbs) — NIE wchodzą do sum.
 * GET /api/v1/decisions zostaje (nagłówek/ichimoku/sygnały), ale UI nie bierze
 * z niego pozycji dla widoku domyślnego.
 *
 * Styl: inline (projekt nie ma Tailwind — poprzednia wersja używała klas, które
 * nic nie robiły). Paleta jak w resztę szyny: #0d1117 / #161b22 / #30363d.
 */
import React, { useState, useEffect, useMemo, useCallback } from 'react'
import {
  isPositionOpen, exitReasonLabel, paperOpenRows, paperClosedRows, paperClosedSummary,
  archiveEnginesFromStats, paperLegLabel, fmtPaperPx, fmtPaperNum, fmtPaperPct,
  isLadderLeg,
  // Karta t_c718addd: dwie sciezki paper tradingu (auto vs artem_reviewed).
  PAPER_TRACKS, PAPER_TRACK_LABEL, PAPER_ORDER_STATUS_LABEL,
  paperTrackOf, paperTrackLabel, paperTrackShort, filterByTrack,
  paperTrackComparison, reviewLevels, rrFromLevels,
  // Karta t_84b77d4f: żywy tor vs archiwum silników (trzy nazwane sumy).
  paperSumsFromStats,
} from '../layers'
import SideChartPanel from './SideChartPanel'
// Karta t_cf594ce5: archiwum pominiętych setupów („nie straciłem niczego").
// Komponent sam czyta GET /api/v1/paper/archive i sam wysyła
// POST /api/v1/paper/review/:id {action:'restore'} — tu tylko montujemy.
import MissedArchive from './MissedArchive'

const C = {
  bg: '#0d1117', panel: '#161b22', panel2: '#10151c', line: '#30363d', line2: '#21262d',
  txt: '#c9d1d9', dim: '#8b949e', ok: '#3fb950', bad: '#f85149', warn: '#d29922',
  accent: '#58a6ff', purple: '#a371f7',
}
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace'
const DASH = '—'
const DASH_OPEN = '— (otwarta)'

const SRC_OBS = 'observator'
const SRC_ARCH = 'archiwum'

/* ───────────────────────── formatowanie (bez „0" za brak danych) ───────────────────────── */
function fmtNum(v, digits = 2) {
  const n = Number(v)
  if (v == null || !Number.isFinite(n)) return DASH
  return n.toLocaleString('pl-PL', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function fmtTs(ts) {
  if (ts == null) return DASH
  const n = Number(ts)
  if (!Number.isFinite(n)) return DASH
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return DASH
  return d.toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function pnlColor(v, open) {
  const n = Number(v)
  if (open || v == null || !Number.isFinite(n)) return C.dim
  return n > 0 ? C.ok : n < 0 ? C.bad : C.dim
}

/* ───────────────────────── drobne klocki UI ───────────────────────── */
function Kpi({ label, value, hint, color = C.txt, testid }) {
  return (
    <div style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 6, padding: '6px 10px', minWidth: 118 }}
      title={hint || undefined}>
      <div style={{ fontSize: 9, color: C.dim, letterSpacing: 0.6, textTransform: 'uppercase' }}>{label}</div>
      <div data-testid={testid} style={{ fontSize: 17, fontWeight: 700, color, fontFamily: MONO, marginTop: 2 }}>{value}</div>
    </div>
  )
}

function Field({ label, value, color = C.txt, mono = true, testid }) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 9, color: C.dim, letterSpacing: 0.4 }}>{label}</div>
      <div data-testid={testid} style={{
        fontSize: 11, color, fontFamily: mono ? MONO : 'inherit',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }} title={typeof value === 'string' ? value : undefined}>{value}</div>
    </div>
  )
}

/** Karta pozycji obserwatora: token · side · entry/exit · PnL netto · R · MFE/MAE · exit_reason · hold · leg */
function PositionCard({ r }) {
  const open = isPositionOpen(r)
  const side = String(r.side || '').toUpperCase()
  const sideColor = side === 'LONG' ? C.ok : C.bad
  const pnl = Number(r.pnl_pct)
  const exitTxt = open ? DASH_OPEN : (fmtPaperPx(r.exit_price) || DASH)
  const reason = open ? 'OPEN' : (exitReasonLabel(r) || DASH)
  const badge = open ? C.warn : pnlColor(r.pnl_pct, false)
  return (
    <div data-testid="pos-card" data-token={r.token || ''} data-state={open ? 'open' : 'closed'}
      style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 6, padding: '7px 9px', display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, borderBottom: `1px solid ${C.line2}`, paddingBottom: 5 }}>
        <span data-testid="pos-token" style={{ fontWeight: 700, color: '#fff', fontSize: 12 }}>{r.token || DASH}</span>
        <span style={{ fontSize: 9, fontWeight: 700, color: sideColor, border: `1px solid ${sideColor}55`, background: `${sideColor}18`, borderRadius: 3, padding: '0 4px' }}>{side || DASH}</span>
        <span style={{ fontSize: 9, color: C.dim, fontFamily: MONO }}>{r.tf || ''}</span>
        {/* Karta t_c718addd: widac od razu, KTORA sciezka otworzyla pozycje */}
        <span data-testid="pos-track" data-track={paperTrackOf(r)}
          title={`środowisko decyzji: ${paperTrackLabel(paperTrackOf(r))}`}
          style={{
            fontSize: 9, fontWeight: 700, fontFamily: MONO,
            color: paperTrackOf(r) === 'artem_reviewed' ? C.purple : C.accent,
            border: `1px solid ${paperTrackOf(r) === 'artem_reviewed' ? C.purple : C.accent}55`,
            background: `${paperTrackOf(r) === 'artem_reviewed' ? C.purple : C.accent}18`,
            borderRadius: 3, padding: '0 4px',
          }}>
          {paperTrackShort(r)}
        </span>
        {isLadderLeg(r) && (
          <span data-testid="pos-ladder" data-group={r.group_id || r.ladder_id || ''}
            title={`drabinka: setup ${r.group_id || r.ladder_id || DASH} · noga ${r.ladder_leg}${r.risk_pct != null ? ` · ryzyko ${fmtNum(r.risk_pct, 2)}%` : ''}${r.notional_pct != null ? ` · notional ${fmtNum(r.notional_pct, 1)}%` : ''}`}
            style={{ fontSize: 9, fontWeight: 700, color: C.accent, border: `1px solid ${C.accent}55`, background: `${C.accent}18`, borderRadius: 3, padding: '0 4px' }}>
            L{r.ladder_leg}
          </span>
        )}
        <span style={{ fontSize: 9, color: C.dim, marginLeft: 'auto', fontFamily: MONO }}>{paperLegLabel(r)}</span>
        <span style={{ fontSize: 9, fontWeight: 700, color: badge, border: `1px solid ${badge}55`, borderRadius: 3, padding: '0 4px' }}>
          {open ? 'OPEN' : reason.toUpperCase()}
        </span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '4px 8px' }}>
        <Field label="entry" value={fmtPaperPx(r.entry) || DASH} />
        <Field label="exit" value={exitTxt} color={open ? C.dim : C.txt} />
        <Field label="PnL netto" value={open ? DASH_OPEN : (fmtPaperPct(r.pnl_pct) || DASH)} color={pnlColor(r.pnl_pct, open)} testid="pos-pnl" />
        <Field label="R" value={open ? DASH_OPEN : (fmtPaperNum(r.r_multiple) || DASH)} color={pnlColor(r.r_multiple, open)} testid="pos-r" />
        <Field label="MFE" value={fmtPaperPct(r.mfe_pct) || DASH} color={C.ok} />
        <Field label="MAE" value={fmtPaperPct(r.mae_pct) || DASH} color={C.bad} />
        <Field label="exit_reason" value={reason} testid="pos-exit-reason" />
        <Field label="hold" value={r.hold_h == null ? DASH : `${fmtNum(r.hold_h, 1)} h`} />
        {isLadderLeg(r) && (
          <>
            <Field label="ryzyko (setup)" testid="pos-risk"
              value={r.risk_pct == null ? DASH : `${fmtNum(r.risk_pct, 2)} %`} color={C.accent} />
            <Field label="notional" testid="pos-notional"
              value={r.notional_pct == null ? DASH : `${fmtNum(r.notional_pct, 1)} %`} />
            <Field label="setup (grupa)" value={String(r.group_id || r.ladder_id || DASH)} />
          </>
        )}
        <Field label={open ? 'otwarto' : 'zamknięto'} value={fmtTs(open ? r.opened_ts : r.closed_ts)} />
      </div>
    </div>
  )
}

/**
 * Wiersz KOLEJKI KOREKTY (karty t_c718addd + t_4c158a63) — jedna propozycja
 * sciezki 'artem_reviewed'. Poziomy są EDYTOWALNE (PM może je poprawić tutaj
 * albo przeciągnąć na wykresie), a „Popraw poziomy" zapisuje korektę w audycie
 * (`obs_level_overrides`) i zdejmuje wiersz z kolejki. Kolejka NIE jest bramką
 * handlu: ekspozycje otwiera wyłącznie tor `auto`, a token, który ma już
 * otwartą pozycję auto, nie dostanie drugiej (hard-guard).
 */
function ReviewRow({ order, draft, onChange, onDecide, onChart, busy, tradeEnabled }) {
  // Karta t_09693b5d: POWÓD ręcznego pominięcia. Wcześniej „Pomiń" nie niosło
  // żadnej informacji o tym, DLACZEGO setup poleciał — do bazy trafiała stała
  // z backendu. Jedno pole tekstowe (bez listy powodów, bez walidacji);
  // puste = dotychczasowa stała (zachowanie wsteczne, zero zmian w bazie).
  const [note, setNote] = useState('')
  const lv = draft || reviewLevels(order)
  const rr = rrFromLevels(order.side, lv)
  const plan = order.plan || {}
  const corrected = ['entry', 'sl', 'tp1', 'tp2'].some(k =>
    lv[k] != null && plan[k] != null && Number(lv[k]) !== Number(plan[k]))
  const inp = (k) => (
    <input
      data-testid={`review-${k}-${order.id}`}
      value={lv[k] == null ? '' : String(lv[k])}
      onChange={(e) => onChange(order.id, k, e.target.value)}
      inputMode="decimal"
      style={{ width: 74, background: C.panel, border: `1px solid ${C.line}`,
        borderRadius: 3, color: C.txt, fontFamily: MONO, fontSize: 10, padding: '2px 4px' }}
    />
  )
  return (
    <tr data-testid="review-row" data-order={order.id} data-token={order.token}
      style={{ borderBottom: `1px solid ${C.line2}` }}>
      <td style={{ padding: '4px 6px', fontWeight: 700, color: '#fff' }}>{order.token}</td>
      <td style={{ padding: '4px 6px', fontFamily: MONO, color: C.dim, fontSize: 10 }}>{order.tf}</td>
      <td style={{ padding: '4px 6px', fontWeight: 700, fontFamily: MONO,
        color: order.side === 'SHORT' ? C.bad : C.ok }}>{order.side}</td>
      <td style={{ padding: '4px 6px', textAlign: 'right' }}>{inp('entry')}</td>
      <td style={{ padding: '4px 6px', textAlign: 'right' }}>{inp('sl')}</td>
      <td style={{ padding: '4px 6px', textAlign: 'right' }}>{inp('tp1')}</td>
      <td style={{ padding: '4px 6px', textAlign: 'right' }}>{inp('tp2')}</td>
      <td data-testid={`review-rr-${order.id}`} style={{ padding: '4px 6px', textAlign: 'right',
        fontFamily: MONO, color: rr == null ? C.dim : (rr >= 2 ? C.ok : C.warn) }}>
        {rr == null ? DASH : fmtNum(rr, 2)}
      </td>
      <td style={{ padding: '4px 6px', textAlign: 'right', fontFamily: MONO, color: C.dim, fontSize: 10 }}>
        {plan.entry == null ? DASH : `${fmtPaperPx(plan.entry) || DASH} / ${fmtPaperPx(plan.sl) || DASH}`}
      </td>
      <td style={{ padding: '4px 6px', textAlign: 'right', fontFamily: MONO, fontSize: 10 }}>
        {order.score_q == null ? DASH : fmtNum(order.score_q, 1)}
      </td>
      <td style={{ padding: '4px 6px', color: C.dim, fontSize: 10 }}>
        {order.engine || DASH}{corrected ? ' · korekta PM' : ''}
      </td>
      <td style={{ padding: '4px 6px', textAlign: 'right', fontFamily: MONO, fontSize: 10, color: C.dim }}>
        {order.age_min == null ? DASH : `${fmtNum(order.age_min, 0)} min`}
      </td>
      {/* kolumna decyzji przyklejona do prawej: przy wąskim ekranie tabela
          przewija się poziomo, a Popraw/Pomiń muszą być ZAWSZE widoczne */}
      <td style={{ padding: '4px 6px', whiteSpace: 'nowrap', position: 'sticky',
        right: 0, background: C.panel2, boxShadow: `-8px 0 8px -8px #000` }}>
        {/* karta t_09693b5d: POWÓD (opcjonalny) — jedno pole, nic więcej.
            Wpisana wartość leci jako `note` w POST /paper/review/:id i ląduje
            w `paper_orders.reason`/`review_note`; puste = stara stała. */}
        <input data-testid={`review-note-${order.id}`} value={note}
          onChange={(e) => setNote(e.target.value)} disabled={busy}
          placeholder="powód (opcjonalnie)" maxLength={200}
          title="Dlaczego pomiń / odrzuć — trafia do reason i review_note (puste = stara stała)"
          style={{ display: 'block', width: 132, marginBottom: 3, background: C.panel,
            border: `1px solid ${C.line}`, borderRadius: 3, color: C.txt,
            fontFamily: MONO, fontSize: 9.5, padding: '2px 4px' }} />
        <button data-testid={`review-correct-${order.id}`} disabled={busy}
          onClick={() => onDecide(order, 'correct', lv)}
          title={tradeEnabled
            ? 'Popraw poziomy — powstanie zlecenie limit POST-ONLY (tryb pomiarowy PAPER_REVIEW_TRADE=on)'
            : 'Popraw poziomy — zapis korekty w audycie (obs_level_overrides), BEZ zlecenia'}
          style={{ background: `${C.ok}22`, border: `1px solid ${C.ok}66`, color: C.ok,
            borderRadius: 3, fontSize: 10, fontWeight: 700, padding: '2px 6px',
            cursor: busy ? 'wait' : 'pointer', marginRight: 4 }}>✓ Popraw poziomy</button>
        <button data-testid={`review-reject-${order.id}`} disabled={busy}
          onClick={() => onDecide(order, 'reject', lv, note)}
          title="Pomiń setup — wiersz znika z kolejki (tor auto działa dalej bez zmian)"
          style={{ background: `${C.bad}18`, border: `1px solid ${C.bad}55`, color: C.bad,
            borderRadius: 3, fontSize: 10, fontWeight: 700, padding: '2px 6px',
            cursor: busy ? 'wait' : 'pointer', marginRight: 4 }}>✕ Pomiń</button>
        <button data-testid={`review-chart-${order.id}`} onClick={() => onChart(order)}
          title="Otwórz wykres boczny — przeciągnij Entry/SL/TP i wróć do korekty"
          style={{ background: C.panel, border: `1px solid ${C.line}`, color: C.accent,
            borderRadius: 3, fontSize: 10, padding: '2px 6px', cursor: 'pointer' }}>📈</button>
      </td>
    </tr>
  )
}

function SectionHead({ icon, title, count, testid, right }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '10px 0 6px' }}>
      <h2 data-testid={testid} style={{ margin: 0, fontSize: 11, letterSpacing: 1, fontWeight: 700, color: C.dim, textTransform: 'uppercase' }}>
        {icon} {title}
      </h2>
      {count != null && (
        <span style={{ fontSize: 10, fontFamily: MONO, color: C.accent, border: `1px solid ${C.line}`, borderRadius: 3, padding: '0 5px' }}>{count}</span>
      )}
      {right}
    </div>
  )
}

/* ───────────────────────── widok ───────────────────────── */
export default function DecisionsView() {
  const [activeSubTab, setActiveSubTab] = useState('paper') // 'paper' | 'review' | 'pominiete' | 'anomalies'
  const [engine, setEngine] = useState(SRC_OBS)             // DOMYŚLNIE executor obserwatora
  const [searchToken, setSearchToken] = useState('')
  // Karta t_c718addd: filtr sciezki ('all' | 'auto' | 'artem_reviewed') oraz
  // kolejka przegladu PM (sciezka 'artem_reviewed').
  const [track, setTrack] = useState('all')
  // `tradeEnabled`/`queue` = informacje z API (karta t_4c158a63): czy tryb
  // pomiarowy toru jest wlaczony i ile wierszy wypadlo z zakresu kolejki.
  const [review, setReview] = useState({ orders: [], counts: {}, tradeEnabled: false,
    queue: null, loading: true, error: null, ts: null })
  const [drafts, setDrafts] = useState({})
  const [reviewBusy, setReviewBusy] = useState(null)
  const [chartObs, setChartObs] = useState(null)
  const [notice, setNotice] = useState(null)

  // ŹRÓDŁO GŁÓWNE: paper_positions (obs.sqlite) + agregaty
  const [src, setSrc] = useState({ rows: [], stats: null, loading: true, error: null, ts: null })
  // ŹRÓDŁO POBOCZNE: /api/v1/decisions — TYLKO archiwum, ichimoku i anomalie.
  // Pozycje z tego endpointu (lilben) NIE są domyślnym widokiem.
  const [meta, setMeta] = useState({ positions: [], signals: [], anomalies: [], ichimoku_rsi: null, v34: null, error: null })

  const loadSource = useCallback(async () => {
    try {
      const q = track && track !== 'all' ? `&track=${encodeURIComponent(track)}` : ''
      const sq = track && track !== 'all' ? `?track=${encodeURIComponent(track)}` : ''
      const [posRes, stRes] = await Promise.all([
        fetch(`/api/paper/positions?status=all&limit=500${q}`),
        fetch(`/api/v1/paper/stats${sq}`),
      ])
      if (!posRes.ok) throw new Error(`/api/paper/positions → HTTP ${posRes.status}`)
      const posJson = await posRes.json()
      const stJson = stRes.ok ? await stRes.json() : null
      setSrc({
        rows: Array.isArray(posJson?.rows) ? posJson.rows : [],
        stats: stJson,
        loading: false,
        error: null,
        ts: posJson?.ts ?? Date.now(),
      })
    } catch (err) {
      setSrc(s => ({ ...s, loading: false, error: err.message }))
    }
  }, [track])

  // Kolejka przegladu sciezki 'artem_reviewed' — GET /api/v1/paper/review.
  // Statusy inne niz pending_review licza sie w licznikach; UI pokazuje
  // oczekujace, bo tylko one wymagaja decyzji PM.
  const loadReview = useCallback(async () => {
    try {
      const [pend, all] = await Promise.all([
        fetch('/api/v1/paper/review?status=pending_review&limit=100'),
        fetch('/api/v1/paper/review?status=all&limit=60'),
      ])
      if (!pend.ok) throw new Error(`/api/v1/paper/review → HTTP ${pend.status}`)
      const pj = await pend.json()
      const aj = all.ok ? await all.json() : null
      setReview({
        orders: Array.isArray(pj?.orders) ? pj.orders : [],
        counts: (aj && aj.counts) || pj?.counts || {},
        // Karta t_4c158a63 §5: kolejka nie jest torem handlowym, ale API mowi
        // wprost, czy tryb pomiarowy (`PAPER_REVIEW_TRADE=on`) jest wlaczony.
        tradeEnabled: (aj && aj.trade_enabled != null) ? !!aj.trade_enabled
          : (pj?.trade_enabled != null ? !!pj.trade_enabled : false),
        queue: pj?.queue || (aj && aj.queue) || null,
        recent: Array.isArray(aj?.orders) ? aj.orders : [],
        loading: false, error: null, ts: Date.now(),
      })
    } catch (err) {
      setReview(r => ({ ...r, loading: false, error: err.message }))
    }
  }, [])

  const decide = useCallback(async (order, action, levels, note) => {
    setReviewBusy(order.id)
    setNotice(null)
    try {
      const body = { action, reviewer: 'artem' }
      // Karta t_09693b5d: POWÓD z pola w wierszu kolejki (dotyczy decyzji
      // ręcznej: pominięcie/odrzucenie). Niepuste → backend zapisuje je
      // w `reason` i `review_note`; puste/brak → dotychczasowa stała.
      const why = typeof note === 'string' ? note.trim() : ''
      if (why) body.note = why.slice(0, 200)
      // Karta t_4c158a63: „Popraw poziomy" (action='correct') niesie linie z
      // tabeli tak samo jak dawne „Zatwierdź" — korekta jest trescia tej akcji.
      if (action === 'correct' || action === 'approve') {
        for (const k of ['entry', 'sl', 'tp1', 'tp2']) {
          const v = Number(levels?.[k])
          if (Number.isFinite(v) && v > 0) body[k] = v
        }
      }
      const res = await fetch(`/api/v1/paper/review/${order.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`)
      setNotice({
        ok: true,
        text: action === 'reject'
          ? `${order.token}: pominięty — wiersz zdjęty z kolejki`
          : (j?.armed
            ? `${order.token}: poprawione i uzbrojone — limit post-only czeka na cenę (${j?.rr?.tp1 != null ? 'RR ' + fmtNum(j.rr.tp1, 2) : 'RR —'})`
            : `${order.token}: poziomy poprawione i zapisane w audycie — bez zlecenia (tor artem_reviewed nie handluje)`),
      })
      setDrafts(d => { const n = { ...d }; delete n[order.id]; return n })
      loadReview(); loadSource()
      // karta t_4591b29c: po decyzji PM wiersz TOP Pulpitu ma od razu pokazać nowy
      // stan przeglądu (UZBROJONE / ODRZUCONE) — bez czekania na poll 45 s.
      try {
        window.dispatchEvent(new CustomEvent('hl:setups-refresh', {
          detail: { obs_id: order.obs_id, order_id: order.id, action },
        }))
      } catch (e) { /* starsze przeglądarki — zostaje poll */ }
    } catch (err) {
      setNotice({ ok: false, text: `${order.token}: ${err.message}` })
    } finally {
      setReviewBusy(null)
    }
  }, [loadReview, loadSource])

  const loadMeta = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/decisions?engine=all')
      if (!res.ok) throw new Error(`/api/v1/decisions → HTTP ${res.status}`)
      const j = await res.json()
      setMeta({
        positions: Array.isArray(j?.positions) ? j.positions : [],
        signals: Array.isArray(j?.signals) ? j.signals : [],
        anomalies: Array.isArray(j?.anomalies) ? j.anomalies : [],
        ichimoku_rsi: j?.ichimoku_rsi ?? null,
        v34: j?.v34 ?? null,
        error: null,
      })
    } catch (err) {
      setMeta(m => ({ ...m, error: err.message }))
    }
  }, [])

  const refreshAll = useCallback(() => {
    loadSource(); loadMeta(); loadReview()
  }, [loadSource, loadMeta, loadReview])

  useEffect(() => {
    refreshAll()
    const tSrc = setInterval(loadSource, 20000)
    const tMeta = setInterval(loadMeta, 60000)
    const tRev = setInterval(loadReview, 30000)
    return () => { clearInterval(tSrc); clearInterval(tMeta); clearInterval(tRev) }
  }, [refreshAll, loadSource, loadMeta, loadReview])

  const q = searchToken.trim().toLowerCase()
  const matches = useCallback((token) => !q || String(token || '').toLowerCase().includes(q), [q])

  const openRows = useMemo(() => paperOpenRows(src.rows).filter(r => matches(r.token)),
    [src.rows, matches])
  const closedRowsAll = useMemo(() => paperClosedRows(src.rows), [src.rows])
  const closedRows = useMemo(() => closedRowsAll.filter(r => matches(r.token)), [closedRowsAll, matches])

  // SUMA „ZAMKNIĘTE" — z paper_positions, NIE z paper_dbs
  const closedSummary = useMemo(() => paperClosedSummary(src.rows), [src.rows])
  const archive = useMemo(() => archiveEnginesFromStats(src.stats), [src.stats])
  // Karta t_c718addd: porownanie sciezek z /api/v1/paper/stats (blok `tracks`).
  const cmp = useMemo(() => paperTrackComparison(src.stats || {}), [src.stats])
  // Karta t_84b77d4f: trzy nazwane sumy (zywy tor / silniki z zywym cronem / wszystkie bazy).
  const sums = useMemo(() => paperSumsFromStats(src.stats || {}), [src.stats])
  const pendingReviews = review.orders.length

  const stats = src.stats || {}
  const totalRows = Number.isFinite(Number(stats.total_rows)) ? Number(stats.total_rows) : src.rows.length

  // Ichimoku + RSI (z /api/v1/decisions — tylko kontekst, nie pozycje)
  const ichi = meta.ichimoku_rsi
  const ichiRows = useMemo(() => {
    if (!ichi) return []
    const signals = Array.isArray(ichi.signals) ? ichi.signals : []
    const conf = Array.isArray(ichi.confluence) ? ichi.confluence : []
    const map = new Map()
    const get = (token, dir) => {
      const key = `${token}|${dir}`
      if (!map.has(key)) map.set(key, { token, direction: dir, tfs: [], tenkan: null, kijun: null, rsi: null, score: null, conf: null })
      return map.get(key)
    }
    for (const s of signals) {
      if (s.status && s.status !== 'ACTIVE') continue
      const r = get(s.token, s.direction)
      if (s.tf && !r.tfs.includes(s.tf)) r.tfs.push(s.tf)
      if (r.tenkan == null && s.tenkan != null) r.tenkan = s.tenkan
      if (r.kijun == null && s.kijun != null) r.kijun = s.kijun
      if (s.rsi_val != null) r.rsi = s.rsi_val
      if (s.signal_score != null && (r.score == null || s.signal_score > r.score)) r.score = s.signal_score
    }
    for (const c of conf) {
      const r = get(c.token, c.direction)
      let tfs = c.tfs
      if (!Array.isArray(tfs) && typeof c.tfs_json === 'string') { try { tfs = JSON.parse(c.tfs_json) } catch { tfs = [] } }
      if (!Array.isArray(tfs)) tfs = []
      for (const tf of tfs) if (!r.tfs.includes(tf)) r.tfs.push(tf)
      if (c.target_tenkan != null) r.tenkan = c.target_tenkan
      if (c.target_kijun != null) r.kijun = c.target_kijun
      if (c.max_signal_score != null && (r.score == null || c.max_signal_score > r.score)) r.score = c.max_signal_score
      if (c.confluence_score != null) r.conf = c.confluence_score
    }
    return [...map.values()].sort((a, b) => (b.conf ?? b.score ?? 0) - (a.conf ?? a.score ?? 0))
  }, [ichi])

  const filteredAnomalies = useMemo(() => (meta.anomalies || []).filter(a => matches(a.token)), [meta.anomalies, matches])
  const archivePositions = useMemo(() => (meta.positions || []).filter(p => matches(p.token)), [meta.positions, matches])
  const archiveSignals = useMemo(() => (meta.signals || []).filter(s => matches(s.token)), [meta.signals, matches])

  const tabStyle = (on, color) => ({
    fontSize: 11, fontWeight: 700, padding: '4px 11px', borderRadius: 4, cursor: 'pointer',
    border: `1px solid ${on ? color : C.line}`, background: on ? `${color}1f` : 'transparent',
    color: on ? color : C.dim,
  })

  const isObs = engine === SRC_OBS

  return (
    <div style={{ background: C.bg, color: C.txt, padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>

      {/* ── NAGŁÓWEK: jednoznacznie „obserwator", nie LilBen ── */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 10, borderBottom: `1px solid ${C.line}`, paddingBottom: 8 }}>
        <div style={{ minWidth: 320 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h1 data-testid="decyzje-header" style={{ margin: 0, fontSize: 15, fontWeight: 700, color: '#fff' }}>
              🎯 Pozycje obserwatora (paper)
            </h1>
            <span style={{ fontSize: 9, fontFamily: MONO, color: C.ok, border: `1px solid ${C.ok}55`, background: `${C.ok}14`, borderRadius: 3, padding: '1px 5px' }}>
              EXECUTOR OBSERWATORA · paper_positions
            </span>
          </div>
          <div data-testid="decyzje-source" style={{ fontSize: 10, color: C.dim, marginTop: 3 }}>
            źródło: GET /api/paper/positions (paper_positions, obs.sqlite) + /api/v1/paper/stats ·
            odświeżanie 20 s · silniki historyczne → lista „Archiwum silników"
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 4, background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 6, padding: 3 }}>
            <button data-testid="subtab-paper" onClick={() => setActiveSubTab('paper')} style={tabStyle(activeSubTab === 'paper', C.accent)}>
              📊 Pozycje ({src.rows.length})
            </button>
            <button data-testid="subtab-review" onClick={() => setActiveSubTab('review')}
              style={tabStyle(activeSubTab === 'review', C.ok)}>
              🕹️ Przegląd PM ({pendingReviews})
            </button>
            <button data-testid="subtab-pominiete" onClick={() => setActiveSubTab('pominiete')}
              title="Setupy, które wypadły z kolejki (TTL 48 h) — archiwum z możliwością przywrócenia"
              style={tabStyle(activeSubTab === 'pominiete', C.warn)}>
              🗄️ Pominięte (48 h)
            </button>
            <button data-testid="subtab-anomalies" onClick={() => setActiveSubTab('anomalies')} style={tabStyle(activeSubTab === 'anomalies', C.purple)}>
              ⚡ Anomalie ({meta.anomalies.length})
            </button>
          </div>
          {/* Karta t_c718addd: filtr sciezki — te same dane, dwa zrodla decyzji */}
          <select data-testid="decyzje-track" value={track}
            onChange={(e) => setTrack(e.target.value)}
            title="Ścieżka decyzji: auto = baseline executora, artem_reviewed = post-only po przeglądzie PM"
            style={{ background: C.panel, border: `1px solid ${track === 'all' ? C.line : C.purple}`,
              borderRadius: 4, color: track === 'all' ? C.txt : C.purple, fontSize: 11, padding: '4px 6px' }}>
            <option value="all">ścieżki: wszystkie</option>
            {PAPER_TRACKS.map(t => (
              <option key={t} value={t}>{PAPER_TRACK_LABEL[t]}</option>
            ))}
          </select>
          <input
            type="text" placeholder="szukaj tokena…" value={searchToken} data-testid="decyzje-search"
            onChange={(e) => setSearchToken(e.target.value)}
            style={{ background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, color: C.txt, fontSize: 11, padding: '4px 7px', width: 130 }}
          />
          <select
            data-testid="decyzje-engine"
            value={engine} onChange={(e) => setEngine(e.target.value)}
            title="Domyślnie executor obserwatora (paper_positions). Archiwum = nieaktywne silniki historyczne."
            style={{ background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, color: C.txt, fontSize: 11, padding: '4px 6px' }}
          >
            <option value={SRC_OBS}>Executor obserwatora (paper)</option>
            <option value={SRC_ARCH}>Archiwum silników ({archive.length})</option>
          </select>
          <button onClick={refreshAll} title="Odśwież dane" data-testid="decyzje-refresh"
            style={{ background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, color: C.txt, fontSize: 11, padding: '4px 8px', cursor: 'pointer' }}>🔄</button>
        </div>
      </div>

      {src.error && (
        <div style={{ background: '#f8514914', border: `1px solid ${C.bad}55`, borderRadius: 4, padding: '5px 8px', fontSize: 11, color: C.bad }}>
          Błąd odczytu paper_positions: {src.error}
        </div>
      )}

      {notice && (
        <div data-testid="review-notice"
          style={{ background: notice.ok ? `${C.ok}14` : `${C.bad}14`,
            border: `1px solid ${notice.ok ? `${C.ok}55` : `${C.bad}55`}`,
            borderRadius: 4, padding: '5px 8px', fontSize: 11,
            color: notice.ok ? C.ok : C.bad }}>
          {notice.ok ? '✓' : '✕'} {notice.text}
        </div>
      )}

      {activeSubTab === 'paper' && (
        <>
          {/* KPI — wartości wprost z /api/v1/paper/stats (paper_positions, nie paper_dbs) */}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Kpi label="Pozycje razem" value={totalRows} testid="count-total"
              hint="stats.total_rows — liczba wierszy paper_positions (open + closed)" />
            <Kpi label="Otwarte" value={Number.isFinite(Number(stats.open)) ? Number(stats.open) : openRows.length} color={C.warn} testid="count-open" />
            <Kpi label="Zamknięte" value={Number.isFinite(Number(stats.closed)) ? Number(stats.closed) : closedSummary.n} testid="count-closed" />
            <Kpi label="WinRate" value={stats.win_rate == null ? DASH : `${fmtNum(stats.win_rate, 1)}%`}
              color={Number(stats.win_rate) >= 50 ? C.ok : C.txt} testid="kpi-winrate" hint="stats.win_rate" />
            <Kpi label="Suma PnL (żywy tor)" value={sums.livePnlPct == null ? DASH : (fmtPaperPct(sums.livePnlPct) || DASH)}
              color={Number(sums.livePnlPct) >= 0 ? C.ok : C.bad} testid="kpi-pnl"
              hint={`stats.live_track_pnl_pct — ${sums.liveLabel}. Archiwum silników (osobne bazy) NIE wchodzi do tej liczby.`} />
            <Kpi label="Średnie R" value={stats.avg_r == null ? DASH : fmtPaperNum(stats.avg_r)} testid="kpi-avgr" hint="stats.avg_r" />
          </div>

          {/* Karta t_c718addd: PORÓWNANIE ŚCIEŻEK — auto vs artem_reviewed.
              Liczone z TEGO SAMEGO silnika/schematu, więc różnica pokazuje
              realny wpływ przeglądu człowieka (a nie różnicę filtrów). */}
          {(() => {
            const rows = cmp.rows || []
            const d = cmp.delta || {}
            const ok = cmp.orders || {}
            const cell = (v, suf = '', digits = 2) => (v == null ? DASH : `${fmtNum(v, digits)}${suf}`)
            const signed = (v, suf = '', digits = 2) => (v == null ? DASH
              : `${v > 0 ? '+' : ''}${fmtNum(v, digits)}${suf}`)
            const dColor = (v, invert = false) => {
              if (v == null) return C.dim
              const good = invert ? v < 0 : v > 0
              return v === 0 ? C.dim : (good ? C.ok : C.bad)
            }
            return (
              <div data-testid="porownanie-sciezek"
                style={{ border: `1px solid ${C.line2}`, borderRadius: 6, background: C.panel2, padding: 9 }}>
                <SectionHead icon="⚖️" title="Porównanie ścieżek: auto vs artem_reviewed"
                  testid="porownanie-head"
                  count={`${rows.reduce((a, r) => a + r.closed, 0)} zamkniętych`}
                  right={<span style={{ fontSize: 10, color: C.dim, fontFamily: MONO, marginLeft: 'auto' }}>
                    kolejka: czeka {ok.pending_review || 0} · approved {ok.approved || 0} · post-only {ok.pending_fill || 0} ·
                    {' '}wypełnione {ok.filled || 0} · odrzucone {ok.rejected || 0} · wygasłe {ok.expired || 0}
                  </span>} />
                <div style={{ fontSize: 10, color: C.dim, marginBottom: 6 }}>
                  Ten sam silnik i schemat <b>paper_positions</b>; różni się wyłącznie źródło decyzji.
                  Kolumna „różnica" = artem_reviewed − auto (pp / R).
                </div>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                  <thead>
                    <tr style={{ color: C.dim, fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6 }}>
                      <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>ścieżka</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>otwarte</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>zamknięte</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>win rate</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>avg R</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>PF</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>suma PnL</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>koszty</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>avg hold</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(r => (
                      <tr key={r.track} data-testid="porownanie-row" data-track={r.track}>
                        <td style={{ padding: '3px 6px', fontWeight: 700,
                          color: r.track === 'artem_reviewed' ? C.purple : C.accent }}>
                          {r.label}
                        </td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: C.warn }}>{r.open}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{r.closed}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{cell(r.win_rate, '%', 1)}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: pnlColor(r.avg_r, false) }}>{cell(r.avg_r)}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{cell(r.pf)}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: pnlColor(r.pnl_sum_pct, false) }}>{cell(r.pnl_sum_pct, '%')}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: C.dim }}>
                          {r.fees_sum_pct == null && r.funding_sum_pct == null ? DASH
                            : `${fmtNum((r.fees_sum_pct || 0) + (r.funding_sum_pct || 0), 2)}%`}
                        </td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: C.dim }}>
                          {r.avg_hold_h == null ? DASH : `${fmtNum(r.avg_hold_h, 1)} h`}
                        </td>
                      </tr>
                    ))}
                    <tr data-testid="porownanie-delta" style={{ borderTop: `1px solid ${C.line}` }}>
                      <td style={{ padding: '3px 6px', color: C.dim, fontSize: 10 }}>różnica (PM − auto)</td>
                      <td style={{ padding: '3px 6px' }} />
                      <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: C.dim }}>{signed(d.closed, '', 0)}</td>
                      <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: dColor(d.win_rate) }}>{signed(d.win_rate, ' pp', 1)}</td>
                      <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: dColor(d.avg_r) }}>{signed(d.avg_r)}</td>
                      <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: dColor(d.pf) }}>{signed(d.pf)}</td>
                      <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: dColor(d.pnl_sum_pct) }}>{signed(d.pnl_sum_pct, '%')}</td>
                      <td style={{ padding: '3px 6px' }} colSpan={2} />
                    </tr>
                  </tbody>
                </table>
                {!cmp.review_queue_enabled && (
                  <div style={{ fontSize: 10, color: C.warn, marginTop: 4 }}>
                    Kolejka przeglądu wyłączona (PAPER_REVIEW_QUEUE=off) — ścieżka artem_reviewed nie zbiera propozycji.
                  </div>
                )}
              </div>
            )
          })()}

          {/* Karta t_2a92cb29: DRABINKA — statystyki PER NOGA (L1/L2/L3).
              Pokazuje sie tylko, gdy w bazie sa nogi drabinki (LADDER_N>1);
              przy LADDER_N=1 bloku nie ma i widok wyglada jak dotad. */}
          {(() => {
            const per = stats?.per_leg
            const legs = Array.isArray(per?.legs) ? per.legs : []
            if (!legs.length) return null
            return (
              <div data-testid="drabinka-per-leg"
                style={{ border: `1px solid ${C.line2}`, borderRadius: 6, background: C.panel2, padding: 9 }}>
                <SectionHead icon="🪜" title="Drabinka — jak zachowuje się każda noga"
                  testid="drabinka-head" count={`${legs.length} nóg`}
                  right={<span style={{ fontSize: 10, color: C.dim, fontFamily: MONO, marginLeft: 'auto' }}>
                    budżet setupu {fmtNum(per.budget_pct, 2)}% · wagi {legs.map(l => `${fmtNum((per.weights || [])[l.leg - 1] * 100, 0)}%`).join(' / ')}
                  </span>} />
                <div style={{ fontSize: 10, color: C.dim, marginBottom: 6 }}>
                  Każda noga to OSOBNA pozycja: własne entry, własny sizing, własne R. SL jest ten sam
                  (struktura z planu), więc różni się tylko odległość entry-SL.
                </div>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                  <thead>
                    <tr style={{ color: C.dim, fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6 }}>
                      <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>noga</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>ofert</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>wypełnione</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>fill rate</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>otwarte</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>zamknięte</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>win rate</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>avg R</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>ryzyko</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>notional</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>PnL</th>
                    </tr>
                  </thead>
                  <tbody>
                    {legs.map(l => (
                      <tr key={`leg-${l.leg}`} data-testid="drabinka-row" data-leg={l.leg}>
                        <td style={{ padding: '3px 6px', fontFamily: MONO, color: C.accent, fontWeight: 700 }}>L{l.leg}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{l.eligible}{l.invalid ? ` (+${l.invalid} odrzuconych)` : ''}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{l.filled}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{l.fill_rate == null ? DASH : `${fmtNum(l.fill_rate, 1)}%`}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: C.warn }}>{l.open}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{l.closed}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{l.win_rate == null ? DASH : `${fmtNum(l.win_rate, 1)}%`}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: pnlColor(l.avg_r, true) }}>{l.avg_r == null ? DASH : fmtPaperNum(l.avg_r)}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{l.avg_risk_pct == null ? DASH : `${fmtNum(l.avg_risk_pct, 2)}%`}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{l.avg_notional_pct == null ? DASH : `${fmtNum(l.avg_notional_pct, 1)}%`}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: pnlColor(l.pnl_sum_pct, false) }}>{fmtPaperPct(l.pnl_sum_pct) || DASH}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          })()}

          {engine === SRC_ARCH ? (
            /* ══════════ ARCHIWUM SILNIKÓW — tylko wgląd, nic tu nie jest „naszym" executorem ══════════ */
            <div data-testid="archiwum" style={{ border: `1px solid ${C.line2}`, borderRadius: 6, background: C.panel2, padding: 9 }}>
              <SectionHead icon="🗄️" title="Archiwum silników — dane historyczne (nieaktywne)" testid="archiwum-head"
                count={`${archive.length} silników`} />
              <div style={{ fontSize: 10, color: C.dim, marginBottom: 6 }}>
                Sumy poniżej pochodzą z <b>paper_dbs</b> (osobne bazy każdego silnika) — <b>nie</b> wchodzą do
                podsumowania obserwatora powyżej. Dane pozostają w celach porównawczych.
              </div>
              {/* Karta t_84b77d4f: liczba archiwum MUSI nieść własną etykietę —
                  wcześniej ta suma (+14,68 %) stała na wierzchu jako „suma PnL"
                  i mieszkała się z żywym torem (−17,21 %). */}
              <div data-testid="archiwum-sumy"
                style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 10, fontFamily: MONO,
                  background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 4, padding: '5px 7px', marginBottom: 6 }}>
                <span>
                  żywy tor paper:{' '}
                  <b data-testid="archiwum-live-pnl" style={{ color: Number(sums.livePnlPct) >= 0 ? C.ok : C.bad }}>
                    {sums.livePnlPct == null ? DASH : (fmtPaperPct(sums.livePnlPct) || DASH)}
                  </b>{' '}
                  <span style={{ color: C.dim }}>({sums.liveLabel})</span>
                </span>
                <span>
                  silniki z żywym cronem:{' '}
                  <b data-testid="archiwum-historical-pnl" style={{ color: Number(sums.historicalPnlPct) >= 0 ? C.ok : C.bad }}>
                    {sums.historicalPnlPct == null ? DASH : (fmtPaperPct(sums.historicalPnlPct) || DASH)}
                  </b>
                </span>
                <span>
                  {sums.historicalLabel}:{' '}
                  <b data-testid="archiwum-all-pnl" style={{ color: C.dim }}>
                    {sums.allEnginesHistoricalPnlPct == null ? DASH : (fmtPaperPct(sums.allEnginesHistoricalPnlPct) || DASH)}
                  </b>{' '}
                  <span style={{ color: C.dim }}>({sums.historicalClosed} zamkniętych)</span>
                </span>
                {sums.deadEngines.length > 0 && (
                  <span data-testid="archiwum-dead" style={{ color: C.warn }}>
                    martwe (cron zatrzymany, poza sumą „żywych"): {sums.deadEngines.join(', ')}
                  </span>
                )}
              </div>
              {archive.length === 0 ? (
                <div style={{ fontSize: 11, color: C.dim }}>Brak danych archiwum w /api/v1/paper/stats (paper_dbs).</div>
              ) : (
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                  <thead>
                    <tr style={{ color: C.dim, fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6 }}>
                      <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>silnik</th>
                      <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>status crona</th>
                      <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>baza</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>zamknięte</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>suma PnL</th>
                    </tr>
                  </thead>
                  <tbody>
                    {archive.map(e => (
                      <tr key={e.engine} data-testid="archiwum-row" data-engine={e.engine}
                        data-engine-status={e.status}>
                        <td style={{ padding: '3px 6px', fontFamily: MONO, color: C.txt }}>{e.engine}</td>
                        <td style={{ padding: '3px 6px', fontFamily: MONO, fontSize: 10 }}
                          title={e.statusReason || 'backend nie podał powodu (brak crontaba?)'}>
                          <span style={{
                            color: e.status === 'dead' ? C.warn : e.status === 'active' ? C.ok : C.dim,
                            border: `1px solid ${e.status === 'dead' ? `${C.warn}55` : e.status === 'active' ? `${C.ok}55` : C.line2}`,
                            background: e.status === 'dead' ? `${C.warn}14` : e.status === 'active' ? `${C.ok}14` : 'transparent',
                            borderRadius: 3, padding: '0 4px',
                          }}>
                            {e.status === 'dead' ? '💀 martwy' : e.status === 'active' ? '● żywy' : '? nieznany'}
                          </span>
                          {e.status === 'dead' && (
                            <span style={{ color: C.dim }}> poza sumą</span>
                          )}
                        </td>
                        <td style={{ padding: '3px 6px', fontFamily: MONO, color: C.dim, fontSize: 10 }}>{e.db || DASH}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{e.closed}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: pnlColor(e.pnlSumPct, false) }}>
                          {e.pnlSumPct == null ? DASH : (fmtPaperPct(e.pnlSumPct) || DASH)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              <details style={{ marginTop: 8 }}>
                <summary style={{ cursor: 'pointer', fontSize: 10, color: C.accent }}>
                  Szczegóły ostatniego archiwum: lilben (GET /api/v1/decisions) — {archivePositions.length} pozycji
                </summary>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 6, marginTop: 6 }}>
                  {archivePositions.slice(0, 60).map(p => (
                    <div key={`${p.engine}-${p.id}`} data-testid="archiwum-card"
                      style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 4, padding: '5px 7px', fontSize: 10, fontFamily: MONO }}>
                      <div style={{ display: 'flex', gap: 6, fontWeight: 700, color: '#fff' }}>
                        <span>{p.token}</span>
                        <span style={{ color: p.side === 'LONG' ? C.ok : C.bad }}>{p.side}</span>
                        <span style={{ color: C.dim, fontWeight: 400 }}>{p.engine}</span>
                        <span style={{ marginLeft: 'auto', color: C.dim }}>{p.status}</span>
                      </div>
                      <div style={{ color: C.dim, marginTop: 2 }}>
                        entry {fmtPaperPx(p.entry_price) || DASH} · exit {fmtPaperPx(p.exit_price) || DASH} ·
                        {' '}net <span style={{ color: pnlColor(p.net_pct, false) }}>{p.net_pct == null ? DASH : `${fmtNum(p.net_pct, 2)}%`}</span> ·
                        {' '}R {p.R == null ? DASH : fmtNum(p.R, 2)}
                      </div>
                    </div>
                  ))}
                </div>
                <details style={{ marginTop: 6 }}>
                  <summary style={{ cursor: 'pointer', fontSize: 10, color: C.accent }}>
                    Sygnały archiwum (lilben) — {archiveSignals.length}
                  </summary>
                  <div style={{ maxHeight: 220, overflow: 'auto', marginTop: 4 }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10, fontFamily: MONO }}>
                      <tbody>
                        {archiveSignals.slice(0, 50).map(s => (
                          <tr key={`${s.engine}-${s.id}`} style={{ borderBottom: `1px solid ${C.line2}` }}>
                            <td style={{ padding: '2px 5px', color: C.dim }}>{s.ts ? fmtTs(s.ts) : DASH}</td>
                            <td style={{ padding: '2px 5px', color: '#fff' }}>{s.token}</td>
                            <td style={{ padding: '2px 5px', color: s.direction === 'LONG' || s.action === 'BUY' ? C.ok : C.bad }}>{s.action || s.direction}</td>
                            <td style={{ padding: '2px 5px' }}>{fmtPaperPx(s.price) || DASH}</td>
                            <td style={{ padding: '2px 5px', color: C.dim }}>{s.reason || s.model_name || DASH}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              </details>
            </div>
          ) : (
            /* ══════════ WIDOK DOMYŚLNY: EXECUTOR OBSERWATORA ══════════ */
            <>
              <SectionHead icon="💼" title="Otwarte pozycje obserwatora" testid="sekcja-otwarte" count={openRows.length} />
              {src.loading ? (
                <div style={{ fontSize: 11, color: C.dim }}>Pobieranie pozycji obserwatora…</div>
              ) : openRows.length === 0 ? (
                <div style={{ fontSize: 11, color: C.dim, background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 5, padding: '7px 9px' }}>
                  Brak otwartych pozycji obserwatora.
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 6 }}>
                  {openRows.map(r => <PositionCard key={`open-${r.id}`} r={r} />)}
                </div>
              )}

              <SectionHead icon="✅" title="Zamknięte" testid="sekcja-zamkniete" count={closedRows.length}
                right={
                  <span data-testid="closed-summary" style={{ fontSize: 10, fontFamily: MONO, color: C.dim, marginLeft: 'auto' }}>
                    n <b style={{ color: C.txt }}>{closedSummary.n}</b> ·
                    {' '}win_rate <b style={{ color: Number(closedSummary.winRate) >= 50 ? C.ok : C.txt }}>
                      {closedSummary.winRate == null ? DASH : `${fmtNum(closedSummary.winRate, 1)}%`}
                    </b> ·
                    {' '}sum PnL <b style={{ color: Number(closedSummary.sumPnl) >= 0 ? C.ok : C.bad }}>
                      {closedSummary.sumPnl == null ? DASH : (fmtPaperPct(closedSummary.sumPnl) || DASH)}
                    </b> ·
                    {' '}avg R <b style={{ color: C.txt }}>{closedSummary.avgR == null ? DASH : fmtPaperNum(closedSummary.avgR)}</b>
                    <span style={{ color: C.dim }}> (liczone z paper_positions)</span>
                  </span>
                } />
              {closedRows.length === 0 ? (
                <div style={{ fontSize: 11, color: C.dim, background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 5, padding: '7px 9px' }}>
                  Brak zamkniętych pozycji obserwatora.
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 6 }}>
                  {closedRows.map(r => <PositionCard key={`closed-${r.id}`} r={r} />)}
                </div>
              )}
            </>
          )}

          {/* Ichimoku + RSI — kontekst z /api/v1/decisions (nie pozycje) */}
          {ichiRows.length > 0 && (
            <div style={{ border: `1px solid ${C.line2}`, borderRadius: 6, background: C.panel2, padding: 9 }}>
              <SectionHead icon="🧭" title="Ichimoku + RSI — konfluencje multi-TF" testid="sekcja-ichimoku" count={`${ichiRows.length} tokenów`} />
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                  <thead>
                    <tr style={{ color: C.dim, fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6 }}>
                      <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>token</th>
                      <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>kierunek</th>
                      <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>TF-y</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>magnes 1 (tenkan)</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>magnes 2 (kijun)</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>RSI</th>
                      <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>score</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ichiRows.map((c, i) => (
                      <tr key={`${c.token}-${c.direction}-${i}`}>
                        <td style={{ padding: '3px 6px', color: '#fff', fontWeight: 700 }}>{c.token || DASH}</td>
                        <td style={{ padding: '3px 6px', color: c.direction === 'SHORT' ? C.bad : C.ok, fontWeight: 700 }}>{c.direction || DASH}</td>
                        <td style={{ padding: '3px 6px', fontFamily: MONO, color: C.dim, fontSize: 10 }}>{c.tfs.length ? c.tfs.join(' · ') : DASH}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{fmtPaperPx(c.tenkan) || DASH}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{fmtPaperPx(c.kijun) || DASH}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{c.rsi == null ? DASH : fmtNum(c.rsi, 1)}</td>
                        <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{fmtNum(c.conf ?? c.score, 1)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {activeSubTab === 'review' && (
        <div data-testid="sekcja-przeglad"
          style={{ border: `1px solid ${C.line2}`, borderRadius: 6, background: C.panel2, padding: 9 }}>
          <SectionHead icon="🕹️" title="Kolejka korekty — setupy do poprawy poziomów (bez handlu)"
            testid="przeglad-head" count={`${pendingReviews} do korekty`}
            right={<span style={{ fontSize: 10, color: C.dim, fontFamily: MONO, marginLeft: 'auto' }}>
              GET /api/v1/paper/review · korekta: POST /api/v1/paper/review/:id
            </span>} />
          <div style={{ fontSize: 10, color: C.dim, marginBottom: 6 }}>
            Kolejka <b>nie jest bramką</b> ani drugim torem handlowym: ekspozycje
            otwiera wyłącznie tor <b>auto</b>, a token z otwartą pozycją auto nie
            dostanie drugiej. Wiersz jest tu tylko wtedy, gdy setup da się jeszcze
            poprawić (plan aktywny WAIT/CZEKA, setup nierozliczony, okno planu
            otwarte). Popraw poziomy tutaj albo przeciągnij linie na wykresie (📈),
            potem <b>Popraw poziomy</b> — korekta ląduje w audycie
            (<code>obs_level_overrides</code>) i wiersz znika z kolejki.
            {review.queue && review.queue.out_of_scope > 0 && (
              <> Poza zakresem (setup już na rynku / rozliczony / martwy plan):{' '}
                <b>{review.queue.out_of_scope}</b> — archiwum „Pominięte".</>
            )}
          </div>
          {review.error && (
            <div style={{ fontSize: 11, color: C.bad, marginBottom: 6 }}>
              Błąd odczytu kolejki: {review.error}
            </div>
          )}
          {review.loading ? (
            <div style={{ fontSize: 11, color: C.dim }}>Pobieranie kolejki…</div>
          ) : review.orders.length === 0 ? (
            <div style={{ fontSize: 11, color: C.dim, background: C.panel,
              border: `1px solid ${C.line2}`, borderRadius: 5, padding: '7px 9px' }}>
              Brak setupów do korekty. Kolejka bierze wyłącznie setupy, które da się
              jeszcze poprawić: plan aktywny (WAIT/CZEKA), setup nierozliczony, okno
              planu otwarte i brak otwartej pozycji <b>auto</b> na tym tokenie.
              Pozycje toru auto prowadzi silnik paper tradingu — tutaj nic nie trzeba
              zatwierdzać.
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
                <thead>
                  <tr style={{ color: C.dim, fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6 }}>
                    <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>token</th>
                    <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>TF</th>
                    <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>strona</th>
                    <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>entry</th>
                    <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>SL</th>
                    <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>TP1</th>
                    <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>TP2</th>
                    <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>R:R</th>
                    <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>plan (e/sl)</th>
                    <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>score</th>
                    <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>silnik</th>
                    <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>wiek</th>
                    <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}`,
                      position: 'sticky', right: 0, background: C.panel2 }}>decyzja</th>
                  </tr>
                </thead>
                <tbody>
                  {review.orders.map(o => (
                    <ReviewRow key={o.id} order={o} draft={drafts[o.id]}
                      busy={reviewBusy === o.id}
                      tradeEnabled={!!review.tradeEnabled}
                      onChange={(id, k, val) => setDrafts(d => ({
                        ...d,
                        [id]: { ...(d[id] || reviewLevels(o)), [k]: val === '' ? null : val },
                      }))}
                      onDecide={decide}
                      onChart={(ord) => setChartObs({
                        id: ord.obs_id, token: ord.token, tf: ord.tf,
                        side: ord.side, engine: ord.engine,
                      })} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {/* Historia decyzji (bez pending) — ile zlecen stoi, ile wypelnionych */}
          {Array.isArray(review.recent) && review.recent.some(o => o.status !== 'pending_review') && (
            <details style={{ marginTop: 8 }}>
              <summary style={{ cursor: 'pointer', fontSize: 10, color: C.accent }}>
                Ostatnie decyzje i zlecenia ({review.recent.filter(o => o.status !== 'pending_review').length})
              </summary>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10, fontFamily: MONO, marginTop: 4 }}>
                <tbody>
                  {review.recent.filter(o => o.status !== 'pending_review').slice(0, 40).map(o => (
                    <tr key={`ord-${o.id}`} data-testid="review-history-row" data-status={o.status}
                      style={{ borderBottom: `1px solid ${C.line2}` }}>
                      <td style={{ padding: '2px 5px', color: '#fff', fontWeight: 700 }}>{o.token}</td>
                      <td style={{ padding: '2px 5px', color: o.side === 'SHORT' ? C.bad : C.ok }}>{o.side}</td>
                      <td style={{ padding: '2px 5px', color: C.dim }}>{o.tf}</td>
                      <td style={{ padding: '2px 5px' }}>{fmtPaperPx(o.entry) || DASH}</td>
                      <td style={{ padding: '2px 5px', color: C.dim }}>{fmtPaperPx(o.sl) || DASH}</td>
                      <td style={{ padding: '2px 5px', color: o.status === 'filled' ? C.ok
                        : (o.status === 'rejected' || o.status === 'expired') ? C.bad : C.warn }}>
                        {PAPER_ORDER_STATUS_LABEL[o.status] || o.status}
                      </td>
                      <td style={{ padding: '2px 5px', color: C.dim }}>{o.reason || DASH}</td>
                      <td style={{ padding: '2px 5px', color: C.dim }}>
                        {o.reviewed_ts ? fmtTs(o.reviewed_ts) : DASH}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </div>
      )}

      {/* KARTA t_cf594ce5: „NIE STRACIŁEM NICZEGO".
          Wygaszenie (TTL 48 h) NIE usuwa wiersza z `paper_orders` — wpisy
          `expired` leżą w archiwum razem z powodem i wynikiem setupu, a setup,
          który nadal ma sens (nierozliczony, plan żyje, limit po stronie
          makera, token wolny), wraca do kolejki JEDNYM klikiem z nowym
          terminem 48 h. Werdykt liczy backend (`restore.ok`/`restore.code`),
          UI go nie zgaduje. */}
      {activeSubTab === 'pominiete' && <MissedArchive hours={168} />}

      {activeSubTab === 'anomalies' && (
        <div style={{ border: `1px solid ${C.purple}55`, borderRadius: 6, background: C.panel2, padding: 9 }}>
          <div style={{ fontSize: 11, color: C.purple, marginBottom: 6 }}>
            <b>Rejestr skrajności:</b> wyprzedania / panika płynności (Extremity &lt; −75) i agresywna akumulacja
            wolumenu (Flow &gt; 80), z weryfikacją ceny T+1h, T+4h, T+24h.
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
              <thead>
                <tr style={{ color: C.dim, fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6 }}>
                  <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>czas</th>
                  <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>token</th>
                  <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>cena</th>
                  <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>extremity</th>
                  <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>flow</th>
                  <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>T+1h</th>
                  <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>T+4h</th>
                  <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>T+24h</th>
                  <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>status</th>
                </tr>
              </thead>
              <tbody>
                {filteredAnomalies.length === 0 ? (
                  <tr><td colSpan={9} style={{ padding: 8, color: C.dim }}>Brak zarejestrowanych anomalii.</td></tr>
                ) : filteredAnomalies.map(a => (
                  <tr key={a.id} data-testid="anomaly-row">
                    <td style={{ padding: '3px 6px', color: C.dim, whiteSpace: 'nowrap' }}>{fmtTs(a.ts)}</td>
                    <td style={{ padding: '3px 6px', color: '#fff', fontWeight: 700 }}>{a.token}</td>
                    <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{fmtPaperPx(a.price_usd) || DASH}</td>
                    <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: Number(a.score_extremity) < -75 ? C.bad : C.dim }}>{fmtNum(a.score_extremity, 1)}</td>
                    <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: Number(a.score_flow) > 80 ? C.ok : C.dim }}>{fmtNum(a.score_flow, 1)}</td>
                    <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{a.fwd_ret_1h == null ? DASH : (fmtPaperPct(a.fwd_ret_1h * 100) || DASH)}</td>
                    <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{a.fwd_ret_4h == null ? DASH : (fmtPaperPct(a.fwd_ret_4h * 100) || DASH)}</td>
                    <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{a.fwd_ret_24h == null ? DASH : (fmtPaperPct(a.fwd_ret_24h * 100) || DASH)}</td>
                    <td style={{ padding: '3px 6px', color: a.outcome_stage === 'WIN' ? C.ok : a.outcome_stage === 'LOSS' ? C.bad : C.dim }}>
                      {a.outcome_stage || a.setup_name || 'PENDING'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {meta.error && <div style={{ fontSize: 10, color: C.bad, marginTop: 6 }}>Błąd /api/v1/decisions: {meta.error}</div>}
        </div>
      )}

      {/* Karta t_c718addd: wykres boczny (t_bc647a5f) dla propozycji z kolejki.
          Przeciągnięcie linii zapisuje korektę PM (POST /api/v1/obs/:id/levels),
          a po zamknięciu odświeżamy kolejkę — „Zatwierdź" bierze skorygowane
          poziomy, więc decyzja i korekta nie rozjeżdżają się. */}
      {chartObs ? (
        <SideChartPanel setup={chartObs} onClose={() => { setChartObs(null); loadReview() }} />
      ) : null}

      <div style={{ fontSize: 9, color: C.dim, textAlign: 'right' }}>
        {isObs ? 'widok domyślny: executor obserwatora (paper_positions)' : 'widok: archiwum silników (paper_dbs) — dane historyczne'} ·
        {' '}ścieżka: {track === 'all' ? 'wszystkie' : PAPER_TRACK_LABEL[track]} ·
        {' '}kolejka przeglądu: {pendingReviews} czeka ·
        {' '}liczba pozycji: {src.rows.length} · stats.total_rows: {totalRows} ·
        {' '}ostatnie odświeżenie: {fmtTs(src.ts)}
      </div>
    </div>
  )
}
