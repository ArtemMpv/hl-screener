/**
 * MissedArchive.jsx — karta t_cf594ce5 („Nie stracilem niczego").
 *
 * `expired` w `paper_orders` NIE usuwa wiersza (tak zaprojektowal to Python
 * w t_758c3505), wiec setup, ktory wypadl z kolejki, da sie ODTWORZYC.
 * Ten widok czyta JEDEN endpoint:
 *
 *   GET /api/v1/paper/archive?hours=168
 *     orders[]      — wpisy `expired` w oknie (poziomy, powody, wiek)
 *     orders[].restore — werdykt odtworzenia policzony na backendzie
 *     orders[].obs  — wynik setupu (tp/sl/invalidacja) + ocena
 *     missed        — KOSZT NIEOBECNOSCI (alerty rozliczone bez pozycji)
 *
 *   POST /api/v1/paper/review/:id {action:'restore'}  → 1 klik „Przywroc"
 *
 * ZASADA: UI NIE liczy werdyktu „czy setup ma sens" — dostaje gotowy
 * (`restore.ok` + `restore.reason`). Jedno zrodlo prawdy (Node), wiec przycisk
 * i odpowiedz API nie moga sie rozzejsc.
 */
import { useCallback, useEffect, useState } from 'react'
import { C, MONO } from './ui-kit'

const DASH = '—'

/** liczba w stylu projektu (przecinek dziesietny, brak danych = kreska) */
export function fmtNum(v, digits = 2) {
  const n = Number(v)
  if (v === null || v === undefined || !Number.isFinite(n)) return DASH
  return n.toLocaleString('pl-PL', {
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  })
}

