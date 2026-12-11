/**
 * AbsenceBanner.jsx — karta t_cf594ce5 („Co sie stalo, kiedy mnie nie bylo").
 *
 * PULPIT, pierwszy ekran po powrocie. Jezeli od ostatniej wizyty minelo
 * wiecej niz 24 h, baner ROZWIJA SIE SAM i pokazuje:
 *
 *   * ile alertow wygenerowal Obserwator w tym czasie i ile z nich bylo
 *     z TF, ktore Artem wskazal jako swoje (1w/1d/4h/3h),
 *   * jak kazdy z TOP 10 sie rozliczyl (TP / SL / invalidacja) — od
 *     najwyzszego TF, zeby nie trzeba bylo klikac 51 alertow,
 *   * KOSZT NIEOBECNOSCI: ile rozliczonych setupow nie wziela zadna sciezka
 *     i ile to R (to jest liczba, ktora boli).
 *
 * Stan wizyty jest LOKALNY (localStorage `hl:lastSeenTs`) — backend jest
 * czysto read-only (`GET /api/v1/paper/absence?since=...`). Dzieki temu nie
 * dopisujemy do bazy niczego, co nie jest decyzja PM.
 */
import { useCallback, useEffect, useState } from 'react'
import { C, MONO } from './ui-kit'

export const LAST_SEEN_KEY = 'hl:lastSeenTs'
export const ABSENCE_THRESHOLD_H = 24

const DASH = '—'

function fmtNum(v, digits = 2) {
  const n = Number(v)
  if (v === null || v === undefined || !Number.isFinite(n)) return DASH
  return n.toLocaleString('pl-PL', {
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  })
}

function fmtAge(hours) {
  const h = Number(hours)
  if (!Number.isFinite(h)) return DASH
  if (h < 48) return `${fmtNum(h, 0)} h`
  return `${fmtNum(h / 24, 1)} dni`
}

/** przerwa w godzinach; null gdy brak znacznika albo zegar cofniety */
export function absenceGapHours(lastSeenTs, nowTs) {
  const last = Number(lastSeenTs)
  const now = Number(nowTs) || Date.now()
  if (!Number.isFinite(last) || last <= 0) return null
  const h = (now - last) / 3600_000
  if (!Number.isFinite(h) || h < 0) return null
  return Number(h.toFixed(2))
}

const OUTCOME_LABEL = {
  tp: 'TP', sl: 'SL', invalidacja: 'invalidacja', wygasla_ttl: 'wygasła TTL',
  nierozstrzygnieta: 'nierozstrzygnięta', plan_uniewazniony: 'plan unieważniony',
}

const OUTCOME_COLOR = (outcome) => (outcome === 'tp' ? C.ok
  : outcome === 'sl' ? C.bad
    : outcome ? C.warn : C.dim)

