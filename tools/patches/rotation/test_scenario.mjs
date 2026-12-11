// Scenariusz z karty: „kasa ucieka z CORE do MEMY" — spreparowana kopia migawki.
import fs from 'fs'

const MF_TF = { '1d': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 }
const block = fs.readFileSync(new URL('./rot_block.js', import.meta.url), 'utf-8')
const { mfBuildRotation } = new Function('MF_TF', block + '\n; return { mfBuildRotation }')(MF_TF)

const cats = JSON.parse(fs.readFileSync(new URL('./mf/money_flow_snap.json', import.meta.url), 'utf-8')).categories
// MEMY: mocny napływ (zOi 2.4, zPrice 1.3 → flow_z_7d 1.85); CORE: silny odpływ (−2.1, −1.5 → −1.8)
cats.MEMY['7d'] = { ...cats.MEMY['7d'], zOi: 2.4, zPrice: 1.3 }
cats.CORE['7d'] = { ...cats.CORE['7d'], zOi: -2.1, zPrice: -1.5 }
const rot = mfBuildRotation(cats)

const s = rot.summary
const expect = 'kapitał wychodzi z CORE (-1.8σ) do MEMY (+1.9σ)' // flow_z_7d = 1.85 → 1 miejsce = +1.9σ
console.log('note      :', s.note)
console.log('breadth   :', s.breadth_note)
console.log('risk_on   :', s.risk_on_score, '| regime:', s.regime)
console.log('top_in/out:', s.top_inflow, '/', s.top_outflow)
console.log('MEMY rot  :', JSON.stringify(cats.MEMY.rotation))
console.log('CORE rot  :', JSON.stringify(cats.CORE.rotation))
const fail = []
if (s.note !== expect) fail.push(`note != "${expect}"`)
if (s.top_inflow !== 'MEMY') fail.push('top_inflow != MEMY')
if (s.top_outflow !== 'CORE') fail.push('top_outflow != CORE')
if (cats.MEMY.rotation.label !== 'inflow') fail.push('MEMY label != inflow')
if (cats.CORE.rotation.label !== 'outflow') fail.push('CORE label != outflow')
if (cats.MEMY.rotation.rank_inflow !== 1) fail.push('MEMY rank != 1')
if (cats.CORE.rotation.state !== 'LONG_LIQ') fail.push('CORE state != LONG_LIQ')
console.log('\n' + (fail.length ? 'FAIL: ' + fail.join(' | ') : 'SCENARIUSZ OK'))
process.exit(fail.length ? 1 : 0)
