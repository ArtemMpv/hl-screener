'use strict';

// ═══════════════════════════════════════════════════════════════════
// REFRESH SCORE — wypełnia `score_cache` trzema osiami (trend / extremity / flow).
//
// REFORMA 3 OSI (decyzja PM 30.11.2026): kanoniczny score = trend, extremity,
// flow w zakresie −100…+100. Kolumny `scalp`/`swing` są od teraz HISTORYCZNE —
// ten skrypt ich NIE zapisuje (wartości w bazie zostają nietknięte).
//
// ŹRÓDŁO DANYCH: bezpośrednio pliki świec
//   /root/data/<TOKEN>/perp/hyperliquid/<tf>/data.json
//   format wpisu: [ts_ms, open, high, low, close, volume, forming]
// Czytamy ogon pliku (ostatnie ~1100 wpisów), ODRZUCAMY `forming == 1`
// i liczymy wskaźniki wyłącznie na świecach ZAMKNIĘTYCH.
// (Wcześniejsza wersja pytała HTTP /indicators — tam ATR/RSI nie są w wersji
//  Wildera i brakuje volStd20, więc wskaźniki liczymy lokalnie, deterministycznie.)
//
// WSKAŹNIKI (liczone na zamkniętych świecach, ostatnia = sygnałowa):
//   EMA50        — seed SMA50, potem EMA k=2/(n+1)
//   ATR14 Wilder — TR = max(h−l, |h−c₋₁|, |l−c₋₁|), wygładzanie Wildera
//   BB(20, 2.0)  — pctB = (close − lower) / (upper − lower) (odchylenie z populacji)
//   RSI14 Wilder — avgGain/avgLoss z wygładzaniem Wildera
//   volSma20 / volStd20 — z 20 ostatnich zamkniętych wolumenów (z bieżącym)
// Osie liczy `computeAxes()` z `axes.mjs` (czysta funkcja, zero I/O).
//
// UNIWERSUM: iterujemy po `/root/data/universe.json` (179 tokenów). Wiersze
// tokenów spoza listy są usuwane z `score_cache` (DELETE … NOT IN), żeby
// `GET /api/v1/score/status` pokazywał 179, a nie 196.
//
// Uruchomienie:
//   node scoring/refresh.mjs                 # pełny przebieg (179 tokenów × 4 TF)
//   node scoring/refresh.mjs --tokens=BTC,ETH
//   node scoring/refresh.mjs --changed-only  # tylko TF, których świeca (lub osie) się zmieniły
//   node scoring/refresh.mjs --dry-run       # nic nie zapisuje
//
// Env: SCORE_DB (baza), HL_DATA (/root/data)
// ═══════════════════════════════════════════════════════════════════

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SCORING_CONFIG } from '../src/scoringEngine.js';
import {
  openDb,
  upsertScore,
  getConfig,
  setConfig,
  hashConfig,
  purgeOutsideUniverse,
  cacheStats,
  pickFilledHash,
  rekeyCache,
  DEFAULT_DB_PATH,
} from './score_cache.mjs';
import { computeAxes } from './axes.mjs';

const DATA_DIR = process.env.HL_DATA || '/root/data';
const DB_PATH = process.env.SCORE_DB || DEFAULT_DB_PATH;
const TFS = ['15m', '1h', '3h', '1d'];

// Ile bajtów ogona pliku czytamy: ~1100 wpisów ≈ 85 B/wpisu → 96 KB z zapasem.
// Wystarcza na EMA50 + ATR14/RSI14 z wygładzaniem Wildera i bufor na BB20.
const TAIL_BYTES = 96 * 1024;
// Minimalna liczba zamkniętych świec: 21 (BB20 + bieżąca ⇒ extremity i flow),
// 51 ⇒ trend (seed SMA50 + bieżąca).
const MIN_BARS_EXTREMITY = 21;
const MIN_BARS_TREND = 51;

const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const argVal = (name) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};

const DRY = hasFlag('--dry-run');
const CHANGED_ONLY = hasFlag('--changed-only');
const ONLY_TOKENS = argVal('tokens')
  ? argVal('tokens').split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)
  : null;

// ───────────────────────────────────────────────────────────────────
// ODCZYT ŚWIEC (tylko zamknięte)
// ───────────────────────────────────────────────────────────────────

