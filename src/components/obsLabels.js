/**
 * obsLabels.js — wspólne etykiety, formatery i baza API dla sekcji OBSERWACJE
 * oraz WIDOKU SETUPU (karta t_62ec8d6b).
 *
 * Powstało, żeby `ObservationsView.jsx` i `SetupView.jsx` nie miały dwóch kopii
 * tych samych stałych (dubel etykiet = rozjazd nazw między listą a widokiem setupu).
 *
 * Zasady (SPEC-OBSERWACJE §7): UI nic nie liczy poza formatowaniem; brak danych
 * zawsze jako „brak danych" — nigdy wymyślona liczba.
 */

// --- baza API: same-origin (nginx proxy) -> bez CORS; fallback na :54450
import { API_BACKEND } from '../config'
export const apiBase = () => {
  const o = window.location.origin || ''
  if (!o) return `${API_BACKEND}`
  if (o.includes(':3000') || o.includes(':54450')) return o   // nginx proxy / backend
  // lokalny dev (vite dev server): '/api/*' proxuje do VPS backendu (vite.config.js)
  if (o.includes('localhost') || o.includes('127.0.0.1')) return ''
  return `${API_BACKEND}`
}
export const apiUrl = (p) => `${apiBase()}/api${p}`

export const OBS_TAGS = [
  'zgadzam_sie', 'nie_zgadzam_sie', 'za_plytko', 'za_pozno', 'inny_kierunek',
  'czekam_na_sweep', 'czekam_na_close', 'zamknij', 'do_obserwacji',
]

export const TAG_LABEL = {
  zgadzam_sie: '✅ zgadzam się',
  nie_zgadzam_sie: '❌ nie zgadzam się',
  za_plytko: '⚠️ za płytko',
  za_pozno: '⚠️ za późno',
  inny_kierunek: '🔄 inny kierunek',
  czekam_na_sweep: '👀 czekam na sweep',
  czekam_na_close: '👀 czekam na close',
  zamknij: '🔒 zamknij',
  do_obserwacji: '📌 do obserwacji',
}

export const KIND_LABEL = {
  struktura: 'struktura',
  propozycja: 'propozycja',
  alert: 'alert',
  kontekst: 'kontekst',
  notatka_pm: 'notatka PM',
  // karta t_57cc50d2: zwierciadlo TOP 10 rankingu planow (plan_log)
  plan: 'plan (TOP 10)',
}

export const OUTCOME_LABEL = {
  tp: 'TP',
  sl: 'SL',
  invalidacja: 'invalidacja',
  wygasla_ttl: 'wygasła',
  nierozstrzygnieta: 'nierozstrzygnięta',
  // karta t_d18c64a4: plan odrzucony przez silnik (nie wynik cenowy)
  plan_uniewazniony: 'plan unieważniony',
}

export const OUTCOME_COLOR = {
  tp: '#7ee787', sl: '#ff7b72', invalidacja: '#ffa657',
  wygasla_ttl: '#8b949e', nierozstrzygnieta: '#6e7681',
  plan_uniewazniony: '#d2a8ff',
}

// Cykl życia obserwacji (`obs_status`). `anulowana` (karta t_d18c64a4) to
// plan odrzucony przez silnik — wiersz NIE jest ukrywany, tylko pokazany
// w osobnej zwijanej sekcji z powodem.
export const OBS_LIFECYCLE_LABEL = {
  do_rozliczenia: 'do rozliczenia',
  rozliczona: 'rozliczona',
  wygasla: 'wygasła',
  podglad: 'podgląd (plan)',
  anulowana: 'anulowana — plan się zmienił',
}

export const OBS_LIFECYCLE_COLOR = {
  do_rozliczenia: '#ffa657',
  rozliczona: '#7ee787',
  wygasla: '#8b949e',
  podglad: '#a371f7',
  anulowana: '#d2a8ff',
}

export const STATUS_LABEL = {
  nowa: 'nowa', obejrzana: 'obejrzana', skomentowana: 'skomentowana',
  zaakceptowana: 'zaakceptowana', odrzucona: 'odrzucona', wygasla: 'wygasła',
}

export const STATUS_COLOR = {
  nowa: '#58a6ff', obejrzana: '#a371f7', skomentowana: '#d29922',
  zaakceptowana: '#7ee787', odrzucona: '#ff7b72', wygasla: '#6e7681',
}

export function fmtTs(ts) {
  if (!ts) return 'N/A'
  const d = new Date(Number(ts))
  if (isNaN(d.getTime())) return 'N/A'
  return d.toLocaleString('sv-SE').replace('T', ' ')
}

export function fmtTime(ts) {
  if (!ts) return 'N/A'
  const d = new Date(Number(ts))
  if (isNaN(d.getTime())) return 'N/A'
  return d.toLocaleString('sv-SE').replace('T', ' ').slice(0, 16)
}

export function fmtNum(x, digits = 2) {
  if (x === null || x === undefined || x === '') return '—'
  const n = Number(x)
  if (!isFinite(n)) return '—'
  return n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 })
}

/** wartosc z context_json — null/undefined => "brak danych" (nie zmyślamy) */
export function fmtCtxValue(v) {
  if (v === null || v === undefined) return 'brak danych'
  if (typeof v === 'boolean') return v ? 'tak' : 'nie'
  if (typeof v === 'number') return fmtNum(v, 6)
  if (typeof v === 'object') return JSON.stringify(v)
  if (v === '') return 'brak danych'
  return String(v)
}

/** sekcja "brakuje:" — z context_json.missing; jak pole jest null => "brak danych" */
export function missingList(ctx) {
  const m = ctx ? ctx.missing : null
  if (m === null || m === undefined) return null
  if (Array.isArray(m)) return m.filter(x => x !== null && x !== undefined && x !== '')
  return [m]
}

export function fmtUsd(v) {
  if (v === null || v === undefined) return 'N/A'
  const n = Number(v)
  if (!isFinite(n)) return 'N/A'
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + ' mld'
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1) + ' mln'
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + ' tys'
  return n.toFixed(0)
}

/**
 * Procent z wartości, która w źródle może być ułamkiem (0.0123) albo już
 * procentem (1.23). Pole `dist_pct` z liq_levels to UŁAMEK — dlatego mnożymy
 * jawnie przez 100 w miejscu użycia (fraction=true), a nie „na oko".
 */
export function fmtPct(v, d = 2, fraction = false) {
  if (v === null || v === undefined) return 'N/A'
  const n = Number(v)
  if (!isFinite(n)) return 'N/A'
  const x = fraction ? n * 100 : n
  return (x > 0 ? '+' : '') + x.toFixed(d) + '%'
}

export function fmtSigned(v, d = 2) {
  if (v === null || v === undefined) return 'N/A'
  const n = Number(v)
  if (!isFinite(n)) return 'N/A'
  return (n > 0 ? '+' : '') + n.toFixed(d)
}

export const signColor = v => (v === null || v === undefined) ? '#8b949e' : (v > 0 ? '#7ee787' : v < 0 ? '#f85149' : '#8b949e')
