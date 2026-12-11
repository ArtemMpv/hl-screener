#!/usr/bin/env node
// Eksport produkcyjnego scoringu "NOWY SYSTEM" poza przeglądarką.
//
// Wyciąga z src/ScreenerTable.jsx (BEZ modyfikacji pliku źródłowego) funkcje:
//   calc*Variants (top-level) oraz calcTFScore / aggregateAllVariants (wewnątrz komponentu),
// bundluje je esbuildem razem z src/*-stats.js i liczy wynik na wejściach z VPS.
//
// Wejście (stdin):  {"tokens":[{"symbol":"BTC","price":82000,"tfs":{"15m":{...ind},"1h":{...},"3h":{...},"1d":{...}}}]}
// Wyjście (stdout): {"BTC":{"tf":{"15m":{buy,sell,total},...},"scalp_w":{buy,sell,total},"swing_w":{...},
//                           "scalp_unw":N,"swing_unw":N}}
//   tf         = calcTFScore na surowym indicators per TF (ścieżka renderNewSystemPanel / NewSystemTFBox w UI)
//   scalp_w    = aggregateAllVariants(...,'scalp') — wagi 15m=1 1h=2 (ścieżka zamierzona, martwy blok w fazie TECHNICALS)
//   scalp_unw  = suma total 15m+1h bez wag (to co pokazuje panel "NOWY SYSTEM" po rozwinięciu wiersza)
//   swing_*    = analogicznie 3h+1d (wagi 3h=3, 1d=5)
//
// Użycie: node tools/scoring-export/scoring-export.mjs < input.json > output.json
// Env: HL_REPO = ścieżka do repo (domyślnie katalog o dwa poziomy wyżej od tego pliku)

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const REPO = process.env.HL_REPO || path.resolve(here, '../..')
const require = createRequire(path.join(REPO, 'package.json'))
const esbuild = require('esbuild')

const SRC = path.join(REPO, 'src/ScreenerTable.jsx')
const lines = fs.readFileSync(SRC, 'utf8').split('\n')

// Top-level: "const NAME = ..." ... kończy się linią "}"
function grabTop(name) {
  const i = lines.findIndex(l => l.startsWith(`const ${name} = `))
  if (i < 0) throw new Error(`brak ${name} w ${SRC}`)
  const out = []
  for (let j = i; j < lines.length; j++) {
    out.push(lines[j])
    if (lines[j] === '}') break
  }
  return out.join('\n')
}

// Wewnątrz komponentu: "  const NAME = ..." ... kończy się linią "  }"
function grabInner(name) {
  const i = lines.findIndex(l => l.startsWith(`  const ${name} = `))
  if (i < 0) throw new Error(`brak ${name} w ${SRC}`)
  const out = []
  for (let j = i; j < lines.length; j++) {
    out.push(lines[j])
    if (lines[j] === '  }') break
  }
  return out.join('\n')
}

const topNames = ['calcBBVariants', 'calcRSIVariants', 'calcSMAVariants', 'calcVWAPVariants',
  'calcTDVariants', 'calcOBVVariants', 'calcADLVariants', 'calcPSARVariants', 'calcPIVOTVariants']
const innerNames = ['calcTFScore', 'aggregateAllVariants']

const statsImports = [
  ['bb-stats.js', ['getBBMultiplier']],
  ['rsi-stats.js', ['getRSIMultiplier', 'getRSIVariantStats']],
  ['sma-stats.js', ['getSMAMultiplier']],
  ['vwap-stats.js', ['getVWAPMultiplier']],
  ['pivot-stats.js', ['getPIVOTMultiplier']],
  ['obv-stats.js', ['getOBVMultiplier']],
  ['td-stats.js', ['getTDMultiplier']],
  ['adl-stats.js', ['getADLMultiplier']],
  ['psar-stats.js', ['getPSARMultiplier']],
]

const importLines = statsImports.map(([f, names]) =>
  `import { ${names.join(', ')} } from ${JSON.stringify(path.join(REPO, 'src', f))};`)

