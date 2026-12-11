/**
 * ContextPanel.jsx — prawy panel kontekstu (WARIANT B TERMINAL, SPEC §7.1):
 *   1. ZDROWIE — status silnikow (z /api/v1/state, brak danych = szary),
 *   2. KONTEKST RYNKU — breadth, swiezosc, luki danych, alerty,
 *   3. WYBRANY: <token> — rozbicie zaznaczonego wiersza listy.
 *
 * Zasada §6.5: kazda liczba na ekranie ma zrodlo w API (state / market/context /
 * sama obserwacja). Nic nie liczymy "na oko" i nie renderujemy "-" — brak
 * wartosci to ZAWSZE "brak danych" (szary).
 */
import { useState, useEffect, useCallback } from 'react'
import { C, MONO, MISSING, num, agoMin, StageBar, Val, Dot, PanelHead, STATUS_COLOR, REGIME_COLOR } from './ui-kit'
import { missingOf, rrOf } from './StructureFeed'

const cell = { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11, fontFamily: MONO, lineHeight: '16px' }
const valStyle = { color: C.txt, textAlign: 'right', whiteSpace: 'nowrap' }

function Line({ k, v, color, title }) {
  return (
    <div style={cell} title={title}>
      <span style={{ color: C.dim }}>{k}</span>
      <span style={valStyle}><Val v={v} color={color} /></span>
    </div>
  )
}

/** kontekst rynkowy wybranego tokenu: GET /api/v1/market/context */
function useMarketContext(token) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  useEffect(() => {
    if (!token) { setData(null); setErr(null); return }
    let alive = true
    setData(null); setErr(null)
    fetch('/api/v1/market/context?token=' + encodeURIComponent(token))
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
      .then(j => { if (alive) setData(j) })
      .catch(e => { if (alive) setErr(e.message) })
    return () => { alive = false }
  }, [token])
  return { data, err }
}

function pct(v, d = 2) {
  const n = num(v, d)
  return n === null ? null : (Number(v) > 0 ? '+' : '') + n + '%'
}

export function ContextPanel({ selected, onOpenFull }) {
  const [state, setState] = useState(null)
  const [stateErr, setStateErr] = useState(null)

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/v1/state')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      setState(await r.json()); setStateErr(null)
    } catch (e) { setStateErr(e.message || 'blad sieci') }
  }, [])

  useEffect(() => {
    load()
    const iv = setInterval(load, 60000)
    return () => clearInterval(iv)
  }, [load])

  const engines = state?.engines || []
  const breadth = state?.breadth || {}
  const fresh = state?.freshness || {}
  const gaps = state?.gaps || []
  const alerts = state?.alerts_today || {}
  const regime = state?.regime || null
  const regimeColor = regime ? (REGIME_COLOR[regime] || C.txt) : C.dim

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>

      {/* ─────────────── 1. ZDROWIE ─────────────── */}
      <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: '8px 10px' }}>
        <PanelHead right={stateErr ? <span style={{ color: C.bad }}>API: {stateErr}</span> : `${engines.length} silników`}>
          zdrowie
        </PanelHead>
        {engines.length === 0 && (
          <div style={{ fontSize: 11, fontFamily: MONO, color: C.dim, fontStyle: 'italic' }}>
            {stateErr ? MISSING + ' (API /api/v1/state)' : 'ładowanie…'}
          </div>
        )}
        {engines.map(e => {
          const statusColor = STATUS_COLOR[e.status] || C.dim
          return (
            <div key={e.name} style={{ ...cell, lineHeight: '17px' }}
              title={`${e.label || e.name} · wersja ${e.version || MISSING} · md5 ${e.md5 || MISSING}${e.cron ? ' · cron ' + e.cron : ''}${e.note ? ' · ' + e.note : ''}`}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 5, color: C.txt, minWidth: 0 }}>
                <Dot color={statusColor} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.label || e.name}</span>
              </span>
              <span style={{ ...valStyle, color: C.dim }}>
                <Val v={agoMin(e.age_min) ? agoMin(e.age_min) + ' temu' : null} />
                {' · '}
                <Val v={num(e.open_positions, 0)} />
                {e.errors > 0 && <span style={{ color: C.bad }}> · {e.errors} błędów</span>}
              </span>
            </div>
          )
        })}
      </section>

      {/* ─────────────── 2. KONTEKST RYNKU ─────────────── */}
      <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: '8px 10px' }}>
        <PanelHead right={state?.ts ? new Date(state.ts).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' }) : undefined}>
          kontekst rynku
        </PanelHead>
        <Line k="reżim" v={regime} color={regimeColor} title={state?.regime_rule || ''} />
        <Line k="breadth EMA200 1d" v={pct(breadth.pct_above_ema200_1d, 1)} title={breadth.definition?.pct_above_ema200_1d || ''} />
        <Line k="breadth +24h" v={pct(breadth.pct_pos_24h, 0)} title={breadth.definition?.pct_pos_24h || ''} />
        <Line k="universe" v={num(breadth.universe_n, 0) ? num(breadth.universe_n, 0) + ' tokenów' : null} />
        <Line k="świeżość danych" v={agoMin(fresh.max_lag_min)} color={fresh.max_lag_min != null && fresh.max_lag_min > 240 ? C.warn : C.txt}
          title={fresh.definition || ''} />
        <Line k="alerty dziś" v={num(alerts.sent, 0)} title={alerts.note || ''} />
        <Line k="obserwacje" v={num(state?.observations?.all, 0)} />
        <div style={{ marginTop: 4, borderTop: `1px solid ${C.line2}`, paddingTop: 4 }}>
          <div style={{ ...cell }}>
            <span style={{ color: C.dim }}>luki danych</span>
            <span style={{ ...valStyle, color: gaps.length ? C.warn : C.txt }}>
              {state ? (gaps.length ? `${gaps.length}` : 'brak luk') : MISSING}
            </span>
          </div>
          {gaps.slice(0, 3).map((g, i) => (
            <div key={i} style={{ fontSize: 10, color: C.warn, fontFamily: MONO }}>
              {g.kind}{g.tf ? ' ' + g.tf : ''}: {num(g.count, 0)} — {g.reason}
            </div>
          ))}
        </div>
      </section>

      {/* ─────────────── 3. WYBRANY TOKEN ─────────────── */}
      <SelectedBlock selected={selected} onOpenFull={onOpenFull} />
    </div>
  )
}

