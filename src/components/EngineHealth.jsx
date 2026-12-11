/**
 * EngineHealth.jsx — widok SILNIKI (SPEC §3.4 ZDROWIE, §2 nawigacja).
 *
 * Tabela: silnik · wersja reguł · ostatni przebieg · N otwartych · błędy · MD5
 * (+ cron, notatka przebiegu). Wartość nieznana = "brak danych" (szary),
 * NIGDY "-". Wszystko z GET /api/v1/state — zero logiki silników w UI.
 */
import { useState, useEffect, useCallback } from 'react'
import { C, MONO, MISSING, num, agoMin, Val, Dot, PanelHead, STATUS_COLOR } from './ui-kit'

// ── SPEC B/C (29.11.2026): formatowanie planu dwustronnego ──────────────────
// Docelowy zapis w wierszu: `WAIT_UPPER 60 204 → TP 61 300 (rr 1,8)` — separator
// tysięcy spacja, przecinek dziesiętny (pl-PL), zero wymyślonych wartości.
const MISSING_SHORT = '—'

function px(v) {
  if (v === null || v === undefined || v === '') return MISSING_SHORT
  const n = Number(v)
  if (!isFinite(n)) return MISSING_SHORT
  const abs = Math.abs(n)
  const digits = abs >= 1000 ? 0 : abs >= 100 ? 1 : abs >= 1 ? 2 : 4
  return n.toLocaleString('pl-PL', { minimumFractionDigits: 0, maximumFractionDigits: digits })
}

// ── KONSOLIDACJA UI (decyzja PM 30.11.2026) ────────────────────────────────
// Widok SILNIKI nie renderuje już tabel sygnałów (PLAN / TRADING / KONTEKST / BB).
// Były trzecią kopią tabeli tokenów. Zostają LICZNIKI + przycisk
// „pokaż w tabeli tokenów", który przełącza na jedyną tabelę tokenów z filtrem.
function uniqTokens(rows) {
  const out = new Set()
  for (const r of rows || []) if (r && r.token) out.add(String(r.token).toUpperCase())
  return out
}


