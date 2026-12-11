// ─── ROTACJA SEKTORÓW (karta t_5858fe89, 30.11.2026) ─────────────────────────
// Warstwa CZYSTO ODCZYTOWA nad istniejącą matematyką przepływów: nic tutaj nie
// zmienia mfDelta / mfNearest / mfLoadSeries / mfVolumeWindow — korzysta wyłącznie
// z gotowych pól categories[g][tf] (zOi, zPrice, priceChange, tokens, share).
//
//  flow_z[TF]  = średnia zOi i zPrice tego horyzontu — TA SAMA definicja co kolumna
//                "flow_z" w UI (src/layers.js → sectorFlowZ), więc etykieta w API
//                i liczba w tabeli nie mogą się rozjechać.
//  rs_vs_core  = priceChange sektora − priceChange CORE (pkt proc.), 1d/7d/30d
//  rotation    = {flow_z_1d, flow_z_7d, flow_z_30d, rs_vs_core_7d, label, rank_inflow, state}
//                label: inflow gdy flow_z_7d >= +1, outflow gdy <= -1, inaczej neutral
//                state: z zOi/zPrice 7d — NEW_LONGS / LONG_LIQ / SHORT_ADD / SHORT_COVER / NEUTRAL
//                rank_inflow: 1 = największy napływ kapitału (flow_z_7d) wśród sektorów
//  summary     = {risk_on_score, top_inflow, top_outflow, note, breadth_note, breadth, regime}
//                risk_on_score = średnia flow_z_7d ważona liczbą tokenów × 25, obcięta do [-100,100]
const MF_CORE_KEY = 'CORE'
const MF_ROT_THRESH = 1.0
const MF_R2 = x => Math.round(x * 100) / 100
const MF_R1 = x => Math.round(x * 10) / 10

function mfFlowZ(cat, tf) {
  const p = cat && cat[tf]
  if (!p) return null
  const zo = Number(p.zOi), zp = Number(p.zPrice)
  if (!Number.isFinite(zo) || !Number.isFinite(zp)) return null
  return (zo + zp) / 2
}

function mfRotState(cat, tf) {
  const p = cat && cat[tf]
  if (!p) return 'NEUTRAL'
  const zo = Number(p.zOi), zp = Number(p.zPrice)
  if (!Number.isFinite(zo) || !Number.isFinite(zp)) return 'NEUTRAL'
  if (zo > 0 && zp > 0) return 'NEW_LONGS'
  if (zo < 0 && zp < 0) return 'LONG_LIQ'
  if (zo > 0 && zp < 0) return 'SHORT_ADD'
  if (zo < 0 && zp > 0) return 'SHORT_COVER'
  return 'NEUTRAL'
}

function mfRotLabel(z) {
  if (!Number.isFinite(z)) return 'neutral'
  if (z >= MF_ROT_THRESH) return 'inflow'
  if (z <= -MF_ROT_THRESH) return 'outflow'
  return 'neutral'
}

function mfSig(z) {
  return Number.isFinite(z) ? (z >= 0 ? '+' : '-') + Math.abs(z).toFixed(1) + 'σ' : 'brak danych'
}

/**
 * Dopisuje do każdego sektora `rs_vs_core` i `rotation` (mutacja categories)
 * i zwraca {summary, sectors}. Zero zmian w istniejących polach przepływów.
 */
