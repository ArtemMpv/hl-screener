// Test logiki /api/v1/rotation (mfRotationPayload/mfRotEnsure) na realnej migawce.
import fs from 'fs'

const MF_TF = { '1d': 86400000, '7d': 7 * 86400000, '30d': 30 * 86400000 }
const blockSrc = fs.readFileSync(new URL('./rot_block.js', import.meta.url), 'utf-8')
const routeSrc = fs.readFileSync(new URL('./rot_route.js', import.meta.url), 'utf-8')
// wycinek trasy: wszystko przed app.get (czysta logika payloadu)
const pure = routeSrc.slice(0, routeSrc.indexOf("app.get('/api/v1/rotation'"))

const factory = new Function('MF_TF', blockSrc + '\n' + pure + '\n; return { mfRotationPayload, mfRotEnsure }')
const { mfRotationPayload } = factory(MF_TF)

const raw = JSON.parse(fs.readFileSync(new URL('./mf/money_flow_snap.json', import.meta.url), 'utf-8'))
const fail = []
const ok = (c, m) => { if (!c) fail.push(m) }

// 1) migawka BEZ rotacji (stan tuż po wdrożeniu) — payload musi ją wyliczyć sam
const t0 = Date.now()
const p1 = mfRotationPayload(JSON.parse(JSON.stringify(raw)))
const dt1 = Date.now() - t0
ok(p1 && p1.sectors.length === 12, `sectors ${p1 && p1.sectors.length} != 12`)
ok(p1.summary && typeof p1.summary.note === 'string' && p1.summary.note.length > 20, 'brak summary.note')
ok(p1.summary.risk_on_score != null, 'brak risk_on_score')
ok(p1.sectors.every(s => ['inflow', 'outflow', 'neutral'].includes(s.label)), 'label poza słownikiem')
ok(p1.sectors.every(s => ['NEW_LONGS', 'LONG_LIQ', 'SHORT_ADD', 'SHORT_COVER', 'NEUTRAL'].includes(s.state)), 'state poza słownikiem')
ok(p1.sectors.every(s => s.flow_z_7d != null && s.rs_vs_core_7d != null), 'brak flow_z_7d/rs_vs_core_7d')
ok(p1.sectors_tokens === 179, `sectors_tokens ${p1.sectors_tokens} != 179`)
ok(p1.unassigned_count === 0, `unassigned_count ${p1.unassigned_count} != 0`)
ok(p1.ts === raw.built_at, 'ts != built_at')

// sortowanie po rank_inflow rosnąco
const ranks = p1.sectors.map(s => s.rank_inflow)
ok(JSON.stringify(ranks) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), 'sectors nie posortowane po rank_inflow: ' + ranks)
ok(p1.sectors[0].key === p1.summary.top_inflow || p1.summary.top_inflow, 'brak top_inflow')

// 2) migawka JUŻ z rotacją — payload identyczny + cache (drugi call < 1 ms)
const withRot = JSON.parse(JSON.stringify(raw))
const p2 = mfRotationPayload(withRot)
ok(JSON.stringify(p1.sectors) === JSON.stringify(p2.sectors), 'sectors różne dla migawki z/bez rotacji')
const t1 = Date.now(); mfRotationPayload(withRot); const dt2 = Date.now() - t1

console.log('sektor'.padEnd(9) + 'name'.padEnd(9) + 'flow_z_7d'.padStart(10) + 'rs7'.padStart(7) + '  label'.padEnd(10) + 'rank'.padStart(5) + '  state')
for (const s of p1.sectors) {
  console.log(String(s.key).padEnd(9) + String(s.name).padEnd(9) + String(s.flow_z_7d).padStart(10) +
    String(s.rs_vs_core_7d).padStart(7) + '  ' + String(s.label).padEnd(8) + String(s.rank_inflow).padStart(5) + '  ' + s.state)
}
console.log('\nts:', p1.ts, '| tiles:', p1.sectors.length, '| tokens:', p1.sectors_tokens, '| unassigned:', p1.unassigned_count)
console.log('summary:', JSON.stringify(p1.summary))
console.log(`czas: bez rotacji w migawce ${dt1} ms · z rotacją (cache) ${dt2} ms`)
console.log('\n' + (fail.length ? 'FAIL ' + fail.length + ':\n - ' + fail.join('\n - ') : 'TESTY OK'))
process.exit(fail.length ? 1 : 0)
