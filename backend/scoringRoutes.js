import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { DEFAULT_SCORING_CONFIG, SCORING_PRESETS, evaluateToken, aggregateAllVariantsWithConfig } from '../src/scoringEngine.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// ═══════════════════════════════════════════════════════════════════════
// ⚠️ LEGACY / DEPRECATED (karta t_481e93a8, 2026-12-01)
//
// Ten moduł obsługuje STARĄ konfigurację 9 wskaźników (`scalp`/`swing`,
// profil 'momentum' z 17.11.2026) zapisaną w `/root/data/scoring-config.json`.
//
// JEDYNYM źródłem prawdy dla konfiguracji jest od 26.11.2026:
//     `score_config` (id = 1) w `/root/data/scoring/scoring/score.sqlite`
//     → GET/POST `/api/v1/score/config`  (moduł: backend/scoreRoutes.js)
// a jedynym kanonicznym score są osie `trend` / `extremity` / `flow`
// z `/api/v1/score/batch` (wzór: src/axes-canonical.mjs).
//
// Dlatego:
//   • GET /api/scoring/config  → 200, ale z `deprecated: true` + nagłówkami
//     `Deprecation: true` i `Sunset` po to, żeby każdy konsument zobaczył status
//     w odpowiedzi, a nie musiał czytać kodu,
//   • POST /api/scoring/config → 410 Gone. Zapisywanie do martwego magazynu
//     byłoby cichym rozjazdem dwóch konfiguracji (dokładnie to, co audyt wykrył),
//     więc jest zablokowane, a nie tylko „oznaczone”.
//   • `/api/scoring/evaluate`  → 410 (było wcześniej, ACCEPT-C3).
//
// Gdy grep po `/root` nie znajdzie ANI JEDNEGO konsumenta GET (poza komentarzami
// w src/components/ModelScoringView.jsx), cały moduł można usunąć razem z plikiem
// `scoring-config.json` — patrz audyt 2026-12-01.
// ═══════════════════════════════════════════════════════════════════════

const LEGACY_DEPRECATION_NOTICE = {
  deprecated: true,
  endpoint: '/api/scoring/config',
  replaced_by: '/api/v1/score/config',
  canonical_score: '/api/v1/score/batch (osie trend/extremity/flow)',
  reason:
    'Konfiguracja 9 wskaznikow (scalp/swing) jest zamrozona od reformy 3 osi (30.11.2026). ' +
    'Jedynym zrodlem prawdy jest tabela score_config w data/scoring/score.sqlite.',
  legacy_file: path.join(__dirname, '..', 'data', 'scoring-config.json'),
}

function markLegacyDeprecated(res, status = 200) {
  res.set('Deprecation', 'true')
  res.set('Sunset', 'Wed, 31 Dec 2026 23:59:59 GMT')
  res.set('Link', '</api/v1/score/config>; rel="successor-version"')
  res.set('Warning', '299 - "Deprecated API: use /api/v1/score/config"')
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
  return res.status(status)
}

