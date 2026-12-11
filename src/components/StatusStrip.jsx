/**
 * StatusStrip.jsx — pasek STANU (SPEC-REDESIGN-SCREENER §3.1, §6.1).
 *
 * Zasady (decyzja PM + uwaga Billa):
 *  - JEDNA linia, maks. 5 liczb: rezim · breadth (2) · swiezosc · alerty dzis,
 *  - wylacznie realne wartosci z GET /api/v1/state,
 *  - brak danych => "brak danych" (szary), NIGDY "-" ani wymyslona liczba,
 *  - klik rozwija rozbicie: breadth (definicje, zrodlo, ts), swiezosc per silnik,
 *    tabela silnikow (wersja, ostatni przebieg, otwarte, bledy, MD5), luki danych.
 */
import { useState, useEffect, useCallback } from 'react'
import { getActiveSession } from '../utils/sessionHelper.js'

const C = {
  bg: '#161b22', bg2: '#0d1117', line: '#30363d', line2: '#21262d',
  ok: '#3fb950', bad: '#f85149', warn: '#d29922', dim: '#8b949e', txt: '#c9d1d9',
}

const REGIME_COLOR = { 'RISK-ON': C.ok, 'RISK-OFF': C.bad, 'MIXED': C.warn }
const STATUS_COLOR = { ok: C.ok, stale: C.warn, paused: C.dim, 'brak danych': C.dim }

const MISSING = 'brak danych'

/** liczba po polsku (przecinek dziesietny); null => "brak danych" (szary) */
function num(v, digits = 1, unit = '') {
  if (v == null || !isFinite(v)) return null
  const s = digits > 0 ? Number(v).toFixed(digits).replace('.', ',') : String(Math.round(v))
  return unit ? `${s} ${unit}` : s
}

function Val({ v, color, bold }) {
  if (v == null) {
    return <span style={{ color: C.dim, fontStyle: 'italic' }}>{MISSING}</span>
  }
  return <span style={{ color: color || C.txt, fontWeight: bold ? 600 : 400 }}>{v}</span>
}

