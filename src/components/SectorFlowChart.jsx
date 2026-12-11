/**
 * SectorFlowChart.jsx — SEKTORY jako JEDEN poziomy wykres słupkowy (diverging bars).
 * Karta t_96304170 (PM 30.11.2026): 12 kafli z tekstem → wykres.
 *
 * ZASADY (DoD karty):
 *  - czysty SVG w React — zero bibliotek wykresów, zero nowych zależności;
 *  - dane WYŁĄCZNIE z /api/v1/rotation (props.sectors) — UI nie liczy flow_z;
 *  - kierunek słupka = znak flow_z (dodatnie w PRAWO, ujemne w LEWO), zero = oś;
 *  - kolor = `label` z API: inflow zielony, outflow czerwony, neutral szary
 *    (nie zależnie od znaku rs — „inflow, ale słabszy od BTC" dalej jest inflow);
 *  - sortowanie malejąco po wybranej metryce → inflow na górze, outflow na dole;
 *  - pod słupkiem głównym cienki słupek rs_vs_core (jak sektor wygląda vs CORE);
 *  - hover/tap = tooltip: OI Δ%, cena Δ%, state, coverage + wszystkie horyzonty.
 *
 * Responsywność: szerokość mierzona ResizeObserverem. Poniżej 620 px etykiety
 * sektorów idą NAD słupkiem (zostaje pełna szerokość na wykres).
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { C, MONO, MISSING, num } from './ui-kit'
import { ROT_PERIODS, rotationFlowZ, rotationRs, labelColor, fmtSigma } from '../layers'

const PAD_TOP = 22           // miejsce na podziałkę osi
const PAD_BOTTOM = 6
const NEUTRAL_MIN = 0.5      // dolna granica skali (żeby „wszystko ~0" nie było linią)

/** szerokość kontenera (px) — ResizeObserver, fallback przed pierwszym pomiarem */
function useBoxWidth(ref, fallback = 900) {
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const apply = cw => {
      if (Number.isFinite(cw) && cw > 0) setW(prev => (Math.abs(prev - cw) > 1 ? cw : prev))
    }
    apply(el.getBoundingClientRect().width)
    // window.resize jest zapasem: w części środowisk (emulacja viewportu, iframe)
    // ResizeObserver nie raportuje zmiany szerokości, a zmiana okna ma działać.
    const onResize = () => apply(el.getBoundingClientRect().width)
    window.addEventListener('resize', onResize)
    let ro = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(entries => apply(entries[0]?.contentRect?.width))
      ro.observe(el)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      if (ro) ro.disconnect()
    }
  }, [ref])
  return w || fallback
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return MISSING
  const n = Number(v)
  return (n > 0 ? '+' : n < 0 ? '−' : '') +
    Math.abs(n).toLocaleString('pl-PL', { maximumFractionDigits: 1 }) + '%'
}

function fmtRs(v) {
  if (v == null || !Number.isFinite(Number(v))) return '—'
  const n = Number(v)
  return (n > 0 ? '+' : n < 0 ? '−' : '') +
    Math.abs(n).toLocaleString('pl-PL', { maximumFractionDigits: 1 })
}

/* ─────────────────────── TOOLTIP (hover / tap) ─────────────────────── */
function TipRow({ k, v, color }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, lineHeight: 1.45 }}>
      <span style={{ color: C.dim }}>{k}</span>
      <span style={{ fontFamily: MONO, color: color || C.txt }}>{v}</span>
    </div>
  )
}

