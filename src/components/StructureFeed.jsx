/**
 * StructureFeed.jsx — RDZEN ekranu startowego (WARIANT B TERMINAL).
 *
 * SPEC-REDESIGN-SCREENER §7.1: lista struktur = token · tf · kierunek ·
 * pasek etapu n/6 · `brakuje:` · RR · score_q. Filtry: wszystkie / etap 5–6 /
 * etapy 3–4 / tf / kierunek / tylko skomentowane (§7.1).
 * §7.2: `brakuje:` takze W WIERSZU (nie tylko w panelu), licznik stanu
 * obserwacji, pusty stan "brak struktur na etapie 5–6" + link do etapów 3–4
 * + ostatnia aktualizacja (nie pustka).
 *
 * DANE: GET /api/v1/observations (alias istniejącego /api/observations —
 * dodany w backend/observationsRoutes.js; logika/scoring bez zmian).
 * Klik wiersza => onSelect(row) — prawy panel pokazuje rozbicie (R1),
 * pełny drawer = R2. Zero zmian w silnikach i scoringu.
 */
import { useState, useEffect, useMemo, useCallback, memo } from 'react'
import { C, MONO, MISSING, num, agoMin, StageBar, Chip, Val } from './ui-kit'

const GROUPS = [
  { id: 'etap5-6', label: 'etap 5–6' },
  { id: 'wszystkie', label: 'wszystkie' },
  { id: 'etap3-4', label: 'etapy 3–4' },
]

const SORTS = [
  { id: 'score_q', label: 'score_q ↓' },
  { id: 'rr', label: 'RR ↓' },
  { id: 'ts', label: 'najnowsze' },
]

const TFS = ['15m', '30m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d']

const KIND_LABEL = {
  struktura: 'struktura', propozycja: 'propozycja', alert: 'alert',
  kontekst: 'kontekst', notatka_pm: 'notatka PM',
}

function ctxOf(o) { return o?.context_json || {} }

/** `brakuje:` z context_json.missing; null => nie wiemy (brak danych) */
export function missingOf(o) {
  const m = ctxOf(o).missing
  if (m === null || m === undefined) return null
  const arr = Array.isArray(m) ? m.filter(x => x !== null && x !== undefined && x !== '') : [m]
  return arr
}

/** RR: ten sam, ktory podaje silnik w `missing` (ctx.rr), potem od triggera, na koncu od limitu.
 *  Uwaga: RR od limitu (rr_entry) jest kryterium C3 — pokazujemy go w prawym panelu osobno,
 *  zeby wiersz listy nie przeczyl wlasnemu tekstowi "brakuje: RR 0.07 < 2,5". */
export function rrOf(o) {
  const c = ctxOf(o)
  return c.rr ?? c.rr_at_trigger ?? c.rr_entry ?? null
}

function fmtTime(ts) {
  if (!ts) return MISSING
  const d = new Date(Number(ts))
  if (isNaN(d.getTime())) return MISSING
  return d.toLocaleString('sv-SE').replace('T', ' ').slice(0, 16)
}