const entry = [
  ...topNames.map(grabTop),
  ...innerNames.map(grabInner),
  // Wewnętrzna ścieżka: jak blok "ALL VARIANTS SCORING" (ScreenerTable.jsx ~579-676)
  `function buildAllResults(tfInds, price) {
     const res = {}
     for (const tf of ['15m', '1h', '3h', '1d']) {
       const ind = tfInds[tf]
       if (!ind) continue
       const put = (k, v) => {
         if (Object.keys(v).length > 0) { res[k] = res[k] || {}; res[k][tf] = { ...(res[k][tf] || {}), ...v } }
       }
       put('bb', calcBBVariants(ind, price))
       res._raw = res._raw || {}
       res._raw[tf] = { ...ind }   // pełny surowy ind — ta sama wartość co allIndicatorResults._raw w UI
       put('rsi', calcRSIVariants(ind))
       put('sma', calcSMAVariants(ind, price))
       put('vwap', calcVWAPVariants(ind, price))
       put('td', calcTDVariants(ind))
       put('obv', calcOBVVariants(ind))
       put('adl', calcADLVariants(ind))
       put('psar', calcPSARVariants(ind, price))
       put('pivot', calcPIVOTVariants(ind, price))
     }
     return res
   }`,
  `const __log = console.log; console.log = () => {};
   const __read = () => new Promise(r => { let d=''; process.stdin.on('data', c => d += c); process.stdin.on('end', () => r(d)) });
   const __input = JSON.parse(await __read());
   const out = {};
   for (const t of __input.tokens) {
     const price = Number(t.price) || 0;
     const tfs = t.tfs || {};
     const tfRes = {};
     for (const tf of ['15m', '1h', '3h', '1d']) {
       if (tfs[tf]) tfRes[tf] = calcTFScore(tfs[tf], price, t.symbol, tf)
     }
     const pick = r => r ? { buy: r.buy, sell: r.sell, total: r.total } : null
     const tfOut = {}
     for (const tf of Object.keys(tfRes)) tfOut[tf] = { buy: tfRes[tf].buy, sell: tfRes[tf].sell, total: tfRes[tf].total }
     const all = buildAllResults(tfs, price)
     const priceForScoring = (tfs['1h'] && price) || price
     const scalpW = aggregateAllVariants(all, 'scalp', t.symbol, priceForScoring)
     const swingW = aggregateAllVariants(all, 'swing', t.symbol, priceForScoring)
     const sumUnw = (a, b) => {
       const x = tfOut[a], y = tfOut[b]
       if (!x && !y) return null
       return Math.round(((x?.total || 0) + (y?.total || 0)) * 100) / 100
     }
     out[t.symbol] = {
       tf: tfOut,
       scalp_w: pick(scalpW),
       swing_w: pick(swingW),
       scalp_unw: sumUnw('15m', '1h'),
       swing_unw: sumUnw('3h', '1d'),
     }
   }
   __log(JSON.stringify(out))`,
].join('\n\n')

// Bundle w katalogu tymczasowym (scratch), nie w repo
const scratch = process.env.TMPDIR || os.tmpdir()
fs.mkdirSync(scratch, { recursive: true })
const entryFile = path.join(scratch, `scoring-entry-${process.pid}.mjs`)
// Uwaga: entry importuje stats przez file:// URL — esbuild to rozwiązuje
fs.writeFileSync(entryFile, `${importLines.join('\n')}\n\n(async () => {\n${entry}\n})().catch(e => { process.stderr.write(String(e && e.stack || e) + '\\n'); process.exit(1) })\n`)

const result = await esbuild.build({
  entryPoints: [entryFile],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  logLevel: 'silent',
})
const bundleFile = entryFile.replace(/\.mjs$/, '.bundle.mjs')
fs.writeFileSync(bundleFile, result.outputFiles[0].text)
fs.rmSync(entryFile, { force: true })
try {
  await import(pathToFileURL(bundleFile).href)
} finally {
  fs.rmSync(bundleFile, { force: true })
}
