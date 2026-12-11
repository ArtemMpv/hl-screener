/**
 * Crypto Index Chart - TradingView Embedded Widget
 * Uses TradingView embed widget with comparison functionality
 */

import { useState, useEffect, useRef } from 'react'

export function CryptoIndexChart() {
  const [containerId] = useState(() => 'tv-crypto-' + Math.random().toString(36).substr(2, 9))

  useEffect(() => {
    const container = document.getElementById(containerId)
    if (!container) return

    // TradingView widget configuration - with comparison symbols
    const widgetConfig = {
      autosize: true,
      symbol: 'CRYPTOCAP:TOTALES',
      interval: '180',
      timezone: 'Etc/UTC',
      theme: 'dark',
      style: '1', // line
      locale: 'en',
      enable_publishing: false,
      allow_symbol_change: false,
      hide_top_toolbar: true,
      hide_legend: false,
      save_image: false,
      backgroundColor: '#0d1117',
      container_id: containerId,
      comparisonSymbols: [
        { symbol: 'CRYPTOCAP:TOTAL3', title: 'TOTAL3 (No BTC/ETH)' },
      ],
    }

    // Clear container
    container.innerHTML = ''

    // Create widget script
    const script = document.createElement('script')
    script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js'
    script.async = true
    script.innerHTML = JSON.stringify(widgetConfig)

    container.appendChild(script)

    return () => {
      container.innerHTML = ''
    }
  }, [containerId])

  return (
    <div style={{padding: '4px', background: '#161b22', borderRadius: '6px', height: '100%'}}>
      {/* TradingView Widget - full height */}
      <div 
        id={containerId}
        className="tradingview-widget-container"
        style={{height: '100%', minHeight: '120px', width: '100%'}}
      />
    </div>
  )
}