function SectorTip({ sector, period, x, y, width, height, pinned }) {
  const label = sector.label || 'neutral'
  const col = labelColor(label)
  const TIP_H = 172
  const left = Math.max(4, Math.min(x + 14, Math.max(4, width - 248)))
  // przy dolnych wierszach tooltip idzie NAD słupek, żeby nie wyciekł poza sekcję
  const top = y + 12 + TIP_H > height ? Math.max(2, y - TIP_H - 4) : y + 12
  return (
    <div
      data-testid="sektor-tooltip"
      style={{
        position: 'absolute', left, top, width: 238, zIndex: 20,
        background: '#0b0f14f2', border: `1px solid ${col}88`, borderLeft: `3px solid ${col}`,
        borderRadius: 6, padding: '7px 9px', fontSize: 10, color: C.txt,
        boxShadow: '0 6px 18px rgba(0,0,0,0.55)', pointerEvents: pinned ? 'auto' : 'none',
      }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 4 }}>
        <span style={{ fontWeight: 700, color: C.strong, fontSize: 11 }}>{sector.name || sector.key}</span>
        <span style={{ fontFamily: MONO, color: C.dim, fontSize: 9 }}>{sector.key}</span>
      </div>
      <div style={{ marginBottom: 5, fontSize: 9 }}>
        <span style={{ color: col, border: `1px solid ${col}66`, borderRadius: 3, padding: '0 4px' }}>{label}</span>
        {' '}
        <span style={{ color: C.txt, border: `1px solid ${C.line}`, borderRadius: 3, padding: '0 4px' }}>
          {sector.state || '—'}
        </span>
      </div>
      {ROT_PERIODS.map(p => (
        <TipRow key={p} k={`flow_z ${p}${p === period ? ' ◂' : ''}`}
          v={fmtSigma(rotationFlowZ(sector, p))}
          color={p === period ? labelColor(sector.label) : C.txt} />
      ))}
      <div style={{ borderTop: `1px solid ${C.line2}`, margin: '5px 0 4px' }} />
      {ROT_PERIODS.map(p => (
        <TipRow key={p} k={`rs vs CORE ${p}`} v={fmtRs(rotationRs(sector, p)) + ' p.p.'} />
      ))}
      <div style={{ borderTop: `1px solid ${C.line2}`, margin: '5px 0 4px' }} />
      <TipRow k="OI Δ% (7d)" v={fmtPct(sector.oiChange_7d)} />
      <TipRow k="cena Δ% (7d)" v={fmtPct(sector.priceChange_7d)} />
      <TipRow k="coverage" v={sector.coverage || '—'} />
      <TipRow k="tokeny / udział" v={`${sector.tokens ?? '—'} · ${sector.share == null ? '—' : num(sector.share, 1) + '%'}`} />
    </div>
  )
}

/* ───────────────────────────── WYKRES ───────────────────────────── */

