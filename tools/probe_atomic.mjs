// Test atomowego zapisu w runPostProcessing (karta t_5887397e).
// Wycina ŻYWĄ funkcję z /root/server.js (ten sam tekst, który działa na
// produkcji) i uruchamia ją na katalogu próbnym /root/atomic_probe/data.
// Produkcja nietknięta: process.chdir() na katalog próbny, w drzewie próbnym
// leży 15m/data.json z DUPLIKATEM ts, więc `changed === true` i zapis
// faktycznie się wykonuje (to jest ścieżka tmp + rename).
import fs from 'node:fs'
import path from 'node:path'

const PROBE = process.env.PROBE_PATH || '/tmp/atomic_probe'
const TOKEN = 'ZZTEST'
const base = path.join(PROBE, 'data', TOKEN, 'perp', 'hyperliquid')
for (const tf of ['15m', '1h', '1d']) fs.mkdirSync(path.join(base, tf), { recursive: true })

const now = Date.now()
const tfMs = 900000
const t1 = Math.floor((now - 3 * tfMs) / tfMs) * tfMs
const t2 = t1 + tfMs
// Dwie świece: pierwsza ZDUBLIKOWANA (ts ten sam, różny wolumen) + rozjechany OHLC.
const row15 = (ts, o, h, l, c, v) => [ts, o, h, l, c, v]
const dup = [
  row15(t1, 1, 1, 1, 1, 10),
  row15(t1, 1, 1, 1, 1, 99), // duplikat ts z wyższym wolumenem -> musi wygrać
  row15(t2, 2, 1.0, 3.0, 2, 5), // high < low -> OHLC do naprawy
]
fs.writeFileSync(path.join(base, '15m', 'data.json'), JSON.stringify(dup))
fs.writeFileSync(path.join(base, '1h', 'data.json'), JSON.stringify([row15(t1, 1, 2, 0.5, 1.5, 7)]))
fs.writeFileSync(path.join(base, '1d', 'data.json'), JSON.stringify([row15(t1, 1, 2, 0.5, 1.5, 7)]))

const src = fs.readFileSync(process.env.SERVER_JS || path.resolve(__dirname, '..', 'server.js'), 'utf-8')
const from = src.indexOf('async function runPostProcessing()')
const to = src.indexOf('// Agregacja 1h -> 3h dla WSZYSTKICH zrodel danego tokena')
if (from < 0 || to < 0 || to < from) { console.log('FAIL: nie udalo sie wyciac funkcji'); process.exit(1) }
const block = src.slice(from, to)
if (!block.includes("filePath + '.tmp'")) { console.log('FAIL: wyciety blok nie zawiera tmp+rename'); process.exit(1) }
if (!block.includes('renameSync')) { console.log('FAIL: brak renameSync w wycietym bloku'); process.exit(1) }

const factory = new Function('fs', 'path', 'aggregateAllSources1hTo3h', 'console',
  `${block}\n; return runPostProcessing`)
const fn = factory(fs, path, async () => {}, console)

process.chdir(PROBE)
const report = await fn()

const f15 = path.join(base, '15m', 'data.json')
const out = JSON.parse(fs.readFileSync(f15, 'utf-8'))
const tmps = []
;(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else if (e.name.endsWith('.tmp')) tmps.push(p)
  }
})(path.join(PROBE, 'data'))

const checks = {
  report_shape: typeof report.duplicatesFixed === 'number',
  dedup_liczba_wierszy: out.length === 2,
  dedup_wygral_wyzszy_wolumen: Number(out[0][5]) === 99,
  flaga_forming_7_pol: out.every((c) => c.length === 7),
  ohlc_naprawiony_h_ge_l: out.every((c) => Number(c[2]) >= Number(c[3])),
  brak_plikow_tmp: tmps.length === 0,
}
console.log(JSON.stringify({ checks, tmp_files: tmps, report, out }, null, 2))
fs.rmSync(PROBE, { recursive: true, force: true })
const ok = Object.values(checks).every(Boolean)
console.log(ok ? 'PROBE OK' : 'PROBE FAIL')
process.exit(ok ? 0 : 1)