function SelectedBlock({ selected, onOpenFull }) {
  const token = selected?.token || null
  const { data: mkt, err: mktErr } = useMarketContext(token)

  if (!selected) {
    return (
      <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: '8px 10px' }}>
        <PanelHead>wybrany token</PanelHead>
        <div style={{ fontSize: 11, color: C.dim, fontFamily: MONO }}>
          klik wiersz listy — tu pojawi się rozbicie struktury (etap, brakuje:, poziomy, plan).
        </div>
      </section>
    )
  }

  const ctx = selected.context_json || {}
  const missing = missingOf(selected)
  const rr = rrOf(selected)
  const dirColor = selected.direction === 'LONG' ? C.ok : selected.direction === 'SHORT' ? C.bad : C.dim
  const scoreQ = num(selected.score_q, 0)
  const scoreFinal = num(ctx.score_final, 0)
  const scoreBase = num(selected.score_base ?? ctx.score_base, 0)
  const penalties = Number(selected.score_penalty_total ?? 0)
  const targets = ctx.targets || null

  return (
    <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: '8px 10px' }}>
      <PanelHead right={onOpenFull ? (
        <button onClick={() => onOpenFull(selected.token)}
          title="Otwórz pełny widok obserwacji (lista z komentarzami PM) na tym tokenie"
          style={{ background: 'transparent', border: `1px solid ${C.line}`, borderRadius: 4, color: C.accent, fontSize: 10, padding: '0 6px', cursor: 'pointer', fontFamily: MONO }}>
          pełny widok →
        </button>
      ) : undefined}>
        wybrany: <span style={{ color: C.strong, fontWeight: 700 }}>{selected.token}</span>
      </PanelHead>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <span style={{ color: dirColor, fontWeight: 700, fontSize: 11, fontFamily: MONO,
          border: `1px solid ${dirColor}`, borderRadius: 3, padding: '0 5px' }}>{selected.direction || MISSING}</span>
        <span style={{ color: C.dim, fontSize: 11, fontFamily: MONO }}>{selected.tf || MISSING}</span>
        <StageBar stage={selected.stage} />
      </div>

      {/* score: baza - kary = final */}
      <Line k="score_q" v={scoreQ} color={C.strong} title="jakość struktury z silnika" />
      {scoreBase !== null && (
        <Line k="score final" v={scoreFinal !== null ? `${scoreFinal} (baza ${scoreBase} − kary ${penalties})` : null}
          title="score bazowy minus kary M1..M5" />
      )}
      <Line k="RR" v={num(rr, 2)} color={num(rr, 2) !== null && Number(rr) >= 2 ? C.ok : C.txt}
        title={'RR z kontekstu (ten sam, który silnik podaje w „brakuje:")'} />
      <Line k="RR od limitu" v={num(ctx.rr_entry, 2)}
        color={num(ctx.rr_entry, 2) !== null && Number(ctx.rr_entry) >= 2 ? C.ok : C.txt}
        title="kryterium C3: RR liczone od entry_limit (wymagane ≥ 2.0 dla GOTOWE)" />
      <Line k="RR od triggera" v={num(ctx.rr_at_trigger, 2)} />
      <Line k="plan" v={ctx.plan_state || null} title={ctx.plan_reason || ''} />

      {/* poziomy */}
      <div style={{ marginTop: 6, borderTop: `1px solid ${C.line2}`, paddingTop: 4 }}>
        <Line k="entry" v={ctx.entry_limit != null ? num(ctx.entry_limit, 8) : num(ctx.entry, 8)} />
        <Line k="trigger" v={ctx.entry_trigger != null ? num(ctx.entry_trigger, 8) : null} />
        <Line k="SL / invalidacja" v={num(ctx.sl ?? ctx.invalidation, 8)} />
        <Line k="TP1" v={num(ctx.tp ?? (targets && targets[0]), 8)} />
        {targets && targets.length > 1 && <Line k="TP2" v={num(targets[1], 8)} />}
      </div>

      {/* brakuje: — pelna lista */}
      <div style={{ marginTop: 6, borderTop: `1px solid ${C.line2}`, paddingTop: 4 }}>
        <div style={{ color: C.dim, fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 2 }}>brakuje:</div>
        {missing === null && <div style={{ fontSize: 11, color: C.dim, fontStyle: 'italic', fontFamily: MONO }}>{MISSING}</div>}
        {missing !== null && missing.length === 0 && <div style={{ fontSize: 11, color: C.ok, fontFamily: MONO }}>nic nie brakuje — struktura kompletna</div>}
        {(missing || []).map((m, i) => (
          <div key={i} style={{ fontSize: 11, color: C.warn, fontFamily: MONO, lineHeight: '15px' }}>• {m}</div>
        ))}
      </div>

      {/* ostrzezenia silnika */}
      {(selected.warnings || []).length > 0 && (
        <div style={{ marginTop: 6, borderTop: `1px solid ${C.line2}`, paddingTop: 4 }}>
          <div style={{ color: C.dim, fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 2 }}>ostrzeżenia</div>
          {selected.warnings.map((w, i) => (
            <div key={i} style={{ fontSize: 10, color: C.warn, fontFamily: MONO, lineHeight: '14px' }}>⚠ {w}</div>
          ))}
        </div>
      )}

      {/* kontekst rynkowy tokenu */}
      <div style={{ marginTop: 6, borderTop: `1px solid ${C.line2}`, paddingTop: 4 }}>
        <div style={{ color: C.dim, fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 2 }}>
          rynek · {selected.token}
        </div>
        {mktErr && <div style={{ fontSize: 10, color: C.dim, fontStyle: 'italic', fontFamily: MONO }}>{MISSING} (market/context: {mktErr})</div>}
        {!mktErr && !mkt && <div style={{ fontSize: 10, color: C.dim, fontFamily: MONO }}>ładowanie…</div>}
        {mkt && (
          <>
            <Line k="24h" v={pct(mkt.change24h)} color={mkt.change24h > 0 ? C.ok : mkt.change24h < 0 ? C.bad : C.txt} />
            <Line k="OI" v={pct(mkt.oiPct, 1)} color={mkt.oiPct > 0 ? C.ok : mkt.oiPct < 0 ? C.bad : C.txt} />
            <Line k="vs BTC 1h" v={pct(mkt.vsBtc1h)} color={mkt.vsBtc1h > 0 ? C.ok : mkt.vsBtc1h < 0 ? C.bad : C.txt} />
            <Line k="vs BTC 7d" v={pct(mkt.vsBtc7d)} color={mkt.vsBtc7d > 0 ? C.ok : mkt.vsBtc7d < 0 ? C.bad : C.txt} />
            <Line k="sektor" v={mkt.sectorLabel || null} title={mkt.sectorFlow1d || ''} />
          </>
        )}
      </div>
    </section>
  )
}

export default ContextPanel
