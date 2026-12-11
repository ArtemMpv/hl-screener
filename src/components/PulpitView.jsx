/**
 * PulpitView.jsx — PULPIT jako klocki (karta UI 2/2 + karta t_7dc24560).
 *
 * UWAGA: Pulpit PRZESTAJE być listą struktur — nie ma tu tabeli tokenów.
 * Klocki:
 *   1) STAN     — reżim + breadth + jedno zdanie o rotacji sektorów
 *   2) SETUPY   — GŁÓWNY blok: TOP 10/20 setupów Obserwatora ze WSZYSTKICH
 *                 silników (ichi-rsi, Lil Ben, BB) + obok TOP 2–3 per silnik;
 *                 karta t_7dc24560 (spec Billa)
 *   3) POZYCJE  — paper: otwarte (entry/cena/PnL/do TP1/MFE-MAE) + zamknięte dziś
 *                 (wynik/PnL/R/MFE-MAE); karta t_b0192fc2
 *   4) SEKTORY  — 12 kafli, przepływ 1d/7d, kolor wg flow_z
 *
 * DANE (wszystkie podane z App.jsx jako propsy — Pulpit nie odpytuje per token):
 *   plans: { plans[], regime, breadth, generated_at, ok }
 *   setups: { top[], by_engine{}, counts, freshness, window_h, state, ok }
 *   sectors: { categories{}, unassigned, built_at, ok }
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { C, MONO, MISSING, num } from './ui-kit'
import {
  rotationFlowZ, labelColor, fmtSigma, ROT_PERIODS,
  engineLabel, topSetups, SETUP_ENGINE_ORDER, tvUrl, tvSymbol,
  isPositionOpen, isClosedToday, livePnlPct, pctToTp1, exitReasonLabel,
  diffSetups,
  // Karta t_84b77d4f: „PnL łącznie" = żywy tor paper, nigdy archiwum silników.
  paperSumsFromStats,
} from '../layers'
import { SectorFlowChart } from './SectorFlowChart'
import SideChartPanel from './SideChartPanel'
// Karta t_94f98662: badge widoczności niskiego score_final (etykieta, NIE filtr).
import { lowScoreBadge } from './lowScoreBadge'

const panel = {
  background: C.panel,
  border: `1px solid ${C.line2}`,
  borderRadius: 8,
  padding: 12,
  minWidth: 0,
}
const head = {
  fontSize: 11, letterSpacing: 1, fontWeight: 700, color: C.dim,
  textTransform: 'uppercase', marginBottom: 8,
}

function Verdict({ ok, children }) {
  return <span style={{ color: ok ? C.ok : C.warn }}>{children}</span>
}

/* ─────────────────────────── 1) STAN ─────────────────────────── */
function StanBlock({ plans, rotation }) {
  // Rotacja czytana WPROST z /api/v1/rotation (flow_z_7d) — UI nie liczy przepływów.
  const ranked = (rotation?.sectors || [])
    .map(s => ({ key: s.key, name: s.name || s.key, label: s.label, z7: rotationFlowZ(s, '7d') }))
    .filter(x => x.z7 != null)
    .sort((a, b) => b.z7 - a.z7)

  const top = ranked[0] || null
  const bottom = ranked.length > 1 ? ranked[ranked.length - 1] : null

  const regime = plans?.regime
  const breadth = plans?.breadth
  const sectorsCount = rotation?.sectors?.length || 0
  const unassigned = rotation?.unassigned

  const rotation_ = top && bottom ? (
    <>
      Rotacja: kapitał idzie do <b style={{ color: labelColor(top.label) }}>{top.name}</b>
      {' '}(flow_z 7d {fmtSigma(top.z7)}), a wychodzi z{' '}
      <b style={{ color: labelColor(bottom.label) }}>{bottom.name}</b>
      {' '}(flow_z 7d {fmtSigma(bottom.z7)}).
    </>
  ) : null

  return (
    <div style={panel} data-testid="pulpit-stan">
      <div style={head}>STAN</div>
      <div style={{ display: 'flex', gap: 18, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontSize: 9, color: C.dim, letterSpacing: 1 }}>REŻIM</div>
          <div style={{
            fontSize: 20, fontWeight: 800, fontFamily: MONO,
            color: regime === 'RISK-ON' ? C.ok : regime === 'RISK-OFF' ? C.bad : C.warn,
          }}>
            {regime || MISSING}
          </div>
        </div>
        <div>
          <div style={{ fontSize: 9, color: C.dim, letterSpacing: 1 }}>BREADTH</div>
          <div style={{ fontSize: 20, fontWeight: 800, fontFamily: MONO, color: C.txt }}>
            {breadth == null ? <span style={{ fontSize: 12, color: C.dim, fontStyle: 'italic' }}>{MISSING}</span>
              : `${num(breadth, 1)}%`}
          </div>
        </div>
        <div style={{ fontSize: 10, color: C.dim, lineHeight: 1.5 }}>
          <div>sektory: <b style={{ color: C.txt }}>{sectorsCount}</b>
            {unassigned ? <> · nieprzypisane: <b style={{ color: C.warn }}>{unassigned}</b></> : null}
          </div>
          <div>plany: <b style={{ color: C.txt }}>{plans?.plans?.length ?? 0}</b>
            {plans?.generated_at ? <> · {String(plans.generated_at).slice(11, 16)}</> : null}
          </div>
        </div>
      </div>
      <div style={{ marginTop: 10, fontSize: 12, color: C.txt, lineHeight: 1.5 }}>
        {rotation_ || <span style={{ color: C.dim, fontStyle: 'italic' }}>rotacja: {MISSING}</span>}
      </div>
    </div>
  )
}

/* ─────────────────────────── 1b) POZYCJE (paper) ─────────────────────────── */
/*
 * Karta t_b0192fc2 (decyzja PM 30.11.2026): Artem otwiera PULPIT i widzi
 * (a) kandydatów, (b) AKTUALNE POZYCJE — dotąd pozycje paper były niewidoczne.
 *
 * DANE (backendu NIE ruszamy — wszystko już istnieje):
 *   positions.rows  ← GET /api/paper/positions?status=all   (otwarte + zamknięte)
 *   positions.stats ← GET /api/v1/paper/stats               (open/closed/avg_r/pnl_sum_pct)
 *   priceByToken    ← payload tokenów z App.jsx (t.metrics.hl/spot.currentPrice)
 *                     ZERO zapytań per token.
 *
 * Otwarte wiersze mają pnl_pct = null — PnL% liczymy z żywej ceny
 * (livePnlPct), a „do TP1” jako % ruchu, jaki ZOSTAŁ (pctToTp1).
 * Klik w wiersz = nawigacja do tokenu w tabeli tokenów (jak klocki z SILNIKÓW).
 */
const MAX_OPEN = 8
const MAX_CLOSED = 5

/** +3,03% / −1,2% (prawdziwy minus, przecinek PL); null → null */
function fmtPctSigned(v, digits = 2) {
  const n = Number(v)
  if (v == null || !Number.isFinite(n)) return null
  const s = Math.abs(n).toLocaleString('pl-PL', { minimumFractionDigits: digits, maximumFractionDigits: digits })
  return (n < 0 ? '−' : '+') + s + '%'
}

/** czas trzymania: „3 h 12 min” / „48 min” (z ts w ms) */
function fmtDur(fromTs, toTs) {
  const a = Number(fromTs)
  const b = toTs == null ? Date.now() : Number(toTs)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null
  const min = Math.round((b - a) / 60000)
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  const m = min % 60
  if (h < 24) return m ? `${h} h ${m} min` : `${h} h`
  return `${Math.floor(h / 24)} d ${h % 24} h`
}

/** MFE/MAE jako jedna para: „+2,88 / −0,17” */
function mfeMae(r) {
  const a = fmtPctSigned(r?.mfe_pct)
  const b = fmtPctSigned(r?.mae_pct)
  if (a == null && b == null) return null
  return `${a ?? MISSING} / ${b ?? MISSING}`
}

/**
 * Cena w klocku POZYCJE — z większą precyzją niż fmtPrice z layers (tam 3 miejsca
 * dla cen ≥ 1 gubiły wejście 2.84975 → 2.850). Bez zer na końcu.
 */
function fmtPx(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n >= 1000) return n.toLocaleString('pl-PL', { maximumFractionDigits: 2 })
  const d = n >= 0.01 ? 5 : 7
  return String(Number(n.toFixed(d)))
}

