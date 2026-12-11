import { defineConfig } from 'vite'
import process from 'node:process'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: 'src',
  base: '/',
  plugins: [react()],
  server: {
    // lokalny dev: /api/* -> VPS backend (same-origin jak na produkcji :3000)
    proxy: {
      '/api': {
        target: process.env.VITE_API_BACKEND || 'http://localhost:54450',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: '../dist',
    emptyOutDir: true
  }
})