export function EngineHealth({ onShowInTable = null }) {
  const [state, setState] = useState(null)
  const [err, setErr] = useState(null)
  const [ichi, setIchi] = useState(null)
  const [ichiErr, setIchiErr] = useState(null)
  // BOLLINGER CONFIRM (2026-11-29) — skaner BB (4 TF), zastepuje 3H BBO
  const [bb, setBb] = useState(null)
  const [bbErr, setBbErr] = useState(null)

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/v1/state')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      setState(await r.json()); setErr(null)
    } catch (e) { setErr(e.message || 'blad sieci') }
  }, [])

  const loadIchi = useCallback(async () => {
    try {
      const r = await fetch('/api/v1/ichimoku-rsi')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      setIchi(await r.json()); setIchiErr(null)
    } catch (e) { setIchiErr(e.message || 'blad sieci') }
  }, [])

  const loadBb = useCallback(async () => {
    try {
      const r = await fetch('/api/v1/bollinger-confirm')
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      setBb(await r.json()); setBbErr(null)
    } catch (e) { setBbErr(e.message || 'blad sieci') }
  }, [])

  useEffect(() => {
    load()
    const iv = setInterval(load, 60000)
    return () => clearInterval(iv)
  }, [load])

  useEffect(() => {
    loadIchi()
    const iv = setInterval(loadIchi, 60000)
    return () => clearInterval(iv)
  }, [loadIchi])

  useEffect(() => {
    loadBb()
    const iv = setInterval(loadBb, 60000)
    return () => clearInterval(iv)
  }, [loadBb])

  const engines = state?.engines || []
  const fresh = state?.freshness || {}
  const gaps = state?.gaps || []
  const ichiSummary = ichi?.summary || {}

  // ── BOLLINGER CONFIRM (4 TF): skaner potwierdzen BB — zero SL/TP/R w tym silniku
  const bbSummary = bb?.summary || {}
  const bbSignals = Array.isArray(bb?.signals) ? bb.signals : []
  const bbByTf = bbSummary.by_tf || {}

  // ── LICZNIKI sygnałów (tabele per-token usunięte z tego widoku) ──
  const signalRows = Array.isArray(ichi?.signal_rows) ? ichi.signal_rows : []
  const plans = Array.isArray(ichi?.plans) ? ichi.plans : []
  const planSummary = ichi?.plan_summary || {}
  const regime = ichi?.regime || ichiSummary.regime || null
  const breadthPct = ichi?.breadth_pct != null ? ichi.breadth_pct : ichiSummary.breadth_pct

  const planTokens = uniqTokens(plans)
  const signalTokens = uniqTokens(signalRows)
  const bbTokens = uniqTokens(bbSignals)
  const allSignalTokens = new Set([...planTokens, ...signalTokens, ...bbTokens])

  // Przycisk: przełącz na JEDYNĄ tabelę tokenów z filtrem na wskazane źródło.
  function showInTable(kind) {
    if (!onShowInTable) return
    const src = {
      plany: [planTokens, 'plany'],
      sygnaly: [signalTokens, 'sygnały'],
      bb: [bbTokens, 'BB'],
    }[kind] || [allSignalTokens, 'sygnały silników']
    const set = src[0]
    onShowInTable({ label: `${src[1]} (${set.size})`, symbols: [...set] })
  }

  const countBtn = {
    fontFamily: MONO, fontSize: 10, letterSpacing: 0.4, padding: '2px 8px', borderRadius: 4,
    border: `1px solid ${C.line2}`, background: 'transparent', color: C.dim, cursor: 'pointer',
  }

  const th = {
    textAlign: 'left', padding: '5px 8px', color: C.dim, fontWeight: 400,
    fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4,
    borderBottom: `1px solid ${C.line}`, whiteSpace: 'nowrap',
  }
  const td = { padding: '4px 8px', borderBottom: `1px solid ${C.line2}`, fontSize: 11, fontFamily: MONO }

  return (
    <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: 10 }}>
        <PanelHead right={state?.source || undefined}>
          silniki ({engines.length}) · {state?.regime || MISSING}
        </PanelHead>

        {err && <div style={{ color: C.bad, fontSize: 11, fontFamily: MONO }}>API /api/v1/state: {err}</div>}

        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              {['silnik', 'wersja reguł', 'ostatni przebieg', 'N otwartych', 'błędy', 'md5', 'cron', 'przebieg'].map(h => (
                <th key={h} style={th}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {engines.length === 0 && (
              <tr><td colSpan={8} style={{ ...td, color: C.dim, fontStyle: 'italic' }}>{err ? MISSING : 'ładowanie…'}</td></tr>
            )}
            {engines.map(e => (
              <tr key={e.name}>
                <td style={td}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Dot color={STATUS_COLOR[e.status] || C.dim} />
                    <span style={{ color: C.strong, fontWeight: 600 }}>{e.label || e.name}</span>
                    <span style={{ color: C.dim, fontSize: 10 }}>{e.status || MISSING}</span>
                  </span>
                </td>
                <td style={{ ...td, color: C.txt }}><Val v={e.version} /></td>
                <td style={{ ...td }}>
                  <Val v={agoMin(e.age_min) ? agoMin(e.age_min) + ' temu' : null} />
                  {e.last_run_utc && <span style={{ color: C.dim, fontSize: 10 }}> · {String(e.last_run_utc).slice(11, 19)}Z</span>}
                </td>
                <td style={td}><Val v={num(e.open_positions, 0)} /></td>
                <td style={{ ...td, color: e.errors > 0 ? C.bad : C.txt }}><Val v={num(e.errors, 0)} /></td>
                <td style={{ ...td, color: C.dim }} title={e.md5 || ''}><Val v={e.md5 ? String(e.md5).slice(0, 12) : null} /></td>
                <td style={{ ...td, color: C.dim }}><Val v={e.cron} /></td>
                <td style={{ ...td, color: C.dim, maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={e.note || ''}>
                  <Val v={e.note} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {/* ══ ICHIMOKU + RSI — aktywne sygnaly multi-TF ══ */}
      <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: 10 }}>
        <PanelHead right={ichi?.source || undefined}>
          Ichimoku + RSI — aktywne sygnały (multi-TF)
        </PanelHead>

        {ichiErr && <div style={{ color: C.bad, fontSize: 11, fontFamily: MONO }}>API /api/v1/ichimoku-rsi: {ichiErr}</div>}

        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontFamily: MONO, fontSize: 11, marginBottom: 6 }}>
          <span style={{ color: C.dim }}>
            aktywne: <Val v={ichiSummary.active_signals != null ? ichiSummary.active_signals : 0} />
          </span>
          {/* P0 29.11.2026: "konfluencje" = TYLKO unikalne tokeny potwierdzone na >= 2 TF.
              Liczba wierszy tabeli confluence (takze sygnaly jednoramowe) ma WLASNA etykiete —
              wczesniej summary liczył wiersze i UI pokazywało fałszywe "konfluencje: 30". */}
          <span style={{ color: C.dim }} title="unikalne tokeny potwierdzone na co najmniej 2 interwałach (tf_count ≥ 2)">
            konfluencje (≥2 TF): <Val v={ichiSummary.confluence_tokens != null ? ichiSummary.confluence_tokens : null} />
          </span>
          <span style={{ color: C.dim }} title="wszystkie wiersze tabeli confluence — sygnały z magnesami, w tym jednoramowe (tf_count = 1)">
            sygnały z magnesami: <Val v={ichiSummary.confluence_rows != null ? ichiSummary.confluence_rows : null} />
          </span>
          {/* SPEC B: pokrycie planem (KAŻDY sygnał ma plan_state, NO_PLAN z powodem) */}
          <span style={{ color: C.dim }} title="odsetek sygnałów z wypełnionym plan_state (NO_PLAN też się liczy — ma powód)">
            pokrycie planem: <Val v={ichiSummary.plan_coverage_pct != null ? `${ichiSummary.plan_coverage_pct}%` : null} />
          </span>
          {/* SPEC C: reżim rynku + breadth — bramka jest miękka (etykieta, nie filtr) */}
          <span style={{ color: C.dim }} title="reżim z breadth = odsetek tokenów nad EMA200 (1d); bramka tylko etykietuje i odejmuje punkty">
            reżim: <Val v={regime} color={regime === 'RISK-OFF' ? C.bad : regime === 'RISK-ON' ? C.ok : C.txt} />
            {breadthPct != null && <span style={{ color: C.dim }}> · breadth {px(breadthPct)}%</span>}
          </span>
          <span style={{ color: C.dim }}>
            kontra reżim: <Val v={ichiSummary.contra_regime_n != null ? ichiSummary.contra_regime_n : null}
              color={ichiSummary.contra_regime_n > 0 ? C.warn : C.txt} />
          </span>
          <span style={{ color: C.dim }}>
            ostatni run: <Val v={ichi?.last_run?.ts_iso || null} />
          </span>
          <span style={{ color: C.dim }}>
            wersja: <Val v={ichi?.last_run?.engine_ver || null} />
          </span>
        </div>

        {/* KONSOLIDACJA UI (decyzja PM 30.11.2026): tabele PLAN / TRADING / KONTEKST
            USUNIĘTE z tego widoku — była to trzecia kopia tabeli tokenów.
            Zostają liczniki + przycisk przełączający na JEDYNĄ tabelę tokenów. */}
        <div data-testid="engine-signal-counters"
          style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontFamily: MONO, fontSize: 11, margin: '4px 0 8px' }}>
          <span style={{ color: C.dim }} title="wiersze plan_log w ostatnim przebiegu (token × TF)">
            plany: <b style={{ color: C.strong }}>{plans.length}</b>
          </span>
          <span style={{ color: C.dim }} title="wiersze sygnałów ichimoku+RSI (token · TF · kierunek)">
            sygnały: <b style={{ color: C.strong }}>{signalRows.length}</b>
          </span>
          <span style={{ color: C.dim }} title="sygnały skanera Bollinger confirm (4 TF)">
            BB: <b style={{ color: C.strong }}>{bbSignals.length}</b>
          </span>
          <span style={{ color: C.dim }} title="unikalne tokeny w tych trzech źródłach razem">
            tokeny razem: <b style={{ color: C.strong }}>{allSignalTokens.size}</b>
          </span>
        </div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
          <button
            type="button"
            data-testid="show-in-table"
            onClick={() => showInTable('all')}
            title="przełącza na Tabelę tokenów z filtrem na tokeny z sygnałami silników"
            style={{
              fontFamily: MONO, fontSize: 11, padding: '4px 12px', borderRadius: 4, cursor: 'pointer',
              border: `1px solid ${C.accent}`, background: 'rgba(88,166,255,0.12)',
              color: C.accent, fontWeight: 700,
            }}
          >
            pokaż w tabeli tokenów
          </button>
          <span style={{ color: C.dim, fontSize: 10, fontFamily: MONO }}>albo węższy filtr:</span>
          <button type="button" onClick={() => showInTable('plany')} title="tylko tokeny z planem" style={countBtn}>
            plany ({planTokens.size})
          </button>
          <button type="button" onClick={() => showInTable('sygnaly')} title="tylko tokeny z sygnałem ichimoku+RSI" style={countBtn}>
            sygnały ({signalTokens.size})
          </button>
          <button type="button" onClick={() => showInTable('bb')} title="tylko tokeny z sygnałem BB" style={countBtn}>
            BB ({bbTokens.size})
          </button>
        </div>

        {/* szczegóły planu (same liczby — bez tabeli wierszy) */}
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontFamily: MONO, fontSize: 11, marginBottom: 6 }}>
          <span style={{ color: C.dim }} title="liczba wierszy plan_log w ostatnim przebiegu (token × TF)">
            wiersze planu: <Val v={planSummary.rows != null ? planSummary.rows : 0} />
          </span>
          <span style={{ color: C.dim }} title="unikalne tokeny z policzonym planem">
            tokeny z planem: <Val v={planSummary.tokens != null ? planSummary.tokens : 0} />
          </span>
          <span style={{ color: C.dim }} title="wiersze z policzoną geometrią (trigger_up/trigger_dn)">
            z geometrią: <Val v={planSummary.with_geometry_n != null ? planSummary.with_geometry_n : null} />
          </span>
          <span style={{ color: C.dim }} title="wiersze, w których strona bliższa jest wykonalna (rr_best ≥ 1,5 i WAIT)">
            wykonalne: <Val v={planSummary.actionable_n != null ? planSummary.actionable_n : 0}
              color={planSummary.actionable_n > 0 ? C.ok : C.txt} />
          </span>
          <span style={{ color: C.dim }} title="brak danych świec dla tego TF (jawny powód w plan_reason)">
            bez danych: <Val v={planSummary.no_data_n != null ? planSummary.no_data_n : null} />
          </span>
        </div>
        <div style={{ marginTop: 2, fontFamily: MONO, fontSize: 10, color: C.dim }}>
          wiersze per token (plan, sygnał, BB) są od 30.11.2026 tylko w widoku „Tabela tokenów" —
          silniki dostarczają liczby, tabela tokenów pokazuje szczegóły
          {ichiSummary.plan_reasons && Object.keys(ichiSummary.plan_reasons).length > 0 && (
            <> · powody NO_PLAN: {Object.entries(ichiSummary.plan_reasons).map(([k, v]) => `${k} (${v})`).join(' · ')}</>
          )}
        </div>
      </section>

      <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: 10 }}>
        <PanelHead right={bb?.source || undefined}>
          Bollinger confirm — skaner BB (4 TF) · liczniki (wiersze per token w tabeli tokenów)
        </PanelHead>

        {bbErr && <div style={{ color: C.bad, fontSize: 11, fontFamily: MONO }}>API /api/v1/bollinger-confirm: {bbErr}</div>}

        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontFamily: MONO, fontSize: 11, marginBottom: 6 }}>
          <span style={{ color: C.dim }}>
            sygnały: <Val v={bbSummary.signals_n != null ? bbSummary.signals_n : 0} />
          </span>
          <span style={{ color: C.dim }} title="zamknięcie wróciło do wnętrza wstęgi (confirmed = 1)">
            potwierdzone: <Val v={bbSummary.confirmed_n != null ? bbSummary.confirmed_n : 0} color={C.ok} />
          </span>
          <span style={{ color: C.dim }} title="tylko dotknięcie knotem, zamknięcie poza bandą (confirmed = 0)">
            tylko knot: <Val v={bbSummary.knot_only_n != null ? bbSummary.knot_only_n : 0} />
          </span>
          <span style={{ color: C.dim }} title="sygnały potwierdzone na ≥ 2 interwałach w tym samym kierunku">
            konfluencja ≥2 TF: <Val v={bbSummary.confluence_n != null ? bbSummary.confluence_n : 0}
              color={bbSummary.confluence_n > 0 ? C.ok : C.txt} />
          </span>
          <span style={{ color: C.dim }}>
            tokeny: <Val v={bbSummary.tokens_with_signals != null ? bbSummary.tokens_with_signals : null} />
          </span>
          <span style={{ color: C.dim }}>
            zeskanowane: <Val v={bbSummary.tokens_scanned != null ? bbSummary.tokens_scanned : null} />
          </span>
          <span style={{ color: C.dim }}>
            błędy: <Val v={bbSummary.errors_count != null ? bbSummary.errors_count : null}
              color={bbSummary.errors_count > 0 ? C.bad : C.txt} />
          </span>
          <span style={{ color: C.dim }}>
            ostatni run: <Val v={bb?.last_run?.ts_iso || null} />
          </span>
          <span style={{ color: C.dim }}>
            wersja: <Val v={bb?.last_run?.engine_ver || null} />
          </span>
        </div>

        {/* rozkład po interwałach — tekst zamiast tabeli per token */}
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontFamily: MONO, fontSize: 10, color: C.dim, marginBottom: 6 }}>
          {Object.keys(bbByTf).length === 0
            ? <span>{MISSING}</span>
            : Object.entries(bbByTf).map(([tf, n]) => (
              <span key={tf}>{tf}: <b style={{ color: C.txt }}>{n}</b></span>
            ))}
        </div>

        <button
          type="button"
          onClick={() => showInTable('bb')}
          title="przełącza na Tabelę tokenów z filtrem na tokeny z sygnałem BB"
          style={{
            fontFamily: MONO, fontSize: 10, padding: '3px 10px', borderRadius: 4, cursor: 'pointer',
            border: `1px solid ${C.line2}`, background: 'transparent', color: C.dim,
          }}
        >
          pokaż BB w tabeli tokenów ({bbTokens.size})
        </button>
        <div style={{ marginTop: 6, fontFamily: MONO, fontSize: 10, color: C.dim }}>
          skaner potwierdzeń Bollingera (BB 20, 2σ) — LONG: low ≤ lower i close &gt; lower · SHORT: high ≥ upper i close &lt; upper ·
          confirmed = 1 gdy zamknięcie wróciło do wnętrza wstęgi, 0 = tylko knot ·
          konfluencja = ten sam kierunek na innych TF w oknie 3 świec danego TF · silnik NIE liczy SL/TP/R ani pozycji
        </div>
      </section>

      <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: 10 }}>
        <PanelHead right={`max lag: ${agoMin(fresh.max_lag_min) || MISSING}`}>świeżość per silnik</PanelHead>
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontFamily: MONO, fontSize: 11 }}>
          {Object.entries(fresh.per_engine || {}).length === 0 && <span style={{ color: C.dim, fontStyle: 'italic' }}>{MISSING}</span>}
          {Object.entries(fresh.per_engine || {}).map(([k, v]) => (
            <span key={k} style={{ color: C.dim }}>
              {k}: <Val v={agoMin(v)} color={v != null && v > 240 ? C.warn : C.txt} />
            </span>
          ))}
        </div>
      </section>

      <section style={{ background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 8, padding: 10 }}>
        <PanelHead right={`${gaps.length}`}>luki danych</PanelHead>
        {gaps.length === 0 && <div style={{ fontSize: 11, color: C.txt, fontFamily: MONO }}>{state ? 'brak luk' : MISSING}</div>}
        {gaps.map((g, i) => (
          <div key={i} style={{ fontSize: 11, color: C.warn, fontFamily: MONO, lineHeight: '16px' }}>
            {g.kind}{g.tf ? ' ' + g.tf : ''}: {num(g.count, 0)} — {g.reason}
            {g.tokens?.length ? ` [${g.tokens.slice(0, 8).join(', ')}${g.count > 8 ? ', …' : ''}]` : ''}
          </div>
        ))}
      </section>
    </div>
  )
}

export default EngineHealth