// ─────────────────────────────────────────────────────────────── wiersz listy
const Row = memo(function Row({ o, selected, onSelect }) {
  const ctx = ctxOf(o)
  const missing = missingOf(o)
  const rr = rrOf(o)
  const dirColor = o.direction === 'LONG' ? C.ok : o.direction === 'SHORT' ? C.bad : C.dim
  const score = o.score_q ?? null
  const finalScore = ctx.score_final ?? null
  const nowe = o.status === 'nowa' && !o.comment_count
  // wiersz jest skanowany z lotu ptaka: pelna lista brakow jest w prawym panelu,
  // tutaj maks. 2 pozycje + "+N" (title = calosc, bez utraty informacji)
  const missingShort = missing === null ? null
    : missing.length === 0 ? null
      : missing.slice(0, 2).map(m => (String(m).length > 44 ? String(m).slice(0, 42) + '…' : String(m)))
  const missingExtra = missing && missing.length > 2 ? ` +${missing.length - 2}` : ''
  const missingText = missing === null
    ? MISSING
    : missing.length === 0 ? 'nic nie brakuje' : missing.join(' · ')
  const missingCell = missing === null
    ? MISSING
    : missing.length === 0 ? 'nic nie brakuje' : `brakuje: ${missingShort.join(' · ')}${missingExtra}`

  return (
    <tr
      onClick={() => onSelect && onSelect(o)}
      title={`${KIND_LABEL[o.kind] || o.kind || ''} · ${fmtTime(o.ts)}`}
      style={{
        cursor: 'pointer',
        background: selected ? "rgba(88,166,255,0.16)" : "transparent",
        borderLeft: `2px solid ${selected ? C.accent : 'transparent'}`,
      }}
    >
      {/* token + znaczniki */}
      <td style={{ padding: '4px 6px', whiteSpace: 'nowrap' }}>
        <span style={{ fontWeight: 700, color: C.strong }}>{o.token || MISSING}</span>
        {nowe && <span style={{ marginLeft: 5, fontSize: 9, color: C.accent, fontFamily: MONO }}>new</span>}
        {o.comment_count > 0 && <span style={{ marginLeft: 5, fontSize: 9, color: C.dim }} title={`${o.comment_count} komentarzy PM`}>💬{o.comment_count}</span>}
        {(o.warnings || []).length > 0 && <span style={{ marginLeft: 5, fontSize: 9, color: C.warn }} title={(o.warnings || []).join(' · ')}>⚠</span>}
      </td>
      {/* tf */}
      <td style={{ padding: '4px 6px', color: C.dim, fontFamily: MONO, whiteSpace: 'nowrap' }}>{o.tf || MISSING}</td>
      {/* kierunek — kolor tylko dla stanu (LONG/SHORT) */}
      <td style={{ padding: '4px 6px', whiteSpace: 'nowrap' }}>
        <span style={{
          color: dirColor, fontWeight: 700, fontSize: 10, fontFamily: MONO,
          border: `1px solid ${dirColor}`, borderRadius: 3, padding: '0 4px',
        }}>{o.direction || MISSING}</span>
      </td>
      {/* etap n/6 + pasek */}
      <td className="min-w-[210px] overflow-hidden text-ellipsis" style={{
        padding: '4px 6px', whiteSpace: 'nowrap',
        minWidth: 210, width: 210, overflow: 'hidden', textOverflow: 'ellipsis',
      }}><StageBar stage={o.stage} /></td>
      {/* brakuje: — w WIERSZU (§7.2.4) */}
      <td style={{
        padding: '4px 6px', maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis',
        whiteSpace: 'nowrap', fontFamily: MONO, fontSize: 10,
        color: missing === null ? C.dim : missing.length === 0 ? C.ok : C.warn,
        fontStyle: missing === null ? 'italic' : 'normal',
      }} title={missingText}>
        {missing === null ? MISSING : missing.length === 0 ? 'nic nie brakuje' : missingCell}
      </td>
      {/* RR */}
      <td style={{ padding: '4px 6px', textAlign: 'right', fontFamily: MONO, whiteSpace: 'nowrap' }}
        title={`${ctx.rr != null ? 'RR z kontekstu: ' + num(ctx.rr, 2) : 'RR z kontekstu: brak danych'}`
          + `${ctx.rr_at_trigger != null ? ' · od triggera: ' + num(ctx.rr_at_trigger, 2) : ''}`
          + `${ctx.rr_entry != null ? ' · od limitu wejścia: ' + num(ctx.rr_entry, 2) : ''}`}>
        <Val v={num(rr, 2)} bold={num(rr, 2) !== null && Number(rr) >= 2} />
      </td>
      {/* score_q */}
      <td style={{ padding: '4px 6px', textAlign: 'right', fontFamily: MONO, whiteSpace: 'nowrap' }}
        title={finalScore != null ? `score_q ${num(score, 0)} · score final ${num(finalScore, 0)}` : 'score_q (jakość struktury)'}>
        <span style={{ color: C.strong, fontWeight: 600 }}><Val v={num(score, 0)} /></span>
      </td>
    </tr>
  )
})