function PositionsBlock({ positions, priceByToken, onTokenClick }) {
  const rows = positions?.rows || []
  const stats = positions?.stats || null

  const openRows = useMemo(
    () => rows.filter(isPositionOpen).sort((a, b) => (b.opened_ts ?? 0) - (a.opened_ts ?? 0)),
    [rows]
  )
  const closedToday = useMemo(
    () => rows.filter(r => isClosedToday(r)).sort((a, b) => (b.closed_ts ?? 0) - (a.closed_ts ?? 0)),
    [rows]
  )

  const nOpen = Number.isFinite(Number(stats?.open)) ? Number(stats.open) : openRows.length
  const nClosedToday = closedToday.length
  // Karta t_84b77d4f: „PnL łącznie" = ŻYWY TOR PAPER (auto + artem_reviewed),
  // nazwane pole `live_track_pnl_pct` — nigdy suma baz silników historycznych
  // (ta mieszkała tu wcześniej jako `sum_pnl_pct` = +14,68 % vs −17,21 % toru).
  const sums = paperSumsFromStats(stats)
  const pnlSum = fmtPctSigned(sums.livePnlPct)
  const avgR = num(stats?.avg_r, 2)

  const clickable = typeof onTokenClick === 'function'
  const rowProps = (token) => (clickable ? {
    onClick: () => onTokenClick(token),
    style: { borderTop: `1px solid ${C.line2}`, cursor: 'pointer' },
    title: `pokaż ${token} w tabeli tokenów`,
  } : { style: { borderTop: `1px solid ${C.line2}` } })

  const th = { padding: '3px 6px', fontWeight: 400 }
  const td = { padding: '3px 6px', fontFamily: MONO }
  const nothing = <span style={{ color: C.dim, fontStyle: 'italic' }}>brak pozycji</span>
  const empty = rows.length === 0

  return (
    <div style={panel} data-testid="pulpit-pozycje">
      <div style={{ ...head, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <span>POZYCJE — paper (otwarte i zamknięte dziś)</span>
        <span data-testid="pozycje-count"
          title="otwarte = stats.open · zamknięte dziś = closed_ts od północy (czas lokalny) · PnL łącznie = live_track_pnl_pct ze /api/v1/paper/stats (żywy tor paper: auto + artem_reviewed, BEZ archiwum silników) · średnie R = avg_r"
          style={{ color: C.dim, fontWeight: 400, letterSpacing: 0, textTransform: 'none', fontFamily: MONO, fontSize: 11 }}>
          otwarte <b style={{ color: C.accent }}>{nOpen}</b>
          {' · '}zamknięte dziś <b style={{ color: C.txt }}>{nClosedToday}</b>
          {' · '}PnL łącznie <b style={{ color: Number(sums.livePnlPct) < 0 ? C.bad : C.ok }}>{pnlSum ?? MISSING}</b>
          {' · '}średnie R <b style={{ color: C.txt }}>{avgR ?? MISSING}</b>
        </span>
      </div>

      {empty ? (
        <div data-testid="pozycje-empty" style={{ fontSize: 12 }}>{nothing}</div>
      ) : (
        <>
          {/* ── OTWARTE ── */}
          <div style={{ fontSize: 10, color: C.dim, letterSpacing: 1, marginBottom: 2 }}>
            OTWARTE{openRows.length > MAX_OPEN ? ` (${MAX_OPEN} z ${openRows.length})` : ''}
          </div>
          {openRows.length === 0 ? (
            <div style={{ fontSize: 11, color: C.dim, fontStyle: 'italic', marginBottom: 6 }}>brak otwartych pozycji</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
              <thead>
                <tr style={{ color: C.dim, fontSize: 10, textAlign: 'left' }}>
                  <th style={th}>TOKEN</th>
                  <th style={th}>STRONA</th>
                  <th style={{ ...th, textAlign: 'right' }}>ENTRY</th>
                  <th style={{ ...th, textAlign: 'right' }}>CENA TERAZ</th>
                  <th style={{ ...th, textAlign: 'right' }}>PNL</th>
                  <th style={{ ...th, textAlign: 'right' }}>DO TP1</th>
                  <th style={{ ...th, textAlign: 'right' }}>MFE / MAE</th>
                  <th style={{ ...th, textAlign: 'right' }}>OTWARTA</th>
                </tr>
              </thead>
              <tbody>
                {openRows.slice(0, MAX_OPEN).map(r => {
                  const price = priceByToken?.[r.token] ?? null
                  const pnl = livePnlPct(r, price)
                  const pnlTxt = fmtPctSigned(pnl)
                  const tp = pctToTp1(r, price)
                  const tpTxt = tp == null
                    ? (r.leg === 'rest' ? 'TP1 ✓ (rest)' : MISSING)
                    : fmtPctSigned(tp.pct)
                  const tpColor = tp == null ? C.dim : tp.pct < 0 ? C.dim : C.txt
                  return (
                    <tr key={r.id} data-testid="pozycje-open-row" {...rowProps(r.token)}>
                      <td style={{ ...td, fontWeight: 700, color: C.strong }}>{r.token}</td>
                      <td style={{ ...td, fontWeight: 700, color: String(r.side).toUpperCase() === 'LONG' ? C.ok : C.bad }}>
                        {String(r.side).toUpperCase() === 'LONG' ? '↑' : '↓'} {r.side}
                        <span style={{ color: C.dim, fontWeight: 400 }}> {r.tf}</span>
                      </td>
                      <td style={{ ...td, textAlign: 'right', color: C.txt }}>{fmtPx(r.entry) ?? MISSING}</td>
                      <td style={{ ...td, textAlign: 'right', color: C.txt }}>
                        {price == null ? <span style={{ color: C.dim, fontStyle: 'italic' }}>{MISSING}</span> : fmtPx(price)}
                      </td>
                      <td style={{ ...td, textAlign: 'right', fontWeight: 700, color: pnl == null ? C.dim : pnl > 0 ? C.ok : pnl < 0 ? C.bad : C.txt }}
                        title={pnl == null ? 'brak ceny — PnL nie do policzenia' : 'PnL% liczony z ceny teraz'}>
                        {pnlTxt ?? MISSING}
                      </td>
                      <td style={{ ...td, textAlign: 'right', color: tpColor }}
                        title={tp == null ? 'brak TP1 dla tej odnogi' : `TP1 ${fmtPx(r.tp1) ?? ''} · baza: ${tp.base === 'price' ? 'cena teraz' : 'entry (brak ceny)'}`}>
                        {tpTxt}
                      </td>
                      <td style={{ ...td, textAlign: 'right', color: C.dim, fontSize: 10 }}>{mfeMae(r) ?? MISSING}</td>
                      <td style={{ ...td, textAlign: 'right', color: C.dim, fontSize: 10 }}>{fmtDur(r.opened_ts) ?? MISSING}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}

          {/* ── ZAMKNIĘTE DZIŚ ── */}
          <div style={{ fontSize: 10, color: C.dim, letterSpacing: 1, margin: '8px 0 2px' }}>
            ZAMKNIĘTE DZIŚ{closedToday.length > MAX_CLOSED ? ` (${MAX_CLOSED} z ${closedToday.length})` : ''}
          </div>
          {closedToday.length === 0 ? (
            <div style={{ fontSize: 11, color: C.dim, fontStyle: 'italic' }}>brak zamkniętych dziś</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
              <thead>
                <tr style={{ color: C.dim, fontSize: 10, textAlign: 'left' }}>
                  <th style={th}>TOKEN</th>
                  <th style={th}>WYNIK</th>
                  <th style={{ ...th, textAlign: 'right' }}>PNL</th>
                  <th style={{ ...th, textAlign: 'right' }}>R</th>
                  <th style={{ ...th, textAlign: 'right' }}>MFE / MAE</th>
                  <th style={{ ...th, textAlign: 'right' }}>ZAMKNIĘTA</th>
                </tr>
              </thead>
              <tbody>
                {closedToday.slice(0, MAX_CLOSED).map(r => {
                  const reason = exitReasonLabel(r)
                  const rc = /tp|be/i.test(reason || '') ? C.ok : /sl/i.test(reason || '') ? C.bad : C.txt
                  const pnl = fmtPctSigned(r.pnl_pct)
                  const rr = num(r.r_multiple, 2)
                  return (
                    <tr key={r.id} data-testid="pozycje-closed-row" {...rowProps(r.token)}>
                      <td style={{ ...td, fontWeight: 700, color: C.strong }}>{r.token}</td>
                      <td style={{ ...td, color: rc, fontSize: 10 }}>{reason ?? MISSING}</td>
                      <td style={{ ...td, textAlign: 'right', fontWeight: 700, color: Number(r.pnl_pct) > 0 ? C.ok : Number(r.pnl_pct) < 0 ? C.bad : C.txt }}>
                        {pnl ?? MISSING}
                      </td>
                      <td style={{ ...td, textAlign: 'right', color: C.txt }}>{rr ?? MISSING}</td>
                      <td style={{ ...td, textAlign: 'right', color: C.dim, fontSize: 10 }}>{mfeMae(r) ?? MISSING}</td>
                      <td style={{ ...td, textAlign: 'right', color: C.dim, fontSize: 10 }}>{fmtDur(r.opened_ts, r.closed_ts) ?? MISSING}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </>
      )}
      <div style={{ marginTop: 6, fontSize: 9, color: C.dim }}>
        źródło: /api/paper/positions · /api/v1/paper/stats · PnL otwartych liczony z ceny teraz
        {clickable ? ' · klik w wiersz = token w tabeli' : ''}
      </div>
    </div>
  )
}

/* ═════════ 2) SETUPY OBSERWATORA — TOP 10/20 (wszystkie silniki) ═════════ */
/*
 * Karta t_7dc24560 (spec Billa):
 *   1. GŁÓWNY blok: TOP 10 (lub 20) najlepszych setupów Obserwatora ze
 *      WSZYSTKICH silników naraz (ichi-rsi, Lil Ben, BB), sortowanych po ocenie
 *      (score_final, potem score_q) i pokazujących stan planu (CZEKA).
 *   2. OBOK: po 2–3 najlepsze setupy osobno per silnik (niezależny podgląd).
 *   3. Klik w dowolny wiersz → tabela tokenów z filtrem na ten token.
 *
 * DANE: props.setups z App.jsx ← JEDEN request
 *   GET /api/v1/observations/setups?window_h=72&state=CZEKA&limit=20&per_engine=3
 * Ranking (score_final → score_q, filtr stanu, 1 setup na token) liczy BACKEND.
 * UI tylko tnie listę do TOP 10 / TOP 20 i formatuje — zero własnego rankingu,
 * inaczej Pulpit i /api/v1/triage podawałyby różne kolejności.
 */
const SETUP_TOP_CHOICES = [10, 20]

const ENGINE_COLOR = {
  ichimoku_rsi: C.accent,
  forward_lilben: C.purple,
  bollinger_confirm: C.ok,
}

/** „64 min” / „8,3 h” / „1,4 d” z minut (null → null) */
function fmtAgoMin(min) {
  const m = Number(min)
  if (!Number.isFinite(m) || m < 0) return null
  if (m < 60) return `${Math.round(m)} min`
  const h = m / 60
  if (h < 24) return `${h.toFixed(h < 10 ? 1 : 0).replace('.', ',')} h`
  return `${(h / 24).toFixed(1).replace('.', ',')} d`
}

function setupScoreColor(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return C.dim
  if (n >= 60) return C.ok
  if (n >= 35) return C.warn
  return C.dim
}

/* ───── karta t_4591b29c: STAN PRZEGLĄDU PM (paper_orders) ─────
 * Wiersz Pulpitu pokazywał dotąd wyłącznie stan PLANU (`STAN` = plan_state).
 * Kolejka przeglądu (paper_orders) to osobny byt: setup może być CZEKA
 * w planie i jednocześnie DO PRZEGLĄDU / UZBROJONE w kolejce PM.
 */
const REVIEW_LABEL = {
  pending_review: 'DO PRZEGLĄDU',
  approved: 'UZBROJONE',
  pending_fill: 'CZEKA NA CENĘ',
  filled: 'WYPEŁNIONE',
  rejected: 'ODRZUCONE',
  cancelled: 'ANULOWANE',
  expired: 'WYGASŁE',
}

function reviewLabel(st) {
  if (!st) return null
  return REVIEW_LABEL[st] || String(st).toUpperCase()
}

function reviewColor(st) {
  if (!st) return C.dim
  if (st === 'pending_review') return C.warn
  if (st === 'approved' || st === 'pending_fill') return C.accent
  if (st === 'filled') return C.ok
  if (st === 'rejected') return C.bad
  return C.dim              // cancelled / expired
}

/** pełna data+godzina lokalna z ms (null gdy brak) */
function fmtStamp(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return null
  const d = new Date(n)
  return `${d.toLocaleDateString('pl-PL')} ${d.toLocaleTimeString('pl-PL', { hour12: false })}`
}

/** tooltip stanu przeglądu: token, obs id, status, czas, order id */
function reviewTip(s) {
  const st = s?.review_status || null
  if (!st) return 'nie w kolejce przeglądu — setup nie był jeszcze zatwierdzany przez PM'
  return [
    `${s.token || MISSING} ${s.tf || ''}`.trim(),
    `obs #${s.id}`,
    `status: ${st}${reviewLabel(st) ? ` (${reviewLabel(st)})` : ''}`,
    `od: ${fmtStamp(s.review_ts) || MISSING}`,
    s.review_order_id != null ? `order #${s.review_order_id}` : null,
  ].filter(Boolean).join(' · ')
}

/** etykieta stanu przeglądu w tabeli TOP (wąska, z tooltipem) */
function ReviewBadge({ setup }) {
  const st = setup?.review_status || null
  if (!st) {
    return (
      <span data-testid="setup-review" title={reviewTip(setup)} style={{ color: C.line, fontSize: 11 }}>—</span>
    )
  }
  const col = reviewColor(st)
  return (
    <span data-testid="setup-review" data-review-status={st} title={reviewTip(setup)}
      style={{
        color: col, border: `1px solid ${col}`, borderRadius: 10, padding: '0 6px',
        fontSize: 9.5, fontWeight: 700, whiteSpace: 'nowrap', letterSpacing: 0.2,
      }}>
      {reviewLabel(st)}
    </span>
  )
}

/** kropka stanu przeglądu dla mini-wierszy per silnik (bez kolumny) */
function ReviewDot({ setup, testId }) {
  const st = setup?.review_status || null
  if (!st) return null
  return (
    <span data-testid={testId} data-review-status={st} title={reviewTip(setup)}
      style={{
        width: 6, height: 6, borderRadius: '50%', background: reviewColor(st),
        display: 'inline-block', flex: '0 0 auto',
      }} />
  )
}

/** polska odmiana: 1 zmiana / 2–4 zmiany / 5+ zmian */
function plChanges(n) {
  const k = Number(n) || 0
  if (k === 1) return '1 zmiana'
  const last = k % 10
  const teen = k % 100
  if (last >= 2 && last <= 4 && !(teen >= 12 && teen <= 14)) return `${k} zmiany`
  return `${k} zmian`
}

/** znaczniki zmian wiersza: NOWY / → STATUS / ↑delta */
function ChangeTags({ mark }) {
  if (!mark) return null
  const tags = []
  if (mark.is_new) tags.push({ key: 'new', text: 'NOWY', col: C.accent })
  if (mark.review_changed) {
    tags.push({ key: 'review', text: `→ ${reviewLabel(mark.review_to) || '—'}`, col: reviewColor(mark.review_to) })
  }
  if (mark.score_delta != null && Math.abs(mark.score_delta) >= 0.05) {
    const up = mark.score_delta > 0
    const rounded = Math.abs(mark.score_delta) >= 1 ? Math.round(Math.abs(mark.score_delta)) : Math.abs(mark.score_delta).toFixed(1).replace('.', ',')
    tags.push({ key: 'score', text: `${up ? '↑' : '↓'}${rounded}`, col: up ? C.ok : C.bad })
  }
  if (!tags.length) return null
  return (
    <span data-testid="setup-change" style={{ marginLeft: 5, display: 'inline-flex', gap: 4, alignItems: 'center', verticalAlign: 'middle' }}>
      {tags.map(t => (
        <span key={t.key} data-change={t.key} style={{
          color: t.col, border: `1px solid ${t.col}`, borderRadius: 4,
          padding: '0 3px', fontSize: 8.5, fontWeight: 700, fontFamily: MONO, lineHeight: 1.5,
        }}>{t.text}</span>
      ))}
    </span>
  )
}

/** „odświeżono HH:MM:SS · N s temu · M zmian” — własny zegar, żeby nie przerysowywać tabeli co sekundę */
function Freshness({ ts, changes }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(iv)
  }, [])
  const n = Number(ts)
  const has = Number.isFinite(n) && n > 0
  const clock = has ? new Date(n).toLocaleTimeString('pl-PL', { hour12: false }) : MISSING
  const ageS = has ? Math.max(0, Math.round((now - n) / 1000)) : null
  const cnt = Number(changes) || 0
  return (
    <span data-testid="setupy-fresh" style={{ fontSize: 10, fontFamily: MONO, color: C.dim, fontWeight: 400, letterSpacing: 0, textTransform: 'none' }}>
      odświeżono <b style={{ color: C.txt }}>{clock}</b>
      {ageS != null ? <span title="wiek listy — od ostatniego udanego pobrania"> · {ageS} s temu</span> : null}
      {' · '}
      <span data-testid="setupy-change-count" style={{ color: cnt ? C.accent : C.dim }}>
        {cnt ? `${plChanges(cnt)} od ostatniego odświeżenia` : 'bez zmian od ostatniego odświeżenia'}
      </span>
    </span>
  )
}

/** ile cykli polla znacznik zmian zostaje na liście (potem gaśnie) */
const CHANGE_TTL_CYCLES = 3

/**
 * Zmiany między kolejnymi odświeżeniami listy TOP — porównanie w pamięci UI
 * (bez zapisu historii w bazie). Pierwsze pobranie = baza odniesienia (bez znaczników).
 */
function useSetupChanges(top) {
  const prevRef = useRef(null)
  const cycleRef = useRef(0)
  const [state, setState] = useState({ count: 0, marks: {} })
  useEffect(() => {
    const list = Array.isArray(top) ? top : []
    const prev = prevRef.current
    prevRef.current = list
    // Pierwsze pobranie albo pusta lista (endpoint padł / jeszcze nie ma danych) to
    // baza odniesienia — inaczej cała lista startowałaby jako „NOWY” po wejściu.
    if (prev == null || prev.length === 0 || list.length === 0) {
      if (prev != null) cycleRef.current += 1
      setState({ count: 0, marks: {} })
      return
    }
    const diff = diffSetups(prev, list)
    const cycle = cycleRef.current + 1
    cycleRef.current = cycle
    setState(old => {
      const kept = {}
      for (const [id, m] of Object.entries(old.marks || {})) {
        if (cycle - Number(m.cycle || 0) < CHANGE_TTL_CYCLES) kept[id] = m
      }
      for (const [id, m] of Object.entries(diff)) kept[id] = { ...m, cycle }
      // licznik = wiersze aktualnie wyróżnione (znaczniki gasną po CHANGE_TTL_CYCLES),
      // żeby nagłówek nie mówił „bez zmian”, gdy na liście widać jeszcze znaczniki
      return { count: Object.keys(kept).length, marks: kept }
    })
  }, [top])
  return state
}

function StateBadge({ state }) {
  const s = String(state || '').toUpperCase()
  if (!s) return <span style={{ color: C.dim, fontStyle: 'italic' }}>{MISSING}</span>
  const col = s === 'CZEKA' ? C.warn : s === 'GOTOWE' ? C.ok : C.dim
  return (
    <span data-testid="setup-state" style={{
      color: col, border: `1px solid ${col}`, borderRadius: 10, padding: '1px 7px',
      fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap',
    }}>{s}</span>
  )
}

/** ile % zostało do triggera wejścia; znak = kierunek, w którym musi pójść cena */
function distToTrigger(setup, price) {
  const st = setup?.agent_setup || null
  // karta t_d361a7b2: wejście warunkowe (trigger) mierzymy do TRIGGERA agenta,
  // wejście limit — do ceny LIMIT agenta. Silnik nie bierze udziału.
  const trig = st
    ? (String(st.order || '').toLowerCase() === 'limit'
      ? st.entry
      : (st.trigger != null ? st.trigger : st.entry))
    : (setup?.entry_trigger ?? setup?.entry)
  const px = Number(price)
  if (!Number.isFinite(trig) || !Number.isFinite(px) || trig <= 0 || px <= 0) return null
  return ((trig - px) / px) * 100
}

function DistCell({ setup, price }) {
  const d = distToTrigger(setup, price)
  if (d == null) return <span style={{ color: C.dim, fontStyle: 'italic' }}>{MISSING}</span>
  const arrow = d > 0.0001 ? '↑' : d < -0.0001 ? '↓' : '='
  const col = Math.abs(d) <= 1 ? C.ok : Math.abs(d) <= 4 ? C.txt : C.dim
  const st = setup?.agent_setup || null
  const lvl = st
    ? (String(st.order || '').toLowerCase() === 'limit'
      ? st.entry
      : (st.trigger != null ? st.trigger : st.entry))
    : (setup?.entry_trigger ?? setup?.entry)
  return (
    <span
      title={`${st ? (String(st.order || '').toLowerCase() === 'limit' ? 'limit' : 'trigger') : 'silnik'} ${fmtPx(lvl) ?? MISSING} · cena teraz ${fmtPx(price) ?? MISSING}`}
      style={{ color: col, fontFamily: MONO }}>
      {arrow} {Math.abs(d).toLocaleString('pl-PL', { maximumFractionDigits: 2 })}%
    </span>
  )
}

/**
 * Ikona/link TradingView (uzupełnienie speca Billa, karta t_7dc24560):
 * otwiera wykres PERPA dla tokena i TF w nowej karcie.
 * `stopPropagation` jest krytyczne — klik w ikonę NIE może odpalać kliknięcia
 * wiersza (to przechodzi do tabeli tokenów).
 */
function TvLink({ token, tf, testId }) {
  const url = tvUrl(token, tf)
  if (!url) return null
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" data-testid={testId}
      onClick={e => e.stopPropagation()}
      title={`TradingView: ${tvSymbol(token)} · TF ${tf || MISSING} (otwiera nową kartę)`}
      style={{
        marginLeft: 6, fontSize: 9, lineHeight: '13px', color: C.accent,
        textDecoration: 'none', border: `1px solid ${C.line}`, borderRadius: 4,
        padding: '0 4px', fontFamily: MONO, whiteSpace: 'nowrap',
      }}>TV ↗</a>
  )
}

/**
 * Przycisk „📈" — otwiera TEN SAM setup w panelu bocznym (karta t_bc647a5f).
 * `stopPropagation` jak w TvLink: klik nie może dublować akcji wiersza.
 */
function ChartButton({ setup, testId, onSetupSelect }) {
  if (typeof onSetupSelect !== 'function' || !setup) return null
  return (
    <button type="button" data-testid={testId}
      onClick={e => { e.stopPropagation(); onSetupSelect(setup) }}
      title={`wykres ${setup.token} ${setup.tf || ''} z poziomami Entry/SL/TP (panel boczny)`}
      style={{
        fontSize: 10, lineHeight: '13px', padding: '0 4px', marginRight: 4,
        borderRadius: 4, cursor: 'pointer', fontFamily: MONO,
        border: `1px solid ${C.line}`, background: 'transparent', color: C.accent,
      }}>📈</button>
  )
}

/* ───── karta t_5d918798 (zastępuje grupowanie po TF z t_b6f8120c) ─────
 * Reguła prezentacji TOP (Bill, 02.12.2026):
 *   1. Sortowanie główne: `score_final` DESC (kolejność z backendu).
 *   2. Cap 2 wiersze na TF (liczy backend — UI nie sortuje i nie grupuje po TF).
 *   3. Bramka widoczności: >= 45 → setup, 30–44 → szara etykieta „obserwacja”,
 *      < 30 → poza tabelą (zostaje w bazie i na wykresie).
 */
const TF_LABEL_FALLBACK = {
  '1w': '1W', '1d': '1D', '4h': '4H', '3h': '3H', '2h': '2H', '1h': '1H', '15m': '15M',
}

function setupTfLabel(s) {
  const fromApi = s?.tf_label
  if (fromApi != null && String(fromApi).trim() !== '') return String(fromApi).trim()
  const raw = s?.tf == null ? '' : String(s.tf).trim()
  if (!raw) return MISSING
  return TF_LABEL_FALLBACK[raw.toLowerCase()] || raw.toUpperCase()
}

function setupTfRank(s) {
  const n = Number(s?.tf_rank)
  return Number.isFinite(n) ? n : null
}

function setupVisibilityTier(s) {
  if (s?.visibility_tier === 'obserwacja' || s?.visibility_tier === 'setup') return s.visibility_tier
  const sc = Number(s?.score)
  if (!Number.isFinite(sc)) return 'setup'
  if (sc < 30) return 'hidden'
  return sc >= 45 ? 'setup' : 'obserwacja'
}

/* A4-AGENT-COLUMN-2026-12-07: werdykt agenta LLM w tabeli.
 * take = agent uznaje grupę sygnałów za jeden setup; watch = comment (grupa
 * niejednoznaczna, agent komentuje); skip = agent odrzuca; brak = "-"
 * (setup czeka w kolejce albo agent go jeszcze nie ocenił).
 */
const AGENT_VERDICT_VIEW = {
  take: { label: 'TAKE', color: '#3fb950' },
  trade: { label: 'TAKE', color: '#3fb950' },
  comment: { label: 'WATCH', color: '#d29922' },
  watch: { label: 'WATCH', color: '#d29922' },
  skip: { label: 'SKIP', color: '#f85149' },
}

/* A2B-AGENT-LEVELS-2026-12-07: poziomy z kontraktu agenta (entry/SL/TP2).
 * Format zalezny od rzedu wielkosci — ceny w puli od 0.0004 do 40k.
 */
function fmtAgentPx(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n === 0) return '—'
  const a = Math.abs(n)
  if (a >= 1000) return n.toFixed(0)
  if (a >= 10) return n.toFixed(2)
  if (a >= 1) return n.toFixed(3)
  if (a >= 0.01) return n.toFixed(4)
  if (a >= 0.0001) return n.toFixed(5)
  return n.toPrecision(4)
}

function AgentLevels({ setup }) {
  const st = setup?.agent_setup
  if (!st) {
    return <span data-testid={`setup-agent-levels-${setup?.id}`} title="agent nie podał poziomów (brak kontraktu setupu)"
      style={{ color: C.dim, fontFamily: MONO, fontSize: 10 }}>—</span>
  }
  const long = String(st.side || '').toUpperCase() === 'LONG'
  const rr = st.rr != null ? Number(st.rr) : null
  const tip = [
    `${st.side} ${st.order === 'trigger' ? 'trigger ' + fmtAgentPx(st.trigger) : 'limit'}`,
    `entry ${fmtAgentPx(st.entry)}`,
    `SL ${fmtAgentPx(st.sl)}`,
    `TP1 ${fmtAgentPx(st.tp1)}`,
    `TP2 ${fmtAgentPx(st.tp2)}`,
    rr != null ? `RR ${rr.toFixed(2)}` : null,
    setup?.agent_risk_pct != null ? `ryzyko ${setup.agent_risk_pct}%` : null,
    setup?.agent_ttl_h != null ? `TTL ${setup.agent_ttl_h}h` : null,
    st.invalidation ? `unieważnia: ${st.invalidation}` : null,
  ].filter(Boolean).join(' · ')
  return (
    <span data-testid={`setup-agent-levels-${setup.id}`} title={tip}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap', fontFamily: MONO, fontSize: 10 }}>
      <span style={{ color: C.strong }}>{fmtAgentPx(st.entry)}</span>
      <span style={{ color: C.dim }}>SL</span>
      <span style={{ color: long ? C.bad : C.ok }}>{fmtAgentPx(st.sl)}</span>
      <span style={{ color: C.dim }}>TP</span>
      <span style={{ color: long ? C.ok : C.bad }}>{fmtAgentPx(st.tp2)}</span>
      {rr != null ? (
        <span style={{
          fontSize: 9, fontWeight: 700, color: rr >= 2 ? C.ok : C.warn,
          border: `1px solid ${rr >= 2 ? C.ok : C.warn}`, borderRadius: 3, padding: '0 3px',
        }}>{rr.toFixed(1)}R</span>
      ) : null}
    </span>
  )
}

function AgentBadge({ setup }) {
  const raw = String(setup?.agent_verdict || '').toLowerCase()
  const view = AGENT_VERDICT_VIEW[raw]
  const conv = setup?.agent_conviction
  const ts = Number(setup?.agent_ts) || null
  if (!view) {
    return (
      <span data-testid={`setup-agent-${setup?.id}`} title="agent LLM nie ocenił tego setupu (brak werdyktu)"
        style={{ color: C.dim, fontFamily: MONO, fontSize: 10 }}>—</span>
    )
  }
  const tsSec = ts ? (ts > 1e12 ? ts / 1000 : ts) : null
  const ageMin = tsSec ? Math.max(0, Math.round((Date.now() / 1000 - tsSec) / 60)) : null
  const tip = [
    `werdykt agenta: ${raw}`,
    conv != null ? `conviction ${conv}/10` : null,
    ageMin != null ? `sprzed ${ageMin < 60 ? Math.round(ageMin) + ' min' : Math.round(ageMin / 60) + ' h'}` : null,
    setup?.agent_reason || null,
  ].filter(Boolean).join(' · ')
  return (
    <span data-testid={`setup-agent-${setup.id}`} data-verdict={raw}
      data-author={setup?.author || 'engine'} title={tip}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap',
        fontFamily: MONO, fontSize: 9, fontWeight: 700, color: view.color,
        border: `1px solid ${view.color}`, borderRadius: 3, padding: '0 4px',
      }}>
      {view.label}
      {conv != null ? <span style={{ opacity: 0.75, fontWeight: 400 }}>{conv}</span> : null}
    </span>
  )
}

/**
 * karta t_b202b0c2 (R2): badge AKTUALNOŚCI SETUPU.
 * Backend liczy `setup_state` na zamkniętych świecach TF:
 * LIVE / TRIGGERED (w TOP) oraz DONE_TP / DONE_SL / STALE / NO_DATA (archiwum).
 * W TOP mogą wystąpić tylko LIVE i TRIGGERED — pozostałe są w sekcji archiwum.
 */
const FRESH_VIEW = {
  LIVE: { label: 'live', color: C.ok, tip: 'cena nie dotknęła entry/SL/TP — plan w zasięgu' },
  TRIGGERED: { label: 'trigger', color: C.warn, tip: 'cena przeszła przez entry w kierunku TP — setup w grze' },
  DONE_TP: { label: 'TP', color: C.ok, tip: 'TP dotknięty — setup rozegrany' },
  DONE_SL: { label: 'SL', color: C.bad, tip: 'SL dotknięty — setup rozegrany' },
  STALE: { label: 'stale', color: C.dim, tip: 'cena odjechała od entry > 1 ATR — setup przestarzały' },
  NO_DATA: { label: 'brak danych', color: C.dim, tip: 'brak zamkniętych świec dla tego TF' },
}

function FreshnessBadge({ setup }) {
  const st = String(setup?.setup_state || setup?.setup_freshness?.state || '').toUpperCase()
  const view = FRESH_VIEW[st]
  if (!view) return null
  const f = setup?.setup_freshness || {}
  const tip = [
    `stan: ${st}`,
    view.tip,
    f.price_source ? `źródło ceny: ${f.price_source}` : null,
    f.plan_price_dev_pct != null ? `plan vs close: ${Number(f.plan_price_dev_pct).toFixed(2)}%` : null,
    f.reason ? f.reason : null,
  ].filter(Boolean).join(' · ')
  return (
    <span data-testid={`setup-fresh-${setup?.id}`} data-state={st} title={tip}
      style={{
        fontFamily: MONO, fontSize: 9, fontWeight: 700, color: view.color,
        border: `1px solid ${view.color}`, borderRadius: 3, padding: '0 4px',
        whiteSpace: 'nowrap',
      }}>
      {view.label}
    </span>
  )
}

/** karta t_b202b0c2 (R4): skąd pochodzi cena planu — close zamkniętej świecy czy live. */
function PriceSourceTag({ setup }) {
  const src = String(setup?.price_source || setup?.setup_freshness?.price_source || '')
  if (!src) return null
  const dev = setup?.plan_price_dev_pct
  const tip = [
    `źródło ceny: ${src}`,
    dev != null ? `odchylenie planu od close: ${Number(dev).toFixed(2)}%` : null,
    setup?.price_close != null ? `close ostatniej zamkniętej świecy: ${setup.price_close}` : null,
  ].filter(Boolean).join(' · ')
  return (
    <span data-testid={`setup-price-src-${setup?.id}`} title={tip}
      style={{ fontFamily: MONO, fontSize: 8.5, color: C.dim, marginLeft: 4 }}>
      {src}
    </span>
  )
}

export function SetupsBlock({ setups, priceByToken, onTokenClick, onSetupSelect }) {
  const [topN, setTopN] = useState(10)
  const [expandedId, setExpandedId] = useState(null)
  const clickable = typeof onTokenClick === 'function'
  const chartable = typeof onSetupSelect === 'function'
  const rows = topSetups(setups?.top, topN)
    .filter(s => setupVisibilityTier(s) !== 'hidden')
    .map(s => ({ ...s, price: priceByToken?.[s.token] ?? null }))
  const counts = setups?.counts || null
  const fresh = setups?.freshness || null
  // A14-AGENT-AUTHOR-UI-2026-12-07: pokrycie bramki agenta + szkice silnika
  // (wiersze bez werdyktu agenta — NIE sa w TOP, nie maja autora).
  const coverage = setups?.agent_coverage || null
  const drafts = Array.isArray(setups?.engine_drafts) ? setups.engine_drafts : []
  // A15-AGENT-WATCH-VS-DRAFT-2026-12-07: obserwacja agenta (watch) to NIE
  // szkic silnika — agent juz ocenil, tylko nie jako setup.
  const watch = Array.isArray(setups?.agent_watch) ? setups.agent_watch : []
  // karta t_b202b0c2 (R2): archiwum — wiersze wykluczone z TOP.
  const archived = Array.isArray(setups?.archived) ? setups.archived : []
  // karta t_d361a7b2: ODRZUCONE wywołania agenta (werdykt trade/take bez
  // kontraktu poziomów — pusty setup_json). Osobna sekcja z jawnym powodem
  // odrzucenia. Nigdy w TOP, nigdy jako wiersz z zerami.
  const rejected = Array.isArray(setups?.agent_rejected) ? setups.agent_rejected : []
  const windowH = setups?.window_h ?? null
  // karta t_4591b29c: znaczniki zmian między odświeżeniami (pamięć UI, nie baza)
  const { count: changeCount, marks } = useSetupChanges(setups?.top)

  // Karta t_bc647a5f: klik w wiersz = WYBRANIE SETUPU (panel boczny z wykresem).
  // Nawigacja do tabeli tokenów nie znika — jest osobnym linkiem „→" przy
  // tokenie (stopPropagation), a wykres zewnętrzny — linkiem TV ↗ w kolumnie WYKRES.
  const rowProps = (s) => (chartable ? {
    onClick: () => onSetupSelect(s),
    style: { borderTop: `1px solid ${C.line2}`, cursor: 'pointer' },
    title: `wykres ${s.token} ${s.tf || ''} w panelu bocznym`,
  } : { style: { borderTop: `1px solid ${C.line2}` } })

  const th = { padding: '3px 6px', fontWeight: 400 }
  const td = { padding: '3px 6px' }
  const tdr = { ...td, textAlign: 'right', fontFamily: MONO }

  return (
    <div style={panel} data-testid="pulpit-setupy">
      <div style={{ ...head, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <span>TOP {topN} — SETUPY AGENTA (autor: agent LLM)</span>
        <span style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <Freshness ts={setups?.fetched_at} changes={changeCount} />
          <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {SETUP_TOP_CHOICES.map(n => {
            const on = n === topN
            return (
              <button key={n} onClick={() => setTopN(n)} data-testid={`setupy-top-${n}`}
                title={`Pokaż TOP ${n} setupów`}
                style={{
                  fontSize: 10, padding: '2px 10px', borderRadius: 4, cursor: 'pointer',
                  letterSpacing: 0, textTransform: 'none', fontFamily: MONO,
                  border: `1px solid ${on ? C.accent : C.line}`,
                  background: on ? 'rgba(88,166,255,0.14)' : 'transparent',
                  color: on ? C.accent : C.dim, fontWeight: on ? 700 : 400,
                }}>TOP {n}</button>
            )
          })}
          </span>
        </span>
      </div>

      <div data-testid="setupy-counts"
        style={{ fontSize: 10, color: C.dim, marginBottom: 6, fontFamily: MONO }}>
        stan <b style={{ color: C.warn }}>{setups?.state || 'CZEKA'}</b>
        {' · '}okno <b style={{ color: C.txt }}>{windowH == null ? MISSING : `${windowH} h`}</b>
        {' · '}kandydatów <b style={{ color: C.txt }}>{counts?.pool ?? MISSING}</b>
        {' · '}z silnikiem <b style={{ color: C.txt }}>{counts?.with_engine ?? MISSING}</b>
        {' · '}po 1 na token <b style={{ color: C.txt }}>{counts?.ranked ?? MISSING}</b>
        {counts?.ranked_capped != null ? (
          <span title="wiersze w TOP po capie 2 na TF — prezentacja, nie pula">
            {' · '}w TOP (max 2/TF) <b style={{ color: C.txt }}>{counts.ranked_capped}</b>
          </span>
        ) : null}
        {counts?.skipped_no_engine ? (
          <span title="obserwacje historyczne bez zapisanego silnika (triage / triage_cand) — pominięte, nie zgadujemy źródła">
            {' · '}bez silnika <b style={{ color: C.dim }}>{counts.skipped_no_engine}</b>
          </span>
        ) : null}
        {fresh?.newest_age_min != null ? (
          <span title="wiek najnowszej obserwacji w bazie (ingest chodzi raz na godzinę)">
            {' · '}najnowsza obs. <b style={{ color: C.txt }}>{fmtAgoMin(fresh.newest_age_min)}</b>
          </span>
        ) : null}
        {coverage ? (
          <span data-testid="setups-agent-coverage"
            title="pokrycie: ile wierszy rankingu ma kompletny kontrakt agenta (werdykt + entry/SL/TP1)">
            {' · '}pokrycie agentem{' '}
            <b style={{ color: coverage.coverage_pct >= 50 ? C.ok : C.warn }}>
              {coverage.coverage_pct}%
            </b>
            {' '}({coverage.agent_setups}/{coverage.ranked_total})
          </span>
        ) : null}
      </div>

      {rows.length === 0 ? (
        <div style={{ color: C.dim, fontSize: 11, fontStyle: 'italic' }}>
          {setups?.ok === false
            ? `setupy: ${MISSING} (endpoint /api/v1/observations/setups nie odpowiedział)`
            : `brak setupów agenta w stanie ${setups?.state || 'CZEKA'} w oknie ${windowH ?? '?'} h`}
          {drafts.length ? ` — w kolejce ${drafts.length} szkicow silnika (bez agenta)` : ''}
        </div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
          <thead>
            <tr style={{ color: C.dim, fontSize: 10, textAlign: 'left' }}>
              <th style={th}>#</th>
              <th style={th}>TOKEN</th>
              <th style={th}>SILNIK</th>
              <th style={th}>TF</th>
              <th style={th}>STRONA</th>
              {/* A4-AGENT-COLUMN-2026-12-07 */}
              <th style={th}>AGENT</th>
              <th style={th}>STAN</th>
              <th style={th}>PRZEGLĄD</th>
              <th style={{ ...th, textAlign: 'right' }}>OCENA</th>
              <th style={{ ...th, textAlign: 'right' }}>RR</th>
              <th style={{ ...th, textAlign: 'right' }}>WEJŚCIE</th>
              {/* karta t_d361a7b2: TRIGGER i LIMIT to DWA różne pola —
                  wejście warunkowe (trigger) NIE jest tym samym co limit. */}
              <th style={{ ...th, textAlign: 'right' }}>TRIGGER</th>
              <th style={{ ...th, textAlign: 'right' }}>SL</th>
              <th style={{ ...th, textAlign: 'right' }}>TP1</th>
              <th style={{ ...th, textAlign: 'right' }}>TP2</th>
              <th style={{ ...th, textAlign: 'right' }}>DO TRIGGERA</th>
              <th style={{ ...th, textAlign: 'right' }}>WIEK</th>
              <th style={{ ...th, textAlign: 'center' }}>WYKRES</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s, idx) => {
              const nth = idx + 1
              const tfLabel = setupTfLabel(s)
              const tfRank = setupTfRank(s)
              const tier = setupVisibilityTier(s)
              const long = String(s.direction || '').toUpperCase() === 'LONG'
              const engCol = ENGINE_COLOR[s.engine] || C.dim
              const scoreTip = [
                s.score_final != null ? `score po karach ${s.score_final}` : null,
                s.score_base != null ? `baza ${s.score_base}` : null,
                s.penalties_total ? `kary −${s.penalties_total}` : null,
                s.score_q != null ? `score_q ${s.score_q}` : null,
                s.plan_score != null ? `plan_score ${s.plan_score}` : null,
                s.tier ? `tier ${s.tier}` : null,
                s.rank_position != null ? `miejsce w plan_log #${s.rank_position}` : null,
              ].filter(Boolean).join(' · ')
              const warnTip = (s.warnings || []).join(' · ')
              const mark = marks?.[Number(s.id)] || null
              const as = s.agent_setup || null
              // karta t_d361a7b2: poziomy = KONTRAKT AGENTA (jedyne źródło).
              // `s.entry/sl/tp1/tp2/rr` są przepisane przez backend z tego samego
              // kontraktu, więc UI czyta jedno i to samo źródło co bramka.
              const effRr = as?.rr ?? s.rr
              const effEntry = as?.entry ?? s.entry
              const effSl = as?.sl ?? s.sl
              const effTp1 = as?.tp1 ?? s.tp1
              const effTp2 = as?.tp2 ?? s.tp2
              // tryb wejścia od agenta: 'trigger' (warunkowe) vs 'limit'
              const aOrder = as ? (String(as.order || '').toLowerCase() === 'limit' ? 'limit' : 'trigger') : null
              const aTrigger = as && aOrder === 'trigger'
                ? (as.trigger != null ? as.trigger : as.entry) : null
              const aLimit = as && aOrder === 'limit' ? as.entry : null
              const hasLlmCard = Boolean(s.agent_reason || (Array.isArray(s.agent_risks) && s.agent_risks.length) || as)
              const isExpanded = expandedId === s.id
              const toggleExpand = (e) => { e.stopPropagation(); setExpandedId(prev => prev === s.id ? null : s.id) }
              return (
                <React.Fragment key={`${s.id}-${s.token}-${s.tf}`}>
                <tr {...rowProps(s)}
                  data-testid={`setup-row-${s.id}`}
                  data-changed={mark ? '1' : undefined}
                  style={{
                    ...rowProps(s).style,
                    background: mark ? 'rgba(88,166,255,0.10)'
                      : (nth % 2 ? 'rgba(255,255,255,0.012)' : 'transparent'),
                  }}>
                  <td style={{ ...td, color: C.dim, width: 22 }}>{nth}</td>
                  <td style={{ ...td, fontWeight: 700, color: C.strong, fontFamily: MONO }}>
                    {s.token}
                    {clickable ? (
                      <span role="link" tabIndex={0} data-testid={`setup-totable-${s.id}`}
                        title={`pokaż ${s.token} w tabeli tokenów`}
                        onClick={e => { e.stopPropagation(); onTokenClick(s.token) }}
                        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onTokenClick(s.token) } }}
                        style={{ marginLeft: 5, color: C.dim, fontSize: 10, cursor: 'pointer' }}>→</span>
                    ) : null}
                    {warnTip ? (
                      <span title={warnTip} style={{ marginLeft: 4, color: C.warn, fontSize: 10 }}>⚠</span>
                    ) : null}
                    {s.kind === 'plan' && s.rank_position != null ? (
                      <span title={`plan_log TOP — miejsce ${s.rank_position} · plan_score ${s.plan_score ?? MISSING}`}
                        style={{
                          marginLeft: 6, fontSize: 9, color: C.purple, border: `1px solid ${C.purple}`,
                          borderRadius: 8, padding: '0 5px', whiteSpace: 'nowrap',
                        }}>#{s.rank_position}</span>
                    ) : null}
                    <ChangeTags mark={mark} />
                  </td>
                  <td style={{ ...td, color: engCol, fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap' }}
                    title={s.plan_reason || s.detector || engineLabel(s.engine)}>
                    {engineLabel(s.engine)}
                  </td>
                  <td style={{ ...td }}>
                    {/* karta t_b6f8120c: badge TF z `tf_label` backendu —
                        UI nie mapuje stringów (mapa tylko jako fallback dla
                        starej odpowiedzi API, patrz setupTfLabel). */}
                    <span data-testid={`setup-tf-${s.id}`}
                      data-tf-rank={tfRank == null ? undefined : tfRank}
                      title={`timeframe ${tfLabel}`
                        + `${tfRank == null ? '' : ` · ranga prezentacji ${tfRank}`}`}
                      style={{
                        fontFamily: MONO, fontSize: 10, fontWeight: 700,
                        color: C.accent, border: `1px solid ${C.line}`,
                        borderRadius: 4, padding: '0 4px', whiteSpace: 'nowrap',
                      }}>{tfLabel}</span>
                  </td>
                  <td style={{ ...td, fontWeight: 700, color: long ? C.ok : C.bad, whiteSpace: 'nowrap' }}>
                    {long ? '↑' : '↓'} {s.direction || MISSING}
                  </td>
                  {/* A4-AGENT-COLUMN-2026-12-07 */}
                  <td style={td}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <AgentBadge setup={s} />
                      {hasLlmCard ? (
                        <button type="button" onClick={toggleExpand} data-testid={`setup-expand-${s.id}`}
                          title={isExpanded ? 'Zwiń komentarz LLM' : 'Rozwiń komentarz LLM i szczegóły setupu'}
                          style={{
                            background: isExpanded ? 'rgba(88,166,255,0.18)' : 'transparent',
                            color: isExpanded ? C.accent : C.dim,
                            border: `1px solid ${isExpanded ? C.accent : C.line}`,
                            borderRadius: 3, padding: '0 4px', fontSize: 9, lineHeight: '14px',
                            cursor: 'pointer', fontFamily: MONO,
                          }}>{isExpanded ? '▾' : '▸'}</button>
                      ) : null}
                    </span>
                  </td>
                  <td style={td}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <StateBadge state={s.state} />
                      {/* A3-AGENT-GATE-UI-2026-12-07: czym jest ten wiersz */}
                      {s.setup_status === 'engine_draft' ? (
                        <span data-testid={`setup-draft-${s.id}`}
                          title="silnik zgłosił setup, agent LLM jeszcze go nie ocenił (w kolejce) — to NIE jest wynik agenta"
                          style={{
                            fontSize: 9, fontFamily: MONO, color: C.warn,
                            border: `1px dashed ${C.warn}`, borderRadius: 3,
                            padding: '0 4px', whiteSpace: 'nowrap',
                          }}>szkic</span>
                      ) : null}
                      {s.setup_status === 'agent_watch' ? (
                        <span data-testid={`setup-watch-${s.id}`}
                          title="agent ocenił grupę jako niejednoznaczną — setup do obserwacji, nie do wejścia"
                          style={{
                            fontSize: 9, fontFamily: MONO, color: C.dim,
                            border: `1px solid ${C.line}`, borderRadius: 3,
                            padding: '0 4px', whiteSpace: 'nowrap',
                          }}>obserwacja agenta</span>
                      ) : null}
                      {/* karta t_b202b0c2 (R2): aktualność setupu na zamkniętych świecach */}
                      <FreshnessBadge setup={s} />
                      {tier === 'obserwacja' ? (
                        <span data-testid={`setup-obs-${s.id}`}
                          title="ocena 30–44: obserwacja (poniżej progu 45 dla pełnego setupu)"
                          style={{
                            fontSize: 9, fontFamily: MONO, color: C.dim,
                            border: `1px solid ${C.line}`, background: 'rgba(139,148,158,0.12)',
                            borderRadius: 3, padding: '0 4px', whiteSpace: 'nowrap',
                          }}>obserwacja</span>
                      ) : null}
                    </span>
                  </td>
                  <td style={{ ...td, whiteSpace: 'nowrap' }}><ReviewBadge setup={s} /></td>
                  <td style={{ ...tdr, fontWeight: 700, color: setupScoreColor(s.score) }} title={scoreTip}>
                    {num(s.score, 1) ?? MISSING}
                    {/* Karta t_94f98662: widoczność niskiego score_final (etykieta,
                        NIE filtr — setup zostaje w kolejce). */}
                    {lowScoreBadge(s) ? (
                      <span data-testid={`setup-low-score-${s.id}`}
                        title={lowScoreBadge(s).title}
                        style={{
                          marginLeft: 5, fontSize: 9, fontWeight: 700, whiteSpace: 'nowrap',
                          color: C.bad, border: `1px solid ${C.bad}`, borderRadius: 8, padding: '0 5px',
                        }}>⚠ {lowScoreBadge(s).text}</span>
                    ) : null}
                  </td>
                  <td style={{ ...tdr, color: (effRr ?? 0) >= 1.5 ? C.ok : C.dim }}
                    title={effRr == null ? 'brak RR w planie' : `${as?.rr != null ? 'agent LLM' : 'silnik'} · RR ${effRr}`}>
                    {num(effRr, 2) ?? MISSING}
                  </td>
                  {/* WEJŚCIE — poziom z KONTRAKTU AGENTA (nigdy z planu silnika).
                      Przy order=limit to cena limit; przy order=trigger to cena
                      wejścia warunkowego (widoczny w osobnej kolumnie TRIGGER). */}
                  <td style={{ ...tdr, color: as ? C.strong : C.txt }}
                    title={as
                      ? `agent LLM · wejście ${aOrder === 'limit' ? 'limit' : 'warunkowe (trigger)'}`
                      : 'silnik'}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, justifyContent: 'flex-end' }}>
                      {fmtAgentPx(effEntry)}
                      {/* karta t_b202b0c2 (R4): skąd pochodzi cena wejścia */}
                      <PriceSourceTag setup={s} />
                      {as ? (
                        <span data-testid={`setup-order-${s.id}`}
                          title={aOrder === 'limit'
                            ? 'wejście limit — zlecenie po cenie limit'
                            : 'wejście warunkowe — najpierw musi zajść trigger'}
                          style={{
                            fontSize: 8.5, fontFamily: MONO, whiteSpace: 'nowrap',
                            color: aOrder === 'limit' ? C.dim : C.warn,
                            border: `1px ${aOrder === 'limit' ? 'solid' : 'dashed'} ${aOrder === 'limit' ? C.line : C.warn}`,
                            borderRadius: 3, padding: '0 3px',
                          }}>{aOrder === 'limit' ? 'limit' : 'warunkowe'}</span>
                      ) : null}
                    </span>
                  </td>
                  {/* TRIGGER — osobne pole, NIE to samo co wejście limit.
                      Dla order=limit pokazuje cenę limit w osobnej, oznaczonej
                      pozycji (limit agentki), dla order=trigger — poziom warunkowy. */}
                  <td style={{ ...tdr, color: aTrigger != null ? C.warn : C.dim }}
                    title={aTrigger != null
                      ? `agent LLM · trigger ${fmtAgentPx(aTrigger)} (warunek wejścia)`
                      : (aLimit != null ? `agent LLM · limit ${fmtAgentPx(aLimit)}` : 'brak')}>
                    {aTrigger != null ? fmtAgentPx(aTrigger) : (aLimit != null ? '—' : MISSING)}
                  </td>
                  <td style={{ ...tdr, color: as ? (long ? C.bad : C.ok) : C.txt }} title={as ? 'agent LLM SL' : 'silnik SL'}>{fmtAgentPx(effSl)}</td>
                  <td style={{ ...tdr, color: as ? (long ? C.ok : C.bad) : C.txt }} title={as ? 'agent LLM TP1' : 'silnik TP1'}>{fmtAgentPx(effTp1)}</td>
                  <td style={{ ...tdr, color: as ? (long ? C.ok : C.bad) : C.txt }} title={as ? 'agent LLM TP2' : 'silnik TP2'}>{fmtAgentPx(effTp2)}</td>
                  <td style={tdr}><DistCell setup={s} price={s.price} /></td>
                  <td style={{ ...tdr, color: C.dim, fontSize: 10 }}>{fmtAgoMin(s.age_min) ?? MISSING}</td>
                  <td style={{ ...td, textAlign: 'center', whiteSpace: 'nowrap' }}>
                    <ChartButton setup={s} testId={`setup-chart-${s.id}`} onSetupSelect={onSetupSelect} />
                    <TvLink token={s.token} tf={s.tf} testId={`setup-tv-${s.id}`} />
                  </td>
                </tr>
                {isExpanded && hasLlmCard ? (
                  <tr data-testid={`setup-card-${s.id}`} style={{ background: 'rgba(88,166,255,0.06)', borderTop: `1px dashed ${C.line}` }}>
                    <td colSpan={18} style={{ padding: '8px 12px' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11, lineHeight: 1.45 }}>
                        {s.agent_reason ? (
                          <div>
                            <span style={{ color: C.accent, fontWeight: 700, fontFamily: MONO, fontSize: 10, marginRight: 6 }}>KOMENTARZ LLM:</span>
                            <span style={{ color: C.strong }}>{s.agent_reason}</span>
                          </div>
                        ) : null}
                        {Array.isArray(s.agent_risks) && s.agent_risks.length > 0 ? (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                            <span style={{ color: C.warn, fontWeight: 700, fontFamily: MONO, fontSize: 10 }}>RYZYKA:</span>
                            {s.agent_risks.map((rk, i) => (
                              <span key={i} style={{
                                fontSize: 10, color: C.warn, border: `1px solid ${C.warn}`,
                                borderRadius: 4, padding: '1px 6px', background: 'rgba(210,153,34,0.08)',
                              }}>{rk}</span>
                            ))}
                          </div>
                        ) : null}
                        {as ? (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontFamily: MONO, fontSize: 10, color: C.dim }}>
                            <span>PLAN: <b style={{ color: C.strong }}>{as.side || s.direction} {as.order === 'trigger' ? `trigger ${fmtAgentPx(as.trigger)}` : 'limit'}</b></span>
                            <span>ENTRY <b style={{ color: C.strong }}>{fmtAgentPx(as.entry)}</b></span>
                            <span>SL <b style={{ color: long ? C.bad : C.ok }}>{fmtAgentPx(as.sl)}</b></span>
                            <span>TP1 <b style={{ color: long ? C.ok : C.bad }}>{fmtAgentPx(as.tp1)}</b></span>
                            <span>TP2 <b style={{ color: long ? C.ok : C.bad }}>{fmtAgentPx(as.tp2)}</b></span>
                            {as.rr != null ? <span>RR <b style={{ color: as.rr >= 2 ? C.ok : C.warn }}>{Number(as.rr).toFixed(2)}R</b></span> : null}
                            {s.agent_risk_pct != null ? <span>RYZYKO <b style={{ color: C.txt }}>{s.agent_risk_pct}%</b></span> : null}
                            {s.agent_ttl_h != null ? <span>TTL <b style={{ color: C.txt }}>{s.agent_ttl_h}h</b></span> : null}
                            {as.invalidation ? <span>UNIEWAŻNIA: <b style={{ color: C.txt }}>{as.invalidation}</b></span> : null}
                          </div>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ) : null}
                </React.Fragment>
              )
            })}
          </tbody>
        </table>
      )}
      <div style={{ marginTop: 6, fontSize: 9, color: C.dim }}>
        AGENT: werdykt agenta LLM (TAKE / WATCH); SKIP wypada z tabeli · szkic = brak oceny agenta · POZIOMY: entry / SL / TP2 z kontraktu agenta (RR) · WEJŚCIE: limit (pewny) albo warunkowe (trigger) — TRIGGER w osobnej kolumnie · źródło: /api/v1/observations/setups · kolejność: score_final DESC, max 2 na TF, próg ≥ 30 (30–44 obserwacja, ≥ 45 setup), 1 setup na token, stan {setups?.state || 'CZEKA'}
        {' · '}klik w wiersz = wykres w panelu bocznym · 📈 = ten sam wykres · → = token w tabeli · TV ↗ = TradingView (nowa karta)
      </div>
      {/* A14-AGENT-AUTHOR-UI-2026-12-07: SZKCIC SILNIKA — wiersze BEZ
          werdyktu agenta. Autor = silnik, nie agent, wiec NIE sa w TOP.
          Decyzja Artema 07.12 (E3): „Silnik bez werdyktu = wiersz
          w 'Szkic silnika (bez agenta)', nie w TOP." */}
      {drafts.length ? (
        <div style={{ marginTop: 8 }} data-testid="setups-engine-drafts">
          <div style={{ fontSize: 10, color: C.warn, letterSpacing: 1, marginBottom: 3 }}>
            SZKCIC SILNIKA (BEZ AGENTA) — {drafts.length}
            {watch.length ? ` · obserwacja agenta (watch): ${watch.length}` : ''}
          </div>
          <div style={{ fontSize: 9.5, color: C.dim, marginBottom: 3 }}>
            Silnik zgłosił setup, ale agent LLM jeszcze go nie ocenił — to NIE jest wynik agenta i NIE jest autorem setupu.
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10.5 }}>
            <thead>
              <tr style={{ color: C.dim, fontSize: 9.5, textAlign: 'left' }}>
                <th style={th}>#</th>
                <th style={th}>TOKEN</th>
                <th style={th}>SILNIK</th>
                <th style={th}>TF</th>
                <th style={th}>STRONA</th>
                <th style={th}>STATUS AGENTA</th>
                <th style={{ ...th, textAlign: 'right' }}>OCENA</th>
              </tr>
            </thead>
            <tbody>
              {drafts.slice(0, 20).map((d, di) => (
                <tr key={`draft-${d.id}`} data-testid={`setup-draft-row-${d.id}`}
                  style={{ borderTop: `1px solid ${C.line2}` }}>
                  <td style={{ ...td, color: C.dim, width: 22 }}>{di + 1}</td>
                  <td style={{ ...td, fontWeight: 700, color: C.strong, fontFamily: MONO }}>{d.token}</td>
                  <td style={{ ...td, color: C.dim, fontSize: 10 }}>{engineLabel(d.engine)}</td>
                  <td style={td}>{setupTfLabel(d)}</td>
                  <td style={{ ...td, fontWeight: 700, color: String(d.direction || '').toUpperCase() === 'LONG' ? C.ok : C.bad }}>
                    {String(d.direction || '').toUpperCase() === 'LONG' ? '↑' : '↓'} {d.direction || MISSING}
                  </td>
                  <td style={td}>
                    <span data-testid={`setup-draft-status-${d.id}`}
                      title={d.setup_status === 'agent_watch'
                        ? 'agent ocenił grupę jako niejednoznaczną — do obserwacji'
                        : 'brak werdyktu agenta — w kolejce do oceny'}
                      style={{
                        fontSize: 9, fontFamily: MONO,
                        color: d.setup_status === 'agent_watch' ? C.dim : C.warn,
                        border: `1px ${d.setup_status === 'agent_watch' ? 'solid' : 'dashed'} ${d.setup_status === 'agent_watch' ? C.line : C.warn}`,
                        borderRadius: 3, padding: '0 4px', whiteSpace: 'nowrap',
                      }}>
                      {d.setup_status === 'agent_watch' ? 'obserwacja agenta' : 'szkic (kolejka)'}
                    </span>
                  </td>
                  <td style={{ ...td, textAlign: 'right', fontFamily: MONO }}>{d.score_final ?? d.score ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {/* karta t_b202b0c2 (R2): ARCHIWUM/HISTORIA — wiersze wykluczone z TOP
          (DONE_TP / DONE_SL / STALE / NO_DATA). Nie znikają bez śladu. */}
      {archived.length ? (
        <div style={{ marginTop: 8 }} data-testid="setups-archived">
          <div style={{ fontSize: 10, color: C.dim, letterSpacing: 1, marginBottom: 3 }}>
            ARCHIWUM / HISTORIA — {archived.length}
          </div>
          <div style={{ fontSize: 9.5, color: C.dim, marginBottom: 3 }}>
            Setupy, które NIE wchodzą do TOP: rozegrane (TP/SL), przestarzałe ( cena &gt; 1 ATR od entry) lub bez danych świec dla tego TF.
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10.5 }}>
            <thead>
              <tr style={{ color: C.dim, fontSize: 9.5, textAlign: 'left' }}>
                <th style={th}>#</th>
                <th style={th}>TOKEN</th>
                <th style={th}>TF</th>
                <th style={th}>STRONA</th>
                <th style={th}>STAN</th>
                <th style={{ ...th, textAlign: 'right' }}>OCENA</th>
                <th style={{ ...th, textAlign: 'right' }}>WIEK</th>
                <th style={th}>KOMENTARZ</th>
              </tr>
            </thead>
            <tbody>
              {archived.slice(0, 20).map((a, ai) => (
                <tr key={`arch-${a.id}`} data-testid={`setup-archived-row-${a.id}`}
                  style={{ borderTop: `1px solid ${C.line2}` }}>
                  <td style={{ ...td, color: C.dim, width: 22 }}>{ai + 1}</td>
                  <td style={{ ...td, fontWeight: 700, color: C.strong, fontFamily: MONO }}>{a.token}</td>
                  <td style={td}>{setupTfLabel(a)}</td>
                  <td style={{ ...td, fontWeight: 700, color: String(a.direction || '').toUpperCase() === 'LONG' ? C.ok : C.bad }}>
                    {String(a.direction || '').toUpperCase() === 'LONG' ? '↑' : '↓'} {a.direction || MISSING}
                  </td>
                  <td style={td}><FreshnessBadge setup={a} /></td>
                  <td style={{ ...td, textAlign: 'right', fontFamily: MONO }}>{a.score_final ?? a.score ?? '—'}</td>
                  <td style={{ ...td, textAlign: 'right', color: C.dim, fontSize: 10 }}>{fmtAgoMin(a.age_min) ?? MISSING}</td>
                  <td style={{ ...td, color: C.dim, fontSize: 9.5 }}>
                    {a.setup_freshness?.reason || (a.price_source ? `cena: ${a.price_source}` : '—')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {/* karta t_d361a7b2: ODRZUCONE PRZEZ WALIDACJĘ AGENTA — osobna sekcja.
          Wiersz ma jawny powód odrzucenia (llm_trader_calls.error). Bez tego
          byłby wierszem z zerami, co jest niedopuszczalne. */}
      {rejected.length ? (
        <div style={{ marginTop: 8 }} data-testid="setups-agent-rejected">
          <div style={{ fontSize: 10, color: C.bad, letterSpacing: 1, marginBottom: 3 }}>
            ODRZUCONE PRZEZ WALIDACJĘ AGENTA — {rejected.length}
          </div>
          <div style={{ fontSize: 9.5, color: C.dim, marginBottom: 3 }}>
            Agent zarekomendował setup, ale walidacja go odrzuciła (brak kontraktu
            poziomów). Te wiersze NIE wchodzą do TOP — poniżej powód odrzucenia.
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10.5 }}>
            <thead>
              <tr style={{ color: C.dim, fontSize: 9.5, textAlign: 'left' }}>
                <th style={th}>#</th>
                <th style={th}>TOKEN</th>
                <th style={th}>TF</th>
                <th style={th}>STRONA</th>
                <th style={th}>POWÓD ODRZUCENIA</th>
              </tr>
            </thead>
            <tbody>
              {rejected.slice(0, 20).map((r, ri) => (
                <tr key={`rejected-${r.id}`} data-testid={`setup-rejected-row-${r.id}`}
                  style={{ borderTop: `1px solid ${C.line2}` }}>
                  <td style={{ ...td, color: C.dim, width: 22 }}>{ri + 1}</td>
                  <td style={{ ...td, fontWeight: 700, color: C.strong, fontFamily: MONO }}>{r.token}</td>
                  <td style={td}>{setupTfLabel(r)}</td>
                  <td style={{ ...td, fontWeight: 700, color: String(r.direction || '').toUpperCase() === 'LONG' ? C.ok : C.bad }}>
                    {String(r.direction || '').toUpperCase() === 'LONG' ? '↑' : '↓'} {r.direction || MISSING}
                  </td>
                  <td style={{ ...td, color: C.bad, fontSize: 10 }}
                    data-testid={`setup-reject-reason-${r.id}`}>
                    {r.agent_reject_reason || 'brak kontraktu poziomów w wywołaniu agenta (setup_json pusty)'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  )
}

/* ───────────── 2b) TOP 2–3 PER SILNIK (niezależny podgląd obok) ───────────── */
export function EngineMiniBlock({ engineKey, rows, onTokenClick, onSetupSelect }) {
  const chartable = typeof onSetupSelect === 'function'
  const list = Array.isArray(rows) ? rows : []
  const col = ENGINE_COLOR[engineKey] || C.dim
  return (
    <div style={{ ...panel, padding: 10 }} data-testid={`pulpit-engine-${engineKey}`}>
      <div style={{
        ...head, marginBottom: 6, display: 'flex',
        justifyContent: 'space-between', alignItems: 'baseline', gap: 8,
      }}>
        <span style={{ color: col }}>TOP {engineLabel(engineKey)}</span>
        <span style={{ color: C.dim, fontWeight: 400, letterSpacing: 0, textTransform: 'none', fontSize: 9.5 }}>
          {list.length ? `${list.length} setupów` : MISSING}
        </span>
      </div>
      {list.length === 0 ? (
        <div style={{ fontSize: 10.5, color: C.dim, fontStyle: 'italic' }}>
          brak setupów w tym oknie
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {list.map((s, i) => {
            const long = String(s.direction || '').toUpperCase() === 'LONG'
            // UWAGA: onClick/title MUSZĄ być propsami elementu, nie kluczami
            // w obiekcie style — wcześniejsza wersja spreadowała `click`
            // (z onClick) do `style`, więc mini-wiersze w ogóle nie reagowały
            // na klik. Karta t_bc647a5f: klik = wykres setupu w panelu bocznym.
            const rowStyle = {
              borderTop: i ? `1px solid ${C.line2}` : 'none', padding: '4px 2px',
              display: 'flex', alignItems: 'baseline', gap: 6,
            }
            const clickProps = chartable ? {
              onClick: () => onSetupSelect(s),
              title: `wykres ${s.token} ${s.tf || ''} w panelu bocznym`,
              style: { ...rowStyle, cursor: 'pointer' },
            } : { style: rowStyle }
            return (
              <div key={`${s.id}-${s.token}`} data-testid={`mini-row-${engineKey}-${s.id}`}
                {...clickProps}>
                <b style={{ color: C.strong, fontFamily: MONO, fontSize: 11.5, minWidth: 52 }}>{s.token}</b>
                <span style={{ color: long ? C.ok : C.bad, fontWeight: 700, fontSize: 10 }}>
                  {long ? '↑' : '↓'}
                </span>
                <span style={{ color: C.dim, fontSize: 9.5, fontFamily: MONO }}>{s.tf || MISSING}</span>
                <span style={{ flex: 1 }} />
                <span style={{ color: C.dim, fontSize: 9.5, fontFamily: MONO }}
                  title={s.rr == null ? 'brak RR' : `RR ${s.rr}`}>
                  RR {num(s.rr, 1) ?? MISSING}
                </span>
                <span style={{ color: setupScoreColor(s.score), fontWeight: 700, fontSize: 11, fontFamily: MONO, minWidth: 26, textAlign: 'right' }}
                  title={`ocena (score_final → score_q) ${s.score ?? MISSING}${s.score_q != null ? ` · score_q ${s.score_q}` : ''}`}>
                  {num(s.score, 1) ?? MISSING}
                </span>
                {String(s.state || '').trim() ? (
                  <span style={{ color: C.warn, fontSize: 9, border: `1px solid ${C.warn}`, borderRadius: 8, padding: '0 4px' }}>
                    {String(s.state).toUpperCase()}
                  </span>
                ) : null}
                <ReviewDot setup={s} testId={`mini-review-${engineKey}-${s.id}`} />
                <ChartButton setup={s} testId={`mini-chart-${engineKey}-${s.id}`} onSetupSelect={onSetupSelect} />
                <TvLink token={s.token} tf={s.tf} testId={`mini-tv-${engineKey}-${s.id}`} />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/* ─────────────────────────── 3) SEKTORY ─────────────────────────── */
/*
 * Karta t_96304170 (PM 30.11.2026): 12 kafli z tekstem → JEDEN poziomy wykres
 * słupkowy. Dane WYŁĄCZNIE z `/api/v1/rotation` (props.rotation) — UI nie liczy
 * flow_z; pokazuje gotowe flow_z_1d/7d/30d, rs_vs_core i label.
 */

/** pasek podsumowania nad wykresem: risk_on_score (−100…+100) + zdanie z API */
function SummaryBar({ summary }) {
  const raw = summary?.risk_on_score
  const has = raw != null && Number.isFinite(Number(raw))
  const v = has ? Math.max(-100, Math.min(100, Number(raw))) : null
  const col = v == null ? C.dim : v > 10 ? C.ok : v < -10 ? C.bad : C.warn
  const breadth = summary?.breadth
  const pct = v == null ? 50 : ((v + 100) / 200) * 100

  return (
    <div data-testid="sektor-summary"
      style={{ background: C.panel2, border: `1px solid ${C.line2}`, borderRadius: 6, padding: '8px 10px', marginBottom: 8 }}>
      <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ minWidth: 92 }}>
          <div style={{ fontSize: 9, color: C.dim, letterSpacing: 1 }}>RISK-ON SCORE</div>
          <div style={{ fontSize: 22, fontWeight: 800, fontFamily: MONO, color: col, lineHeight: 1.1 }}>
            {v == null ? <span style={{ fontSize: 11, color: C.dim, fontStyle: 'italic' }}>{MISSING}</span>
              : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString('pl-PL', { maximumFractionDigits: 1 })}`}
          </div>
        </div>
        <div style={{ flex: 1, minWidth: 170 }}>
          <div style={{
            position: 'relative', height: 10, borderRadius: 5, border: `1px solid ${C.line}`,
            background: 'linear-gradient(90deg, rgba(248,81,73,0.35) 0%, rgba(139,148,158,0.22) 50%, rgba(63,185,80,0.35) 100%)',
          }}>
            <div style={{ position: 'absolute', left: '50%', top: -2, bottom: -2, width: 1, background: C.line }} />
            {v != null && (
              <div title={`risk_on_score = ${v}`} style={{
                position: 'absolute', left: `calc(${pct}% - 2px)`, top: -4, bottom: -4, width: 4,
                borderRadius: 2, background: col, boxShadow: `0 0 7px ${col}`,
              }} />
            )}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 8.5, fontFamily: MONO, color: C.dim, marginTop: 2 }}>
            <span>−100</span><span>0</span><span>+100</span>
          </div>
        </div>
        <div style={{ fontSize: 9, color: C.dim, lineHeight: 1.55, textAlign: 'right' }}>
          <div>reżim: <b style={{ color: C.txt }}>{summary?.regime || MISSING}</b></div>
          {breadth ? (
            <div>
              napływ <b style={{ color: C.ok }}>{breadth.inflow}</b>/{breadth.sectors}
              {' · '}odpływ <b style={{ color: C.bad }}>{breadth.outflow}</b>/{breadth.sectors}
              {' · '}neutral <b style={{ color: C.txt }}>{breadth.neutral}</b>/{breadth.sectors}
            </div>
          ) : null}
        </div>
      </div>
      {summary?.note ? (
        <div data-testid="sektor-note" style={{ marginTop: 6, fontSize: 11.5, color: C.txt, fontStyle: 'italic' }}>
          {summary.note}
        </div>
      ) : null}
      {summary?.breadth_note ? (
        <div style={{ fontSize: 10, color: C.dim, marginTop: 2 }}>{summary.breadth_note}</div>
      ) : null}
    </div>
  )
}

function Swatch({ color, children, thin }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 9.5, color: C.dim }}>
      <span style={{ width: 10, height: thin ? 3 : 8, background: color, borderRadius: 1, display: 'inline-block' }} />
      {children}
    </span>
  )
}

function SectorsBlock({ rotation }) {
  const [period, setPeriod] = useState('7d')
  const sectors = rotation?.sectors || []
  const summary = rotation?.summary || null

  // 3 najmocniejsze napływy / odpływy — wprost z wartości API, tylko do szybkiego czytania
  const ranked = useMemo(() => {
    const list = sectors
      .map(s => ({ key: s.key, name: s.name || s.key, label: s.label, v: rotationFlowZ(s, period) }))
      .filter(x => x.v != null)
      .sort((a, b) => b.v - a.v)
    return { top: list.slice(0, 3), bottom: list.slice(-3).reverse() }
  }, [sectors, period])

  return (
    <div style={panel} data-testid="pulpit-sektory">
      <div style={{ ...head, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span>SEKTORY — przepływ kapitału (flow_z = średnia z-score OI i ceny)</span>
        <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {ROT_PERIODS.map(p => {
            const on = p === period
            return (
              <button key={p} onClick={() => setPeriod(p)} data-testid={`sektor-period-${p}`}
                title={`Pokaż przepływ ${p} (flow_z_${p})`}
                style={{
                  fontSize: 10, padding: '2px 10px', borderRadius: 4, cursor: 'pointer',
                  letterSpacing: 0, textTransform: 'none', fontFamily: MONO,
                  border: `1px solid ${on ? C.accent : C.line}`,
                  background: on ? 'rgba(88,166,255,0.14)' : 'transparent',
                  color: on ? C.accent : C.dim, fontWeight: on ? 700 : 400,
                }}>
                {p.toUpperCase()}
              </button>
            )
          })}
        </span>
      </div>

      <SummaryBar summary={summary} />

      {sectors.length === 0 ? (
        <div style={{ color: C.dim, fontSize: 11, fontStyle: 'italic' }}>sektory: {MISSING}</div>
      ) : (
        <>
          <SectorFlowChart sectors={sectors} period={period} />

          <div style={{
            display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap',
            marginTop: 6, paddingTop: 6, borderTop: `1px solid ${C.line2}`,
          }}>
            <Swatch color={C.ok}>inflow</Swatch>
            <Swatch color={C.bad}>outflow</Swatch>
            <Swatch color={C.dim}>neutral</Swatch>
            <Swatch color={C.accent} thin>rs vs CORE (cienki słupek pod słupkiem)</Swatch>
            <span style={{ flex: 1 }} />
            <span style={{ fontSize: 9.5, color: C.dim }}>
              góra {period.toUpperCase()}:{' '}
              {ranked.top.map((x, i) => (
                <span key={x.key}>
                  {i ? ' · ' : ''}
                  <b style={{ color: labelColor(x.label), fontFamily: MONO }}>{x.key}</b>
                  <span style={{ fontFamily: MONO, color: C.dim }}> {fmtSigma(x.v)}</span>
                </span>
              ))}
              {'  |  '}dół {period.toUpperCase()}:{' '}
              {ranked.bottom.map((x, i) => (
                <span key={x.key}>
                  {i ? ' · ' : ''}
                  <b style={{ color: labelColor(x.label), fontFamily: MONO }}>{x.key}</b>
                  <span style={{ fontFamily: MONO, color: C.dim }}> {fmtSigma(x.v)}</span>
                </span>
              ))}
            </span>
          </div>
        </>
      )}
      <div style={{ marginTop: 6, fontSize: 9, color: C.dim }}>
        źródło: /api/v1/rotation · {sectors.length} sektorów
        {rotation?.sectors_tokens ? ` · ${rotation.sectors_tokens} tokenów` : ''}
        {rotation?.built_at ? ` · migawka ${String(rotation.built_at).slice(11, 16)}` : ''}
        {' ·'} kliknij słupek = szczegóły (OI Δ%, cena Δ%, state, coverage)
      </div>
    </div>
  )
}

/* ─────────────────────────── WIDOK ─────────────────────────── */
export function PulpitView({ plans, sectors, rotation, positions, setups, priceByToken, onTokenClick }) {
  const byEngine = setups?.by_engine || {}
  // karta t_bc647a5f: wybrany setup => panel boczny z wykresem (Lightweight
  // Charts) i liniami Entry/Trigger, SL, TP1, TP2, cena teraz. Stan trzyma
  // PULPIT (nie App.jsx), więc żaden inny widok nie musi o tym wiedzieć.
  const [chartSetup, setChartSetup] = useState(null)
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <StanBlock plans={plans} rotation={rotation} />

      {/* GŁÓWNY blok: TOP 10/20 setupów ze wszystkich silników + obok TOP 2–3 per silnik */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <div style={{ flex: '3 1 620px', minWidth: 0 }}>
          <SetupsBlock setups={setups} priceByToken={priceByToken} onTokenClick={onTokenClick}
            onSetupSelect={setChartSetup} />
        </div>
        <div style={{ flex: '1 1 290px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {SETUP_ENGINE_ORDER.map(k => (
            <EngineMiniBlock key={k} engineKey={k} rows={byEngine[k]} onTokenClick={onTokenClick}
              onSetupSelect={setChartSetup} />
          ))}
        </div>
      </div>

      <PositionsBlock positions={positions} priceByToken={priceByToken} onTokenClick={onTokenClick} />
      <SectorsBlock rotation={rotation} />
      <div style={{ fontSize: 9, color: C.dim, textAlign: 'right' }}>
        źródła: /api/v1/observations/setups (TOP setupów Obserwatora) · /api/v1/ichimoku-rsi/plans · /api/v1/rotation · /api/paper/positions · /api/v1/paper/stats · bez tabeli tokenów (ta jest w „Tabela tokenów”)
      </div>

      {/* panel boczny — wykres wybranego setupu (świece + poziomy z API) */}
      {chartSetup ? (
        <SideChartPanel setup={chartSetup} onClose={() => setChartSetup(null)} />
      ) : null}
    </div>
  )
}

export default PulpitView
