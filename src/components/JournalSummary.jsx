/**
 * JournalSummary.jsx — karta t_07a0b325: sekcje SALDO · POZYCJE · STATYSTYKI
 * nad listą obserwacji w zakładce „Dziennik".
 *
 * ŹRÓDŁA (zero liczenia po stronie UI poza rozkładem exit_reason):
 *   GET /api/v1/paper/stats                    → equity/qw weighted/unweighted, equity_curve
 *   GET /api/v1/paper/positions?status=open    → mark, pnl_pct, size_pct, dup_flag
 *   GET /api/v1/paper/positions?status=closed  → tylko rozkład exit_reason
 *
 * ZASADY Z KARTY (nienaruszalne):
 *  - każda liczba PnL ma etykietę podstawy: „weighted" (waga size_pct) albo „unweighted"
 *  - brak marka → tekst „no mark", NIGDY 0
 *  - suma unweighted (pnl_sum_pct) nie może być największą zieloną liczbą na widoku:
 *    renderowana małym, wyciszonym drukiem z podpisem „unweighted"
 *  - „weighted" = wkład do equity (size_pct), więc tylko ona ma prawo być duża
 *
 * Tor: „auto (baseline)" — ten sam, z którego pochodzi lista pozycji (nie „all",
 * bo to sumuje artem_reviewed i wirtualne pm_levels).
 */
import { useEffect, useMemo, useState } from 'react'
import { C, MONO } from './ui-kit'

const API = '/api/v1'

/* ── formatowanie: null/NaN → null (UI rysuje „—", nigdy 0) ─────────── */
function n(v) {
  if (v === null || v === undefined || v === '') return null
  const x = Number(v)
  return Number.isFinite(x) ? x : null
}
function f(v, d = 2) {
  const x = n(v)
  return x === null ? null : x.toFixed(d).replace('.', ',')
}
function fp(v, d = 2) {
  const x = f(v, d)
  return x === null ? null : (Number(v) > 0 ? '+' : '') + x + '%'
}
function pct1(v) {
  const x = n(v)
  return x === null ? null : (x * 100).toFixed(1).replace('.', ',') + '%'
}
function price(v) {
  const x = n(v)
  if (x === null || x === 0) return null
  const a = Math.abs(x)
  if (a >= 100) return x.toFixed(2)
  if (a >= 1) return x.toFixed(4)
  if (a >= 0.01) return x.toFixed(5)
  return x.toPrecision(5)
}
const toneColor = (v) => { const x = n(v); return x === null ? C.dim : x > 0 ? C.ok : x < 0 ? C.bad : C.txt }

/* ── klocki UI ───────────────────────────────────────────────────────── */
function Tile({ label, base, value, color, big, sub, title }) {
  return (
    <div title={title} style={{
      border: `1px solid ${C.line}`, borderRadius: 6, background: C.panel2,
      padding: '6px 9px', minWidth: 92, flex: big ? '0 0 auto' : '1 1 0',
    }}>
      <div style={{ fontSize: 9, color: C.dim, letterSpacing: '.06em', textTransform: 'uppercase' }}>
        {label}
        {base && <span style={{ color: base === 'weighted' ? C.accent : C.dim, marginLeft: 4, textTransform: 'none', fontWeight: 600 }}>
          {base}
        </span>}
      </div>
      <div style={{ fontFamily: MONO, fontSize: big ? 30 : 15, fontWeight: big ? 700 : 600, lineHeight: big ? 1.1 : 1.25, color: color || C.strong }}>
        {value ?? '—'}
      </div>
      {sub && <div style={{ fontSize: 9, color: C.dim, marginTop: 1 }}>{sub}</div>}
    </div>
  )
}

function Section({ title, note, children }) {
  return (
    <section style={{ border: `1px solid ${C.line}`, borderRadius: 8, background: C.panel, marginBottom: 8, overflow: 'hidden' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '6px 10px', borderBottom: `1px solid ${C.line2}` }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: C.strong, letterSpacing: '.08em' }}>{title}</span>
        {note && <span style={{ fontSize: 9, color: C.dim }}>{note}</span>}
      </div>
      <div style={{ padding: 10 }}>{children}</div>
    </section>
  )
}

