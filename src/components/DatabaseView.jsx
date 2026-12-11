import React, { useState, useEffect } from 'react'

/**
 * DatabaseView - HL Screener Database
 * Shows Hyperliquid tokens with their data:
 * - Token name
 * - Total records (all timeframes combined)
 * - Per-timeframe breakdown
 * - Last updated (min of all timeframes)
 */
export default function DatabaseView({ onUpdate, dbKey }) {
  const [tokens, setTokens] = useState([])
  const [sortBy, setSortBy] = useState('symbol') // symbol | records | updated
  const [sortAsc, setSortAsc] = useState(true) // true = asc, false = desc
  const [loading, setLoading] = useState(true)
  
  // Load from /sources when dbKey changes
  useEffect(() => {
    loadData()
  }, [dbKey])
  
  // Re-sort when sortBy or sortAsc changes
  useEffect(() => {
    if (tokens.length === 0) return
    const sorted = [...tokens].sort((a, b) => {
      let cmp = 0
      if (sortBy === 'symbol') {
        cmp = a.symbol.localeCompare(b.symbol)
      } else if (sortBy === 'records') {
        cmp = a.totalRecords - b.totalRecords
      } else if (sortBy === 'updated') {
        cmp = a.newestUpdate - b.newestUpdate
      }
      return sortAsc ? cmp : -cmp
    })
    setTokens(sorted)
  }, [sortBy, sortAsc])
  
  async function loadData() {
    setLoading(true)
    try {
      const res = await fetch('/sources')
      const data = await res.json()
      
      const results = Object.entries(data)
        .filter(([sym, info]) => {
          // Only Hyperliquid data
          const hl = info?.sources?.hyperliquid?.perp
          return hl && Object.keys(hl).length > 0
        })
        .map(([symbol, info]) => {
          const hl = info.sources?.hyperliquid?.perp
          
          // Calculate totals
          let totalRecords = 0
          let newestUpdate = 0
          const timeframes = []
          
          for (const [tf, tfData] of Object.entries(hl)) {
            const recs = tfData?.records || 0
            const lu = tfData?.lastUpdate || 0
            
            totalRecords += recs
            timeframes.push({ tf, records: recs, lastUpdate: lu })
            
            if (lu > newestUpdate) {
              newestUpdate = lu
            }
          }
          
          return {
            symbol,
            totalRecords,
            timeframes,
            newestUpdate
          }
        })
        .filter(t => t.totalRecords > 0)
      
      // Sort by selected column
      results.sort((a, b) => {
        let cmp = 0
        if (sortBy === 'symbol') {
          cmp = a.symbol.localeCompare(b.symbol)
        } else if (sortBy === 'records') {
          cmp = a.totalRecords - b.totalRecords
        } else if (sortBy === 'updated') {
          cmp = a.newestUpdate - b.newestUpdate
        }
        return sortAsc ? cmp : -cmp
      })
      
      setTokens(results)
    } catch (e) {
      console.error('Database load error:', e)
    }
    setLoading(false)
  }
  
  function handleSort(field) {
    if (sortBy === field) {
      setSortAsc(!sortAsc)
    } else {
      setSortBy(field)
      setSortAsc(true)
    }
  }
  
  function arrow(field) {
    if (sortBy !== field) return ''
    return sortAsc ? ' ↑' : ' ↓'
  }
  
  // Format relative time
  function formatAge(timestamp) {
    if (!timestamp) return '—'
    const diff = Date.now() - timestamp
    const minutes = Math.floor(diff / 60000)
    const hours = Math.floor(diff / 3600000)
    const days = Math.floor(diff / 86400000)
    
    if (minutes < 1) return 'now'
    if (minutes < 60) return `${minutes}m`
    if (hours < 24) return `${hours}h`
    return `${days}d`
  }
  
  function handleRefresh() {
    loadData()
  }
  
  if (loading) {
    return (
      <div style={styles.container}>
        <div style={styles.loading}>Loading...</div>
      </div>
    )
  }
  
  return (
    <div style={styles.container}>
      <div style={styles.header}>
        <span style={styles.title}>📊 Database</span>
        <span style={styles.count}>
          {tokens.length} tokens
        </span>
        <button style={styles.refreshBtn} onClick={handleRefresh}>
          ↻ Refresh
        </button>
      </div>
      
      {tokens.length === 0 ? (
        <div style={styles.empty}>
          No Hyperliquid data yet. Run auto-snapshot to collect data.
        </div>
      ) : (
        <table style={styles.table}>
          <thead>
            <tr>
              <th style={styles.th} onClick={() => handleSort('symbol')}>Token{arrow('symbol')}</th>
              <th style={styles.th} onClick={() => handleSort('records')}>Records{arrow('records')}</th>
              <th style={styles.th}>Timeframes</th>
              <th style={styles.th} onClick={() => handleSort('updated')}>Updated{arrow('updated')}</th>
            </tr>
          </thead>
          <tbody>
            {tokens.map(t => (
              <tr key={t.symbol} style={styles.row}>
                <td style={{...styles.td, ...styles.tokenCell}}>
                  {t.symbol}
                </td>
                <td style={{...styles.td, ...styles.recordsCell}}>
                  {t.totalRecords.toLocaleString()}
                </td>
                <td style={{...styles.td, ...styles.tfCell}}>
                  {t.timeframes.map(tf =>
                    <span key={tf.tf} style={styles.tfBadge}>
                      {tf.tf}:{tf.records}
                    </span>
                  )}
                </td>
                <td style={{...styles.td, ...styles.updatedCell}}>
                  {formatAge(t.newestUpdate)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

const styles = {
  container: {
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    background: '#0d1117',
    minHeight: '100vh',
    color: '#c9d1d9',
    padding: '16px',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    padding: '12px 0',
    borderBottom: '1px solid #30363d',
    marginBottom: '12px',
  },
  title: {
    fontSize: '18px',
    fontWeight: '600',
  },
  count: {
    color: '#8b949e',
    fontSize: '14px',
  },
  refreshBtn: {
    marginLeft: 'auto',
    background: '#238636',
    color: '#fff',
    border: 'none',
    borderRadius: '6px',
    padding: '6px 12px',
    cursor: 'pointer',
    fontSize: '14px',
  },
  loading: {
    padding: '40px',
    textAlign: 'center',
    color: '#8b949e',
  },
  empty: {
    padding: '40px',
    textAlign: 'center',
    color: '#8b949e',
  },
  table: {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '13px',
  },
  th: {
    textAlign: 'left',
    padding: '8px 12px',
    borderBottom: '1px solid #30363d',
    color: '#8b949e',
    fontWeight: '500',
  },
  td: {
    padding: '8px 12px',
    borderBottom: '1px solid #21262d',
  },
  row: {
    background: '#0d1117',
  },
  tokenCell: {
    fontFamily: 'monospace',
    fontWeight: '500',
  },
  recordsCell: {
    fontFamily: 'monospace',
    textAlign: 'right',
  },
  tfCell: {
    maxWidth: '300px',
  },
  tfBadge: {
    display: 'inline-block',
    marginRight: '6px',
    padding: '2px 6px',
    background: '#21262d',
    borderRadius: '4px',
    fontSize: '11px',
    fontFamily: 'monospace',
  },
  updatedCell: {
    color: '#8b949e',
  },
}