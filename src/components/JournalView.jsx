import { useState, useEffect } from 'react'

const API = () => 'http://' + window.location.hostname + ':54450'

function TradesTable({ trades }) {
  if (!trades || trades.length === 0) {
    return (
      <div style={{color: '#6e7681', padding: '20px', textAlign: 'center'}}>
        Brak trade'ów. Dodaj pierwszy!
      </div>
    )
  }

  return (
    <div style={{display: 'flex', flexDirection: 'column', gap: '4px'}}>
      <div style={{display: 'grid', gridTemplateColumns: '90px 60px 60px 90px 70px 80px', 
                   fontSize: '9px', color: '#6e7681', borderBottom: '1px solid #30363d', 
                   paddingBottom: '8px', fontWeight: '600'}}>
        <span>DATE</span>
        <span>SYMBOL</span>
        <span>SIDE</span>
        <span>ENTRY</span>
        <span>SIZE</span>
        <span>SETUP</span>
      </div>
      {trades.map((t, i) => (
        <div key={i} style={{display: 'grid', gridTemplateColumns: '90px 60px 60px 90px 70px 80px', 
                             fontSize: '10px', padding: '6px 0', borderBottom: '1px solid #21262d'}}>
          <span>{t.date}</span>
          <span>{t.symbol}</span>
          <span style={{color: t.side === 'LONG' ? '#4ade80' : '#f87171'}}>{t.side}</span>
          <span>{t.entry?.toLocaleString()}</span>
          <span>{t.size}</span>
          <span style={{color: '#8b949e'}}>{t.setup || '—'}</span>
        </div>
      ))}
    </div>
  )
}

export function JournalView() {
  const [trades, setTrades] = useState([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState({
    symbol: '',
    side: 'LONG',
    size: '',
    entry: '',
    setup: '',
    komentarz: ''
  })

  const loadTrades = () => {
    fetch(API() + '/trades')
      .then(r => r.json())
      .then(d => setTrades(d.trades || []))
      .catch(() => {})
      .finally(() => setLoading(false))
  }

  useEffect(() => { loadTrades() }, [])

  const handleSubmit = (e) => {
    e.preventDefault()
    if (!form.symbol || !form.size || !form.entry) return
    
    setSaving(true)
    fetch(API() + '/trades', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(form)
    }).then(() => {
      setForm({ symbol: '', side: 'LONG', size: '', entry: '', setup: '', komentarz: '' })
      setShowForm(false)
      loadTrades()
    }).finally(() => setSaving(false))
  }

  if (loading) return <div style={{color: '#6e7681', padding: '20px'}}>Loading...</div>

  return (
    <div style={{padding: '16px'}}>
      <div style={{display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px'}}>
        <div style={{fontSize: '12px', color: '#8b949e', fontWeight: '600'}}>
          TRADING JOURNAL
        </div>
        <button 
          onClick={() => setShowForm(!showForm)}
          style={{background: '#238636', color: '#fff', border: 'none', borderRadius: '4px', 
                  padding: '6px 12px', fontSize: '10px', cursor: 'pointer', border: 'none'}}
        >
          + Add Trade
        </button>
      </div>

      {showForm && (
        <form onSubmit={handleSubmit} style={{background: '#161b22', padding: '12px', borderRadius: '6px', marginBottom: '12px'}}>
          <div style={{display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px', marginBottom: '8px'}}>
            <select 
              value={form.side} 
              onChange={e => setForm({...form, side: e.target.value})}
              style={{background: '#0d1117', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '4px', padding: '6px', fontSize: '10px'}}
            >
              <option value="LONG">LONG</option>
              <option value="SHORT">SHORT</option>
            </select>
            <input 
              placeholder="Symbol (BTC)" 
              value={form.symbol}
              onChange={e => setForm({...form, symbol: e.target.value.toUpperCase()})}
              style={{background: '#0d1117', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '4px', padding: '6px', fontSize: '10px'}}
            />
            <input 
              placeholder="Size" 
              type="number"
              value={form.size}
              onChange={e => setForm({...form, size: e.target.value})}
              style={{background: '#0d1117', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '4px', padding: '6px', fontSize: '10px'}}
            />
          </div>
          <div style={{display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px', marginBottom: '8px'}}>
            <input 
              placeholder="Entry price" 
              type="number"
              value={form.entry}
              onChange={e => setForm({...form, entry: e.target.value})}
              style={{background: '#0d1117', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '4px', padding: '6px', fontSize: '10px'}}
            />
            <input 
              placeholder="Setup (np. breakout)" 
              value={form.setup}
              onChange={e => setForm({...form, setup: e.target.value})}
              style={{background: '#0d1117', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '4px', padding: '6px', fontSize: '10px'}}
            />
            <button 
              type="submit" 
              disabled={saving}
              style={{background: saving ? '#238636aa' : '#238636', color: '#fff', border: 'none', borderRadius: '4px', 
                      padding: '6px', fontSize: '10px', cursor: saving ? 'not-allowed' : 'pointer'}}
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
          </div>
        </form>
      )}

      <TradesTable trades={trades} />
    </div>
  )
}