/** mini-wykres equity_curve — czysty SVG, bez bibliotek */
function EquitySpark({ curve, start }) {
  const pts = (Array.isArray(curve) ? curve : [])
    .map(p => ({ ts: Number(p?.ts), eq: n(p?.equity) }))
    .filter(p => Number.isFinite(p.ts) && p.eq !== null)
  if (pts.length < 2) return <div style={{ fontSize: 10, color: C.dim, padding: 6 }}>equity_curve: brak punktów</div>
  const eqs = pts.map(p => p.eq)
  const min = Math.min(...eqs, n(start) ?? Infinity)
  const max = Math.max(...eqs, n(start) ?? -Infinity)
  const span = (max - min) || Math.max(0.02, Math.abs(max) * 0.001)
  const W = 300, H = 48
  const X = (i) => (i / (pts.length - 1)) * W
  const Y = (v) => H - ((v - min) / span) * (H - 4) - 2
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(2)},${Y(p.eq).toFixed(2)}`).join(' ')
  const s = n(start)
  const last = pts[pts.length - 1]
  const up = last.eq >= (s ?? pts[0].eq)
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ width: '100%', height: 52, display: 'block' }}>
        <rect x="0" y="0" width={W} height={H} fill={C.panel2} />
        {s !== null && (
          <line x1="0" x2={W} y1={Y(s)} y2={Y(s)} stroke={C.line} strokeDasharray="3 3" strokeWidth="1" />
        )}
        <path d={`${d} L${W},${H} L0,${H} Z`} fill={up ? 'rgba(63,185,80,0.10)' : 'rgba(248,81,73,0.10)'} stroke="none" />
        <path d={d} fill="none" stroke={up ? C.ok : C.bad} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
        <circle cx={X(pts.length - 1)} cy={Y(last.eq)} r="2" fill={up ? C.ok : C.bad} />
      </svg>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, color: C.dim, fontFamily: MONO }}>
        <span>min {f(min, 2)} · start {f(s, 2)}</span>
        <span>max {f(max, 2)} · {pts.length} pkt</span>
      </div>
    </div>
  )
}

/** skrót exit_reason: „sl;entry=v2" → „sl", „OPEN:entry=…" → „OPEN" */
function shortReason(r) {
  const s = String(r || '').split(';')[0]
  return s.split(':')[0].trim() || '—'
}

export default function JournalSummary() {
  const [state, setState] = useState({ stats: null, open: [], closed: [], ok: false, err: null, ts: null })

  useEffect(() => {
    let alive = true
    async function load() {
      try {
        const [st, op, cl] = await Promise.all([
          fetch(`${API}/paper/stats`).then(r => r.ok ? r.json() : null).catch(() => null),
          fetch(`${API}/paper/positions?status=open`).then(r => r.ok ? r.json() : null).catch(() => null),
          fetch(`${API}/paper/positions?status=closed&limit=500`).then(r => r.ok ? r.json() : null).catch(() => null),
        ])
        if (!alive) return
        setState({
          stats: st || null,
          open: Array.isArray(op?.rows) ? op.rows : [],
          closed: Array.isArray(cl?.rows) ? cl.rows : [],
          ok: !!(st || op),
          err: st ? null : 'brak /api/v1/paper/stats',
          ts: Date.now(),
        })
      } catch (e) {
        if (alive) setState(s => ({ ...s, ok: false, err: String(e && e.message || e) }))
      }
    }
    load()
    const iv = setInterval(load, 60000)
    return () => { alive = false; clearInterval(iv) }
  }, [])

  const { stats, open, closed, err } = state
  // tor „auto (baseline)" — jedyny, dla którego lista otwartych pozycji jest kompletna
  const T = useMemo(() => {
    const list = Array.isArray(stats?.tracks) ? stats.tracks : []
    return list.find(t => t.track === 'auto') || list[0] || stats || null
  }, [stats])

  const curve = T?.equity_curve || stats?.equity_curve || []
  const exitDist = useMemo(() => {
    const m = new Map()
    for (const r of closed) {
      if (r.track && r.track !== 'auto') continue
      const k = shortReason(r.exit_reason)
      m.set(k, (m.get(k) || 0) + 1)
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1])
  }, [closed])
  const closedTotal = exitDist.reduce((s, [, c]) => s + c, 0)

  if (err && !state.ok) {
    return (
      <div style={{ border: `1px solid ${C.bad}`, borderRadius: 8, background: C.panel, padding: 10, marginBottom: 8, fontSize: 11, color: C.bad }}>
        Dziennik: nie udało się pobrać danych ({err}). Lista obserwacji działa bez zmian.
      </div>
    )
  }

  const eqNow = n(T?.equity_now)
  const eqStart = n(T?.equity_start)
  const nowMs = Date.now()

  return (
    <div data-testid="journal-summary">
      {/* ══ 1. SALDO ══ */}
      <Section title="SALDO" note={`tor ${T?.track || 'auto'} (baseline) · ${T?.open ?? open.length} otwarte · ${T?.closed ?? '—'} zamknięte · odświeżanie 60 s`}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'stretch', flexWrap: 'wrap' }}>
          <Tile big label="equity now" value={f(eqNow, 2)} sub={`start ${f(eqStart, 2)}`}
            color={eqNow !== null && eqStart !== null ? (eqNow >= eqStart ? C.strong : C.bad) : C.strong}
            title="equity_now = equity_start + realized_weighted_pct + unrealized_weighted_pct (z /api/v1/paper/stats, tor auto)" />
          <Tile label="realized" base="weighted" value={fp(T?.realized_weighted_pct)} color={toneColor(T?.realized_weighted_pct)} />
          <Tile label="unrealized" base="weighted" value={fp(T?.unrealized_weighted_pct)} color={toneColor(T?.unrealized_weighted_pct)} />
          <Tile label="max DD" value={n(T?.max_drawdown_pct) === null ? null : '-' + f(T.max_drawdown_pct, 2) + '%'} color={C.warn} />
          <Tile label="fees" base="suma" sub="zamknięte" value={n(T?.fees_sum_pct) === null ? null : '-' + f(T.fees_sum_pct, 2) + '%'} color={C.warn}
            title="fees_sum_pct — suma opłat po zamkniętych (nie jest PnL, to koszt)" />
          <Tile label="funding" base="suma" sub="zamknięte" value={fp(T?.funding_sum_pct)} color={toneColor(T?.funding_sum_pct)}
            title="funding_sum_pct — suma funding po zamkniętych" />
        </div>
        <div style={{ marginTop: 8 }}>
          <EquitySpark curve={curve} start={eqStart} />
        </div>
      </Section>

      {/* ══ 2. POZYCJE ══ */}
      <Section title="POZYCJE" note={`otwarte z /api/v1/paper/positions?status=open — ${open.length} wierszy · pnl_pct liczony do mark`}>
        {open.length === 0 ? (
          <div style={{ fontSize: 11, color: C.dim }}>brak otwartych pozycji</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, fontFamily: MONO }}>
              <thead>
                <tr style={{ fontSize: 9, color: C.dim, textAlign: 'right', letterSpacing: '.05em' }}>
                  <th style={{ textAlign: 'left', padding: '2px 4px', fontWeight: 500 }}>token</th>
                  <th style={{ textAlign: 'left', padding: '2px 4px', fontWeight: 500 }}>side</th>
                  <th style={{ padding: '2px 4px', fontWeight: 500 }}>tf</th>
                  <th style={{ padding: '2px 4px', fontWeight: 500 }}>entry</th>
                  <th style={{ padding: '2px 4px', fontWeight: 500 }}>mark</th>
                  <th style={{ padding: '2px 4px', fontWeight: 500 }}>pnl% <span style={{ color: C.accent }}>weighted</span></th>
                  <th style={{ textAlign: 'left', padding: '2px 4px', fontWeight: 500, minWidth: 90 }}>size%</th>
                  <th style={{ padding: '2px 4px', fontWeight: 500 }}>R</th>
                  <th style={{ padding: '2px 4px', fontWeight: 500 }}>wiek</th>
                  <th style={{ textAlign: 'left', padding: '2px 4px', fontWeight: 500 }}>exit_reason</th>
                  <th style={{ textAlign: 'left', padding: '2px 4px', fontWeight: 500 }}>track</th>
                </tr>
              </thead>
              <tbody>
                {open.map(r => {
                  const mark = n(r.mark)
                  const noMark = r.no_mark === true || mark === null
                  const pnl = n(r.pnl_pct)
                  const size = n(r.size_pct)
                  const riskPct = (() => {
                    const e = n(r.entry), sl = n(r.risk_sl)
                    if (e === null || sl === null || e === 0) return null
                    const d = Math.abs(sl - e) / Math.abs(e) * 100
                    return d > 0 ? d : null
                  })()
                  const R = n(r.r_multiple) ?? (pnl !== null && riskPct ? pnl / riskPct : null)
                  const holdH = n(r.hold_h) ?? (n(r.opened_ts) !== null ? (nowMs - Number(r.opened_ts)) / 3.6e6 : null)
                  return (
                    <tr key={r.id ?? r.obs_id} style={{ borderTop: `1px solid ${C.line2}` }}>
                      <td style={{ padding: '3px 4px', color: C.strong, fontWeight: 700 }}>
                        {r.token}
                        {Number(r.dup_flag) === 1 && (
                          <span title="dup_flag=1 — druga pozycja na tym samym tokenie/legu" style={{
                            marginLeft: 4, fontSize: 8, padding: '0 3px', borderRadius: 3,
                            border: `1px solid ${C.warn}`, color: C.warn, fontWeight: 700,
                          }}>DUP</span>
                        )}
                      </td>
                      <td style={{ padding: '3px 4px', color: r.side === 'LONG' ? C.ok : C.bad }}>{r.side || '—'}</td>
                      <td style={{ padding: '3px 4px', color: C.dim }}>{r.tf || '—'}</td>
                      <td style={{ padding: '3px 4px', textAlign: 'right', color: C.txt }}>{price(r.entry) ?? '—'}</td>
                      <td style={{ padding: '3px 4px', textAlign: 'right', color: noMark ? C.dim : C.txt, fontStyle: noMark ? 'italic' : 'normal' }}
                        title={noMark ? 'brak ceny mark w API — nie podstawiamy 0' : 'mark z /api/v1/paper/positions'}>
                        {noMark ? 'no mark' : price(mark)}
                      </td>
                      <td style={{ padding: '3px 4px', textAlign: 'right', color: toneColor(pnl), fontWeight: 700 }}
                        title="pnl_pct (weighted): pnl_pct × size_pct — wkład do equity">
                        {noMark ? '—' : fp(pnl)}
                      </td>
                      <td style={{ padding: '3px 4px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          <div style={{ flex: 1, height: 6, background: C.line2, borderRadius: 3, overflow: 'hidden', minWidth: 46 }}>
                            <div style={{ width: `${Math.min(100, Math.max(0, (size ?? 0) * 100))}%`, height: '100%', background: C.accent, opacity: 0.75 }} />
                          </div>
                          <span style={{ fontSize: 9, color: C.txt, minWidth: 36, textAlign: 'right' }}>{pct1(size) ?? '—'}</span>
                        </div>
                      </td>
                      <td style={{ padding: '3px 4px', textAlign: 'right', color: toneColor(R) }} title={r.r_multiple != null ? 'r_multiple z API' : 'R policzone: pnl_pct / (|risk_sl-entry|/entry)'}>
                        {R === null ? '—' : (R > 0 ? '+' : '') + f(R, 2)}
                      </td>
                      <td style={{ padding: '3px 4px', textAlign: 'right', color: C.dim }}>{holdH === null ? '—' : f(holdH, 1) + ' h'}</td>
                      <td style={{ padding: '3px 4px', color: C.dim, fontSize: 10 }} title={r.exit_reason || ''}>{shortReason(r.exit_reason)}</td>
                      <td style={{ padding: '3px 4px', color: C.dim, fontSize: 10 }}>
                        {r.track || '—'}{r.notional_virtual ? ' (wirt.)' : ''}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {/* ══ 3. STATYSTYKI ══ */}
      <Section title="STATYSTYKI" note="weighted = waga size_pct (wkład do equity) · unweighted = bez wagi — tylko poglądowo, małym drukiem">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'stretch' }}>
          <Tile label="win rate" base="weighted" value={n(T?.win_rate) === null ? null : f(T.win_rate, 1) + '%'} color={C.strong}
            sub={`${T?.closed ?? '—'} zamknięte`} title="win_rate — udział zamkniętych z pnl_pct > 0" />
          <Tile label="PF" base="weighted" value={n(T?.pf_size_weighted) === null ? null : f(T.pf_size_weighted, 2)}
            color={n(T?.pf_size_weighted) !== null && T.pf_size_weighted >= 1 ? C.ok : C.bad}
            sub="pf_size_weighted" title="PF = Σ(pnl_pct×size_pct)>0 / Σ|pnl_pct×size_pct|<0 — podstawa wpływu na equity" />
          <Tile label="expectancy" base="weighted" value={n(T?.expectancy_weighted) === null ? null : f(T.expectancy_weighted, 4)}
            color={toneColor(T?.expectancy_weighted)} sub="na pozycję (%)" />
          <Tile label="avg size win" value={pct1(T?.avg_size_win_pct)} color={C.txt} sub="weighted" />
          <Tile label="avg size loss" value={pct1(T?.avg_size_loss_pct)} color={C.warn} sub="weighted" />
          <Tile label="avg R" value={n(T?.avg_r) === null ? null : f(T.avg_r, 2)} color={toneColor(T?.avg_r)} sub="unweighted" />
          <Tile label="avg hold" value={n(T?.avg_hold_h) === null ? null : f(T.avg_hold_h, 1) + ' h'} color={C.txt} sub="zamknięte" />
        </div>

        {/* unweighted — celowo małe i wyciszone (karta: żadna suma unweighted nie może
            być największą zieloną liczbą na widoku) */}
        <div style={{ marginTop: 8, borderTop: `1px dashed ${C.line2}`, paddingTop: 6, display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 9, color: C.dim, fontFamily: MONO }}>
          <span>
            PF unweighted <span style={{ color: C.dim, fontWeight: 700 }}>{f(T?.pf, 2) ?? '—'}</span>
          </span>
          <span>
            Σ pnl% unweighted <span style={{ color: C.dim, fontWeight: 700 }}>{f(T?.pnl_sum_pct, 2) ?? '—'}</span>
          </span>
          <span title="podstawa: pnl_pct netto per pozycja, bez wagi size_pct — NIE jest wynikiem equity">
            podstawa: pnl_pct bez wagi size_pct (nie jest wynikiem equity)
          </span>
        </div>

        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 9, color: C.dim, letterSpacing: '.06em', textTransform: 'uppercase', marginBottom: 4 }}>
            rozkład exit_reason · zamknięte (auto) · {closedTotal} wierszy
          </div>
          {exitDist.length === 0 ? (
            <div style={{ fontSize: 10, color: C.dim }}>brak zamkniętych w odpowiedzi API</div>
          ) : (
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontFamily: MONO, fontSize: 10 }}>
              {exitDist.map(([k, c]) => {
                const share = closedTotal ? c / closedTotal : 0
                const col = k === 'tp1' || k === 'tp2' ? C.ok : k === 'sl' ? C.bad : C.dim
                return (
                  <div key={k} style={{ minWidth: 92 }} title={`${k}: ${c} z ${closedTotal} (${(share * 100).toFixed(1)}%)`}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: C.txt }}>
                      <span style={{ color: col }}>{k}</span><span>{c}</span>
                    </div>
                    <div style={{ height: 4, background: C.line2, borderRadius: 2, overflow: 'hidden' }}>
                      <div style={{ width: `${share * 100}%`, height: '100%', background: col, opacity: 0.7 }} />
                    </div>
                    <div style={{ fontSize: 8, color: C.dim }}>{(share * 100).toFixed(1).replace('.', ',')}%</div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </Section>
    </div>
  )
}
