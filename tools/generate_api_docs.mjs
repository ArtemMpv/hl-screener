#!/usr/bin/env node
/**
 * generate_api_docs.mjs — generuje docs/API.md na podstawie kodu.
 *
 * SKAD: skanuje server.js + backend/*.js i zbiera trasy (metoda, ścieżka, plik).
 * PO CO: dokumentacja API nie rozjeżdża się z kodem — przebudowuj ją po zmianie tras.
 *
 * Uruchomienie:  node tools/generate_api_docs.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const GROUPS = [
  { title: 'Rdzeń aplikacji', match: /^server\.js$/, note: 'Dane rynkowe, wskaźniki, agregacja, cron, WebSocket.' },
  { title: 'Obserwacje i plany', match: /observationsRoutes\.js$/, note: 'CRUD obserwacji, plany (entry/SL/TP), paper trading, korekty poziomów.' },
  { title: 'Scoring', match: /scoring(Routes|Service)\.js$|scoreRoutes\.js$/, note: 'Ranking, konfiguracja modelu, profile reżimowe, backtest.' },
  { title: 'Silniki', match: /ichimokuRsiRoutes\.js$|bollingerConfirmRoutes\.js$|EngineHealth/i, note: 'Ichimoku+RSI, Bollinger confirm, health silników.' },
  { title: 'Triage i kalibracja', match: /triageRoutes\.js$|calibrationRoutes\.js$/, note: 'Triage T0/T1/T2, kalibracja score → WR/PF.' },
  { title: 'Poziomy, flow, rynek', match: /levelsRoutes\.js$|liqLevels\.js$|spotRoutes\.js$|oiSummaryRoutes\.js$|money-flow/i, note: 'Poziomy D/W/M, likwidacje, spot, OI, flow sektorów.' },
  { title: 'Paper trading i decyzje', match: /decisionsRoutes\.js$|paperMetrics\.js$|paperPf\.js$/, note: 'Decyzje, raporty, metryki paper tradingu.' },
  { title: 'Stan i pozostałe', match: /.*/, note: 'Stan systemu, snapshoty, konfiguracja, health.' },
]

function collect() {
  const routes = []
  const files = ['server.js']
  const backendDir = path.join(ROOT, 'backend')
  for (const f of fs.readdirSync(backendDir)) if (f.endsWith('.js')) files.push(path.join('backend', f))

  for (const rel of files) {
    const abs = path.join(ROOT, rel)
    if (!fs.existsSync(abs)) continue
    const src = fs.readFileSync(abs, 'utf8')
    const lines = src.split('\n')
    lines.forEach((line, i) => {
      const m = line.match(/\b(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/)
      if (!m) return
      const method = m[1].toUpperCase()
      const routePath = m[2]
      // komentarz nad trasa (dokumentacja)
      let note = ''
      for (let j = i - 1; j >= 0 && j > i - 6; j--) {
        const c = lines[j].trim()
        if (c.startsWith('//') || c.startsWith('*') || c.startsWith('/*')) {
          const t = c.replace(/^\/\/\s*|^\*\s*|^\/\*\*\s*|\s*\*\/$/g, '').trim()
          if (t && !t.startsWith('===') && t.length > 8) { note = t; break }
        } else if (c) break
      }
      routes.push({ method, path: routePath, file: rel, line: i + 1, note })
    })
  }
  return routes
}

function groupOf(file) {
  const base = path.basename(file)
  for (const g of GROUPS) if (g.match.test(base) || g.match.test(file)) return g.title
  return 'Stan i pozostałe'
}

const routes = collect()
const byGroup = new Map()
for (const r of routes) {
  const g = groupOf(r.file)
  if (!byGroup.has(g)) byGroup.set(g, [])
  byGroup.get(g).push(r)
}

const out = []
out.push('# API — spis tras')
out.push('')
out.push('> Generowane automatycznie: `node tools/generate_api_docs.mjs`')
out.push('> Źródło: `server.js` + `backend/*.js`. Liczba tras: **' + routes.length + '**.')
out.push('')
out.push('Kolejność w tabeli jest taka sama jak w kodzie — grupa = moduł właściciel.')
out.push('')
out.push('| Metoda | Ścieżka | Moduł | Uwagi |')
out.push('|---|---|---|---|')
for (const [g, rs] of byGroup) {
  out.push('')
  out.push(`## ${g}`)
  out.push('')
  const gdef = GROUPS.find(x => x.title === g)
  if (gdef && gdef.note) out.push(`_${gdef.note}_`)
  out.push('')
  out.push('| Metoda | Ścieżka | Plik | Uwagi |')
  out.push('|---|---|---|---|')
  for (const r of rs.sort((a, b) => a.path.localeCompare(b.path))) {
    out.push(`| \`${r.method}\` | \`${r.path}\` | \`${r.file}\` | ${r.note ? r.note.replace(/\|/g, '\\|') : ''} |`)
  }
}
out.push('')
out.push('---')
out.push('')
out.push('## Konwencje')
out.push('')
out.push('- Ścieżki bez prefiksu `/api` to **zewnętrzne** (dane rynkowe, historia, wykresy).')
out.push('- Ścieżki `/api/v1/...` to **wewnętrzne** (kontrakt aplikacji: obserwacje, scoring, stan).')
out.push('- Endpointy `/api/v1/state` i `/api/v1/score/health` są **źródłem prawdy o aktualności danych** —')
out.push('  UI pokazuje „stale" / „brak danych" dokładnie wtedy, gdy one tego nie potwierdzają.')
out.push('')

const dest = path.join(ROOT, 'docs', 'API.md')
fs.mkdirSync(path.dirname(dest), { recursive: true })
fs.writeFileSync(dest, out.join('\n'))
console.log(`OK — docs/API.md (${routes.length} tras, ${byGroup.size} grup)`)