function mfBuildRotation(categories) {
  const core = categories[MF_CORE_KEY]
  const rows = Object.keys(categories).map(g => {
    const cat = categories[g]
    const rs = {}
    for (const tf of Object.keys(MF_TF)) {
      const a = Number(cat[tf] && cat[tf].priceChange)
      const b = Number(core && core[tf] && core[tf].priceChange)
      rs[tf] = (Number.isFinite(a) && Number.isFinite(b)) ? MF_R1(a - b) : null
    }
    cat.rs_vs_core = { '1d': rs['1d'], '7d': rs['7d'], '30d': rs['30d'] }
    return {
      key: g, cat,
      z1: mfFlowZ(cat, '1d'), z7: mfFlowZ(cat, '7d'), z30: mfFlowZ(cat, '30d'),
      rs7: rs['7d'],
      w: Array.isArray(cat.tokens) ? cat.tokens.length : 0,
    }
  })

  // rank_inflow: 1 = największy napływ (flow_z_7d malejąco); brak danych => null
  const ordered = rows.filter(r => Number.isFinite(r.z7)).sort((a, b) => b.z7 - a.z7)
  const rank = new Map(ordered.map((r, i) => [r.key, i + 1]))

  for (const r of rows) {
    r.cat.rotation = {
      flow_z_1d: r.z1 == null ? null : MF_R2(r.z1),
      flow_z_7d: r.z7 == null ? null : MF_R2(r.z7),
      flow_z_30d: r.z30 == null ? null : MF_R2(r.z30),
      rs_vs_core_7d: r.rs7,
      label: mfRotLabel(r.z7),
      rank_inflow: rank.has(r.key) ? rank.get(r.key) : null,
      state: mfRotState(r.cat, '7d'),
    }
  }

  // risk_on_score = średnia flow_z_7d ważona liczbą tokenów × 25, obcięta do [-100, 100]
  let wSum = 0, wTot = 0
  for (const r of rows) {
    if (!Number.isFinite(r.z7) || !r.w) continue
    wSum += r.z7 * r.w; wTot += r.w
  }
  const wAvg = wTot > 0 ? wSum / wTot : null
  const riskOn = wAvg == null ? null : Math.max(-100, Math.min(100, MF_R1(wAvg * 25)))

  const inflow = ordered.filter(r => r.cat.rotation.label === 'inflow')
  const outflow = ordered.filter(r => r.cat.rotation.label === 'outflow').reverse()
  const best = ordered.length ? ordered[0] : null
  const worst = ordered.length ? ordered[ordered.length - 1] : null

  let note
  if (inflow.length && outflow.length) {
    note = 'kapitał wychodzi z ' + outflow[0].key + ' (' + mfSig(outflow[0].z7) + ') do ' +
      inflow[0].key + ' (' + mfSig(inflow[0].z7) + ')'
  } else if (inflow.length) {
    note = 'kapitał napływa do ' + inflow[0].key + ' (' + mfSig(inflow[0].z7) +
      '), wyraźnego odpływu nie ma (najsłabiej ' + (worst ? worst.key + ' ' + mfSig(worst.z7) : 'brak danych') + ')'
  } else if (outflow.length) {
    note = 'kapitał wychodzi z ' + outflow[0].key + ' (' + mfSig(outflow[0].z7) +
      '), wyraźnego napływu nie ma (najmocniej ' + (best ? best.key + ' ' + mfSig(best.z7) : 'brak danych') + ')'
  } else if (best && worst) {
    note = 'brak wyraźnej rotacji — wszystkie sektory w paśmie ±1σ (najmocniej ' + best.key + ' ' +
      mfSig(best.z7) + ', najsłabiej ' + worst.key + ' ' + mfSig(worst.z7) + ')'
  } else {
    note = 'brak danych do oceny rotacji (flow_z_7d nieobliczalne)'
  }

  const regime = riskOn == null ? 'brak danych'
    : riskOn >= 25 ? 'risk-on' : riskOn <= -25 ? 'risk-off' : 'mieszany'
  const breadth = {
    inflow: inflow.length, outflow: outflow.length,
    neutral: rows.length - inflow.length - outflow.length, sectors: rows.length,
  }
  const breadthNote = 'napływ ' + breadth.inflow + '/' + breadth.sectors +
    (inflow.length ? ' (' + inflow.map(r => r.key).join(', ') + ')' : '') +
    ' · odpływ ' + breadth.outflow + '/' + breadth.sectors +
    (outflow.length ? ' (' + outflow.map(r => r.key).join(', ') + ')' : '') +
    ' · neutralnie ' + breadth.neutral + '/' + breadth.sectors + ' · rynek ' + regime

  return {
    summary: {
      risk_on_score: riskOn,
      top_inflow: inflow.length ? inflow[0].key : (best ? best.key : null),
      top_outflow: outflow.length ? outflow[0].key : (worst ? worst.key : null),
      note,
      breadth_note: breadthNote,
      breadth,
      regime,
    },
    sectors: rows,
  }
}
