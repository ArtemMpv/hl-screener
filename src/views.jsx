/**
 * Screener View - tabela z metrykami i wskaźnikami technicznymi
 */
function ScreenerView({ tokens }) {
  if (!tokens || tokens.length === 0) {
    return <div style={styles.empty}>No data. Click UPDATE.</div>
  }

  return (
    <div style={styles.tableContainer}>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={{...styles.th, position: 'sticky', left: 0, background: '#1f2f4f', zIndex: 1}}>Token</th>
            <th style={styles.th}>Price</th>
            <th style={styles.th}>24h %</th>
            <th style={styles.th}>Trend</th>
            <th style={styles.th}>RSI</th>
            <th style={styles.th}>MACD</th>
            <th style={styles.th}>MFI</th>
            <th style={styles.th}>Signal</th>
            <th style={styles.th}>All vs 7D</th>
            <th style={styles.th}>Anom</th>
            <th style={styles.th}>Data</th>
          </tr>
        </thead>
        <tbody>
          {tokens.map(t => (
            <tr key={t.symbol} style={styles.tr}>
              <td style={{...styles.td, fontWeight: 'bold', color: '#00d9ff', position: 'sticky', left: 0, background: '#16213e'}}>
                {t.symbol}
              </td>
              <td style={styles.td}>${t.price?.toFixed(2) || '-'}</td>
              <td style={styles.td}>
                <span style={{color: parseFloat(t.priceChange) >= 0 ? '#4caf50' : '#f44336'}}>
                  {t.priceChange}%
                </span>
              </td>
              <td style={styles.td}>
                {t.trend === 'GOLDEN' ? '🟢' : t.trend === 'DEATH' ? '🔴' : 
                 t.trend === 'BULL' ? '↑' : t.trend === 'BEAR' ? '↓' : '-'}
              </td>
              <td style={styles.td}>
                {t.rsi ? (
                  <span style={{
                    color: t.rsi > 70 ? '#f44336' : t.rsi < 30 ? '#4caf50' : '#eee'
                  }}>{t.rsi}</span>
                ) : '-'}
              </td>
              <td style={styles.td}>{t.macd || '-'}</td>
              <td style={styles.td}>
                {t.mfi ? (
                  <span style={{
                    color: t.mfi > 80 ? '#ff9800' : t.mfi < 20 ? '#2196f3' : '#eee'
                  }}>{t.mfi}</span>
                ) : '-'}
              </td>
              <td style={styles.td}>
                {t.signals && t.signals !== '-' ? (
                  <span style={{color: '#ff9800', fontSize: '0.8em'}}>{t.signals}</span>
                ) : '-'}
              </td>
              <td style={styles.td}>{t.volDir}%</td>
              <td style={styles.td}>{t.anom}</td>
              <td style={styles.td}>{t.dataCount}d</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Database View - tabela z źródłami danych
 */
function DatabaseView({ tokens }) {
  if (!tokens || tokens.length === 0) {
    return <div style={styles.empty}>Database empty. Click UPDATE.</div>
  }

  const formatDate = (ts) => ts ? new Date(ts).toLocaleDateString() : '-'
  const sources = ['binance', 'cryptocompare', 'hyperliquid', 'bybit', 'gate']

  return (
    <div style={styles.tableContainer}>
      <h2 style={styles.h2}>Database ({tokens.length} tokens)</h2>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={styles.th}>Token</th>
            <th style={styles.th}>Data Range</th>
            {sources.map(s => <th key={s} style={styles.th}>{s.charAt(0).toUpperCase() + s.slice(1)}</th>)}
          </tr>
        </thead>
        <tbody>
          {tokens.map(t => (
            <tr key={t.symbol} style={styles.tr}>
              <td style={{...styles.td, fontWeight: 'bold', color: '#00d9ff'}}>{t.symbol}</td>
              <td style={styles.td}>{t.dataCount}d ({formatDate(t.firstDate)}-{formatDate(t.lastDate)})</td>
              {sources.map(s => (
                <td key={s} style={styles.td}>
                  {t.sources?.[s] ? '✓' : '-'}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// Styles
const styles = {
  container: { padding: '20px', fontFamily: 'system-ui', maxWidth: '1600px', margin: '0 auto' },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '20px', background: '#16213e', borderRadius: '8px', marginBottom: '20px' },
  title: { color: '#00d9ff', margin: 0 },
  lastUpdate: { color: '#888' },
  nav: { display: 'flex', gap: '10px', marginBottom: '20px' },
  navBtn: { padding: '10px 20px', background: '#333', color: '#fff', border: 'none', borderRadius: '5px', cursor: 'pointer' },
  navBtnActive: { padding: '10px 20px', background: '#00d9ff', color: '#000', border: 'none', borderRadius: '5px', cursor: 'pointer' },
  actionBar: { display: 'flex', gap: '10px', marginBottom: '20px' },
  btnPrimary: { padding: '12px 24px', background: '#2196f3', color: 'white', border: 'none', borderRadius: '5px', cursor: 'pointer' },
  btnSuccess: { padding: '12px 24px', background: '#4caf50', color: 'white', border: 'none', borderRadius: '5px', cursor: 'pointer' },
  status: { padding: '10px', background: '#16213e', borderRadius: '5px', marginBottom: '20px', color: '#4caf50' },
  empty: { padding: '60px', textAlign: 'center', background: '#16213e', borderRadius: '8px', color: '#888' },
  tableContainer: { background: '#16213e', borderRadius: '8px', overflow: 'auto' },
  table: { width: '100%', borderCollapse: 'collapse', minWidth: '800px' },
  th: { padding: '12px', textAlign: 'left', color: '#888', borderBottom: '1px solid #1f2f4f', whiteSpace: 'nowrap' },
  tr: { borderBottom: '1px solid #1f2f4f' },
  td: { padding: '12px', whiteSpace: 'nowrap' },
  h2: { padding: '20px', color: '#00d9ff', margin: 0 },
}

export default App