// ────────────────────────────────────────────────────────── komponent glowny
export function StructureFeed({ onSelect, selectedId, tokenFilter, onClearToken, onOpenFull }) {
  const [rows, setRows] = useState([])
  const [counts, setCounts] = useState(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState(null)
  const [group, setGroup] = useState('etap5-6')
  const [tf, setTf] = useState('')
  const [dir, setDir] = useState('')
  const [onlyCommented, setOnlyCommented] = useState(false)
  const [sort, setSort] = useState('score_q')

  const load = useCallback(async () => {
    setLoading(true); setErr(null)
    try {
      // /api/v1/observations = alias istniejacego /api/observations (te same pola).
      // widok_domyslny=0 => pelna baza, filtry robimy tutaj (tak jak ObservationsView).
      const r = await fetch('/api/v1/observations?limit=1000&widok_domyslny=0')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const j = await r.json()
      setRows(Array.isArray(j.rows) ? j.rows : [])
      setCounts(j.counts || null)
    } catch (e) {
      setErr(e.message || 'blad sieci')
      setRows([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const iv = setInterval(load, 120000)
    return () => clearInterval(iv)
  }, [load])

  const tfsInUse = useMemo(() => {
    const s = new Set(rows.map(o => o.tf).filter(Boolean))
    return TFS.filter(t => s.has(t))
  }, [rows])

  const filtered = useMemo(() => {
    let out = rows
    if (group === 'etap5-6') out = out.filter(o => Number(o.stage) >= 5)
    else if (group === 'etap3-4') out = out.filter(o => Number(o.stage) >= 3 && Number(o.stage) <= 4)
    if (tf) out = out.filter(o => o.tf === tf)
    if (dir) out = out.filter(o => o.direction === dir)
    if (onlyCommented) out = out.filter(o => Number(o.comment_count) > 0)
    if (tokenFilter) out = out.filter(o => String(o.token || '').toUpperCase().includes(String(tokenFilter).toUpperCase()))
    const cp = out.slice()
    if (sort === 'rr') cp.sort((a, b) => (Number(rrOf(b)) || -1) - (Number(rrOf(a)) || -1) || (b.ts - a.ts))
    else if (sort === 'ts') cp.sort((a, b) => b.ts - a.ts)
    else cp.sort((a, b) => (Number(b.score_q) || 0) - (Number(a.score_q) || 0) || (b.ts - a.ts))
    return cp
  }, [rows, group, tf, dir, onlyCommented, tokenFilter, sort])

  const inBuild = useMemo(
    () => rows.filter(o => Number(o.stage) === 3 || Number(o.stage) === 4).length,
    [rows]
  )
  const lastTs = useMemo(() => rows.reduce((m, o) => Math.max(m, Number(o.ts) || 0), 0), [rows])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minWidth: 0, background: C.bg, border: `1px solid ${C.line2}`, borderRadius: 8, overflow: 'hidden' }}>
      {/* ── naglowek: licznik/stan obserwacji (§7.2.1) ── */}
      <div style={{ padding: '6px 10px', borderBottom: `1px solid ${C.line2}`, background: C.panel }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: C.strong, letterSpacing: 0.5 }}>STRUKTURY</span>
          <span style={{ fontSize: 10, color: C.dim, fontFamily: MONO }}>obserwacja ≠ rekomendacja</span>
          <span style={{ flex: 1 }} />
          <span style={{ fontSize: 11, color: C.dim, fontFamily: MONO }}>
            w bazie <b style={{ color: C.strong }}><Val v={counts ? num(counts.all, 0) : null} /></b>
            {' · '}nowe <b style={{ color: C.accent }}><Val v={counts ? num(counts.nowe, 0) : null} /></b>
            {' · '}skomentowane <b style={{ color: C.warn }}><Val v={counts ? num(counts.skomentowane, 0) : null} /></b>
            {' · '}do rozliczenia <b style={{ color: C.strong }}><Val v={counts ? num(counts.do_rozliczenia, 0) : null} /></b>
            {' · '}na liście <b style={{ color: C.strong }}>{filtered.length}</b>
          </span>
          <button onClick={load} disabled={loading} title="Odśwież listę struktur"
            style={{ background: 'transparent', border: `1px solid ${C.line}`, borderRadius: 4, color: C.dim, fontSize: 11, padding: '1px 8px', cursor: 'pointer' }}>
            {loading ? '⟳' : '↻'}
          </button>
        </div>

        {/* ── filtry (§7.1) ── */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
          {GROUPS.map(g => (
            <Chip key={g.id} active={group === g.id} onClick={() => setGroup(g.id)}
              title={g.id === 'etap5-6' ? 'propozycje — struktury gotowe lub prawie gotowe'
                : g.id === 'etap3-4' ? 'struktury w budowie' : 'cała baza obserwacji'}>
              {g.label}{g.id === 'etap3-4' ? ` (${inBuild})` : ''}
            </Chip>
          ))}
          <span style={{ width: 1, height: 14, background: C.line2 }} />
          <select value={tf} onChange={e => setTf(e.target.value)} style={selStyle} title="timeframe">
            <option value="">tf: wszystkie</option>
            {tfsInUse.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
          <select value={dir} onChange={e => setDir(e.target.value)} style={selStyle} title="kierunek">
            <option value="">kierunek: wszystkie</option>
            <option value="LONG">LONG</option>
            <option value="SHORT">SHORT</option>
          </select>
          <Chip active={onlyCommented} onClick={() => setOnlyCommented(v => !v)}
            title="Pokaż tylko obserwacje z komentarzem PM">tylko skomentowane{onlyCommented ? ' ✓' : ''}</Chip>
          <select value={sort} onChange={e => setSort(e.target.value)} style={selStyle} title="sortowanie">
            {SORTS.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
          {tokenFilter && (
            <Chip active onClick={() => onClearToken && onClearToken()} title="Wyczyść filtr tokenu">token: {tokenFilter} ✕</Chip>
          )}
        </div>
      </div>

      {err && (
        <div style={{ padding: '6px 10px', color: C.bad, fontSize: 11, fontFamily: MONO }}>
          API: {err} — <span style={{ color: C.dim }}>lista pokazuje ostatnie znane dane</span>
        </div>
      )}

      {/* ── lista ── */}
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11, tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: 122 }} />
            <col style={{ width: 44 }} />
            <col style={{ width: 62 }} />
            <col style={{ width: 195, minWidth: 195, maxWidth: 195 }} />
            <col />
            <col style={{ width: 75 }} />
            <col style={{ width: 66 }} />
          </colgroup>
          <thead>
            <tr style={{ position: 'sticky', top: 0, background: C.panel, zIndex: 1 }}>
              {[
                ['token', 'left'], ['tf', 'left'], ['kier', 'left'], ['etap', 'left'],
                ['brakuje:', 'left'], ['RR', 'right'], ['score_q', 'right'],
              ].map(([h, al]) => (
                <th key={h} className={h === 'etap' ? 'min-w-[210px] overflow-hidden text-ellipsis' : undefined} style={{
                  textAlign: al, padding: '4px 6px', color: C.dim, fontWeight: 400,
                  fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4,
                  borderBottom: `1px solid ${C.line}`, whiteSpace: 'nowrap',
                  ...(h === 'etap' ? { minWidth: 210, width: 210, overflow: 'hidden', textOverflow: 'ellipsis' } : {}),
                }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 && (
              <tr>
                <td colSpan={7} style={{ padding: '18px 12px', fontFamily: MONO, fontSize: 11 }}>
                  {loading ? <span style={{ color: C.dim }}>ładowanie…</span> : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <span style={{ color: C.strong, fontWeight: 600 }}>
                        {group === 'etap5-6' ? 'brak struktur na etapie 5–6'
                          : group === 'etap3-4' ? 'brak struktur na etapie 3–4'
                            : 'brak obserwacji w tym filtrze'}
                      </span>
                      <span style={{ color: C.dim, fontSize: 11 }}>
                        aktywnych obserwacji: {rows.length}
                        {counts?.all != null ? ` · w bazie: ${counts.all} (w tym zastąpione)` : ''}
                        {inBuild > 0 ? ` · w budowie (etapy 3–4): ${inBuild}` : ''}
                        {' · '}ostatnia aktualizacja: <Val v={lastTs ? `${agoMin((Date.now() - lastTs) / 60000)} temu` : null} />
                        {tokenFilter ? ` · filtr tokenu: ${tokenFilter}` : ''}
                      </span>
                      <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        {group !== 'etap3-4' && inBuild > 0 && (
                          <button onClick={() => setGroup('etap3-4')} style={btnAccent}>
                            pokaż etapy 3–4 ({inBuild})
                          </button>
                        )}
                        {group !== 'wszystkie' && (
                          <button onClick={() => setGroup('wszystkie')} style={btnGhost}>pokaż wszystkie</button>
                        )}
                        {tokenFilter && (
                          <button onClick={() => onClearToken && onClearToken()} style={btnGhost}>wyczyść filtr tokenu</button>
                        )}
                      </span>
                    </div>
                  )}
                </td>
              </tr>
            )}
            {filtered.map(o => (
              <Row key={o.id} o={o} selected={selectedId === o.id} onSelect={onSelect} />
            ))}
          </tbody>
        </table>
      </div>

      {/* stopka: skad dane + skrot do pelnego widoku (R2 = drawer) */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px', borderTop: `1px solid ${C.line2}`, color: C.dim, fontSize: 10, fontFamily: MONO }}>
        <span>klik wiersza = rozbicie w panelu po prawej</span>
        {onOpenFull && (
          <button onClick={() => onOpenFull && onOpenFull()} style={btnGhost}>
            pełny widok obserwacji →
          </button>
        )}
      </div>
    </div>
  )
}

const selStyle = {
  background: C.panel2, color: C.txt, border: `1px solid ${C.line}`, borderRadius: 4,
  fontSize: 11, padding: '2px 4px', fontFamily: MONO,
}
const btnAccent = {
  background: 'rgba(88,166,255,0.15)', color: C.accent, border: `1px solid ${C.accent}`,
  borderRadius: 4, fontSize: 11, padding: '2px 8px', cursor: 'pointer', fontFamily: MONO,
}
const btnGhost = {
  background: 'transparent', color: C.dim, border: `1px solid ${C.line}`,
  borderRadius: 4, fontSize: 11, padding: '2px 8px', cursor: 'pointer', fontFamily: MONO,
}

export default StructureFeed