export function fmtTs(ts) {
  if (ts == null) return DASH
  const d = new Date(Number(ts))
  if (Number.isNaN(d.getTime())) return DASH
  const p = (x) => String(x).padStart(2, '0')
  return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** „6,5 h" / „2,3 dni" — wiek wpisu w archiwum */
export function fmtAge(hours) {
  const h = Number(hours)
  if (!Number.isFinite(h)) return DASH
  if (h < 48) return `${fmtNum(h, 1)} h`
  return `${fmtNum(h / 24, 1)} dni`
}

/** czytelna etykieta kodu powodu wygaszenia (kod zostaje w bazie) */
export const EXPIRED_REASON_LABEL = {
  review_timeout_48h: '48 h bez decyzji PM',
  plan_window_expired: 'okno planu minelo',
}

/** czytelne etykiety blokad odtworzenia (kody z backendu) */
export const RESTORE_BLOCK_LABEL = {
  nie_w_archiwum: 'nie jest w archiwum',
  brak_obserwacji: 'brak obserwacji zrodlowej',
  setup_rozliczony: 'setup juz rozliczony',
  plan_superseded: 'plan zastapiony',
  plan_window_expired: 'okno planu minelo',
  token_juz_w_kolejce: 'token juz w kolejce',
  token_juz_otwarty: 'pozycja otwarta',
  post_only_cross: 'limit po zlej stronie rynku',
  brak_zlecenia: 'brak wiersza',
}

export function restoreBlockLabel(code) {
  return RESTORE_BLOCK_LABEL[code] || (code ? String(code) : 'nie do odtworzenia')
}

/**
 * Zdanie o KOSCIE NIEOBECNOSCI — czysta funkcja, testowana osobno.
 * `missed.any` = setup przepadl na obu sciezkach, `missed.auto` = auto go nie
 * wzielo (to liczba z karty: 9 TP / +12,5 R).
 */
export function missedHeadline(missed, windowLabel = 'okno') {
  const any = (missed && missed.any) || {}
  const auto = (missed && missed.auto) || {}
  const tp = (any.by_outcome && any.by_outcome.tp) || { n: 0, sum_r: 0 }
  const sl = (any.by_outcome && any.by_outcome.sl) || { n: 0, sum_r: 0 }
  const sumR = Number(any.sum_r || 0)
  const tpN = Number(tp.n || 0)
  const tpR = Number(tp.sum_r || 0)
  const tone = tpN > 0 ? 'bad' : (Number(any.n || 0) > 0 ? 'warn' : 'ok')
  return {
    tone,
    n_missed: Number(any.n || 0),
    tp_n: tpN,
    tp_sum_r: tpR,
    sl_n: Number(sl.n || 0),
    sl_sum_r: Number(sl.sum_r || 0),
    sum_r: sumR,
    auto_n: Number(auto.n || 0),
    auto_tp_n: Number((auto.by_outcome && auto.by_outcome.tp && auto.by_outcome.tp.n) || 0),
    auto_tp_sum_r: Number((auto.by_outcome && auto.by_outcome.tp && auto.by_outcome.tp.sum_r) || 0),
    text: `Pominięte setupy (${windowLabel}): ${Number(any.n || 0)} rozliczonych bez wejścia`
      + ` · TP ${tpN} (+${fmtNum(tpR, 2)} R) · SL ${Number(sl.n || 0)}`
      + ` (${fmtNum(Number(sl.sum_r || 0), 2)} R) · suma ${sumR >= 0 ? '+' : ''}${fmtNum(sumR, 2)} R`,
    short: `TP pominięte: ${tpN} (+${fmtNum(tpR, 2)} R)`,
  }
}

/** tabela wpisów z archiwum — czysta prezentacja (testy renderują ją wprost) */
export function MissedArchiveTable({ rows, busy, onRestore }) {
  const list = Array.isArray(rows) ? rows : []
  if (!list.length) {
    return (
      <div data-testid="pominięte-empty"
        style={{ fontSize: 11, color: C.dim, background: C.panel,
          border: `1px solid ${C.line2}`, borderRadius: 5, padding: '7px 9px' }}>
        Brak pominiętych setupów w oknie. Wpisy trafiają tutaj zamiast znikać —
        archiwum obejmuje tylko <b>expired</b> (TTL kolejki liczy Python).
      </div>
    )
  }
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}
        data-testid="pominięte-table">
        <thead>
          <tr style={{ color: C.dim, fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6 }}>
            <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>token</th>
            <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>TF</th>
            <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>strona</th>
            <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>entry</th>
            <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>SL</th>
            <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>TP1</th>
            <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>R:R</th>
            <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>wypadł z kolejki</th>
            <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>wynik setupu</th>
            <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>cena teraz</th>
            <th style={{ textAlign: 'left', padding: '3px 6px', borderBottom: `1px solid ${C.line}` }}>werdykt</th>
            <th style={{ textAlign: 'right', padding: '3px 6px', borderBottom: `1px solid ${C.line}`,
              position: 'sticky', right: 0, background: C.panel2 }}>akcja</th>
          </tr>
        </thead>
        <tbody>
          {list.map(o => {
            const r = o.restore || {}
            const obs = o.obs || {}
            const ok = r.ok === true
            const outcome = obs.outcome || null
            const outColor = outcome === 'tp' ? C.ok
              : (outcome === 'sl' ? C.bad : (outcome ? C.warn : C.dim))
            return (
              <tr key={o.id} data-testid="pominięte-row" data-token={o.token}
                data-restorable={ok ? '1' : '0'} data-order={o.id}
                data-block={r.code || ''}>
                <td style={{ padding: '3px 6px', color: '#fff', fontWeight: 700 }}>{o.token}</td>
                <td style={{ padding: '3px 6px', color: C.dim }}>{o.tf}</td>
                <td style={{ padding: '3px 6px', color: o.side === 'SHORT' ? C.bad : C.ok }}>{o.side}</td>
                <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{fmtNum(o.entry, 4)}</td>
                <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO, color: C.dim }}>{fmtNum(o.sl, 4)}</td>
                <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{fmtNum(o.tp1, 4)}</td>
                <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>{fmtNum(o.rr, 2)}</td>
                <td style={{ padding: '3px 6px', color: C.dim }}
                  title={o.reason || ''}>
                  {fmtAge(o.expired_ago_h)}
                  {/* `expired` = Python domknal TTL; „czeka > 48 h" = wiersz
                      wisi w kolejce po terminie (PROD jeszcze nie domyka). Ten
                      sam setup, inny stan — PM musi to widziec bez pytania. */}
                  {o.status_label && (
                    <span style={{ color: o.status === 'expired' ? C.bad : C.warn }}>
                      {' · '}{o.status_label}
                    </span>
                  )}
                  {o.expired_reason && (
                    <span style={{ color: C.dim }}> · {EXPIRED_REASON_LABEL[o.expired_reason]
                      || o.expired_reason}</span>
                  )}
                </td>
                <td style={{ padding: '3px 6px', color: outColor, fontFamily: MONO }}>
                  {outcome || 'nierozliczony'}
                  {obs.outcome_r != null && (
                    <span style={{ color: C.dim }}> {Number(obs.outcome_r) >= 0 ? '+' : ''}{fmtNum(obs.outcome_r, 2)} R</span>
                  )}
                </td>
                <td style={{ padding: '3px 6px', textAlign: 'right', fontFamily: MONO }}>
                  {r.price == null ? DASH : fmtNum(r.price, 4)}
                  {r.distance_pct != null && (
                    <span style={{ color: C.dim }}> ({fmtNum(r.distance_pct, 1)}%)</span>
                  )}
                </td>
                <td style={{ padding: '3px 6px', fontSize: 10 }}
                  title={r.reason || ''}>
                  <span style={{ color: ok ? C.ok : C.warn }}>
                    {ok ? '✓ setup nadal aktualny' : `✕ ${restoreBlockLabel(r.code)}`}
                  </span>
                  {!ok && r.reason && (
                    <div style={{ color: C.dim, fontSize: 9 }}>{r.reason}</div>
                  )}
                </td>
                <td style={{ padding: '3px 6px', textAlign: 'right',
                  position: 'sticky', right: 0, background: C.panel2 }}>
                  <button data-testid={`pominiete-restore-${o.id}`}
                    disabled={!ok || busy === o.id}
                    onClick={() => onRestore && onRestore(o)}
                    title={ok
                      ? 'Przywróć setup do kolejki (nowy termin 48 h)'
                      : (r.reason || 'setup nie nadaje się do odtworzenia')}
                    style={{
                      background: ok ? `${C.ok}22` : 'transparent',
                      border: `1px solid ${ok ? `${C.ok}77` : C.line}`,
                      borderRadius: 4, color: ok ? C.ok : C.dim,
                      fontSize: 10, padding: '2px 7px',
                      cursor: ok && busy !== o.id ? 'pointer' : 'not-allowed',
                    }}>
                    {busy === o.id ? '…' : '↩ Przywróć'}
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/* ───────────────────────── widok z danymi ───────────────────────── */
export default function MissedArchive({ hours = 168 }) {
  const [state, setState] = useState({ data: null, loading: true, error: null })
  const [busy, setBusy] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/v1/paper/archive?hours=${hours}&limit=200`)
      if (!res.ok) throw new Error(`/api/v1/paper/archive → HTTP ${res.status}`)
      const j = await res.json()
      setState({ data: j, loading: false, error: null })
    } catch (e) {
      setState(s => ({ ...s, loading: false, error: e.message }))
    }
  }, [hours])

  useEffect(() => { load(); const t = setInterval(load, 60000); return () => clearInterval(t) }, [load])

  const restore = useCallback(async (order) => {
    setBusy(order.id)
    setNotice(null)
    try {
      const res = await fetch(`/api/v1/paper/review/${order.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'restore', reviewer: 'artem' }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`)
      setNotice({
        ok: true,
        text: `${order.token}: wrócił do kolejki — termin 48 h mija ${fmtTs(j?.review_deadline_ts)}`,
      })
      load()
    } catch (e) {
      setNotice({ ok: false, text: `${order.token}: ${e.message}` })
    } finally {
      setBusy(null)
    }
  }, [load])

  const data = state.data || {}
  const missed = data.missed || null
  const head = missedHeadline(missed, `ostatnie ${Math.round(hours / 24)} dni`)

  return (
    <div data-testid="sekcja-pominiete"
      style={{ border: `1px solid ${C.line2}`, borderRadius: 6, background: C.panel2, padding: 9 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <h2 data-testid="pominiete-head"
          style={{ margin: 0, fontSize: 11, letterSpacing: 1, fontWeight: 700,
            color: C.dim, textTransform: 'uppercase' }}>
          🗄️ Pominięte (48 h) — archiwum wygasłych propozycji
        </h2>
        <span style={{ fontSize: 10, fontFamily: MONO, color: C.accent,
          border: `1px solid ${C.line}`, borderRadius: 3, padding: '0 5px' }}>
          {data.in_window == null ? DASH : data.in_window} w oknie
        </span>
        <span style={{ fontSize: 10, fontFamily: MONO, color: C.ok,
          border: `1px solid ${C.line}`, borderRadius: 3, padding: '0 5px' }}>
          {data.restorable == null ? DASH : data.restorable} do odtworzenia
        </span>
        <span style={{ marginLeft: 'auto', fontSize: 10, color: C.dim, fontFamily: MONO }}>
          GET /api/v1/paper/archive · POST /api/v1/paper/review/:id {'{action:"restore"}'}
        </span>
      </div>
      <div style={{ fontSize: 10, color: C.dim, marginBottom: 6 }}>
        Wygaszenie <b>nie usuwa</b> setupu — leży tutaj razem z powodem. Lista obejmuje
        wpisy <b>expired</b> ORAZ te, które przekroczyły termin decyzji 48 h i wciąż wiszą
        w kolejce („czeka &gt; 48 h") — ten sam setup, inny stan. Przywrócenie wraca go do
        kolejki z nowym terminem <b>48 h</b>, ale tylko gdy setup ma jeszcze sens:
        nierozliczony, plan żyje, limit po stronie makera, token wolny.
      </div>

      {/* KOSZT NIEOBECNOSCI — liczba, ktora mowi, ile przepadlo */}
      <div data-testid="koszt-nieobecnosci"
        style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 10, fontFamily: MONO,
          background: C.panel, border: `1px solid ${C.line2}`, borderRadius: 4,
          padding: '5px 7px', marginBottom: 6 }}>
        <span style={{ color: head.tone === 'bad' ? C.bad : head.tone === 'warn' ? C.warn : C.ok }}>
          {head.text}
        </span>
        <span style={{ color: C.dim }}>
          auto nie wzięło: {head.auto_n} ({head.auto_tp_n} TP / +{fmtNum(head.auto_tp_sum_r, 2)} R)
        </span>
        {data.blocked && Object.keys(data.blocked).length > 0 && (
          <span style={{ color: C.dim }}>
            blokady: {Object.entries(data.blocked).map(([code, n]) =>
              `${restoreBlockLabel(code)} ×${n}`).join(' · ')}
          </span>
        )}
      </div>

      {notice && (
        <div data-testid="pominiete-notice"
          style={{ background: notice.ok ? `${C.ok}14` : `${C.bad}14`,
            border: `1px solid ${notice.ok ? `${C.ok}55` : `${C.bad}55`}`,
            borderRadius: 4, padding: '5px 8px', fontSize: 11,
            color: notice.ok ? C.ok : C.bad, marginBottom: 6 }}>
          {notice.ok ? '✓' : '✕'} {notice.text}
        </div>
      )}
      {state.error && (
        <div style={{ fontSize: 11, color: C.bad, marginBottom: 6 }}>
          Błąd odczytu archiwum: {state.error}
        </div>
      )}
      {state.loading && !data.orders ? (
        <div style={{ fontSize: 11, color: C.dim }}>Pobieranie archiwum…</div>
      ) : (
        <MissedArchiveTable rows={data.orders} busy={busy} onRestore={restore} />
      )}
    </div>
  )
}
