import path from 'node:path'
// md5 ciał funkcji przepływów w /root/server.js — bramka „zero zmian matematyki".
// Użycie: node fnmd5.js /root/server.js
import fs from 'fs'
import crypto from 'crypto'

const src = fs.readFileSync(process.argv[2] || path.resolve(__dirname, '..', '..', '..', 'server.js'), 'utf-8')
const names = ['mfDelta', 'mfNearest', 'mfLoadSeries', 'mfVolumeWindow', 'mfVolDelta', 'mfStd', 'mfInterpret', 'mfLoadCandles']

function body(name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(', 'g')
  const m = re.exec(src)
  if (!m) return null
  const start = m.index
  const open = src.indexOf('{', m.index + m[0].length - 1)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1) }
  }
  return null
}

const out = {}
for (const n of names) {
  const b = body(n)
  out[n] = b == null ? 'MISSING' : crypto.createHash('md5').update(b).digest('hex')
}
console.log(JSON.stringify(out, null, 0))
