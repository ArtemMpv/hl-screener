/**
 * config.js — centralne adresy API dla frontendu.
 *
 * PUBLICZNE REPO: adresy produkcyjne NIE są zahardkodowane.
 * Ustaw VITE_API_BACKEND (backend HL Screener) i VITE_UI_ORIGIN w .env:
 *
 *   VITE_API_BACKEND=http://localhost:54450
 *   VITE_UI_ORIGIN=http://localhost:3000
 *
 * Domyślnie (dev) wszystko idzie na localhost — zero zależności od konkretnej maszyny.
 */
export const API_BACKEND = import.meta.env.VITE_API_BACKEND || 'http://localhost:54450'
export const UI_ORIGIN = import.meta.env.VITE_UI_ORIGIN || 'http://localhost:3000'
