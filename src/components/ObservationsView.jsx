/**
 * ObservationsView.jsx — sekcja "Obserwacje" jako PIERWSZY ekran screenera.
 *
 * SPEC-OBSERWACJE-FEED §6 (UI) + §5 (etykiety) + decyzja PM 25.11:
 *   "sekcja obserwacji jako PIERWSZY ekran screenera — nad makro i scoringiem".
 *
 * Zasady nienaruszalne (§7):
 *  - obserwacja ≠ rekomendacja (etykieta widoczna zawsze, kazdy wiersz ma "brakuje:")
 *  - komentarz NIE zmienia liczb (poziomy zostaja takie, jak policzyl silnik)
 *  - lista filtruje uwage, nie uniwersum
 *  - zero alertow Telegram z tej sekcji
 *
 * Technicznie:
 *  - API: SAME-ORIGIN przez nginx (:3000/api/* -> :54450). Zero CORS.
 *    (przy lokalnym dev bez proxy -> fallback na :54450)
 *  - filtrowanie etapow/wynikow po stronie klienta (backend zna tylko stage = X),
 *    dane i liczniki wciaz z API (nie z pamieci)
 *  - rozwijanie wiersza "w miejscu" — bez przelaczania widoku
 */
import { useState, useEffect, useCallback, useMemo, forwardRef, useImperativeHandle, useRef, memo } from 'react'
import SetupView from './SetupView'
import SideChartPanel from './SideChartPanel'
import { PLAN_STATE_COLOR, fmtPrice } from './PlanChart'
import {
  apiUrl, OBS_TAGS, TAG_LABEL, KIND_LABEL, OUTCOME_LABEL, OUTCOME_COLOR,
  STATUS_LABEL, STATUS_COLOR, fmtTs, fmtTime, fmtNum, fmtCtxValue, missingList,
} from './obsLabels'
// Karta t_94f98662: badge widoczności niskiego score_final (etykieta, NIE filtr).
import { lowScoreBadge } from './lowScoreBadge'


// grupy etapow (SPEC: 3-4 struktura, 5-6 propozycja)
const GROUPS = [
  { id: 'wszystkie', label: 'wszystkie' },
  { id: 'propozycje', label: 'propozycje (etap 5–6)' },
  { id: 'struktury', label: 'struktury (etap 3–4)' },
]

const STATUS_GROUPS = [
  { id: 'wszystkie', label: 'wszystkie' },
  { id: 'nowe', label: 'nowe' },
  { id: 'do_rozliczenia', label: 'do rozliczenia' },
  { id: 'podglad', label: 'podgląd (plany)' },
  { id: 'rozliczone', label: 'rozliczone' },
  // karta t_d18c64a4: plan silnika odrzucony (osobna sekcja, nie ukrycie)
  { id: 'anulowane', label: 'anulowane (plan się zmienił)' },
]

const SORTS = [
  { id: 'najnowsze', label: 'najnowsze' },
  { id: 'score_final', label: 'score (po karach) ↓' },
  { id: 'score_q', label: 'score_q ↓' },
  { id: 'blisko_wejscia', label: 'bliskość wejścia (etap 6→3)' },
]

// SPEC §6 (dopelnione 26.11) — filtry kind / stage / score_q / tylko skomentowane
const KINDS = [
  { id: '', label: 'wszystkie' },
  { id: 'struktura', label: 'struktura' },
  { id: 'propozycja', label: 'propozycja' },
  { id: 'alert', label: 'alert (T2)' },
  { id: 'plan', label: 'plan (TOP 10)' },
  { id: 'kontekst', label: 'kontekst' },
  { id: 'notatka_pm', label: 'notatka PM' },
]
const STAGES = ['', '3', '4', '5', '6']
const MIN_SCORES = ['', '20', '40', '60', '80']

const TFS = ['15m', '30m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d']
const COLS = 15

