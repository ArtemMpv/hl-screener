import { describe, it, expect } from 'vitest'
import { getActiveSession } from '../utils/sessionHelper.js'

describe('getActiveSession', () => {
  it('identifies Asian session (04:00 UTC)', () => {
    const date = new Date('2026-11-27T04:00:00Z')
    const res = getActiveSession(date)
    expect(res.name).toBe('Azja')
    expect(res.flag).toBe('🇯🇵')
    expect(res.key).toBe('asian')
  })

  it('identifies London session (10:00 UTC)', () => {
    const date = new Date('2026-11-27T10:00:00Z')
    const res = getActiveSession(date)
    expect(res.name).toBe('Londyn')
    expect(res.flag).toBe('🇬🇧')
    expect(res.key).toBe('london')
  })

  it('identifies New York overlap (15:00 UTC)', () => {
    const date = new Date('2026-11-27T15:00:00Z')
    const res = getActiveSession(date)
    expect(res.name).toBe('Nowy Jork')
    expect(res.flag).toBe('🇺🇸')
    expect(res.key).toBe('ny')
  })

  it('identifies late session (22:00 UTC)', () => {
    const date = new Date('2026-11-27T22:00:00Z')
    const res = getActiveSession(date)
    expect(res.name).toBe('Późna sesja')
    expect(res.active).toBe(false)
  })
})
