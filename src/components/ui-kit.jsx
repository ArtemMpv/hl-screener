/**
 * ui-kit.jsx — wspolne primitywy WARIANTU B (TERMINAL), SPEC-REDESIGN §2/§6.
 *
 * ZASADY (decyzja PM):
 *  - JEDEN kolor akcentu (C.accent = niebieski). Kolory stanu (ok/warn/bad)
 *    wylacznie dla stanu (rezim, wynik, kierunek, status silnika).
 *  - brak danych => "brak danych" (szary, kursywa). NIGDY "-" ani wymyslona liczba.
 */
export const C = {
  bg: '#0d1117',
  panel: '#161b22',
  panel2: '#0b0f14',
  line: '#30363d',
  line2: '#21262d',
  accent: '#58a6ff',
  ok: '#3fb950',
  bad: '#f85149',
  warn: '#d29922',
  dim: '#8b949e',
  txt: '#c9d1d9',
  strong: '#e6edf3',
  purple: '#a371f7',
}

export const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
export const MISSING = 'brak danych'

/** liczba; null/NaN => null (caller decyduje jak pokazac brak) */
export function num(v, digits = 2) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  if (!isFinite(n)) return null
  return digits > 0
    ? n.toLocaleString('pl-PL', { maximumFractionDigits: digits, minimumFractionDigits: 0 })
    : String(Math.round(n))
}

/** formatowanie USD */
export function usd(v, digits = 2) {
  const s = num(v, digits)
  if (s === null) return MISSING
  return `$${s}`
}

/** liczba z jednostka albo "brak danych" */
export function numOr(v, digits = 2, unit = '') {
  const s = num(v, digits)
  if (s === null) return MISSING
  return unit ? `${s} ${unit}` : s
}

export function fmtPrice(v) {
  const n = num(v, 8)
  return n === null ? MISSING : n
}

/** minuty => "12 min" / "2,7 h" / "3 dni" */
export function agoMin(min) {
  if (min === null || min === undefined || !isFinite(Number(min))) return null
  const m = Number(min)
  if (m < 90) return `${Math.round(m)} min`
  if (m < 60 * 48) return `${(m / 60).toFixed(1).replace('.', ',')} h`
  return `${Math.round(m / 1440)} dni`
}

/** wartosc z jawnym brak-danych (szary) zamiast "-" */
export function Val({ v, color, bold, size }) {
  if (v === null || v === undefined || v === '') {
    return <span style={{ color: C.dim, fontStyle: 'italic', fontSize: size }}>{MISSING}</span>
  }
  return <span style={{ color: color || C.txt, fontWeight: bold ? 700 : 400, fontSize: size }}>{v}</span>
}

export const STAGE_DICT = {
  1: { label: 'Budowanie bazy', badge: '⏳ Budowanie bazy', color: C.dim },
  2: { label: 'Budowanie bazy', badge: '⏳ Budowanie bazy', color: C.dim },
  3: { label: 'Przygotowanie', badge: '🎯 Przygotowanie', color: C.accent },
  4: { label: 'Punkt wejścia', badge: '⚡ Punkt wejścia', color: C.warn },
  5: { label: 'Ruch w toku (Nie gonić)', badge: '🚀 Ruch w toku', color: C.ok },
  6: { label: 'Dobicie do celu', badge: '🏁 Dobicie do celu', color: C.purple },
}

export function getStageMeta(stage) {
  let n = Number(stage)
  if (!Number.isFinite(n) && typeof stage === 'string') {
    const m = stage.match(/(\d)/)
    if (m) n = parseInt(m[1], 10)
  }
  if (Number.isFinite(n) && STAGE_DICT[n]) {
    return { n, ...STAGE_DICT[n] }
  }
  return { n: null, label: MISSING, badge: MISSING, color: C.dim }
}

/** etap n/6 jako 6 segmentow + czytelny badge slownikowy */
export function StageBar({ stage, size = 7, label = true, showText = true }) {
  const meta = getStageMeta(stage)
  const n = meta.n
  const valid = n !== null && n > 0
  const color = meta.color
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}
      title={valid ? `Etap ${n}/6: ${meta.badge}` : MISSING}>
      <span style={{ display: 'inline-flex', gap: 2 }}>
        {Array.from({ length: 6 }).map((_, i) => {
          const on = valid && i < n
          return (
            <span key={i} style={{
              width: size, height: size, borderRadius: 2,
              background: on ? color : C.line2,
              border: `1px solid ${on ? color : C.line}`,
            }} />
          )
        })}
      </span>
      {label && (valid
        ? <span style={{ color, fontWeight: 600 }}>{n}/6</span>
        : <span style={{ color: C.dim, fontStyle: 'italic' }}>{MISSING}</span>)}
      {showText && valid && (
        <span style={{
          background: `${color}1a`,
          border: `1px solid ${color}44`,
          color: color,
          fontSize: 10,
          fontWeight: 600,
          padding: '1px 6px',
          borderRadius: 10,
        }}>
          {meta.badge}
        </span>
      )}
    </span>
  )
}

/** maly chip filtra */
export function Chip({ active, onClick, children, title }) {
  return (
    <button onClick={onClick} title={title} style={{
      background: active ? 'rgba(88,166,255,0.15)' : 'transparent',
      color: active ? C.accent : C.dim,
      border: `1px solid ${active ? C.accent : C.line}`,
      borderRadius: 12, padding: '2px 10px', fontSize: 11, cursor: 'pointer',
      fontFamily: MONO, whiteSpace: 'nowrap',
    }}>{children}</button>
  )
}

/** kropka stanu */
export function Dot({ color, size = 7 }) {
  return <span style={{ width: size, height: size, borderRadius: '50%', background: color, display: 'inline-block', flexShrink: 0 }} />
}

export const STATUS_COLOR = { ok: C.ok, stale: C.warn, paused: C.dim, archived: C.dim, error: C.bad, 'brak danych': C.dim }
export const REGIME_COLOR = { 'RISK-ON': C.ok, 'RISK-OFF': C.bad, MIXED: C.warn }

/** naglowek sekcji prawego panelu */
export function PanelHead({ children, right }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      color: C.dim, fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.6,
      borderBottom: `1px solid ${C.line2}`, paddingBottom: 4, marginBottom: 6,
    }}>
      <span>{children}</span>
      {right ? <span style={{ textTransform: 'none', letterSpacing: 0 }}>{right}</span> : null}
    </div>
  )
}
