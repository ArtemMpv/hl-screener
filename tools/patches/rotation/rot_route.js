// ─── GET /api/v1/rotation (karta t_5858fe89, 30.11.2026) ──────────────────────
// Alias warstwy rotacji dla UI/triage: te same dane co {categories[g].rotation,
// categories[g].rs_vs_core, summary} w /money-flow, tylko spłaszczone do listy
// sektorów posortowanej po rank_inflow. Czyta migawkę precompute (cron */5),
// więc odpowiedź jest rzędu milisekund (bramka H1: < 0.3 s na /money-flow).
//
// Migawka sprzed wdrożenia rotacji nie ma `summary` — wtedy rotację liczymy
// z jej `categories` (ta sama funkcja mfBuildRotation, sekcja sektorów), bez
// ponownego przeliczania 179 tokenów. Dopiero brak migawki = przeliczenie przez
// mfCompute (ścieżka jak w /money-flow, z single-flight).
let mfRotCache = { key: null, data: null }

function mfRotEnsure(data) {
  if (!data || !data.categories) return null
  const first = data.categories[Object.keys(data.categories)[0]]
  if (data.summary && first && first.rotation) return data
  // migawka bez rotacji: liczymy ją z gotowych pól categories (mfBuildRotation
  // mutuje kopię, więc plik/migawka zostają nietknięte)
  const copy = JSON.parse(JSON.stringify(data))
  const rot = mfBuildRotation(copy.categories)
  copy.summary = copy.summary || rot.summary
  return copy
}

function mfRotationPayload(data) {
  data = mfRotEnsure(data)
  if (!data) return null
  const built = data.built_at || data.updated || null
  if (mfRotCache.data && mfRotCache.key === built) return mfRotCache.data
  const cats = data.categories || {}
  const sectors = Object.keys(cats).map(g => {
    const c = cats[g] || {}
    const rot = c.rotation || {}
    const rs = c.rs_vs_core || {}
    const p7 = c['7d'] || {}
    return {
      key: g,
      name: c.label != null ? c.label : g,
      label: rot.label == null ? null : rot.label,                 // inflow | outflow | neutral (flow_z_7d)
      rank_inflow: rot.rank_inflow == null ? null : rot.rank_inflow, // 1 = największy napływ
      state: rot.state == null ? null : rot.state,                 // NEW_LONGS | LONG_LIQ | SHORT_ADD | SHORT_COVER | NEUTRAL
      flow_z_1d: rot.flow_z_1d == null ? null : rot.flow_z_1d,
      flow_z_7d: rot.flow_z_7d == null ? null : rot.flow_z_7d,
      flow_z_30d: rot.flow_z_30d == null ? null : rot.flow_z_30d,
      rs_vs_core_1d: rs['1d'] == null ? null : rs['1d'],
      rs_vs_core_7d: rs['7d'] == null ? null : rs['7d'],
      rs_vs_core_30d: rs['30d'] == null ? null : rs['30d'],
      oiChange_7d: p7.oiChange == null ? null : p7.oiChange,
      priceChange_7d: p7.priceChange == null ? null : p7.priceChange,
      zOi_7d: p7.zOi == null ? null : p7.zOi,
      zPrice_7d: p7.zPrice == null ? null : p7.zPrice,
      tokens: Array.isArray(c.tokens) ? c.tokens.length : null,
      coverage: c.coverage == null ? null : c.coverage,
      share: c.share == null ? null : c.share,
    }
  }).sort((a, b) => {
    const ra = a.rank_inflow == null ? 1e6 : a.rank_inflow
    const rb = b.rank_inflow == null ? 1e6 : b.rank_inflow
    return (ra - rb) || String(a.key).localeCompare(String(b.key))
  })

  const out = {
    ts: built,
    summary: data.summary || null,
    sectors,
    sectors_count: sectors.length,
    sectors_tokens: data.sectors_tokens == null ? null : data.sectors_tokens,
    unassigned_count: data.unassigned_count == null ? null : data.unassigned_count,
    errors: Array.isArray(data.errors) ? data.errors : [],
    source: '/money-flow',
    built_at: built,
    method: {
      flow_z: 'średnia zOi i zPrice horyzontu — ta sama definicja co kolumna flow_z w UI',
      label: 'inflow gdy flow_z_7d >= +1, outflow gdy <= -1, inaczej neutral',
      rs_vs_core: 'priceChange sektora − priceChange CORE (pkt proc.)',
      state: 'z zOi/zPrice 7d: NEW_LONGS(+O,+P) LONG_LIQ(-O,-P) SHORT_ADD(+O,-P) SHORT_COVER(-O,+P)',
      risk_on_score: 'średnia flow_z_7d ważona liczbą tokenów × 25, obcięta do [-100, 100]',
      rank_inflow: '1 = największy napływ kapitału (flow_z_7d) wśród sektorów',
    },
  }
  mfRotCache = { key: built, data: out }
  return out
}

app.get('/api/v1/rotation', async (req, res) => {
  try {
    let data = null
    if (String(req.query.refresh) !== '1') data = readSnapshot('money_flow.json')
    if (!data || !data.categories) {
      if (!mfCache.data || Date.now() - mfCache.ts > MF_CACHE_MS) {
        if (!mfInFlight) {
          mfInFlight = (async () => {
            const d = await mfCompute()
            mfCache = { ts: Date.now(), data: d }
            return d
          })().finally(() => { mfInFlight = null })
        }
        await mfInFlight
      }
      data = mfCache.data
    }
    const payload = mfRotationPayload(data)
    if (!payload || !payload.sectors.length) {
      return res.status(503).json({ ok: false, error: 'brak danych money-flow', ts: null, summary: null, sectors: [] })
    }
    res.json(payload)
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message })
  }
})