/**
 * Czyta OSTATNIE wpisy OHLCV z ogona pliku (bez parsowania całej historii).
 * Wpisy z `forming == 1` są ODRZUCANE — bar, który się jeszcze tworzy, zmienia
 * close/high/low do końca interwału, więc nie wolno na nim liczyć score.
 *
 * @param {string} file
 * @returns {{ts:number, open:number, high:number, low:number, close:number, volume:number}[]}
 */
export function readCandles(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const take = Math.min(TAIL_BYTES, size);
    const buf = Buffer.alloc(take);
    fs.readSync(fd, buf, 0, take, size - take);
    const tail = buf.toString('utf8');
    // [ts,o,h,l,c,v] lub [ts,o,h,l,c,v,forming]
    const re = /\[(\d{10,13}),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)(?:,(\d))?\]/g;
    const out = [];
    let m;
    while ((m = re.exec(tail)) !== null) {
      if (m[7] === '1') continue; // świeca formująca się — ZAKAZ
      let ts = Number(m[1]);
      if (ts < 1e12) ts *= 1000; // sekundy → ms
      const close = parseFloat(m[5]);
      const volume = parseFloat(m[6]);
      if (!Number.isFinite(close) || !Number.isFinite(volume)) continue;
      out.push({
        ts,
        open: parseFloat(m[2]),
        high: parseFloat(m[3]),
        low: parseFloat(m[4]),
        close,
        volume,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// ───────────────────────────────────────────────────────────────────
// WSKAŹNIKI (czysta matematyka, zero I/O)
// ───────────────────────────────────────────────────────────────────

/** EMA z seedem SMA(period). Zwraca null, gdy za mało świec. */
export function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  let e = seed / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/** ATR Wildera (14). Zwraca null, gdy mniej niż period+1 świec. */
export function atrWilder(candles, period = 14) {
  const n = candles.length;
  if (n < period + 1) return null;
  const tr = [];
  for (let i = 1; i < n; i++) {
    const c = candles[i];
    const pc = candles[i - 1].close;
    tr.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }
  let atr = 0;
  for (let i = 0; i < period; i++) atr += tr[i];
  atr /= period;
  for (let i = period; i < tr.length; i++) atr = (atr * (period - 1) + tr[i]) / period;
  return Number.isFinite(atr) ? atr : null;
}

/** RSI Wildera (14). Zwraca null, gdy mniej niż period+1 świec. */
export function rsiWilder(candles, period = 14) {
  const n = candles.length;
  if (n < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = candles[i].close - candles[i - 1].close;
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < n; i++) {
    const d = candles[i].close - candles[i - 1].close;
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * %B wstęg Bollingera (period 20, mnożnik 2.0).
 * pctB = (close − lower) / (upper − lower); 0.5 gdy kanał zdegenerowany (σ = 0).
 */
export function bollingerPctB(closes, period = 20, mult = 2) {
  if (!Array.isArray(closes) || closes.length < period) return null;
  const win = closes.slice(-period);
  const mean = win.reduce((s, v) => s + v, 0) / period;
  const variance = win.reduce((s, v) => s + (v - mean) ** 2, 0) / period; // populacja
  const sd = Math.sqrt(variance);
  const upper = mean + mult * sd;
  const lower = mean - mult * sd;
  const denom = upper - lower;
  if (!(denom > 0)) return 0.5;
  const close = closes[closes.length - 1];
  return (close - lower) / denom;
}

/** SMA i odchylenie standardowe (populacja) z ostatnich `period` wartości. */
export function volStats(volumes, period = 20) {
  if (!Array.isArray(volumes) || volumes.length < period) return null;
  const win = volumes.slice(-period);
  const mean = win.reduce((s, v) => s + v, 0) / period;
  const sd = Math.sqrt(win.reduce((s, v) => s + (v - mean) ** 2, 0) / period);
  return { sma: mean, std: sd };
}

/**
 * Pełny zestaw wejść dla `computeAxes()` z zamkniętych świec jednego TF.
 * Zwraca `null`, gdy świec jest za mało na extremity/flow.
 * @returns {{close:number, ema50:number, atr14:number, pctB:number,
 *            rsi14:number, vol:number, volSma20:number, volStd20:number,
 *            trendFromEma:boolean, candleTs:number, bars:number}|null}
 */
export function indicatorSet(candles) {
  const n = candles.length;
  if (n < MIN_BARS_EXTREMITY) return null;
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  const close = closes[closes.length - 1];

  const pctB = bollingerPctB(closes, 20, 2);
  const rsi14 = rsiWilder(candles, 14);
  const vs = volStats(volumes, 20);
  if (pctB === null || rsi14 === null || vs === null) return null;

  const ema50 = n >= MIN_BARS_TREND ? ema(closes, 50) : null;
  const atr14 = atrWilder(candles, 14);

  return {
    close,
    // Brak 50 świec ⇒ EMA50 nie istnieje ⇒ trend neutralny (close = ema50 ⇒ tanh(0) = 0),
    // zamiast zmyślonej liczby.
    ema50: Number.isFinite(ema50) ? ema50 : close,
    atr14: Number.isFinite(atr14) ? atr14 : 0,
    pctB: Number.isFinite(pctB) ? pctB : 0.5,
    rsi14: Number.isFinite(rsi14) ? rsi14 : 50,
    vol: volumes[volumes.length - 1],
    volSma20: vs.sma,
    volStd20: vs.std,
    trendFromEma: Number.isFinite(ema50),
    candleTs: candles[n - 1].ts,
    bars: n,
  };
}

// ───────────────────────────────────────────────────────────────────
// UNIWERSUM
// ───────────────────────────────────────────────────────────────────

function hasData(token) {
  return fs.existsSync(path.join(DATA_DIR, token, 'perp', 'hyperliquid', '1h', 'data.json'));
}

/**
 * Lista tokenów do policzenia = `/root/data/universe.json` (jedno źródło prawdy).
 * Fallback (brak pliku) = skan katalogów, tylko z ostrzeżeniem w logu.
 */
export function listTokens() {
  const universe = universeTokens() || [];
  const byUpper = new Map(universe.map((t) => [t.toUpperCase(), t]));
  if (ONLY_TOKENS) {
    // --tokens=BTC,kpepe: dopasuj bez względu na wielkość liter, ale zachowaj
    // KANONICZNĄ pisownię z uniwersum (kPEPE, nie KPEPE — katalogi danych są wrażliwe
    // na wielkość liter, a HL notuje te perpy z małym „k”).
    return ONLY_TOKENS.map((t) => byUpper.get(t) || t).filter(hasData);
  }
  if (universe.length > 0) return universe.filter(hasData);
  console.error('UWAGA: brak universe.json — fallback na skan katalogów');
  let dirs = [];
  try {
    dirs = fs.readdirSync(DATA_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  return dirs.filter(hasData);
}

/** Pełna lista uniwersum (do czyszczenia cache) — niezależna od dostępności danych. */
function universeTokens() {
  try {
    const u = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'universe.json'), 'utf8'));
    if (Array.isArray(u) && u.length > 0) {
      return u.map((t) => String(t).trim()).filter(Boolean);
    }
  } catch (e) {
    console.error(`UWAGA: universe.json nieczytelny (${e.message}) — fallback na skan katalogów`);
  }
  return null;
}

// ───────────────────────────────────────────────────────────────────
// GŁÓWNY PRZEBIEG
// ───────────────────────────────────────────────────────────────────

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

export function main() {
  const started = Date.now();
  const db = DRY ? null : openDb(DB_PATH);
  const storedCfg = db ? getConfig(db) : null;
  const config = storedCfg || DEFAULT_SCORING_CONFIG;
  // Zapis konfiguracji, jeśli bazy jej nie ma — inaczej endpoint nie odtworzy
  // config_hash i zwróci wszystko jako 'missing'.
  if (db && !storedCfg) setConfig(db, config);
  const configHash = hashConfig(config);

  // 0) BEZPIECZNY config_hash (karta t_481e93a8): jeśli aktywna konfiguracja nie
  //    ma jeszcze ANI JEDNEGO wiersza (świeżo zmienione wagi, nowa baza), najpierw
  //    przepinamy cache z ostatniego wypełnionego hasha. Osie nie zależą od wag
  //    (computeAxes() nie przyjmuje konfiguracji), więc to jest poprawne i daje
  //    natychmiastowe trafienia, a `--changed-only` dobija tylko realne zmiany świec.
  let rekeyedFrom = null;
  let rekeyedRows = 0;
  if (db && !DRY) {
    if (cacheStats(db, configHash).rows === 0) {
      const fb = pickFilledHash(db, configHash);
      if (fb) {
        rekeyedFrom = fb.hash;
        rekeyedRows = rekeyCache(db, fb.hash, configHash);
        console.error(`[REKEY] ${fb.hash} -> ${configHash}: ${rekeyedRows} wierszy przepietych (bez przeliczania)`);
      }
    }
  }

  // 1) UNIWERSUM: usuń z cache tokeny spoza universe.json (196 → 179).
  let purged = 0;
  if (db && !ONLY_TOKENS) {
    const universe = universeTokens();
    if (universe && universe.length) purged = purgeOutsideUniverse(db, universe);
  }

  // 2) --changed-only: mapa zapisanych candle_ts + czy osie już są policzone.
  //    Wiersze z migracji mają osie NULL — muszą zostać przeliczone mimo
  //    zgodnego candle_ts, inaczej reforma nigdy by ich nie wypełniła.
  const stored = new Map();
  if (db && CHANGED_ONLY) {
    try {
      for (const r of db
        .prepare('SELECT token, tf, candle_ts, trend, extremity, flow FROM score_cache WHERE config_hash = ?')
        .all(configHash)) {
        stored.set(`${r.token}|${r.tf}`, {
          candleTs: r.candle_ts,
          hasAxes: r.trend !== null && r.extremity !== null && r.flow !== null,
        });
      }
    } catch { /* brak tabeli = licz wszystko */ }
  }

  const tokens = listTokens();
  if (tokens.length === 0) {
    console.error(`BRAK tokenow w ${DATA_DIR}`);
    process.exitCode = 1;
    return;
  }

  let written = 0;
  let skipped = 0;
  let noData = 0;
  let tooFew = 0;
  let trendNeutral = 0;
  const errors = [];
  const axesSamples = [];

  for (const token of tokens) {
    for (const tf of TFS) {
      const file = path.join(DATA_DIR, token, 'perp', 'hyperliquid', tf, 'data.json');
      if (!fs.existsSync(file)) { noData += 1; continue; }
      const candles = readCandles(file);
      if (candles.length === 0) { noData += 1; continue; }

      const candleTs = candles[candles.length - 1].ts;
      const prev = stored.get(`${token}|${tf}`);
      // --changed-only: świeca ta sama I osie już policzone ⇒ pomiń.
      if (CHANGED_ONLY && prev && prev.candleTs === candleTs && prev.hasAxes) {
        skipped += 1;
        continue;
      }

      const ind = indicatorSet(candles);
      if (!ind) { tooFew += 1; continue; }
      if (!ind.trendFromEma) trendNeutral += 1;

      let axes;
      try {
        axes = computeAxes(ind);
      } catch (e) {
        errors.push(`${token}/${tf}: computeAxes ${e.message}`);
        continue;
      }
      const clean = {
        trend: round2(axes.trend),
        extremity: round2(axes.extremity),
        flow: round2(axes.flow),
      };
      if (![clean.trend, clean.extremity, clean.flow].every(Number.isFinite)) {
        errors.push(`${token}/${tf}: osie nie-skończone ${JSON.stringify(clean)}`);
        continue;
      }
      if (axesSamples.length < 5) axesSamples.push({ token, tf, ...clean, bars: ind.bars });

      if (!DRY) {
        try {
          // UWAGA: brak pól scalp/swing ⇒ historia w tych kolumnach nietknięta.
          upsertScore(db, {
            token,
            tf,
            configHash,
            trend: clean.trend,
            extremity: clean.extremity,
            flow: clean.flow,
            candleTs,
          });
        } catch (e) {
          errors.push(`${token}/${tf}: upsert ${e.message}`);
          continue;
        }
      }
      written += 1;
    }
  }

  const dur = ((Date.now() - started) / 1000).toFixed(1);
  console.log(JSON.stringify({
    ok: errors.length === 0,
    mode: DRY ? 'dry-run' : 'write',
    db: DRY ? null : DB_PATH,
    config_hash: configHash,
    rekeyed_from: rekeyedFrom,
    rekeyed_rows: rekeyedRows,
    axes: ['trend', 'extremity', 'flow'],
    tokens: tokens.length,
    written,
    skipped,
    no_data: noData,
    too_few_candles: tooFew,
    trend_neutral_no_ema50: trendNeutral,
    purged_outside_universe: purged,
    samples: axesSamples,
    errors: errors.slice(0, 10),
    duration_s: Number(dur),
  }, null, 2));

  if (db) db.close();
  if (errors.length) process.exitCode = 1;
}

// Uruchamiaj tylko gdy plik jest entrypointem (import w testach nie odpala przebiegu).
if (process.argv[1] && process.argv[1].endsWith('refresh.mjs')) main();
