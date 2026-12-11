import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'

// Nasłuchuj wiadomości z iframe (dla Report)
window.addEventListener('message', (e) => {
  if (e.data?.type === 'ANALYZE_TOKEN') {
    const { symbol, metrics, technicals, oi, indicators } = e.data.data
    // Przekieruj do App component
    window.dispatchEvent(new CustomEvent('analyzeToken', { detail: e.data.data }))
  }
})

const root = createRoot(document.getElementById('root'))
root.render(<App />)