/** wiersz TOP — wynik setupu jednym spojrzeniem (bez klikania w alert) */
export function AbsenceTopTable({ top }) {
  const list = Array.isArray(top) ? top : []
  if (!list.length) {
    return (
      <div data-testid="absence-top-empty" style={{ fontSize: 10, color: C.dim }}>
        Brak alertów w tym okresie.
      </div>
    )
  }
  return (
    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10, fontFamily: MONO }}
      data-testid="absence-top-table">
      <thead>
        <tr style={{ color: C.dim, fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6 }}>
          <th style={{ textAlign: 'left', padding: '2px 5px', borderBottom: `1px solid ${C.line}` }}>TF</th>
          <th style={{ textAlign: 'left', padding: '2px 5px', borderBottom: `1px solid ${C.line}` }}>token</th>
          <th style={{ textAlign: 'left', padding: '2px 5px', borderBottom: `1px solid ${C.line}` }}>strona</th>
          <th style={{ textAlign: 'right', padding: '2px 5px', borderBottom: `1px solid ${C.line}` }}>ocena</th>
          <th style={{ textAlign: 'left', padding: '2px 5px', borderBottom: `1px solid ${C.line}` }}>wynik</th>
          <th style={{ textAlign: 'right', padding: '2px 5px', borderBottom: `1px solid ${C.line}` }}>R</th>
          <th style={{ textAlign: 'left', padding: '2px 5px', borderBottom: `1px solid ${C.line}` }}>wzięty przez</th>
        </tr>
      </thead>
      <tbody>
        {list.map(t => (
          <tr key={`abs-${t.id}`} data-testid="absence-top-row" data-token={t.token}
            data-outcome={t.outcome || ''}>
            <td style={{ padding: '2px 5px', color: t.high_tf ? C.accent : C.dim, fontWeight: t.high_tf ? 700 : 400 }}>{t.tf}</td>
            <td style={{ padding: '2px 5px', color: '#fff', fontWeight: 700 }}>{t.token}</td>
            <td style={{ padding: '2px 5px', color: t.side === 'SHORT' ? C.bad : C.ok }}>{t.side || DASH}</td>
            <td style={{ padding: '2px 5px', textAlign: 'right' }}>
              {t.score_final == null && t.score_q == null ? DASH
                : fmtNum(t.score_final == null ? t.score_q : t.score_final, 1)}
            </td>
            <td style={{ padding: '2px 5px', color: OUTCOME_COLOR(t.outcome) }}>
              {t.outcome ? (OUTCOME_LABEL[t.outcome] || t.outcome) : 'nierozliczony'}
            </td>
            <td style={{ padding: '2px 5px', textAlign: 'right',
              color: Number(t.r) > 0 ? C.ok : (Number(t.r) < 0 ? C.bad : C.dim) }}>
              {t.r == null ? DASH : `${Number(t.r) > 0 ? '+' : ''}${fmtNum(t.r, 2)}`}
            </td>
            <td style={{ padding: '2px 5px', color: t.taken ? C.purple : C.dim }}>
              {t.taken ? (t.taken_tracks || []).join(' + ') : 'nikt'}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** karta podsumowania — czysta prezentacja (props = odpowiedz API) */
export function AbsenceSummaryCard({ summary, onDismiss, onCollapse, onRefresh, loading }) {
  const s = summary || {}
  const alerts = s.alerts || {}
  const missed = s.missed || {}
  const any = missed.any || {}
  const tp = (any.by_outcome && any.by_outcome.tp) || { n: 0, sum_r: 0 }
  const sl = (any.by_outcome && any.by_outcome.sl) || { n: 0, sum_r: 0 }
  const byTf = alerts.by_tf || {}
  const tfLine = Object.entries(byTf)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map(([tf, n]) => `${tf}: ${n}`).join(' · ')
  return (
    <div data-testid="absence-card"
      style={{ border: `1px solid ${C.accent}55`, borderRadius: 6,
        background: `${C.accent}0d`, padding: 10, display: 'flex',
        flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <b data-testid="absence-headline" style={{ fontSize: 12, color: C.accent }}>
          🧭 Byłeś {s.gap_days == null ? DASH : fmtNum(s.gap_days, 1)} dni
          {s.since ? ` (od ${new Date(Number(s.since)).toLocaleString('pl-PL')})` : ''}
        </b>
        <span data-testid="absence-alerts" style={{ fontSize: 11, color: C.txt }}>
          Wygenerowano <b>{alerts.total == null ? DASH : alerts.total}</b> alertów,
          z czego <b>{alerts.high_tf == null ? DASH : alerts.high_tf}</b> z
          {' '}{(alerts.high_tf_list || ['1w', '1d', '4h', '3h']).join('/')}
        </span>
        <span data-testid="absence-missed"
          style={{ fontSize: 11, fontFamily: MONO,
            color: Number(tp.n || 0) > 0 ? C.bad : C.dim }}>
          · pominięte TP: <b>{tp.n || 0}</b> ({Number(tp.sum_r || 0) >= 0 ? '+' : ''}
          {fmtNum(tp.sum_r || 0, 2)} R) · SL: {sl.n || 0} ({fmtNum(sl.sum_r || 0, 2)} R)
        </span>
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <button data-testid="absence-refresh" onClick={onRefresh} disabled={loading}
            style={{ background: 'transparent', border: `1px solid ${C.line}`,
              borderRadius: 4, color: C.txt, fontSize: 10, padding: '2px 7px', cursor: 'pointer' }}>
            {loading ? '…' : '↻'}
          </button>
          <button data-testid="absence-collapse" onClick={onCollapse}
            style={{ background: 'transparent', border: `1px solid ${C.line}`,
              borderRadius: 4, color: C.dim, fontSize: 10, padding: '2px 7px', cursor: 'pointer' }}>
            zwiń
          </button>
          <button data-testid="absence-dismiss" onClick={onDismiss}
            style={{ background: `${C.ok}1a`, border: `1px solid ${C.ok}66`,
              borderRadius: 4, color: C.ok, fontSize: 10, padding: '2px 7px', cursor: 'pointer' }}>
            ✓ wiem, co się stało
          </button>
        </span>
      </div>
      <div style={{ fontSize: 10, color: C.dim, fontFamily: MONO }}>
        alerty po TF: {tfLine || DASH}
        {alerts.resolved != null && ` · rozliczonych: ${alerts.resolved}`}
        {s.orders && ` · kolejka teraz: ${s.orders.pending_review_now || 0} czeka,`
          + ` ${s.orders.expired_in_window || 0} wygasło w oknie`}
        {missed.auto && ` · auto nie wzięło: ${missed.auto.n || 0}`}
      </div>
      <div style={{ fontSize: 10, color: C.dim }}>
        TOP {s.top_limit || 10} od najwyższego TF — wynik każdego setupu, żeby nie klikać
        alertów po kolei. Pełna lista pominiętych: zakładka <b>Decyzje → 🗄️ Pominięte</b>.
      </div>
      <AbsenceTopTable top={s.top} />
    </div>
  )
}

/* ───────────────────────── widok z danymi ───────────────────────── */
export default function AbsenceBanner() {
  const [state, setState] = useState({
    lastSeen: null, since: null, summary: null, loading: false,
    error: null, expanded: false, dismissed: false,
  })

  const load = useCallback(async (since) => {
    if (!since) return
    setState(s => ({ ...s, loading: true, error: null }))
    try {
      const res = await fetch(`/api/v1/paper/absence?since=${Number(since)}&limit=10`)
      if (!res.ok) throw new Error(`/api/v1/paper/absence → HTTP ${res.status}`)
      const j = await res.json()
      setState(s => ({
        ...s, summary: j, loading: false, error: null,
        expanded: s.expanded || j.return_after_break === true,
      }))
    } catch (e) {
      setState(s => ({ ...s, loading: false, error: e.message }))
    }
  }, [])

  // Start: znacznik ostatniej wizyty. Puste = pierwsza wizyta (nic nie
  // pokazujemy, tylko zapisujemy punkt odniesienia — inaczej pierwsze wejscie
  // pokazywaloby 3 miesiace historii jako „przerwe").
  useEffect(() => {
    let last = 0
    try { last = Number(window.localStorage.getItem(LAST_SEEN_KEY) || 0) } catch (e) { last = 0 }
    const now = Date.now()
    if (!Number.isFinite(last) || last <= 0) {
      try { window.localStorage.setItem(LAST_SEEN_KEY, String(now)) } catch (e) { /* brak LS */ }
      setState(s => ({ ...s, lastSeen: now }))
      return
    }
    setState(s => ({ ...s, lastSeen: last, since: last }))
    load(last)
  }, [load])

  const dismiss = useCallback(() => {
    try { window.localStorage.setItem(LAST_SEEN_KEY, String(Date.now())) } catch (e) { /* brak LS */ }
    setState(s => ({ ...s, dismissed: true, expanded: false }))
  }, [])

  const { summary, loading, error, expanded, dismissed, since } = state
  if (!summary) {
    if (!error) return null
    return (
      <div data-testid="absence-error" style={{ fontSize: 10, color: C.bad }}>
        Podsumowanie nieobecności: {error}
      </div>
    )
  }
  const gapH = absenceGapHours(since, Date.now())
  if (expanded && !dismissed) {
    return (
      <AbsenceSummaryCard summary={summary} loading={loading}
        onRefresh={() => load(since)}
        onCollapse={() => setState(s => ({ ...s, expanded: false }))}
        onDismiss={dismiss} />
    )
  }
  if (dismissed) return null
  return (
    <div data-testid="absence-bar"
      style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        border: `1px solid ${C.line2}`, borderRadius: 6, background: C.panel,
        padding: '4px 9px', fontSize: 10, fontFamily: MONO, color: C.dim }}>
      <span data-testid="absence-bar-gap">
        🧭 od ostatniej wizyty: {gapH == null ? DASH : fmtAge(gapH)}
      </span>
      <span>
        alertów: <b style={{ color: C.txt }}>{summary.alerts && summary.alerts.total != null
          ? summary.alerts.total : DASH}</b>
        {' '}({(summary.alerts && summary.alerts.high_tf_list || []).join('/')}:
        {' '}{summary.alerts && summary.alerts.high_tf != null ? summary.alerts.high_tf : DASH})
      </span>
      <span style={{ color: Number(((summary.missed && summary.missed.any
        && summary.missed.any.by_outcome && summary.missed.any.by_outcome.tp
        && summary.missed.any.by_outcome.tp.n) || 0)) > 0 ? C.bad : C.dim }}>
        pominięte TP: {((summary.missed && summary.missed.any
          && summary.missed.any.by_outcome && summary.missed.any.by_outcome.tp
          && summary.missed.any.by_outcome.tp.n) || 0)}
      </span>
      <button data-testid="absence-open" onClick={() => setState(s => ({ ...s, expanded: true }))}
        style={{ marginLeft: 'auto', background: 'transparent', border: `1px solid ${C.line}`,
          borderRadius: 4, color: C.accent, fontSize: 10, padding: '2px 7px', cursor: 'pointer' }}>
        co się zdarzyło ▾
      </button>
      <button data-testid="absence-dismiss-bar" onClick={dismiss}
        style={{ background: 'transparent', border: `1px solid ${C.line}`,
          borderRadius: 4, color: C.dim, fontSize: 10, padding: '2px 7px', cursor: 'pointer' }}>
        ✓
      </button>
    </div>
  )
}
