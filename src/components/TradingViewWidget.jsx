/**
 * TradingView Widget - Embedded chart from TradingView
 * Uses TradingView's own data instead of our database
 */

import { useEffect, useRef, useMemo } from 'react'

const TV_INTERVALS = [
  { label: '15m', value: '15' },
  { label: '1H', value: '60' },
  { label: '3H', value: '180' },
  { label: '4H', value: '240' },
  { label: '1D', value: 'D' },
  { label: '1W', value: 'W' },
]

export { TV_INTERVALS }

export default function TradingViewWidget({ symbol, height = 350, width, isHip3 = false, customTvSymbol, savedInterval, savedIchimoku }) {
  const containerRef = useRef(null)
  const widgetRef = useRef(null)

  // Map HIP-3 symbols to TradingView
  const getTvSymbol = () => {
    // Custom override from user (Save TV feature)
    if (customTvSymbol) return customTvSymbol

    if (isHip3) {
      // Extract symbol from xyz: prefix if present
      let sym = symbol.toUpperCase()
      if (sym.startsWith('XYZ:')) {
        sym = sym.replace('XYZ:', '')
      }
      // Stocks → NASDAQ
      if (['TSLA','NVDA','AAPL','MSFT','GOOGL','AMZN','META','AMD','INTC','PLTR','COIN','HOOD','MSTR','ORCL','MU','NFLX','RIVN','ZM','NOW','SOFI','UPST','RBLX'].includes(sym)) {
        return `NASDAQ:${sym}`
      }
      // BABA is on NYSE
      if (sym === 'BABA') return 'NYSE:BABA'
      // Commodities - let TradingView pick best 24hr source
      if (sym === 'HG=F' || sym === 'COPPER') return 'COPPER'
      if (sym === 'CL=F' || sym === 'CL' || sym === 'USO') return 'CL'
      if (sym === 'LALU=F' || sym === 'ALUMINIUM') return 'ALU'
      if (sym === 'NATGAS' || sym === 'NG=F') return 'NATGAS'
      if (sym === 'URANIUM' || sym === 'U=F') return 'URA'
      if (sym === 'GOLD' || sym === 'XAUUSD') return 'GOLD'
      if (sym === 'SILVER' || sym === 'XAGUSD') return 'SILVER'
      if (sym === 'BRENTOIL' || sym === 'BRN=F') return 'BRN=F'
      // Indices & ETFs
      if (sym === 'DXY') return 'DXY'
      if (sym === 'EWY') return 'EWY'
      if (sym === 'KR200') return 'KR200'
      // Indices
      if (sym === 'US500') return 'FX:US500'
      // Indices - use QQQ ETF (tracks NASDAQ-100)
      if (['NDX','XYZ100'].includes(sym)) return 'NASDAQ:QQQ'
      // FX - OANDA exchange (handle both short and full forms)
      if (sym === 'EUR' || sym === 'EURUSD') return 'OANDA:EURUSD'
      if (sym === 'JPY' || sym === 'USDJPY') return 'OANDA:USDJPY'
      if (sym === 'GBP' || sym === 'GBPUSD') return 'OANDA:GBPUSD'
      if (sym === 'AUD' || sym === 'AUDUSD') return 'OANDA:AUDUSD'
      if (sym === 'CHF' || sym === 'USDCHF') return 'OANDA:USDCHF'
      if (sym === 'CAD' || sym === 'USDCAD') return 'OANDA:USDCAD'
      // Pre-IPO - may not work
      return `NASDAQ:${sym}`
    }
    // Try OKX first (wider crypto coverage), fallback to BINANCE
    const sym = symbol.toUpperCase()
    // Known OKX-specific pairs or fallback
    const okxPairs = ['LIT', 'REZ', 'FORTH', 'BSW', 'VOXEL', 'STARL', 'RNDR', 'MAGIC', 'ASTR', 'ID', 'SUI', 'WLD', 'PENDLE', 'JTO', 'DOGE', 'SHIB', 'BSV']
    if (okxPairs.includes(sym)) return `OKX:${sym}USDT`
    return `BINANCE:${sym}USDT`
  }
  
  const tvSymbol = getTvSymbol()
  
  // Stable unique ID - doesn't change on re-render
  const uniqueId = useMemo(() => `tv-widget-${symbol}-${Date.now()}`, [symbol])
  
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    
    // Clear container
    container.innerHTML = ''
    
    // Create widget
    const script = document.createElement('script')
    script.src = 'https://s3.tradingview.com/tv.js'
    script.async = true
    
    script.onload = () => {
      if (typeof TradingView !== 'undefined') {
        widgetRef.current = new TradingView.widget({
          autosize: true,
          symbol: tvSymbol,
          interval: savedInterval || '180',
          timezone: 'Etc/UTC',
          theme: 'dark',
          style: '1',
          locale: 'en',
          toolbar_bg: '#0d1117',
          enable_publishing: false,
          allow_symbol_change: true,
          hide_side_toolbar: false,
          container_id: container.id,
          width: '100%',
          height: height - 20,
          studies: []
        })
        
        // Add Ichimoku AFTER widget is ready (constructor studies are ignored)
        if (savedIchimoku) {
          widgetRef.current.on('onReady', () => {
            try {
              widgetRef.current.insertStudy('Ichimoku Cloud')
            } catch (e) {
              console.log('Ichimoku insert error:', e.message)
            }
          })
        }
      }
    }
    
    document.head.appendChild(script)
    
    // Cleanup
    return () => {
      container.innerHTML = ''
      widgetRef.current = null
    }
  }, [tvSymbol, symbol, height, savedInterval, savedIchimoku])
  
  return (
    <div 
      style={{
        height: height,
        width: width || '100%',
        background: '#0d1117',
        borderRadius: '4px',
        overflow: 'hidden',
      }}
    >
      <div 
        ref={containerRef}
        id={uniqueId}
        style={{ height: 'calc(100% - 20px)', width: '100%' }} 
      />
      <div style={{ fontSize: '10px', color: '#8b949e', textAlign: 'center', padding: '4px', height: '20px' }}>
        <a 
          href={`https://www.tradingview.com/symbols/${tvSymbol}/`}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: '#58a6ff', textDecoration: 'none' }}
        >
          {symbol} chart
        </a> by TradingView
      </div>
    </div>
  )
}
