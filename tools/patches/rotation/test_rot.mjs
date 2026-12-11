// Lokalny test warstwy rotacji na REALNEJ migawce /money-flow z VPS (bez produkcji).
import fs from 'fs'

const MF_TF = { '1d': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 }
const block = fs.readFileSync(new URL('./rot_block.js', import.meta.url), 'utf-8')
const { mfBuildRotation } = new Function('MF_TF', block + '\n; return { mfBuildRotation }')(MF_TF)

const snap = JSON.parse(fs.readFileSync(new URL('./mf/money_flow_snap.json', import.meta.url), 'utf-8'))
const cats = snap.categories
const rot = mfBuildRotation(cats)

const fail = []
const ok = (cond, msg) => { if (!cond) fail.push(msg) }

// 1) 12 sektorów ma rotation + rs_vs_core
const keys = Object.keys(cats)
ok(keys.length === 12, `sektorów ${keys.length} != 12`)
for (const g of keys) {
  ok(cats[g].rotation && typeof cats[g].rotation === 'object', `${g}: brak rotation`)
  ok(cats[g].rs_vs_core && '7d' in cats[g].rs_vs_core, `${g}: brak rs_vs_core.7d`)
}

// 2) flow_z = średnia zOi,zPrice (ta sama definicja co UI sectorFlowZ)
for (const g of keys) {
  const p = cats[g]['7d']
  const exp = Math.round(((Number(p.zOi) + Number(p.zPrice)) / 2) * 100) / 100
  ok(cats[g].rotation.flow_z_7d === exp, `${g}: flow_z_7d ${cats[g].rotation.flow_z_7d} != ${exp}`)
}

// 3) rs_vs_core = priceChange sektora − priceChange CORE
for (const tf of ['1d', '7d', '30d']) {
  for (const g of keys) {
    const exp = Math.round((Number(cats[g][tf].priceChange) - Number(cats.CORE[tf].priceChange)) * 10) / 10
    ok(cats[g].rs_vs_core[tf] === exp, `${g}/${tf}: rs ${cats[g].rs_vs_core[tf]} != ${exp}`)
  }
}

// 4) label wg progów ±1
for (const g of keys) {
  const z = (Number(cats[g]['7d'].zOi) + Number(cats[g]['7d'].zPrice)) / 2
  const exp = z >= 1 ? 'inflow' : z <= -1 ? 'outflow' : 'neutral'
  ok(cats[g].rotation.label === exp, `${g}: label ${cats[g].rotation.label} != ${exp}`)
}

// 5) state z zOi/zPrice 7d
for (const g of keys) {
  const p = cats[g]['7d'], zo = Number(p.zOi), zp = Number(p.zPrice)
  const exp = zo > 0 && zp > 0 ? 'NEW_LONGS' : zo < 0 && zp < 0 ? 'LONG_LIQ'
    : zo > 0 && zp < 0 ? 'SHORT_ADD' : zo < 0 && zp > 0 ? 'SHORT_COVER' : 'NEUTRAL'
  ok(cats[g].rotation.state === exp, `${g}: state ${cats[g].rotation.state} != ${exp}`)
}

// 6) rank_inflow = 1..12, unikalny, kolejność = flow_z_7d malejąco
const ranks = keys.map(g => cats[g].rotation.rank_inflow).sort((a, b) => a - b)
ok(JSON.stringify(ranks) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'rank_inflow nie jest 1..12: ' + ranks)
const byRank = keys.slice().sort((a, b) => cats[a].rotation.rank_inflow - cats[b].rotation.rank_inflow)
for (let i = 1; i < byRank.length; i++) {
  ok(cats[byRank[i - 1]].rotation.flow_z_7d >= cats[byRank[i]].rotation.flow_z_7d,
    `rank: ${byRank[i - 1]} (${cats[byRank[i - 1]].rotation.flow_z_7d}) < ${byRank[i]} (${cats[byRank[i]].rotation.flow_z_7d})`)
}

// 7) risk_on_score = ważona flow_z_7d × 25, clip ±100
let ws = 0, wt = 0
for (const g of keys) { const w = cats[g].tokens.length; ws += ((Number(cats[g]['7d'].zOi) + Number(cats[g]['7d'].zPrice)) / 2) * w; wt += w }
const expR = Math.max(-100, Math.min(100, Math.round((ws / wt) * 25 * 10) / 10))
ok(rot.summary.risk_on_score === expR, `risk_on_score ${rot.summary.risk_on_score} != ${expR}`)

// 8) summary.note po polsku z nazwami sektorów + breadth_note
ok(/[a-ząćęłńóśźż]/i.test(rot.summary.note || ''), 'note bez polskich znaków?')
ok(keys.includes(rot.summary.top_inflow), `top_inflow ${rot.summary.top_inflow} nie jest sektorem`)
ok(keys.includes(rot.summary.top_outflow), `top_outflow ${rot.summary.top_outflow} nie jest sektorem`)
ok(typeof rot.summary.breadth_note === 'string' && rot.summary.breadth_note.length > 20, 'breadth_note za krótki')

// 9) zero zmian w istniejących polach przepływów (poza dodanym rotation/rs_vs_core)
const orig = JSON.parse(fs.readFileSync(new URL('./mf/money_flow_snap.json', import.meta.url), 'utf-8')).categories
for (const g of keys) {
  for (const tf of ['1d', '7d', '30d']) {
    const a = orig[g][tf], b = cats[g][tf]
    for (const k of Object.keys(a)) ok(JSON.stringify(a[k]) === JSON.stringify(b[k]), `${g}/${tf}/${k} zmienione`)
  }
  ok(JSON.stringify(orig[g].tokens) === JSON.stringify(cats[g].tokens), `${g}: tokens zmienione`)
  ok(orig[g].coverage === cats[g].coverage && orig[g].share === cats[g].share, `${g}: coverage/share zmienione`)
}

console.log('SUMMARY:', JSON.stringify(rot.summary, null, 2))
console.log('\n' + 'SEKTOR'.padEnd(9) + 'flow_z_1d'.padStart(10) + 'flow_z_7d'.padStart(11) + 'rs7'.padStart(8) + '  label'.padEnd(11) + 'rank'.padStart(5) + '  state')
for (const g of byRank) {
  const c = cats[g], r = c.rotation
  console.log(g.padEnd(9) + String(r.flow_z_1d).padStart(10) + String(r.flow_z_7d).padStart(11) +
    String(r.rs_vs_core_7d).padStart(8) + '  ' + r.label.padEnd(9) + String(r.rank_inflow).padStart(5) + '  ' + r.state)
}
console.log('\n' + (fail.length ? 'FAIL ' + fail.length + ':\n - ' + fail.join('\n - ') : 'TESTY OK'))
process.exit(fail.length ? 1 : 0)