// ------------------------------------------------------------------ komponent
export const ObservationsView = forwardRef(function ObservationsView({ onTokenClick } = {}, ref) {
  const rootRef = useRef(null)
  // karta t_bc647a5f: wybrany setup => panel boczny z wykresem (Lightweight
  // Charts) z liniami Entry/Trigger, SL, TP1, TP2 i ceną teraz.
  const [chartSetup, setChartSetup] = useState(null)
  useImperativeHandle(ref, () => ({
    // przycisk w nav: przewin do sekcji + rozwin (zadanie: "klik w sekcję przełącza/rozwija widok")
    focusSection: () => {
      setCollapsed(false)
      if (rootRef.current) rootRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' })
    },
    // SPIECIE (t_e71e552f): klik w `obs` w tabeli RYNEK -> filtr na token + przewin
    focusToken: (symbol) => {
      if (!symbol) return
      setCollapsed(false)
      setNote(null)
      setFilters(s => ({ ...s, token: String(symbol) }))
      setTimeout(() => {
        if (rootRef.current) rootRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }, 30)
    },
  }), [])
  const [rows, setRows] = useState([])
  const [counts, setCounts] = useState({ all: 0, nowe: 0, skomentowane: 0, do_rozliczenia: 0 })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [collapsed, setCollapsed] = useState(false)   // klik w naglowek sekcji zwija/rozwija
  const [expanded, setExpanded] = useState(null)      // id obserwacji (rozwiniety wiersz)
  // mirror stanu w ref: openDetail ma być STABILNY (useCallback []), żeby
  // 915 wierszy listy nie re-renderowało się przy każdym otwarciu (C3).
  const expandedRef = useRef(null)
  expandedRef.current = expanded
  const [detail, setDetail] = useState(null)          // pelna obserwacja + komentarze
  const [note, setNote] = useState(null)              // info o automatycznym fallbacku filtra
  const [filters, setFilters] = useState({
    group: 'wszystkie', direction: '', tf: '', statusGroup: 'wszystkie', sort: 'score_final', token: '',
    // SPEC §6/§4 (dopelnione 26.11): kind / stage / min. score_q / tylko skomentowane
    kind: '', stage: '', minScore: '', tylkoSkomentowane: false,
    // C1: wiersze SUPERSEDED (zastapione nowsza obserwacja tej samej trojki
    // token/tf/direction) sa domyslnie ukryte — pokazuje je filtr
    // ?include_superseded=1 (checkbox "pokaż zastąpione").
    showSuperseded: false,
  })
  const [showReport, setShowReport] = useState(false)
  const [report, setReport] = useState(null)
  // karta t_d18c64a4: sekcja "anulowane — plan sie zmienil" — DOMYSLNIE
  // zwinieta; pokazuje fakt + powod, nie chowa wierszy.
  const [showAnulowane, setShowAnulowane] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      // cala baza bez filtrow server-side — filtry etapow/wynikow robimy u klienta
      // C1: SUPERSEDED domyslnie ukryte; checkbox "pokaż zastąpione" wlacza
      // include_superseded=1 (serwer nie odsyla wtedy wierszy zastapionych).
      const sup = filters.showSuperseded ? '&include_superseded=1' : ''
      const res = await fetch(apiUrl(`/observations?limit=1000&widok_domyslny=0${sup}`))
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      let rows = data.rows || []
      // karta t_d18c64a4: wiersze 'anulowana' moga wypasc z okna 1000
      // najnowszych obserwacji. Dociagamy je osobno, zeby sekcja "anulowane"
      // pokazywala PELNY zbior (licznik w naglowku liczy z counts — wiersze
      // musza sie z nim zgadzac, inaczej UI klamie).
      try {
        const resA = await fetch(apiUrl('/observations?status=anulowana&limit=500'))
        if (resA.ok) {
          const da = await resA.json()
          const seen = new Set(rows.map(r => r.id))
          for (const r of (da.rows || [])) {
            if (!seen.has(r.id)) { rows.push(r); seen.add(r.id) }
          }
        }
      } catch { /* sekcja anulowanych zostaje z tego, co przyszlo w oknie */ }
      setRows(rows)
      setCounts(data.counts || {})
    } catch (e) {
      setError('Nie udało się pobrać obserwacji: ' + e.message)
    } finally {
      setLoading(false)
    }
  }, [filters.showSuperseded])

  const loadCounts = useCallback(async () => {
    try {
      const res = await fetch(apiUrl('/observations/counts'))
      if (res.ok) setCounts(await res.json())
    } catch { /* liczniki zostaja z ostatniego stanu */ }
  }, [])

  useEffect(() => {
    load()
    const t = setInterval(() => { load(); loadCounts() }, 60000)
    return () => clearInterval(t)
  }, [load, loadCounts])

  const openDetail = useCallback(async (id) => {
    if (expandedRef.current === id) { setExpanded(null); setDetail(null); return }
    setExpanded(id); setDetail(null)
    try {
      const res = await fetch(apiUrl(`/observations/${id}`))
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j = await res.json()
      if (expandedRef.current === id) setDetail(j)
    } catch (e) {
      setError('Nie udało się pobrać szczegółów: ' + e.message)
    }
  }, [])

  // stabilne handlery (C3): identyczna referencja => memo wiersza nie re-renderuje
  // całej listy 915 pozycji przy otwarciu/zwinięciu wiersza
  const handleToggle = useCallback((id) => { openDetail(id) }, [openDetail])

  const handleCommentSaved = useCallback((id) => {
    loadCounts()
    setRows(prev => prev.map(r => (r.id === id
      ? { ...r, comment_count: (r.comment_count || 0) + 1, status: r.status === 'nowa' ? 'skomentowana' : r.status }
      : r)))
  }, [loadCounts])

  const handleCloseRow = useCallback(() => { setExpanded(null); setDetail(null) }, [])

  // szybka akcja — zmiana statusu W MIEJSCU (bez przeladowania listy)
  const setStatus = useCallback(async (id, status) => {
    try {
      const res = await fetch(apiUrl(`/observations/${id}/status`), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`)
      setRows(prev => prev.map(r => (r.id === id ? { ...r, status } : r)))
      setDetail(prev => (prev && prev.id === id ? { ...prev, status } : prev))
      loadCounts()
    } catch (e) {
      setError('Nie udało się zmienić statusu: ' + e.message)
    }
  }, [loadCounts])

  const loadReport = useCallback(async () => {
    setShowReport(true)
    if (report) return
    try {
      const res = await fetch(apiUrl('/observations/report'))
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setReport(await res.json())
    } catch (e) {
      setError('Nie udało się wygenerować raportu: ' + e.message)
    }
  }, [report])

  const f = (k, v) => { setNote(null); setFilters(s => ({ ...s, [k]: v })) }

  // -------------------------------------------------------------- filtrowanie
  const filtered = useMemo(() => {
    let out = rows.slice()
    const g = filters.group
    if (g === 'propozycje') out = out.filter(o => Number(o.stage) >= 5)
    else if (g === 'struktury') out = out.filter(o => Number(o.stage) >= 3 && Number(o.stage) <= 4)
    if (filters.direction) out = out.filter(o => o.direction === filters.direction)
    if (filters.tf) out = out.filter(o => o.tf === filters.tf)
    // SPEC §6: kind / stage / score_q / tylko skomentowane
    if (filters.kind) out = out.filter(o => String(o.kind || '') === filters.kind)
    if (filters.stage !== '' && filters.stage !== undefined && filters.stage !== null) {
      out = out.filter(o => Number(o.stage) === Number(filters.stage))
    }
    if (filters.minScore !== '' && filters.minScore !== undefined) {
      const ms = Number(filters.minScore)
      out = out.filter(o => Number(o.score_final ?? o.score_q ?? 0) >= ms)
    }
    if (filters.tylkoSkomentowane) out = out.filter(o => Number(o.comment_count || 0) > 0)
    // SPIECIE: filtr na token ustawiany klikiem w kolumne `obs` tabeli RYNEK
    if (filters.token) out = out.filter(o => String(o.token) === String(filters.token))
    const sg = filters.statusGroup
    // karta t_d18c64a4: obserwacja z `obs_status='anulowana'` (plan silnika
    // odrzucony) NIE wchodzi na liste aktywna — ma wlasna zwijana sekcje pod
    // tabela. Gdy PM wybierze status "anulowane", lista pokazuje wlasnie je.
    if (sg === 'anulowane') {
      out = out.filter(o => o.obs_status === 'anulowana')
    } else {
      out = out.filter(o => o.obs_status !== 'anulowana')
    }
    if (sg === 'nowe') out = out.filter(o => o.status === 'nowa')
    else if (sg === 'podglad') out = out.filter(o => o.obs_status === 'podglad')
    else if (sg === 'do_rozliczenia') {
      // karta t_57cc50d2: `kind='plan'` (obs_status='podglad') nie czeka na
      // rozliczenie — inaczej wisialby w tej grupie bez konca
      out = out.filter(o => o.obs_status === 'podglad' ? false : !o.outcome)
    } else if (sg === 'rozliczone') out = out.filter(o => !!o.outcome)

    const sort = filters.sort
    if (sort === 'score_final') {
      out.sort((a, b) => (b.score_final ?? b.score_q ?? 0) - (a.score_final ?? a.score_q ?? 0) || b.ts - a.ts)
    } else if (sort === 'score_q') out.sort((a, b) => (b.score_q || 0) - (a.score_q || 0) || b.ts - a.ts)
    else if (sort === 'blisko_wejscia') out.sort((a, b) => (b.stage || 0) - (a.stage || 0) || b.ts - a.ts)
    else out.sort((a, b) => b.ts - a.ts)
    return out
  }, [rows, filters])

  // karta t_d18c64a4: wiersze 'anulowana' — plan silnika odrzucony.
  // Pokazujemy je w osobnej zwijanej sekcji (z powodem z obs_outcome_log),
  // bo zasada PM: pokazywac prawde, nie chowac jej.
  const anulowane = useMemo(
    () => rows.filter(o => o.obs_status === 'anulowana'),
    [rows])

  // ZASADA PM (25.11 + 26.11): filtr etapow jest opcjonalny i reczny — nic nie znika
  // samo z siebie i NIE przelaczamy go po cichu. Gdy w filtrze nie ma setupow 5–6,
  // pusty stan mowi CO JEST (struktury w budowie + najblizej wejscia), a nie czego brak.

  const tfsInUse = useMemo(() => {
    const set = new Set(rows.map(o => o.tf).filter(Boolean))
    return TFS.filter(t => set.has(t))
  }, [rows])

  return (
    <div style={S.wrap} ref={rootRef} id="sekcja-obserwacje">
      {/* ---------------- naglowek sekcji (klik = zwin/rozwin) ---------------- */}
      <div
        style={{ ...S.header, cursor: 'pointer', userSelect: 'none' }}
        onClick={() => setCollapsed(c => !c)}
        title="Klik: zwiń / rozwiń sekcję OBSERWACJE"
      >
        <div style={S.headerLeft}>
          <span style={S.title}>👁 OBSERWACJE</span>
          <span style={S.badge}>obserwacja ≠ rekomendacja</span>
        </div>
        <div style={S.counters}>
          <span style={{ ...S.counter, color: '#e6edf3' }}>w bazie: <b>{counts.all ?? 0}</b></span>
          <span style={{ ...S.counter, color: '#58a6ff' }}>nowe: <b>{counts.nowe ?? 0}</b></span>
          <span style={{ ...S.counter, color: '#ffa657' }}>do rozliczenia: <b>{counts.do_rozliczenia ?? 0}</b></span>
          <span style={{ ...S.counter, color: '#d29922' }}>skomentowane: <b>{counts.skomentowane ?? 0}</b></span>
          {/* karta t_d18c64a4: anulowane (plan silnika odrzucony) — licznik
              widoczny w naglowku, wiersze w zwijanej sekcji pod tabela */}
          <span style={{ ...S.counter, color: '#d2a8ff' }}
            title="obserwacje anulowane, bo plan silnika je odrzucił (widoczne w sekcji pod listą)">
            anulowane: <b>{counts.anulowana ?? anulowane.length}</b>
          </span>
          <span style={{ ...S.counter, color: '#8b949e' }}>na liście: <b>{filtered.length}</b></span>
        </div>
        <div style={{ display: 'flex', gap: '8px' }} onClick={e => e.stopPropagation()}>
          <button style={S.btn} onClick={load} disabled={loading}>↻ Odśwież</button>
          <button style={S.btn} onClick={loadReport}>📊 Raport kalibracyjny</button>
          <span style={S.chevron}>{collapsed ? '▼' : '▲'}</span>
        </div>
      </div>

      {!collapsed && (
        <>
          {error && <div style={S.error}>{error}</div>}
          {note && <div style={S.note}>{note}</div>}

          {/* ---------------- filtry ---------------- */}
          <div style={S.filters}>
            <div style={S.fGroup}>
              {GROUPS.map(g => (
                <button key={g.id}
                  style={{ ...S.chip, ...(filters.group === g.id ? S.chipActive : {}) }}
                  onClick={() => f('group', g.id)}>{g.label}</button>
              ))}
            </div>
            {filters.token && (
              <button style={{ ...S.chip, background: '#7c3aed', color: '#fff', borderColor: '#7c3aed' }}
                title="Klik: wyczysc filtr tokenu"
                onClick={() => f('token', '')}>token: {filters.token} ✕</button>
            )}
            <label style={S.fLabel}>kierunek
              <select style={S.select} value={filters.direction} onChange={e => f('direction', e.target.value)}>
                <option value="">wszystkie</option>
                <option value="LONG">LONG</option>
                <option value="SHORT">SHORT</option>
              </select>
            </label>
            <label style={S.fLabel}>tf
              <select style={S.select} value={filters.tf} onChange={e => f('tf', e.target.value)}>
                <option value="">wszystkie</option>
                {tfsInUse.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
            <label style={S.fLabel}>status
              <select style={S.select} value={filters.statusGroup} onChange={e => f('statusGroup', e.target.value)}>
                {STATUS_GROUPS.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
            <label style={S.fLabel}>rodzaj
              <select style={S.select} value={filters.kind} onChange={e => f('kind', e.target.value)}>
                {KINDS.map(k => <option key={k.id || 'all'} value={k.id}>{k.label}</option>)}
              </select>
            </label>
            <label style={S.fLabel}>etap
              <select style={S.select} value={filters.stage} onChange={e => f('stage', e.target.value)}>
                {STAGES.map(s => <option key={s || 'all'} value={s}>{s === '' ? 'wszystkie' : s}</option>)}
              </select>
            </label>
            <label style={S.fLabel}>score ≥
              <select style={S.select} value={filters.minScore} onChange={e => f('minScore', e.target.value)}>
                {MIN_SCORES.map(s => <option key={s || 'all'} value={s}>{s === '' ? 'wszystkie' : s}</option>)}
              </select>
            </label>
            <button
              style={{ ...S.chip, ...(filters.tylkoSkomentowane ? S.chipActive : {}) }}
              title="Pokaż tylko obserwacje z komentarzem PM"
              onClick={() => f('tylkoSkomentowane', !filters.tylkoSkomentowane)}
            >tylko skomentowane {filters.tylkoSkomentowane ? '✓' : ''}</button>
            <button
              style={{ ...S.chip, ...(filters.showSuperseded ? S.chipActive : {}) }}
              title="Pokaż wiersze zastąpione nowszą obserwacją tej samej trójki (token, tf, kierunek) — domyślnie ukryte"
              onClick={() => f('showSuperseded', !filters.showSuperseded)}
            >pokaż zastąpione {filters.showSuperseded ? '✓' : ''}</button>
            <label style={S.fLabel}>sortowanie
              <select style={S.select} value={filters.sort} onChange={e => f('sort', e.target.value)}>
                {SORTS.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
            <span style={S.hint}>klik w wiersz = rozwiń w miejscu · klik w nagłówek = zwiń sekcję</span>
          </div>

          {/* ---------------- raport ---------------- */}
          {showReport && (
            <ReportPanel report={report} onClose={() => setShowReport(false)} />
          )}

          {/* ---------------- lista ---------------- */}
          <div style={{ ...S.tableWrap,
            maxHeight: expanded != null ? 'min(88vh, 1400px)' : S.tableWrap.maxHeight }}>
            <table style={S.table}>
              <thead>
                <tr>
                  <th style={S.th}>czas</th>
                  <th style={S.th}>token</th>
                  <th style={S.th}>kierunek</th>
                  <th style={S.th}>tf</th>
                  <th style={S.th}>etap</th>
                  <th style={S.th}>score</th>
                  <th style={S.th}>ostrzeżenia</th>
                  <th style={S.th}>entry</th>
                  <th style={S.th}>SL</th>
                  <th style={S.th}>TP</th>
                  <th style={S.th}>RR</th>
                  <th style={S.th}>plan</th>
                  <th style={S.th}>wynik</th>
                  <th style={S.th}>komentarze</th>
                  <th style={S.th}></th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 && (
                  <tr><td colSpan={COLS} style={{ ...S.td, textAlign: 'center', padding: '24px', color: '#8b949e' }}>
                    {loading ? 'Ładowanie…' : emptyMessage(rows, filters)}
                  </td></tr>
                )}
                {filtered.map(o => (
                  <ObsRow key={o.id} o={o} expanded={expanded === o.id}
                    onToggle={handleToggle}
                    detail={detail && detail.id === o.id ? detail : null}
                    allRows={rows}
                    onStatus={setStatus}
                    onCommentSaved={handleCommentSaved}
                    onClose={handleCloseRow}
                    onTokenClick={onTokenClick}
                    onSetupSelect={setChartSetup} />
                ))}
              </tbody>
            </table>
          </div>

          {/* ---------------- anulowane (plan się zmienił) ----------------
              karta t_d18c64a4: obserwacja, której plan silnik odrzucił, znika
              z listy AKTYWNYCH, ale NIE jest ukrywana — leży tutaj z powodem
              (note z obs_outcome_log). Domyślnie zwinięta, licznik w nazwie. */}
          {anulowane.length > 0 && (
            <div style={{ ...S.tableWrap, marginTop: '10px', borderColor: '#3d2b52' }}>
              <div
                role="button"
                data-testid="obs-anulowane-toggle"
                title="Klik: zwiń / rozwiń listę obserwacji anulowanych (plan silnika je odrzucił)"
                onClick={() => setShowAnulowane(v => !v)}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  gap: '10px', padding: '8px 10px', cursor: 'pointer',
                  userSelect: 'none', background: 'rgba(210,168,255,0.08)',
                }}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ color: '#d2a8ff', fontWeight: 700, fontSize: '13px' }}>
                    {showAnulowane ? '▼' : '▶'} anulowane — plan się zmienił ({anulowane.length})
                  </span>
                  <span style={{ ...S.badge, borderColor: '#6e5494', color: '#d2a8ff' }}>
                    plan odrzucony przez silnik · powód widoczny w wierszu
                  </span>
                </span>
                <span style={S.hint}>{showAnulowane ? 'klik: zwiń' : 'klik: rozwiń'}</span>
              </div>
              {showAnulowane && (
                <table style={S.table}>
                  <thead>
                    <tr>
                      <th style={S.th}>czas</th>
                      <th style={S.th}>token</th>
                      <th style={S.th}>kierunek</th>
                      <th style={S.th}>tf</th>
                      <th style={S.th}>etap</th>
                      <th style={S.th}>score</th>
                      <th style={S.th}>powód anulowania (plan silnika)</th>
                      <th style={S.th}>wynik</th>
                      <th style={S.th}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {anulowane.map(o => (
                      <AnulowanaRow key={o.id} o={o}
                        expanded={expanded === o.id}
                        onToggle={handleToggle}
                        detail={detail && detail.id === o.id ? detail : null}
                        allRows={rows}
                        onStatus={setStatus}
                        onCommentSaved={handleCommentSaved}
                        onClose={handleCloseRow}
                        onTokenClick={onTokenClick}
                        onSetupSelect={setChartSetup} />
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </>
      )}

      {/* panel boczny — wykres wybranego setupu (karta t_bc647a5f):
          świece z data.json + linie Entry/Trigger, SL, TP1, TP2, cena teraz */}
      {chartSetup ? (
        <SideChartPanel setup={chartSetup} onClose={() => setChartSetup(null)} />
      ) : null}
    </div>
  )
})

// ─────────────────────────── pusty stan: CO JEST, nie czego brak ───────────
// Decyzja PM (25.11): gdy filtr `propozycje` = 0 -> pokaz 3–4 jako "w budowie"
// + najblizej wejscia. Zero zdania "brak obserwacji w bazie".
function emptyMessage(rows, filters) {
  const inBuild = rows.filter(o => Number(o.stage) === 3 || Number(o.stage) === 4)
  const near = inBuild.slice().sort((a, b) =>
    ((b.score_final ?? b.score_q ?? 0) - (a.score_final ?? a.score_q ?? 0)) || (b.ts - a.ts))[0]
  const g = filters.group || 'wszystkie'
  if (g === 'propozycje') {
    let msg = 'Brak gotowych setupów (etap 5–6).'
    if (inBuild.length) {
      msg += ` W budowie: ${inBuild.length} struktur`
      if (near) msg += ` — najbliżej wejścia: ${near.token} (etap ${near.stage}, score ${near.score_final ?? near.score_q ?? '—'})`
      msg += '.'
    } else {
      msg += ' Brak struktur 3–4 w bazie.'
    }
    return msg
  }
  if (g === 'struktury') {
    return inBuild.length
      ? `Struktury 3–4: ${inBuild.length}${near ? ` — najbliżej wejścia: ${near.token} (etap ${near.stage}, score ${near.score_final ?? near.score_q ?? '—'})` : ''}.`
      : 'Brak struktur 3–4 w bazie.'
  }
  return `Brak obserwacji w tym filtrze — w bazie jest ${rows.length} obserwacji (zmień filtr lub wyczyść token).`
}

// ------------------------------------------------------------------ wiersz
/**
 * Wiersz obserwacji -> obiekt setupu dla panelu bocznego (karta t_bc647a5f).
 * Panel dostaje tylko TOŻSAMOŚĆ setupu (id/token/tf/kierunek) + kilka pól do
 * nagłówka; świece i poziomy przychodzą z API (`/api/v1/obs/:id/chart`).
 */
function obsToSetup(o) {
  const ctx = (o && o.context_json) || {}
  return {
    id: o.id, token: o.token, tf: o.tf, direction: o.direction,
    engine: ctx.engine || null,
    state: o.plan_state || ctx.plan_state || null,
    score: o.score_final ?? o.score_q ?? null,
    rr: ctx.rr ?? ctx.rr_entry ?? null,
  }
}

// React.memo: przy otwarciu/zwinięciu wiersza renderuje się TYLKO ten jeden
// wiersz (plus jego panel). Bez memo przy każdym kliku re-renderowało się
// 915 <tr> i lista 807–915 pozycji zamulała (C3).
const ObsRow = memo(function ObsRow({ o, expanded, onToggle, detail, allRows, onStatus, onCommentSaved, onClose, onTokenClick, onSetupSelect }) {
  const ctx = o.context_json || {}
  const dirColor = o.direction === 'LONG' ? '#7ee787' : '#ff7b72'
  const missing = missingList(ctx)
  const missingText = missing === null
    ? 'brak danych'
    : (missing.length ? missing.join(' · ') : 'brak — struktura kompletna')
  const stageColor = o.stage >= 5 ? '#7ee787' : o.stage >= 3 ? '#d29922' : '#8b949e'
  const planState = (ctx.plan_state || '').toUpperCase() || null
  const planColor = PLAN_STATE_COLOR[planState] || '#6e7681'
  // C2: rozliczona obserwacja -> plan_state to ARCHIWUM (stan z momentu
  // rozliczenia), a wynik (tp/sl/invalidacja + R) jest kolumna obok.
  const settled = !!o.outcome
  const planTitle = o.kind === 'plan'
    // karta t_57cc50d2: wiersz podgladowy — stan planu z plan_log (WAIT->CZEKA),
    // bez rozliczania; w tooltipie ranking i powod
    ? `plan_log TOP 10 · miejsce ${ctx.rank_position ?? '—'} · plan_score ${fmtNum(ctx.plan_score, 2)}`
      + ` · RR ${ctx.rr_best ?? '—'}${ctx.plan_reason ? ' · ' + ctx.plan_reason : ''}`
    : settled
      ? `ARCHIWUM (stan z momentu rozliczenia)${o.plan_calc_ts ? ' · policzony ' + fmtTime(o.plan_calc_ts) : ''}`
      + `${ctx.entry_limit != null ? ' · limit wejścia ' + fmtPrice(ctx.entry_limit) : ''}`
      + `${ctx.rr_entry != null ? ' · RR od limitu ' + fmtNum(ctx.rr_entry, 2) : ''}`
      + `${o.plan_reason ? ' · ' + o.plan_reason : ''}`
    : `RR od triggera: ${fmtCtxValue(ctx.rr_at_trigger)}`
      + `${ctx.rr_entry != null ? ' · RR od limitu: ' + fmtNum(ctx.rr_entry, 2) : ''}`
      + ` · warunek: ${ctx.activation_cond || '—'}`
  return (
    <>
      <tr style={{ ...S.tr, cursor: 'pointer', background: expanded ? '#161b22' : 'transparent' }}
        onClick={() => onToggle(o.id)}>
        <td style={S.td}>{fmtTime(o.ts)}</td>
        <td style={{ ...S.td, fontWeight: 'bold' }}>
          {typeof onTokenClick === 'function' ? (
            <button type="button" data-testid={`obs-token-link-${o.id}`}
              onClick={e => { e.stopPropagation(); onTokenClick(o.token) }}
              title={`pokaż ${o.token} w tabeli tokenów`}
              style={{
                background: 'none', border: 0, padding: 0, cursor: 'pointer',
                color: '#58a6ff', font: 'inherit', fontWeight: 'bold',
                textDecoration: 'underline dotted',
              }}>{o.token}</button>
          ) : o.token}
        </td>
        <td style={{ ...S.td, color: dirColor, fontWeight: '600' }}>{o.direction}</td>
        <td style={S.td}>{o.tf}</td>
        <td style={{ ...S.td, color: stageColor }} title={KIND_LABEL[o.kind] || o.kind}>
          {o.stage ?? '—'}/6 <span style={{ color: '#6e7681', fontSize: '10px' }}>{KIND_LABEL[o.kind] || o.kind}</span>
          {o.kind === 'plan' && (
            <span
              data-testid={`obs-plan-rank-${o.id}`}
              title={`plan_log TOP 10 — miejsce ${ctx.rank_position ?? '—'} · plan_score ${ctx.plan_score ?? '—'} · RR ${ctx.rr_best ?? '—'}`}
              style={{
                marginLeft: 6, fontSize: '10px', fontWeight: 'bold',
                color: '#a371f7', border: '1px solid #a371f7', borderRadius: '10px',
                padding: '0 6px', whiteSpace: 'nowrap',
              }}
            >podgląd #{ctx.rank_position ?? '—'} · {fmtNum(ctx.plan_score, 1)}</span>
          )}
        </td>
        <td style={{ ...S.td, fontWeight: 'bold', color: (o.score_penalty_total > 0 ? '#d29922' : '#e6edf3') }}
          title={o.kind === 'plan'
            ? `plan_score (ranking plan_log) ${ctx.plan_score ?? '—'} · score po karach ${o.score_final ?? '—'}`
            : (o.score_penalty_total > 0
              ? `score bazowy ${o.score_base} − kary ${o.score_penalty_total} = ${o.score_final}`
              : `score ${o.score_final ?? o.score_q}`)}>
          {o.kind === 'plan'
            ? (ctx.plan_score !== null && ctx.plan_score !== undefined ? fmtNum(ctx.plan_score, 2) : (o.score_q ?? '—'))
            : (o.score_final ?? o.score_q ?? '—')}
          {/* Karta t_94f98662: ETYKIETA widoczności (NIE filtr — wiersz zostaje).
              Alert z score_final < 45 (tier z triage) dostaje badge, żeby PM
              widział niski score PRZED kliknięciem. */}
          {lowScoreBadge(o) && o.kind !== 'plan' ? (
            <span data-testid={`obs-low-score-${o.id}`}
              title={lowScoreBadge(o).title}
              style={{
                marginLeft: 6, fontSize: '10px', fontWeight: 'bold', whiteSpace: 'nowrap',
                color: '#ff7b72', border: '1px solid rgba(255,123,114,0.6)',
                background: 'rgba(255,123,114,0.12)', borderRadius: '10px', padding: '0 6px',
              }}>⚠ {lowScoreBadge(o).text}</span>
          ) : null}
        </td>
        <td style={{ ...S.td, maxWidth: '340px' }}>
          {Array.isArray(o.warnings) && o.warnings.length > 0
            ? o.warnings.map((w, i) => (
              <span key={i} style={{
                display: 'inline-block', marginRight: '4px', marginBottom: '2px',
                padding: '1px 6px', borderRadius: '8px', fontSize: '10px',
                background: 'rgba(210,153,34,0.15)', color: '#d29922',
                border: '1px solid rgba(210,153,34,0.35)',
              }}>⚠ {w}</span>
            ))
            : <span style={{ color: '#6e7681', fontSize: '10px' }}>—</span>}
        </td>
        <td style={S.td}>{fmtCtxValue(ctx.entry)}</td>
        <td style={S.td}>{fmtCtxValue(ctx.sl)}</td>
        <td style={S.td}>{fmtCtxValue(ctx.tp)}</td>
        <td style={S.td}>{ctx.rr !== null && ctx.rr !== undefined ? fmtNum(ctx.rr, 2) : '—'}</td>
        <td style={S.td}>
          {planState ? (
            <span
              title={planTitle}
              style={{
                color: planColor, border: `1px solid ${planColor}`, borderRadius: '10px',
                padding: '1px 7px', fontSize: '10px', fontWeight: 'bold', whiteSpace: 'nowrap',
                opacity: settled ? 0.65 : 1,   // C2: archiwum przygaszone
              }}
            >
              {planState}
              {!settled && ctx.entry_trigger != null ? ` ${fmtPrice(ctx.entry_trigger)}` : ''}
            </span>
          ) : <span style={{ color: '#6e7681' }}>—</span>}
        </td>
        <td style={S.td}>
          {o.outcome
            ? <span style={{ color: OUTCOME_COLOR[o.outcome] || '#8b949e', fontWeight: '600' }}>
                {OUTCOME_LABEL[o.outcome] || o.outcome}
                {o.outcome_r !== null && o.outcome_r !== undefined ? ` (${fmtNum(o.outcome_r, 2)}R)` : ''}
              </span>
            : <span style={{ color: '#6e7681' }}>—</span>}
        </td>
        <td style={S.td}>💬 {o.comment_count || 0}</td>
        <td style={S.td}>
          {typeof onSetupSelect === 'function' ? (
            <button type="button" data-testid={`obs-chart-btn-${o.id}`}
              onClick={e => { e.stopPropagation(); onSetupSelect(obsToSetup(o)) }}
              title={`wykres ${o.token} ${o.tf} z poziomami Entry/SL/TP (panel boczny)`}
              style={{
                background: 'none', border: '1px solid #30363d', borderRadius: '4px',
                color: '#58a6ff', cursor: 'pointer', fontSize: '10px',
                padding: '0 4px', marginRight: '4px', lineHeight: '14px',
              }}>📈</button>
          ) : null}
          {expanded ? '▲' : '▼'}
        </td>
      </tr>
      {expanded && (
        <tr><td colSpan={COLS} style={S.expandedCell}>
          {/* WIDOK SETUPU (karta t_62ec8d6b): geometria + kontekst + poziomy
              + płynność + historia + ocena PM na jednym ekranie, w miejscu wiersza. */}
          <SetupView
            o={o}
            detail={detail}
            allRows={allRows}
            onStatus={onStatus}
            onCommentSaved={() => onCommentSaved(o.id)}
            onClose={onClose}
            onTokenClick={onTokenClick}
          />
        </td></tr>
      )}
    </>
  )
})

// ------------------------------------------------------- wiersz ANULOWANA
// Karta t_d18c64a4: obserwacja, ktorej plan silnik odrzucil. Wiersz pokazuje
// POWOD (note z obs_outcome_log / plan_reason) — nie ukrywamy faktu ani
// przyczyny. Klik rozwija ten sam SetupView co lista aktywna (pelna historia
// zostaje: status PM, komentarze, geometria z context_json).
const AnulowanaRow = memo(function AnulowanaRow({ o, expanded, onToggle, detail, allRows, onStatus, onCommentSaved, onClose, onTokenClick, onSetupSelect }) {
  const dirColor = o.direction === 'LONG' ? '#7ee787' : '#ff7b72'
  const reason = o.outcome_note || o.plan_reason_now || o.plan_reason || 'brak powodu w obs_outcome_log'
  const when = o.outcome_ts ? fmtTime(o.outcome_ts) : null
  return (
    <>
      <tr style={{ ...S.tr, cursor: 'pointer', background: expanded ? '#161b22' : 'transparent' }}
        onClick={() => onToggle(o.id)} data-testid={`obs-anulowana-${o.id}`}>
        <td style={S.td}>{fmtTime(o.ts)}</td>
        <td style={{ ...S.td, fontWeight: 'bold' }}>
          {typeof onTokenClick === 'function' ? (
            <button type="button"
              onClick={e => { e.stopPropagation(); onTokenClick(o.token) }}
              title={`pokaż ${o.token} w tabeli tokenów`}
              style={{
                background: 'none', border: 0, padding: 0, cursor: 'pointer',
                color: '#58a6ff', font: 'inherit', fontWeight: 'bold',
                textDecoration: 'underline dotted',
              }}>{o.token}</button>
          ) : o.token}
        </td>
        <td style={{ ...S.td, color: dirColor, fontWeight: '600' }}>{o.direction}</td>
        <td style={S.td}>{o.tf}</td>
        <td style={S.td}>{o.stage ?? '—'}/6</td>
        <td style={{ ...S.td, fontWeight: 'bold' }}>{o.score_final ?? o.score_q ?? '—'}</td>
        <td style={{ ...S.td, maxWidth: '520px', color: '#d2a8ff' }} title={reason}>
          {reason}
          {when && <span style={{ color: '#6e7681', fontSize: '10px' }}> · {when}</span>}
        </td>
        <td style={{ ...S.td, color: OUTCOME_COLOR[o.outcome] || '#8b949e', fontWeight: '600' }}>
          {OUTCOME_LABEL[o.outcome] || o.outcome || '—'}
        </td>
        <td style={S.td}>
          {typeof onSetupSelect === 'function' ? (
            <button type="button" data-testid={`obs-chart-btn-anul-${o.id}`}
              onClick={e => { e.stopPropagation(); onSetupSelect(obsToSetup(o)) }}
              title={`wykres ${o.token} ${o.tf} z poziomami Entry/SL/TP (panel boczny)`}
              style={{
                background: 'none', border: '1px solid #30363d', borderRadius: '4px',
                color: '#58a6ff', cursor: 'pointer', fontSize: '10px',
                padding: '0 4px', marginRight: '4px', lineHeight: '14px',
              }}>📈</button>
          ) : null}
          {expanded ? '▲' : '▼'}
        </td>
      </tr>
      {expanded && (
        <tr><td colSpan={9} style={S.expandedCell}>
          <SetupView
            o={o}
            detail={detail}
            allRows={allRows}
            onStatus={onStatus}
            onCommentSaved={() => onCommentSaved(o.id)}
            onClose={onClose}
            onTokenClick={onTokenClick}
          />
        </td></tr>
      )}
    </>
  )
})

// ------------------------------------------------------------------ raport
function ReportPanel({ report, onClose }) {
  const b = (x) => x || {}
  const line = (k, v) => (
    <tr key={k}>
      <td style={S.td}>{k}</td>
      <td style={S.td}>{b(v).n ?? 0}</td>
      <td style={S.td}>{b(v).tp ?? 0}</td>
      <td style={S.td}>{b(v).sl ?? 0}</td>
      <td style={S.td}>{b(v).invalidacja ?? 0}</td>
      <td style={S.td}>{b(v).wygasla_ttl ?? 0}</td>
      <td style={S.td}>{b(v).nierozstrzygnieta ?? 0}</td>
      <td style={S.td}>{b(v).wr ?? '—'}</td>
      <td style={S.td}>{b(v).pf ?? '—'}</td>
    </tr>
  )
  return (
    <div style={S.reportPanel}>
      <div style={S.detailHeader}>
        <span style={S.detailTitle}>📊 Raport kalibracyjny (z realnych danych)</span>
        <span style={{ flex: 1 }} />
        <button style={S.btnSmall} onClick={onClose}>✕ zamknij</button>
      </div>
      {!report ? <div style={{ padding: '16px', color: '#8b949e' }}>Generowanie…</div> : (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
          <div style={S.card}>
            <div style={S.cardTitle}>Trafność per etap</div>
            <table style={S.table}>
              <thead><tr><th style={S.th}>etap</th><th style={S.th}>n</th><th style={S.th}>tp</th><th style={S.th}>sl</th>
                <th style={S.th}>inval</th><th style={S.th}>ttl</th><th style={S.th}>nieroz</th><th style={S.th}>WR%</th><th style={S.th}>PF</th></tr></thead>
              <tbody>{['3', '4', '5', '6'].map(k => line('etap ' + k, (report.by_stage || {})[k]))}</tbody>
            </table>
            <div style={{ fontSize: '10px', color: '#6e7681', marginTop: '4px' }}>
              Etap 3–4 = struktura (zaproszenie do obserwacji), 5–6 = propozycja setupu z poziomami.
            </div>
          </div>
          <div style={S.card}>
            <div style={S.cardTitle}>Trafność per wariant wejścia</div>
            <table style={S.table}>
              <thead><tr><th style={S.th}>wariant wejścia</th><th style={S.th}>n</th><th style={S.th}>tp</th><th style={S.th}>sl</th>
                <th style={S.th}>inval</th><th style={S.th}>ttl</th><th style={S.th}>nieroz</th><th style={S.th}>WR%</th><th style={S.th}>PF</th></tr></thead>
              <tbody>{Object.entries(report.by_entry_variant || {}).map(([k, v]) => line(k, v))}</tbody>
            </table>
          </div>
          <div style={S.card}>
            <div style={S.cardTitle}>Trafność per wariant</div>
            <table style={S.table}>
              <thead><tr><th style={S.th}>wariant</th><th style={S.th}>n</th><th style={S.th}>tp</th><th style={S.th}>sl</th>
                <th style={S.th}>inval</th><th style={S.th}>ttl</th><th style={S.th}>nieroz</th><th style={S.th}>WR%</th><th style={S.th}>PF</th></tr></thead>
              <tbody>{Object.entries(report.by_variant || {}).map(([k, v]) => line(k, v))}</tbody>
            </table>
          </div>
          <div style={S.card}>
            <div style={S.cardTitle}>Trafność per rodzaj</div>
            <table style={S.table}>
              <thead><tr><th style={S.th}>rodzaj</th><th style={S.th}>n</th><th style={S.th}>tp</th><th style={S.th}>sl</th>
                <th style={S.th}>inval</th><th style={S.th}>ttl</th><th style={S.th}>nieroz</th><th style={S.th}>WR%</th><th style={S.th}>PF</th></tr></thead>
              <tbody>{Object.entries(report.by_kind || {}).map(([k, v]) => line(k, v))}</tbody>
            </table>
          </div>
          <div style={S.card}>
            <div style={S.cardTitle}>Trafność per kierunek</div>
            <table style={S.table}>
              <thead><tr><th style={S.th}>kierunek</th><th style={S.th}>n</th><th style={S.th}>tp</th><th style={S.th}>sl</th>
                <th style={S.th}>inval</th><th style={S.th}>ttl</th><th style={S.th}>nieroz</th><th style={S.th}>WR%</th><th style={S.th}>PF</th></tr></thead>
              <tbody>{Object.entries(report.by_direction || {}).map(([k, v]) => line(k, v))}</tbody>
            </table>
          </div>
          <div style={{ ...S.card, gridColumn: '1 / -1' }}>
            <div style={S.cardTitle}>Co PM uważa (tags) vs co rynek zrobił (outcome)</div>
            {(report.tags_vs_outcome || []).length === 0
              ? <div style={{ color: '#6e7681', fontSize: '12px' }}>Brak komentarzy z etykietami.</div>
              : (
                <table style={S.table}>
                  <thead><tr><th style={S.th}>etykieta PM</th><th style={S.th}>wynik</th><th style={S.th}>n</th></tr></thead>
                  <tbody>{report.tags_vs_outcome.map((r, i) => (
                    <tr key={i}><td style={S.td}>{TAG_LABEL[r.tag] || r.tag}</td>
                      <td style={S.td}>{OUTCOME_LABEL[r.outcome] || r.outcome}</td>
                      <td style={S.td}>{r.n}</td></tr>
                  ))}</tbody>
                </table>
              )}
          </div>
        </div>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ style
const S = {
  wrap: { padding: '8px 16px 12px', color: '#c9d1d9', fontSize: '13px', borderBottom: '1px solid #30363d', background: '#010409' },
  header: { display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap', marginBottom: '8px', padding: '4px 0' },
  headerLeft: { display: 'flex', alignItems: 'center', gap: '8px' },
  title: { fontSize: '16px', fontWeight: 'bold', color: '#e6edf3', letterSpacing: '0.5px' },
  badge: { fontSize: '10px', color: '#ffa657', border: '1px solid #ffa657', borderRadius: '10px', padding: '1px 8px' },
  counters: { display: 'flex', gap: '12px', fontSize: '12px' },
  counter: { whiteSpace: 'nowrap' },
  chevron: { color: '#8b949e', fontSize: '13px', padding: '2px 6px' },
  btn: { background: '#21262d', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '6px', padding: '4px 10px', cursor: 'pointer', fontSize: '12px' },
  btnSmall: { background: '#21262d', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '6px', padding: '3px 8px', cursor: 'pointer', fontSize: '11px', marginRight: '4px' },
  error: { background: '#3d1418', border: '1px solid #f85149', color: '#ff7b72', padding: '8px 12px', borderRadius: '6px', marginBottom: '8px' },
  note: { background: '#1c1512', border: '1px solid #9e6a03', color: '#ffa657', padding: '6px 12px', borderRadius: '6px', marginBottom: '8px', fontSize: '12px' },
  filters: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: '8px', padding: '6px 8px', background: '#0d1117', border: '1px solid #30363d', borderRadius: '8px' },
  fGroup: { display: 'flex', gap: '4px', alignItems: 'center' },
  chip: { background: '#0d1117', color: '#8b949e', border: '1px solid #30363d', borderRadius: '12px', padding: '3px 10px', fontSize: '11px', cursor: 'pointer' },
  chipActive: { background: '#1f6feb', color: '#fff', borderColor: '#1f6feb' },
  fLabel: { display: 'flex', flexDirection: 'column', fontSize: '10px', color: '#8b949e', gap: '2px' },
  select: { background: '#0d1117', color: '#c9d1d9', border: '1px solid #30363d', borderRadius: '4px', padding: '3px 6px', fontSize: '12px' },
  hint: { color: '#6e7681', fontSize: '10px', alignSelf: 'center' },
  tableWrap: { overflowX: 'auto', border: '1px solid #30363d', borderRadius: '8px', maxHeight: 'min(420px, 30vh)', overflowY: 'auto' },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' },
  th: { background: '#161b22', color: '#8b949e', textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid #30363d', position: 'sticky', top: 0, zIndex: 2, fontWeight: '600' },
  tr: { borderBottom: '1px solid #21262d' },
  td: { padding: '5px 8px', borderBottom: '1px solid #161b22', whiteSpace: 'nowrap' },
  expandedCell: { padding: '0', background: '#0d1117', whiteSpace: 'normal' },
  detailHeader: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px', flexWrap: 'wrap' },
  detailTitle: { fontWeight: 'bold', color: '#e6edf3' },
  card: { background: '#161b22', border: '1px solid #30363d', borderRadius: '8px', padding: '10px' },
  cardTitle: { fontSize: '11px', color: '#8b949e', textTransform: 'uppercase', marginBottom: '8px', letterSpacing: '0.4px' },
  reportPanel: { marginBottom: '12px', border: '1px solid #30363d', borderRadius: '8px', padding: '12px', background: '#0d1117' },
}
