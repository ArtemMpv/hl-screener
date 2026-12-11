// ─── SEKTORY MONEY FLOW — jedno źródło prawdy ────────────────────────────────
// Decyzja PM (Artem, 29.11.2026, amendment 30.11): taksonomia sektorów v1 —
// 12 sektorów, każdy token uniwersum dokładnie w jednym sektorze.
//
//   <dataDir>/sectors.json   →  { KLUCZ: { label: string, tokens: string[] } }
//   <dataDir>/universe.json  →  [ "BTC", "ETH", ... ]  (albo { tokens: [...] })
//
// Reguły walidacji:
//   BŁĄD GŁOŚNY (errors[] + stderr, nigdy cichy fallback):
//     · sektor w dwóch miejscach / token w dwóch sektorach (duplikat)
//     · token spoza universe.json
//     · plik nieczytelny, sektor bez label/tokens
//   NIE jest błędem (amendment PM 30.11):
//     · token z universe.json bez sektora → kosz `INNE` (auto), flaga w UI
//       „nieprzypisane: N” + dzienny raport listy nieprzypisanych
//
// CLI: node mf_sectors.mjs [dataDir]  → raport JSON, exit 1 przy błędach.
import fs from 'node:fs'
import path from 'node:path'

export const UNASSIGNED_KEY = 'INNE'
export const UNASSIGNED_LABEL = 'Nieprzypisane (auto)'

export function loadSectors({ dataDir = '/root/data' } = {}) {
  const errors = []
  const sectorsPath = path.join(dataDir, 'sectors.json')
  const universePath = path.join(dataDir, 'universe.json')

  // 1. uniwersum (lista tokenów)
  let universe = null
  try {
    const raw = JSON.parse(fs.readFileSync(universePath, 'utf-8'))
    if (Array.isArray(raw)) universe = raw.map(String)
    else if (raw && Array.isArray(raw.tokens)) universe = raw.tokens.map(String)
    else errors.push('universe.json: oczekiwana tablica tokenów (albo {tokens: []}) — ' + universePath)
  } catch (e) {
    errors.push('universe.json: nie można odczytać (' + e.message + ') — ' + universePath)
  }
  const universeSet = new Set(universe || [])

  // 2. sektory
  let sectors = null
  try {
    sectors = JSON.parse(fs.readFileSync(sectorsPath, 'utf-8'))
  } catch (e) {
    errors.push('sectors.json: nie można odczytać (' + e.message + ') — ' + sectorsPath)
  }
  if (sectors != null && (typeof sectors !== 'object' || Array.isArray(sectors))) {
    errors.push('sectors.json: oczekiwany obiekt {KLUCZ: {label, tokens[]}}')
    sectors = null
  }

  const groups = {}
  if (sectors) {
    for (const [key, def] of Object.entries(sectors)) {
      if (!def || typeof def !== 'object' || Array.isArray(def)) {
        errors.push('sektor ' + key + ': oczekiwany obiekt {label, tokens[]}')
        continue
      }
      if (typeof def.label !== 'string' || !def.label.trim()) {
        errors.push('sektor ' + key + ': brak etykiety (label)')
      }
      if (!Array.isArray(def.tokens) || def.tokens.length === 0) {
        errors.push('sektor ' + key + ': brak listy tokenów (tokens[])')
        continue
      }
      groups[key] = { label: def.label, tokens: def.tokens.map(String) }
    }
  }

  // 3. walidacja krzyżowa: duplikaty (BŁĄD) · tokeny spoza uniwersum (BŁĄD)
  const owner = new Map()
  for (const [key, def] of Object.entries(groups)) {
    for (const tok of def.tokens) {
      const prev = owner.get(tok)
      if (prev === key) {
        errors.push('sektor ' + key + ': token ' + tok + ' powtórzony w tym samym sektorze')
        continue
      }
      if (prev) {
        errors.push('token ' + tok + ' w dwóch sektorach: ' + prev + ' i ' + key)
        continue
      }
      owner.set(tok, key)
      if (universe && !universeSet.has(tok)) {
        errors.push('token ' + tok + ' (sektor ' + key + ') nie występuje w universe.json')
      }
    }
  }

  // 4. tokeny uniwersum bez sektora → kosz INNE (nie błąd, flaga w UI + raport dzienny)
  const unassigned = []
  if (universe) {
    for (const tok of universe) {
      if (!owner.has(tok)) { unassigned.push(tok); owner.set(tok, UNASSIGNED_KEY) }
    }
  }
  if (unassigned.length) {
    if (!groups[UNASSIGNED_KEY]) groups[UNASSIGNED_KEY] = { label: UNASSIGNED_LABEL, tokens: [] }
    const bucket = groups[UNASSIGNED_KEY]
    for (const tok of unassigned) if (!bucket.tokens.includes(tok)) bucket.tokens.push(tok)
    bucket.auto = true
    bucket.unassigned = unassigned.slice()
  }

  return {
    groups,
    errors,
    unassigned,
    stats: {
      sectors: Object.keys(groups).length,
      tokens: owner.size,
      universe: universe ? universe.length : null,
      unassigned: unassigned.length,
    },
    paths: { sectorsPath, universePath },
  }
}

// ─── Dzienny raport nieprzypisanych ──────────────────────────────────────────
// Zapisuje <dataDir>/money_flow_unassigned.json (nadpisywany, gdy zmieni się data
// albo lista) — czytelny „raport dnia” bez sięgania do journala.
export function writeUnassignedDailyReport({ dataDir = '/root/data', unassigned = [], now = Date.now() } = {}) {
  const file = path.join(dataDir, 'money_flow_unassigned.json')
  const date = new Date(now).toISOString().slice(0, 10)
  const tokens = [...unassigned].sort()
  let prev = null
  try { prev = JSON.parse(fs.readFileSync(file, 'utf-8')) } catch { prev = null }
  const sameDay = prev && prev.date === date
  const sameList = prev && Array.isArray(prev.tokens) && prev.tokens.length === tokens.length &&
    prev.tokens.every((t, i) => t === tokens[i])
  if (tokens.length === 0 && (!prev || (sameDay && sameList))) return { written: false, file }
  const report = {
    date,
    updated_at: new Date(now).toISOString(),
    count: tokens.length,
    tokens,
    note: 'Tokeny z universe.json bez sektora w sectors.json — trafiły do kosza INNE. Uzupełnij mapowanie.',
  }
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(report, null, 2))
  fs.renameSync(tmp, file)
  return { written: true, file, report }
}

// ─── CLI (walidator) ─────────────────────────────────────────────────────────
const invoked = process.argv[1] || ''
if (invoked.endsWith('mf_sectors.mjs')) {
  const dataDir = process.argv[2] || '/root/data'
  const r = loadSectors({ dataDir })
  let report = null
  if (r.unassigned.length) report = writeUnassignedDailyReport({ dataDir, unassigned: r.unassigned })
  const out = {
    ok: r.errors.length === 0,
    stats: r.stats,
    paths: r.paths,
    per_sector: Object.fromEntries(Object.entries(r.groups).map(([k, v]) => [k, v.tokens.length])),
    unassigned: r.unassigned,
    report_file: report && report.written ? report.file : null,
    errors: r.errors,
  }
  console.log(JSON.stringify(out, null, 2))
  process.exit(r.errors.length ? 1 : 0)
}