export function setupScoringRoutes(app) {
  const CONFIG_DIR = fs.existsSync(process.env.DATA_DIR || path.join(__dirname, '..', 'data')) ? (process.env.DATA_DIR || path.join(__dirname, '..', 'data')) : path.join(__dirname, 'data')
  const CONFIG_FILE = path.join(CONFIG_DIR, 'scoring-config.json')

  let activeConfig = JSON.parse(JSON.stringify(DEFAULT_SCORING_CONFIG))

  // Wczytaj zapisaną konfigurację jeśli istnieje
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, 'utf-8')
      const parsed = JSON.parse(raw)
      if (parsed && parsed.indicators) {
        activeConfig = parsed
        console.log('[SCORING-API] Wczytano konfigurację wag z pliku:', activeConfig.name || activeConfig.id)
      }
    }
  } catch (e) {
    console.error('[SCORING-API] Błąd odczytu konfiguracji wag:', e.message)
  }

  // 1. Pobierz aktywną konfigurację i listę presetów — ⚠️ DEPRECATED (patrz nagłówek).
  app.get('/api/scoring/config', (req, res) => {
    markLegacyDeprecated(res, 200).json({
      ok: true,
      ...LEGACY_DEPRECATION_NOTICE,
      config: activeConfig,
      presets: SCORING_PRESETS,
    })
  })

  // 2. Zapis konfiguracji wag — ZABLOKOWANY (410). Dwa magazyny konfiguracji to
  //    dokładnie ten rozjazd, który wykrył audyt: UI/agent zapisywał wagi do
  //    scoring-config.json, a /api/v1/score/batch czytał score_config z SQLite.
  app.post('/api/scoring/config', expressJsonParser, (req, res) => {
    markLegacyDeprecated(res, 410).json({
      ok: false,
      error: 'gone',
      ...LEGACY_DEPRECATION_NOTICE,
      message:
        'Zapis konfiguracji 9 wskaznikow zostal wylaczony. Uzyj POST /api/v1/score/config ' +
        '(tabela score_config w data/scoring/score.sqlite) — osie trend/extremity/flow.',
    })
  })

  // 3. [ACCEPT-C3 2026-11-30] Ewaluacja legacy scoringu 9 wskaznikow USUNIETA.
  // Zwracala wylosowane wartosci (Math.random) jako pola scalp/swing — nie moze byc zrodlem prawdy.
  // Zrodlo prawdy: GET /api/v1/score/batch -> osie {trend, extremity, flow} w -100..+100.
  app.post('/api/scoring/evaluate', expressJsonParser, (req, res) => {
    res.status(410).json({
      ok: false,
      error: 'gone',
      deprecated: '/api/scoring/evaluate',
      message: 'Scoring 9 wskaznikow (scalp/swing) usuniety — zastapiony przez /api/v1/score/batch (osie trend/extremity/flow).',
      replaced_by: '/api/v1/score/batch',
    })
  })

  // 4. [AUDYT 2026-12-01] Backtest wag USUNIETY — endpoint fabrykowal metryki
  //    (totalSignals/winRate/profitFactor) ze wzoru na bazie samych wag, bez
  //    ani jednej swiecy historycznej. Zostaje 501 + czytelny komunikat, zadnych
  //    liczb do prezentacji. Zrodlo prawdy dla skutecznosci: observations/plan_log.
  app.post('/api/backtest/run', expressJsonParser, (req, res) => {
    res.status(501).json({
      ok: false,
      error: 'not_implemented',
      endpoint: '/api/backtest/run',
      message: 'Backtest wag nie jest zaimplementowany — poprzednia wersja zwracala metryki wyliczone ze wzoru, bez danych historycznych (fabrykacja). Endpoint wylaczony.',
      replaced_by: '/api/v1/ichimoku-rsi/plans (plan_log) + /root/data/observations/obs.sqlite',
    })
  })

  // 5. [AUDYT 2026-12-01] Profil 3 osi (Model) — WLASNY plik, zaden 9-wskaznikowy
  //    config. UI zakladki „Model" wysyla {profile, weights{trend,extremity,flow},
  //    thresholds{...}}; wczesniej lecialo to na /api/scoring/config (wymaga
  //    `indicators`) i konczylo sie HTTP 400.
  const AXES_FILE = path.join(CONFIG_DIR, 'axes-profile.json')
  const AXIS_KEYS = ['trend', 'extremity', 'flow']
  const THRESHOLD_KEYS = ['lilBenExtremity', 'trendGate', 'flowSpike']

  app.get('/api/scoring/axes-profile', (req, res) => {
    let stored = null
    try {
      if (fs.existsSync(AXES_FILE)) stored = JSON.parse(fs.readFileSync(AXES_FILE, 'utf-8'))
    } catch (e) {
      console.error('[SCORING-API] Odczyt axes-profile:', e.message)
    }
    res.json({ ok: true, config: stored, file: AXES_FILE })
  })

  app.post('/api/scoring/axes-profile', expressJsonParser, (req, res) => {
    try {
      const body = req.body || {}
      const weightsIn = body.weights || {}
      const thresholdsIn = body.thresholds || {}

      for (const k of AXIS_KEYS) {
        const v = Number(weightsIn[k])
        if (!Number.isFinite(v)) {
          return res.status(400).json({ ok: false, error: `Pole weights.${k} musi byc liczba (-1..1).` })
        }
        if (v < -1 || v > 1) {
          return res.status(400).json({ ok: false, error: `Pole weights.${k} poza zakresem -1..1.` })
        }
      }
      const thresholds = {}
      for (const k of THRESHOLD_KEYS) {
        const v = Number(thresholdsIn[k])
        if (!Number.isFinite(v)) {
          return res.status(400).json({ ok: false, error: `Pole thresholds.${k} musi byc liczba.` })
        }
        thresholds[k] = v
      }

      const profile = typeof body.profile === 'string' && body.profile.trim() ? body.profile.trim() : 'CUSTOM'
      const config = {
        profile,
        name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null,
        weights: Object.fromEntries(AXIS_KEYS.map(k => [k, Math.round(Number(weightsIn[k]) * 10) / 10])),
        thresholds,
        updatedAt: new Date().toISOString(),
      }

      try {
        if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true })
        fs.writeFileSync(AXES_FILE, JSON.stringify(config, null, 2))
      } catch (err) {
        return res.status(500).json({ ok: false, error: 'Zapis na dysku nieudany: ' + err.message })
      }

      console.log('[SCORING-API] Zapisano profil 3 osi:', config.profile, JSON.stringify(config.weights))
      res.json({ ok: true, config })
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message })
    }
  })
}

function expressJsonParser(req, res, next) {
  if (req.body !== undefined) return next()
  let data = ''
  req.on('data', chunk => { data += chunk })
  req.on('end', () => {
    try {
      req.body = data ? JSON.parse(data) : {}
    } catch {
      req.body = {}
    }
    next()
  })
}
