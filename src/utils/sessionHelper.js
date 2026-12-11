/**
 * sessionHelper.js — helper deterministycznego wyliczania sesji giełdowej (UTC).
 * Azja: 00:00 - 08:00 UTC (🇯🇵)
 * Londyn: 08:00 - 13:00 UTC (🇬🇧)
 * Nowy Jork: 13:00 - 21:00 UTC (🇺🇸, w tym overlap z Londynem 13-16)
 * Poza sesjami (21:00 - 24:00): Close / Reset (🌙)
 */
export function getActiveSession(date = new Date()) {
  const h = date.getUTCHours()
  if (h >= 0 && h < 8) {
    return { key: 'asian', name: 'Azja', flag: '🇯🇵', hours: '00-08 UTC', active: true }
  }
  if (h >= 8 && h < 13) {
    return { key: 'london', name: 'Londyn', flag: '🇬🇧', hours: '08-16 UTC', active: true }
  }
  if (h >= 13 && h < 21) {
    return { key: 'ny', name: 'Nowy Jork', flag: '🇺🇸', hours: '13-21 UTC', active: true }
  }
  return { key: 'off', name: 'Późna sesja', flag: '🌙', hours: '21-24 UTC', active: false }
}