export function SectorFlowChart({ sectors, period }) {
  const boxRef = useRef(null)
  // Minimalna szerokość rysowania: w bardzo wąskim kontenerze wykres schodzi do
  // 340 px i przewija się poziomo — lepsze to niż 12 nieczytelnych etykiet.
  const width = Math.max(useBoxWidth(boxRef, 900), 340)
  const [tip, setTip] = useState(null) // { key, x, y, pinned }

  const rows = useMemo(() => {
    const list = (sectors || []).map(s => ({ s, v: rotationFlowZ(s, period), rs: rotationRs(s, period) }))
    // malejąco po metryce; brak danych zawsze na końcu (nie udajemy zera)
    return list.sort((a, b) => {
      if (a.v == null && b.v == null) return String(a.s.key).localeCompare(String(b.s.key))
      if (a.v == null) return 1
      if (b.v == null) return -1
      return b.v - a.v || String(a.s.key).localeCompare(String(b.s.key))
    })
  }, [sectors, period])

  const compact = width < 620
  const rowH = compact ? 38 : 29
  const labelW = compact ? 0 : Math.min(170, Math.max(104, Math.round(width * 0.16)))
  const rightW = compact ? 6 : 48
  const plotL = labelW + (compact ? 4 : 8)
  const plotW = Math.max(80, width - plotL - rightW)
  const x0 = plotL + plotW / 2
  const height = PAD_TOP + rows.length * rowH + PAD_BOTTOM

  const maxAbs = Math.max(
    NEUTRAL_MIN,
    ...rows.map(r => (r.v == null ? 0 : Math.abs(r.v))),
  )
  const domain = maxAbs * 1.35           // margines na etykietę wartości przy końcu słupka
  const scale = (plotW / 2) / domain
  const rsMaxAbs = Math.max(1, ...rows.map(r => (r.rs == null ? 0 : Math.abs(r.rs))))
  const rsScale = (plotW / 2) / (rsMaxAbs * 1.05)

  const ticks = [-maxAbs, -maxAbs / 2, 0, maxAbs / 2, maxAbs]
  const barH = compact ? 9 : 10
  const rsH = compact ? 4 : 4

  const tipSector = tip ? rows.find(r => r.s.key === tip.key)?.s : null

  return (
    <div ref={boxRef} style={{ position: 'relative', width: '100%', minWidth: 0, overflowX: 'auto' }}>
      <div style={{ position: 'relative', width }}>
      <svg
        data-testid="sektor-chart"
        width={width} height={height} viewBox={`0 0 ${width} ${height}`}
        role="img" aria-label={`Wykres przepływu kapitału w 12 sektorach (flow_z ${period}), sortowany malejąco`}
        style={{ display: 'block', overflow: 'visible' }}
        onMouseLeave={() => setTip(t => (t && t.pinned ? t : null))}>

        {/* podziałka + siatka */}
        {ticks.map(t => {
          const x = x0 + t * scale
          const zero = t === 0
          return (
            <g key={`t${t}`}>
              <line x1={x} x2={x} y1={PAD_TOP - 5} y2={height - PAD_BOTTOM}
                stroke={zero ? C.line : C.line2} strokeWidth={1}
                strokeDasharray={zero ? undefined : '2 3'} />
              <text x={x} y={PAD_TOP - 9} textAnchor="middle"
                style={{ fontSize: 9, fontFamily: MONO, fill: zero ? C.txt : C.dim }}>
                {zero ? '0' : fmtSigma(t)}
              </text>
            </g>
          )
        })}

        {rows.map(({ s, v, rs }, i) => {
          const y = PAD_TOP + i * rowH
          const col = labelColor(s.label)
          // kompakt: słupek, pod nim cienki rs, pod spodem Etykiety (nazwa + wartość)
          const barY = y + (compact ? 3 : 4)
          const rsY = barY + barH + (compact ? 3 : 3)
          const w = v == null ? 0 : Math.abs(v) * scale
          const bx = v == null ? x0 : v >= 0 ? x0 : x0 - w
          const rsw = rs == null ? 0 : Math.abs(rs) * rsScale
          const rsx = rs == null ? x0 : rs >= 0 ? x0 : x0 - rsw
          const valTxt = fmtSigma(v)
          const active = tip && tip.key === s.key

          // etykieta wartości: na końcu słupka, a gdy nie ma miejsca — wewnątrz
          let vx, anchor
          if (v == null || v >= 0) {
            anchor = 'start'
            vx = (v == null ? x0 : x0 + w) + 5
            if (vx + 52 > width - 2) { anchor = 'end'; vx = (v == null ? x0 : x0 + w) - 4 }
          } else {
            anchor = 'end'
            vx = x0 - w - 5
            if (vx - 52 < plotL - 4) { anchor = 'start'; vx = x0 - w + 4 }
          }

          const enter = e => setTip({
            key: s.key,
            x: e.nativeEvent?.offsetX ?? 0,
            y: e.nativeEvent?.offsetY ?? 0,
            pinned: false,
          })
          const click = e => {
            const x = e.nativeEvent?.offsetX ?? 0
            const yy = e.nativeEvent?.offsetY ?? 0
            setTip(t => (t && t.pinned && t.key === s.key ? null : { key: s.key, x, y: yy, pinned: true }))
          }

          return (
            <g key={s.key} data-testid={`sektor-flow-${s.key}`} data-flow-z={v}
              data-label={s.label || ''} data-key={s.key}
              style={{ cursor: 'pointer' }}
              onMouseEnter={enter} onMouseMove={enter} onClick={click}>
              {/* pole chwytu na cały wiersz — łatwe trafienie myszą/palcem */}
              <rect x={0} y={y} width={width} height={rowH}
                fill={active ? '#58a6ff14' : 'transparent'} />
              {v == null ? (
                <text x={x0 + 6} y={barY + barH - 1} style={{ fontSize: 10, fill: C.dim, fontStyle: 'italic' }}>
                  {MISSING}
                </text>
              ) : (
                <rect x={bx} y={barY} width={Math.max(1.5, w)} height={barH} rx={2}
                  fill={col} fillOpacity={active ? 1 : Math.min(1, 0.55 + Math.abs(v) / (maxAbs * 1.8 || 1))} />
              )}
              {rs != null && (
                <rect x={rsx} y={rsY} width={Math.max(1, rsw)} height={rsH} rx={1}
                  fill={rs >= 0 ? C.accent : '#ff7b72'} fillOpacity={active ? 0.95 : 0.5} />
              )}

              {compact ? (
                <>
                  <text x={4} y={y + 31} style={{ fontSize: 10, fontWeight: 700, fill: C.txt, fontFamily: MONO }}>
                    {s.key}
                  </text>
                  <text x={width - 4} y={y + 31} textAnchor="end"
                    style={{ fontSize: 10, fontFamily: MONO, fontWeight: 600,
                      fill: v != null && v > 0 ? C.ok : v != null && v < 0 ? C.bad : C.dim }}>
                    {valTxt}{rs != null ? `  ·  rs ${fmtRs(rs)}` : ''}
                  </text>
                </>
              ) : (
                <>
                  <text x={labelW - 6} y={barY + barH - 1} textAnchor="end"
                    style={{ fontSize: 10.5, fontWeight: 700, fill: C.txt, fontFamily: MONO }}>
                    {s.key}
                  </text>
                  <text x={vx} y={barY + barH - 1} textAnchor={anchor}
                    style={{ fontSize: 10, fontFamily: MONO, fontWeight: 600, fill: v == null ? C.dim : col }}>
                    {valTxt}
                  </text>
                  <text x={width - 4} y={rsY + rsH} textAnchor="end"
                    style={{ fontSize: 8.5, fontFamily: MONO, fill: C.dim }}>
                    rs {fmtRs(rs)}
                  </text>
                </>
              )}
            </g>
          )
        })}
      </svg>
      {tip && tipSector && (
        <SectorTip sector={tipSector} period={period} x={tip.x} y={tip.y} width={width} height={height} pinned={tip.pinned} />
      )}
      </div>
    </div>
  )
}

export default SectorFlowChart
