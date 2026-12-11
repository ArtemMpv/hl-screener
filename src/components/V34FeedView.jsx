import React, { useState, useEffect, useCallback } from 'react'
import { C, MONO, MISSING, num, usd, PanelHead, Val } from './ui-kit'

export function V34FeedView() {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [lastUpdate, setLastUpdate] = useState(null)
  const [activeTab, setActiveTab] = useState('positions') // 'positions' | 'trades' | 'signals' | 'runs'

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/v1/v34/feed')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      if (json.ok) {
        setData(json)
        setLastUpdate(new Date())
        setError(null)
      } else {
        setError(json.error || 'Błąd odczytu bazy v34')
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const interval = setInterval(load, 30000)
    return () => clearInterval(interval)
  }, [load])

  const positions = data?.positions || []
  const trades = data?.trades || []
  const signals = data?.signals || []
  const runs = data?.last_runs || []

  return (
    <div style={{
      background: C.card,
      border: `1px solid ${C.line}`,
      borderRadius: 4,
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      fontFamily: MONO,
      fontSize: 12,
    }}>
      {/* Pasek górny */}
      <div style={{
        padding: '8px 12px',
        borderBottom: `1px solid ${C.line}`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: 8,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: C.txt }}>
            🤖 forward_v34.py Live Shadow Feed
          </span>
          <span style={{ color: C.dim, fontSize: 11 }}>
            Baza: <code>&lt;DATA_DIR&gt;/forward_v34/v34.sqlite</code>
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ color: C.dim, fontSize: 11 }}>
            {lastUpdate ? `Odświeżono: ${lastUpdate.toLocaleTimeString()}` : ''}
          </span>
          <button onClick={load} style={{
            background: 'transparent',
            border: `1px solid ${C.line}`,
            color: C.dim,
            borderRadius: 3,
            padding: '2px 8px',
            fontSize: 11,
            cursor: 'pointer',
          }}>
            {loading ? '⟳ Ładowanie…' : '⟳ Odśwież'}
          </button>
        </div>
      </div>

      {/* Zakładki nawigacyjne */}
      <div style={{
        display: 'flex',
        borderBottom: `1px solid ${C.line2}`,
        background: 'rgba(0,0,0,0.15)',
        padding: '0 8px',
      }}>
        {[
          { id: 'positions', label: `🎯 Otwarte pozycje (${positions.length})` },
          { id: 'signals', label: `⚡ Sygnały (${signals.length})` },
          { id: 'trades', label: `🏁 Zamknięte transakcje (${trades.length})` },
          { id: 'runs', label: `⏱ Cykle crona (${runs.length})` },
        ].map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            style={{
              background: activeTab === tab.id ? 'rgba(88,166,255,0.15)' : 'transparent',
              border: 'none',
              borderBottom: activeTab === tab.id ? `2px solid ${C.accent}` : '2px solid transparent',
              color: activeTab === tab.id ? C.accent : C.dim,
              fontWeight: activeTab === tab.id ? 600 : 400,
              padding: '8px 14px',
              cursor: 'pointer',
              fontSize: 12,
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Komunikat błędu */}
      {error && (
        <div style={{ padding: 12, background: 'rgba(248,81,73,0.1)', color: C.bad, borderBottom: `1px solid ${C.bad}44` }}>
          ⚠️ {error}
        </div>
      )}

      {/* Treść tabel */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {activeTab === 'positions' && (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, textAlign: 'left' }}>
            <thead style={{ position: 'sticky', top: 0, background: '#1c2128', zIndex: 1, borderBottom: `1px solid ${C.line}` }}>
              <tr>
                <th style={thStyle}>Token</th>
                <th style={thStyle}>Kierunek</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Wejście</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Cena bieżąca</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Size</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Niezrealizowany PnL</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>W1 Score</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>W2 Score</th>
                <th style={thStyle}>Status</th>
                <th style={thStyle}>Otwarto</th>
              </tr>
            </thead>
            <tbody>
              {positions.map(p => {
                const isLong = p.direction === 'LONG'
                const dirColor = isLong ? C.ok : C.bad
                const pnl = p.unrealized_pnl || 0
                const pnlColor = pnl > 0 ? C.ok : pnl < 0 ? C.bad : C.dim
                return (
                  <tr key={p.id} style={{ borderBottom: `1px solid ${C.line2}` }}>
                    <td style={{ padding: '6px 8px', fontWeight: 700, color: C.txt }}>{p.token}</td>
                    <td style={{ padding: '6px 8px', fontWeight: 700, color: dirColor }}>{p.direction}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(p.entry_price, 4)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(p.current_price, 4) || MISSING}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(p.size, 2)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 700, color: pnlColor }}>
                      {pnl > 0 ? `+${num(pnl, 2)}` : num(pnl, 2)}
                    </td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(p.w1_entry_score, 2) || MISSING}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(p.w2_entry_score, 2) || MISSING}</td>
                    <td style={{ padding: '6px 8px' }}>
                      <span style={{
                        background: 'rgba(63,185,80,0.15)', color: C.ok, border: `1px solid ${C.ok}44`,
                        padding: '1px 6px', borderRadius: 10, fontSize: 10, fontWeight: 600,
                      }}>
                        {p.status}
                      </span>
                    </td>
                    <td style={{ padding: '6px 8px', color: C.dim, fontSize: 10 }}>{p.opened_at || MISSING}</td>
                  </tr>
                )
              })}
              {positions.length === 0 && (
                <tr>
                  <td colSpan={10} style={{ padding: 24, textAlign: 'center', color: C.dim, fontStyle: 'italic' }}>
                    Brak aktywnych pozycji w shadow mode (v34)
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}

        {activeTab === 'signals' && (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, textAlign: 'left' }}>
            <thead style={{ position: 'sticky', top: 0, background: '#1c2128', zIndex: 1, borderBottom: `1px solid ${C.line}` }}>
              <tr>
                <th style={thStyle}>Token</th>
                <th style={thStyle}>Kierunek</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Cena</th>
                <th style={thStyle}>Zbieżność</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Konfluencja</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>W1 Score</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>W2 Score</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>W3 Waga</th>
                <th style={thStyle}>Veto</th>
                <th style={thStyle}>Data sygnału</th>
              </tr>
            </thead>
            <tbody>
              {signals.map(s => (
                <tr key={s.id} style={{ borderBottom: `1px solid ${C.line2}` }}>
                  <td style={{ padding: '6px 8px', fontWeight: 700, color: C.txt }}>{s.token}</td>
                  <td style={{ padding: '6px 8px', fontWeight: 700, color: s.direction === 'LONG' ? C.ok : C.bad }}>{s.direction}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(s.price, 4)}</td>
                  <td style={{ padding: '6px 8px' }}>
                    <span style={{
                      display: 'inline-block',
                      padding: '2px 6px',
                      borderRadius: 3,
                      fontSize: 10,
                      fontWeight: 600,
                      background: s.alignment_state === 'PELNA_ZGODNOSC' ? 'rgba(63,185,80,0.15)' :
                                  s.alignment_state === 'DYWERGENCJA' ? 'rgba(163,113,247,0.15)' :
                                  s.alignment_state === 'ROZBIEZNOSC_NEUTRALNA' ? 'rgba(210,153,34,0.15)' : 'rgba(248,81,73,0.15)',
                      color: s.alignment_state === 'PELNA_ZGODNOSC' ? C.ok :
                             s.alignment_state === 'DYWERGENCJA' ? '#a371f7' :
                             s.alignment_state === 'ROZBIEZNOSC_NEUTRALNA' ? C.warn : C.bad,
                      border: `1px solid ${
                        s.alignment_state === 'PELNA_ZGODNOSC' ? C.ok :
                        s.alignment_state === 'DYWERGENCJA' ? '#a371f7' :
                        s.alignment_state === 'ROZBIEZNOSC_NEUTRALNA' ? C.warn : C.bad
                      }44`
                    }}>
                      {s.pattern === 'PATERN_A_CONTINUATION' ? '🎯 Trend' :
                       s.pattern === 'PATERN_B_REVERSAL_SWEEP' ? '⚡ Sweep Reversal' :
                       s.pattern === 'PATERN_NEUTRAL_RANGE' ? '⚖️ Neutralny' : '🚫 Konflikt'}
                    </span>
                  </td>
                  <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 600 }}>
                    {s.confluence_index != null ? `${Math.round(s.confluence_index)}/100` : '-'}
                  </td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(s.w1_score, 2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(s.w2_score, 2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(s.w3_allocation, 3) || MISSING}</td>
                  <td style={{ padding: '6px 8px' }}>
                    {s.veto ? <span style={{ color: C.bad, fontWeight: 700 }}>VETO</span> : <span style={{ color: C.ok }}>NIE</span>}
                  </td>
                  <td style={{ padding: '6px 8px', color: C.dim, fontSize: 10 }}>{s.created_at}</td>
                </tr>
              ))}
              {signals.length === 0 && (
                <tr>
                  <td colSpan={10} style={{ padding: 24, textAlign: 'center', color: C.dim, fontStyle: 'italic' }}>
                    Brak zarejestrowanych sygnałów
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}

        {activeTab === 'trades' && (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, textAlign: 'left' }}>
            <thead style={{ position: 'sticky', top: 0, background: '#1c2128', zIndex: 1, borderBottom: `1px solid ${C.line}` }}>
              <tr>
                <th style={thStyle}>Token</th>
                <th style={thStyle}>Kierunek</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Wejście</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Wyjście</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>PnL ($)</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>PnL (%)</th>
                <th style={thStyle}>Powód wyjścia</th>
                <th style={thStyle}>Zakończono</th>
              </tr>
            </thead>
            <tbody>
              {trades.map(t => {
                const pnl = t.pnl || 0
                const pnlColor = pnl > 0 ? C.ok : pnl < 0 ? C.bad : C.dim
                return (
                  <tr key={t.id} style={{ borderBottom: `1px solid ${C.line2}` }}>
                    <td style={{ padding: '6px 8px', fontWeight: 700, color: C.txt }}>{t.token}</td>
                    <td style={{ padding: '6px 8px', fontWeight: 700, color: t.direction === 'LONG' ? C.ok : C.bad }}>{t.direction}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(t.entry_price, 4)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>{num(t.exit_price, 4)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 700, color: pnlColor }}>
                      {pnl > 0 ? `+${num(pnl, 2)}` : num(pnl, 2)}
                    </td>
                    <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 700, color: pnlColor }}>
                      {pct(t.pnl_pct, 2)}
                    </td>
                    <td style={{ padding: '6px 8px' }}>
                      <span style={{
                        background: t.exit_reason === 'TP' ? 'rgba(63,185,80,0.15)' : 'rgba(248,81,73,0.15)',
                        color: t.exit_reason === 'TP' ? C.ok : C.bad,
                        padding: '1px 6px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                      }}>
                        {t.exit_reason}
                      </span>
                    </td>
                    <td style={{ padding: '6px 8px', color: C.dim, fontSize: 10 }}>{t.created_at}</td>
                  </tr>
                )
              })}
              {trades.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ padding: 24, textAlign: 'center', color: C.dim, fontStyle: 'italic' }}>
                    Brak zamkniętych transakcji
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}

        {activeTab === 'runs' && (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, textAlign: 'left' }}>
            <thead style={{ position: 'sticky', top: 0, background: '#1c2128', zIndex: 1, borderBottom: `1px solid ${C.line}` }}>
              <tr>
                <th style={thStyle}>Run ID</th>
                <th style={thStyle}>Status</th>
                <th style={thStyle}>Tryb</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Świece</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Sygnały</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Czas trwania</th>
                <th style={thStyle}>Rozpoczęto</th>
                <th style={thStyle}>Zakończono</th>
              </tr>
            </thead>
            <tbody>
              {runs.map(r => (
                <tr key={r.run_id} style={{ borderBottom: `1px solid ${C.line2}` }}>
                  <td style={{ padding: '6px 8px', fontWeight: 700, color: C.txt }}>#{r.run_id}</td>
                  <td style={{ padding: '6px 8px' }}>
                    <span style={{
                      background: r.status === 'completed' ? 'rgba(63,185,80,0.15)' : 'rgba(210,153,34,0.15)',
                      color: r.status === 'completed' ? C.ok : C.warn,
                      padding: '1px 6px', borderRadius: 4, fontSize: 10, fontWeight: 600,
                    }}>
                      {r.status}
                    </span>
                  </td>
                  <td style={{ padding: '6px 8px', color: C.accent }}>{r.mode}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{r.candles_processed}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{r.signals_generated}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{r.duration_s ? `${r.duration_s.toFixed(2)}s` : MISSING}</td>
                  <td style={{ padding: '6px 8px', color: C.dim, fontSize: 10 }}>{r.started_at}</td>
                  <td style={{ padding: '6px 8px', color: C.dim, fontSize: 10 }}>{r.finished_at || 'w toku'}</td>
                </tr>
              ))}
              {runs.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ padding: 24, textAlign: 'center', color: C.dim, fontStyle: 'italic' }}>
                    Brak zapisanych cykli
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

const thStyle = { padding: '6px 8px', color: C.dim, fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }
