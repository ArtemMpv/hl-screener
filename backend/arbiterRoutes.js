import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
/**
 * ARBITER — endpoint raportu kontroli calego lancucha.
 *
 *   GET /api/v1/reports/arbiter            -> scorecard.json (cache 60 s)
 *   GET /api/v1/reports/arbiter/summary    -> tylko tabela zdrowia + waskie gardla
 *
 * Endpoint NIE liczy niczego sam. Czyta plik produkowany przez
 * <OBS_DIR>/arbiter.py (cron, co godzine po przebiegu silnika).
 * Jedno zrodlo prawdy = skrypt w Pythonie; JS tylko serwuje.
 */
'use strict'

import fs from 'fs'
import path from 'path'

const FILE = process.env.ARBITER_REPORT || path.join(__dirname, '..', 'data', 'arbiter', 'scorecard.json')
const MAX_AGE_MS = 60 * 1000

let cache = { mtime: 0, body: null }

function load() {
  let stat
  try {
    stat = fs.statSync(FILE)
  } catch (e) {
    return { error: 'brak raportu (uruchom arbiter.py)', path: FILE }
  }
  const now = Date.now()
  if (cache.body && stat.mtimeMs === cache.mtime && now - cache.at < MAX_AGE_MS) {
    return cache.body
  }
  try {
    const body = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    cache = { mtime: stat.mtimeMs, at: now, body }
    return body
  } catch (e) {
    return { error: 'raport nieczytelny: ' + e.message, path: FILE }
  }
}

export function setupArbiterRoutes(app) {
  app.get(['/reports/arbiter', '/api/reports/arbiter', '/api/v1/reports/arbiter'],
    (req, res) => {
      const body = load()
      if (body.error) return res.status(503).json(body)
      res.json(body)
    })

  app.get(['/reports/arbiter/summary', '/api/reports/arbiter/summary',
    '/api/v1/reports/arbiter/summary'], (req, res) => {
    const body = load()
    if (body.error) return res.status(503).json(body)
    res.json({
      generated_at: body.generated_at,
      health: body.health,
      funnel: body.funnel,
      scorecard: body.scorecard,
      artifacts: (body.artifacts || []).length,
    })
  })
}
