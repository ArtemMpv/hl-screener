/**
 * setups.test.js — PULPIT: TOP 10/20 setupów Obserwatora (karta t_7dc24560).
 *
 * Testujemy CZYSTE funkcje z layers.js (te same, których używa PulpitView) oraz
 * KONTRAKT `fetchSetups` (parametry zapytania + kształt odpowiedzi) — ranking
 * liczy backend, więc front musi odpytać dokładnie o to, co pokazuje:
 * stan CZEKA, okno godzin, limit i per_engine.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  engineLabel, topSetups, fetchSetups, SETUP_ENGINE_ORDER, SETUP_ENGINE_LABEL,
  tvSymbol, tvUrl, TV_INTERVAL, diffSetups,
} from '../layers'

afterEach(() => { vi.restoreAllMocks() })

describe('engineLabel — nazwy silników na Pulpicie', () => {
  it('mapuje trzy silniki produkcyjne', () => {
    expect(engineLabel('ichimoku_rsi')).toBe('ICHI-RSI')
    expect(engineLabel('forward_lilben')).toBe('LILBEN')
    expect(engineLabel('bollinger_confirm')).toBe('BB')
    expect(SETUP_ENGINE_ORDER).toEqual(['ichimoku_rsi', 'forward_lilben', 'bollinger_confirm'])
    expect(Object.keys(SETUP_ENGINE_LABEL).sort()).toEqual([...SETUP_ENGINE_ORDER].sort())
  })

  it('nieznany silnik zwraca dosłownie, brak → „brak danych” (zero zgadywania)', () => {
    expect(engineLabel('triage_cand')).toBe('triage_cand')
    expect(engineLabel('')).toBe('brak danych')
    expect(engineLabel(null)).toBe('brak danych')
    expect(engineLabel('  ')).toBe('brak danych')
  })
})

describe('topSetups — UI tylko tnie listę backendu (bez własnego rankingu)', () => {
  const list = [{ score: 90 }, { score: 70 }, { score: 50 }, { score: 40 }, { score: 30 }]

  it('TOP 10 przy krótkiej liście zwraca całą listę bez zmian', () => {
    expect(topSetups(list, 10)).toEqual(list)
  })

  it('TOP 3 zachowuje KOLEJNOŚĆ backendu (nie sortuje)', () => {
    const out = topSetups(list, 3)
    expect(out.map(x => x.score)).toEqual([90, 70, 50])
  })

  it('odporne na śmieci wejściowe', () => {
    expect(topSetups(null, 10)).toEqual([])
    expect(topSetups(undefined, 5)).toEqual([])
    expect(topSetups(list, 0)).toEqual(list)
    expect(topSetups(list, 'x')).toEqual(list)
  })
})

describe('diffSetups — znaczniki zmian między odświeżeniami (karta t_4591b29c)', () => {
  const prev = [
    { id: 1, token: 'BTC', score: 70, review_status: null },
    { id: 2, token: 'ETH', score: 60, review_status: 'pending_review' },
    { id: 3, token: 'SOL', score: 50, review_status: null },
  ]

  it('bez zmian → pusty diff (lista nie „krzyczy” kolorami)', () => {
    expect(diffSetups(prev, prev.map(x => ({ ...x })))).toEqual({})
  })

  it('nowy wiersz → is_new', () => {
    const next = [...prev, { id: 4, token: 'INJ', score: 40, review_status: null }]
    const d = diffSetups(prev, next)
    expect(Object.keys(d)).toEqual(['4'])
    expect(d[4].is_new).toBe(true)
    expect(d[4].score_delta).toBeNull()
  })

  it('zmiana review_status (zatwierdzenie) → review_changed z nowym statusem', () => {
    const next = prev.map(x => x.id === 2 ? { ...x, review_status: 'approved' } : x)
    const d = diffSetups(prev, next)
    expect(d[2].review_changed).toBe(true)
    expect(d[2].review_from).toBe('pending_review')
    expect(d[2].review_to).toBe('approved')
    expect(d[2].is_new).toBe(false)
  })

  it('null → pending_review też jest zmianą (setup wszedł do kolejki)', () => {
    const next = prev.map(x => x.id === 1 ? { ...x, review_status: 'pending_review' } : x)
    const d = diffSetups(prev, next)
    expect(d[1].review_changed).toBe(true)
    expect(d[1].review_from).toBeNull()
  })

  it('zmiana oceny → score_delta ze znakiem (↑12 = +12)', () => {
    const next = prev.map(x => x.id === 3 ? { ...x, score: 62 } : x)
    const d = diffSetups(prev, next)
    expect(d[3].score_delta).toBe(12)
    expect(d[3].review_changed).toBe(false)
  })

  it('spadek oceny → delta ujemna; brak oceny nie tworzy fałszywej delty', () => {
    const next = prev.map(x => x.id === 3 ? { ...x, score: 44.5 } : x)
    expect(diffSetups(prev, next)[3].score_delta).toBe(-5.5)
    const noScore = prev.map(x => x.id === 3 ? { ...x, score: null } : x)
    expect(diffSetups(prev, noScore)[3]).toBeUndefined()   // nic istotnego się nie zmieniło
  })

  it('odporne na śmieci wejściowe', () => {
    expect(diffSetups(null, null)).toEqual({})
    expect(diffSetups(undefined, prev)[1].is_new).toBe(true)
    expect(diffSetups(prev, null)).toEqual({})
  })
})

describe('fetchSetups — kontrakt zapytania i kształt odpowiedzi', () => {
  const payload = {
    schema_version: '1.0',
    window_h: 72,
    state: 'CZEKA',
    counts: { pool: 119, with_engine: 112, skipped_no_engine: 7, ranked: 88, top: 20 },
    freshness: { newest_ts: 1796124306000, newest_age_min: 50 },
    top: [{ id: 4699, token: 'ANIME', tf: '1h', direction: 'SHORT', engine: 'ichimoku_rsi', engines: ['ichimoku_rsi'], state: 'CZEKA', score: 79, score_q: 79, rr: 3.6522 }],
    by_engine: {
      ichimoku_rsi: [{ id: 4699, token: 'ANIME', engine: 'ichimoku_rsi', engines: ['ichimoku_rsi'], score: 79 }],
      forward_lilben: [{ id: 4696, token: 'TRX', engine: 'forward_lilben', engines: ['forward_lilben'], score: 23 }],
      bollinger_confirm: [],
    },
  }

  it('domyślnie pyta o stan CZEKA, okno 72 h, TOP 20 i 3 per silnik', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, json: async () => payload,
    })
    const out = await fetchSetups()
    const url = spy.mock.calls[0][0]
    expect(url).toContain('/api/v1/observations/setups?')
    expect(url).toContain('window_h=72')
    expect(url).toContain('limit=20')
    expect(url).toContain('per_engine=3')
    expect(url).toContain('state=CZEKA')
    expect(out.ok).toBe(true)
    expect(out.top).toHaveLength(1)
    expect(out.by_engine.forward_lilben[0].token).toBe('TRX')
    expect(out.counts.skipped_no_engine).toBe(7)
    expect(out.freshness.newest_age_min).toBe(50)
    expect(out.window_h).toBe(72)
  })

  it('przekazuje własne parametry (TOP 10, inne okno)', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, json: async () => payload,
    })
    await fetchSetups({ window_h: 24, limit: 10, per_engine: 2 })
    const url = spy.mock.calls[0][0]
    expect(url).toContain('window_h=24')
    expect(url).toContain('limit=10')
    expect(url).toContain('per_engine=2')
  })

  it('błąd HTTP / brak pól → ok:false i puste listy (UI pokazuje „brak danych”)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, json: async () => ({}) })
    const bad = await fetchSetups()
    expect(bad.ok).toBe(false)
    expect(bad.top).toEqual([])
    expect(bad.by_engine).toEqual({})

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ error: 'boom' }) })
    const noTop = await fetchSetups()
    expect(noTop.ok).toBe(false)
    expect(noTop.top).toEqual([])
  })
})

describe('TradingView — link do wykresu perpa per token+TF (uzup. speca Billa)', () => {
  it('symbol = perp Binance USDⓈ-M dla tokena HL', () => {
    expect(tvSymbol('BTC')).toBe('BINANCE:BTCUSDT.P')
    expect(tvSymbol('ETH')).toBe('BINANCE:ETHUSDT.P')
    expect(tvSymbol('anime')).toBe('BINANCE:ANIMEUSDT.P')
  })

  it('k-tokeny HL (kPEPE/kBONK) i nominał 1000×', () => {
    expect(tvSymbol('kPEPE')).toBe('BINANCE:1000PEPEUSDT.P')
    expect(tvSymbol('kBONK')).toBe('BINANCE:1000BONKUSDT.P')
    expect(tvSymbol('kSHIB')).toBe('BINANCE:1000SHIBUSDT.P')
    expect(tvSymbol('kFLOKI')).toBe('BINANCE:1000FLOKIUSDT.P')
    expect(tvSymbol('kNEIRO')).toBe('BINANCE:NEIROUSDT.P')
    expect(tvSymbol('')).toBeNull()
    expect(tvSymbol(null)).toBeNull()
  })

  it('URL: https, nowa karta, interwał z TF', () => {
    const u = new URL(tvUrl('BTC', '1h'))
    expect(u.origin + u.pathname).toBe('https://www.tradingview.com/chart/')
    expect(u.searchParams.get('symbol')).toBe('BINANCE:BTCUSDT.P')
    expect(u.searchParams.get('interval')).toBe('60')
    expect(TV_INTERVAL['15m']).toBe('15')
    expect(TV_INTERVAL['1d']).toBe('D')
    expect(TV_INTERVAL['1w']).toBe('W')
  })

  it('nieznany TF → link bez interval (nie zmyślamy interwału)', () => {
    const u = new URL(tvUrl('BTC', '7h'))
    expect(u.searchParams.get('symbol')).toBe('BINANCE:BTCUSDT.P')
    expect(u.searchParams.has('interval')).toBe(false)
  })
})