function Label({ children }) {
  return <span style={{ color: C.dim, fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>{children}</span>
}

function agoMin(min) {
  if (min == null) return null
  if (min < 90) return `${Math.round(min)} min`
  if (min < 60 * 48) return `${(min / 60).toFixed(1).replace('.', ',')} h`
  return `${Math.round(min / 1440)} dni`
}

export function StatusStrip() {
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  const [open, setOpen] = useState(false)
  const session = getActiveSession()

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/v1/state')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const j = await r.json()
      setData(j)
      setErr(null)
    } catch (e) {
      setErr(e.message || 'blad sieci')
    }
  }, [])

  useEffect(() => {
    load()
    const iv = setInterval(load, 60000)
    return () => clearInterval(iv)
  }, [load])

  const regime = data?.regime ?? null
  const breadth = data?.breadth || {}
  const fresh = data?.freshness || {}
  const alerts = data?.alerts_today || {}
  const engines = data?.engines || []

  const regimeColor = regime ? (REGIME_COLOR[regime] || C.txt) : C.dim

  return (
    <div style={{ position: 'relative' }}>
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setOpen((o) => !o)}
        title="Kliknij, aby rozwinac rozbicie stanu (/api/v1/state)"
        style={{
          display: 'flex', alignItems: 'center', gap: 14, cursor: 'pointer',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          fontSize: 12, color: C.txt, userSelect: 'none',
        }}
      >
        <span style={{ color: C.dim, fontSize: 11, letterSpacing: 0.5 }}>STAN</span>

        {/* 1. rezim */}
        <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <span style={{ width: 7, height: 7, borderRadius: '50%', background: regimeColor, display: 'inline-block' }} />
          <Val v={regime} color={regimeColor} bold />
        </span>

        {/* 2-3. breadth: % nad EMA200 1d · % dodatnich 24h */}
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Label>breadth</Label>
          <Val v={num(breadth.pct_above_ema200_1d, 1, '%')} />
          <span style={{ color: C.dim }}>nad EMA200</span>
          <Val v={num(breadth.pct_pos_24h, 0, '%')} />
          <span style={{ color: C.dim }}>+24h</span>
        </span>

        {/* sesja rynkowa */}
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }} title={`Aktywna sesja: ${session.name} (${session.hours})`}>
          <Label>sesja</Label>
          <span style={{ fontSize: 12 }}>{session.flag}</span>
          <span style={{ color: C.txt }}>{session.name}</span>
        </span>

        {/* 4. swiezosc */}
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Label>dane</Label>
          <Val
            v={agoMin(fresh.max_lag_min)}
            color={fresh.max_lag_min == null ? C.dim : fresh.max_lag_min > 240 ? C.warn : C.txt}
          />
        </span>

        {/* 5. alerty dzis */}
        <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Label>alerty</Label>
          <Val v={alerts.sent == null ? null : String(alerts.sent)} />
          {alerts.dry_run && <span style={{ color: C.dim, fontSize: 10 }}>(dry-run)</span>}
        </span>

        {err && <span style={{ color: C.bad, fontSize: 11 }}>API: {err}</span>}
        <span style={{ color: C.dim, fontSize: 10 }}>{open ? '▲' : '▼'}</span>
      </div>

      {open && (
        <div
          style={{
            position: 'absolute', right: 0, top: '100%', zIndex: 60, marginTop: 8,
            width: 760, maxWidth: '96vw', maxHeight: 460, overflow: 'auto',
            background: C.bg, border: `1px solid ${C.line}`, borderRadius: 8,
            boxShadow: '0 10px 30px rgba(0,0,0,0.55)', padding: 14,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            fontSize: 12, color: C.txt,
          }}
        >
          <div style={{ color: C.dim, marginBottom: 10 }}>
            zrodlo: {data?.source || MISSING} · ts: {data?.ts || MISSING}
            {data?.cached ? ` · cache ${data.cache_age_s}s` : ''}
          </div>

          {/* breadth */}
          <div style={{ marginBottom: 12 }}>
            <Label>breadth</Label>
            <div style={{ color: C.dim, fontSize: 11, marginTop: 3 }}>
              {breadth.universe_n != null
                ? `universe: ${breadth.universe_n} tokenow z pelna historia 1d · ${breadth.source || ''}`
                : MISSING}
            </div>
            <div style={{ color: C.dim, fontSize: 11 }}>
              {breadth.missing_reason ? `brak danych: ${breadth.missing_reason}` : `ts: ${breadth.ts}`}
            </div>
          </div>

          {/* silniki */}
          <Label>silniki ({engines.length})</Label>
          <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 4, marginBottom: 12 }}>
            <thead>
              <tr>
                {['silnik', 'status', 'wersja', 'przebieg', 'otwarte', 'bledy', 'md5'].map((h) => (
                  <th key={h} style={{ textAlign: 'left', color: C.dim, fontWeight: 400, fontSize: 11, padding: '4px 6px', borderBottom: `1px solid ${C.line2}` }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {engines.map((e) => (
                <tr key={e.name}>
                  <td style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line2}` }}>{e.label || e.name}</td>
                  <td style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line2}`, color: STATUS_COLOR[e.status] || C.txt }}>{e.status}</td>
                  <td style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line2}`, color: C.dim }}>{e.version || MISSING}</td>
                  <td style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line2}` }}>
                    {agoMin(e.age_min) == null ? <Val v={null} /> : <span title={e.last_run || ''}>{agoMin(e.age_min)} temu</span>}
                  </td>
                  <td style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line2}` }}><Val v={e.open_positions} /></td>
                  <td style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line2}`, color: e.errors > 0 ? C.bad : C.txt }}><Val v={e.errors} /></td>
                  <td style={{ padding: '4px 6px', borderBottom: `1px solid ${C.line2}`, color: C.dim }}>{e.md5 ? e.md5.slice(0, 8) : MISSING}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* luki */}
          <Label>luki danych ({data?.gaps?.length ?? 0})</Label>
          <div style={{ marginTop: 4, marginBottom: 12 }}>
            {(data?.gaps || []).length === 0 && <span style={{ color: C.dim }}>brak luk</span>}
            {(data?.gaps || []).map((g, i) => (
              <div key={i} style={{ color: C.warn, fontSize: 11 }}>
                {g.kind}{g.tf ? ` ${g.tf}` : ''}: {g.count} — {g.reason}
                {g.tokens?.length ? ` [${g.tokens.slice(0, 8).join(', ')}${g.count > 8 ? ', …' : ''}]` : ''}
                {g.engines?.length ? ` [${g.engines.join(', ')}]` : ''}
              </div>
            ))}
          </div>

          {/* makro & sesja */}
          <div style={{ marginBottom: 12 }}>
            <Label>makro & kontekst</Label>
            <div style={{ color: C.dim, fontSize: 11, marginTop: 3 }}>
              sesja: <span style={{ color: C.txt }}>{session.flag} {session.name} ({session.hours})</span> · stan: <span style={{ color: session.active ? C.ok : C.dim }}>{session.active ? 'aktywna' : 'poza godzinami'}</span>
            </div>
          </div>

          {/* obserwacje + alerty */}
          <Label>obserwacje / alerty</Label>
          <div style={{ marginTop: 4, color: C.dim, fontSize: 11 }}>
            <div>obserwacje: <Val v={data?.observations?.all} /> (do rozliczenia: <Val v={data?.observations?.do_rozliczenia} />, rozliczone: <Val v={data?.observations?.rozliczona} />)</div>
            <div>alerty dzis: <Val v={alerts.all} /> · wyslane: <Val v={alerts.sent} /> · T2: <Val v={alerts.t2} />{alerts.note ? ` · ${alerts.note}` : ''}</div>
          </div>

          {/* brakujace pola */}
          {(data?.missing || []).length > 0 && (
            <div style={{ marginTop: 10, color: C.warn, fontSize: 11 }}>
              brakujace pola: {(data.missing || []).map((m) => `${m.field} (${m.reason})`).join('; ')}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default StatusStrip
