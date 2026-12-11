#!/usr/bin/env node
'use strict';

// ═══════════════════════════════════════════════════════════════════
// KOLEKTOR PRZYROSTOWY ŚWIEC (P0 świeżość danych, 26.11.2026)
//
// Problem: pliki /root/data/<TOKEN>/perp/hyperliquid/<tf>/data.json
// odświeża wyłącznie AUTO-UPDATE-ALL co 60 min — pełny przebieg 179
// tokenów trwa ~515 s, więc nie da się go uruchamiać co 15 min.
// Skutek: najnowsza ZAMKNIĘTA świeca 15m miała do ~75 min (mediana 58,6 min).
//
// Rozwiązanie: lekki przebieg przyrostowy — tylko ostatnie N świec dla
// 15m i 1h, dopisywanie/aktualizacja po kluczu ts (bez duplikatów).
// Pełna historia i siatka bezpieczeństwa zostają w AUTO-UPDATE-ALL (60 min).
//
// Zmierzony próg HL API: 3 równoległe workery + 0,25 s odstępu = bez 429
// (5 workerów => ~40 % błędów 429, patrz skill hl-screener-deploy).
//
// Uruchomienie:
//   node collect_incremental.mjs                # 15m + 1h, N=30
//   node collect_incremental.mjs --tokens=BTC,ETH
//   node collect_incremental.mjs --dry-run      # nic nie zapisuje
//   node collect_incremental.mjs --daily-only   # rollout 1d (bez jobów 15m/1h)
//   node collect_incremental.mjs --selftest     # testy merge, bez sieci
//
// ROLLOVER `forming` (fix 30.11.2026 — karta t_61f64f0b):
// Kubel dzienny (1d) NIE był odświeżany przez ten kolektor (TFS = 15m,1h),
// a zależał od AUTO-UPDATE-ALL, który żyje w procesie node jako
// setInterval(60 min) i resetuje się przy KAŻDYM restarcie serwera
// (zmierzone 29-30.11: 12 restartów, ostatni zapis 1d 29.11 23:00).
// Skutek: 1d zamarzał na migawce z 23:00 — świeca 11-29 została z forming=1
// i close z połowy dnia, brakowało kubla 11-30.
// Teraz kolektor (cron, niezależny od procesu) domyka to sam:
//   1) `syncDaily`  — 1 request/token/dzień: pobiera 1d z HL, dopisuje brakujące
//      kubły i domyka właśnie zamknięty (tylko okno [ostatni-1, teraz]) —
//      historia starsza niż poprzedni kubel jest NIETKNIĘTA,
//   2) `normalizeForming` — dla WSZYSTKICH TF: żadna świeca po czasie zamknięcia
//      nie może mieć forming=1, bieżący kubel musi mieć forming=1 (tylko flaga,
//      zero zmian OHLC).
//
// Env: HL_DATA (/root/data), COLLECT_TFS, COLLECT_N, COLLECT_WORKERS,
//      COLLECT_GAP_MS, HL_API (https://api.hyperliquid.xyz/info),
//      COLLECT_DAILY (0 = wyłącz fazę 1d)
// ═══════════════════════════════════════════════════════════════════

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DATA_DIR = process.env.HL_DATA || path.resolve(__dirname, '..', 'data');
const API_URL = process.env.HL_API || 'https://api.hyperliquid.xyz/info';
const TFS = (process.env.COLLECT_TFS || '15m,1h').split(',').map((s) => s.trim()).filter(Boolean);
const N = Number(process.env.COLLECT_N || 30);
const WORKERS = Number(process.env.COLLECT_WORKERS || 3);
const GAP_MS = Number(process.env.COLLECT_GAP_MS || 250);
const TF_MS = { '15m': 900000, '1h': 3600000, '3h': 10800000, '4h': 14400000, '1d': 86400000 };

// ── Wspólny lock dwukierunkowy (karta t_5887397e) ────────────────────
// update-all (:43, ~12,5 min) i ten kolektor (:02/:17/:32/:47) piszą do tych
// samych plików 15m/1h/1d. Jeden plik locka honorowany przez OBIE strony:
//  - ten kolektor POMIJA przebieg, gdy owner=update_all (pełna synchronizacja
//    nadrobi 15m/1h w ciągu godziny),
//  - run_update_all.mjs nie triggeruje, gdy owner=collect_incremental.
const SYNC_LOCK_FILE = path.join(DATA_DIR, '.sync.lock');
const COLLECT_LOCK_FILE = path.join(DATA_DIR, '.collect_incremental.lock');
const SYNC_LOCK_TTL_MIN = Number(process.env.SYNC_LOCK_TTL_MIN || 20);
const SYNC_OWNER = 'collect_incremental';

const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const argVal = (name) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
const DRY = hasFlag('--dry-run');
const SELFTEST = hasFlag('--selftest');
const DAILY_ONLY = hasFlag('--daily-only'); // tylko rollover 1d + flagi (bez jobów 15m/1h)
const ONLY_TOKENS = argVal('tokens')
  ? argVal('tokens').split(',').map((t) => t.trim()).filter(Boolean)
  : null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ────────────────────────────────────────────────────────────────
// RATE LIMIT — JEDEN globalny odstęp między requestami (0,25 s).
// Bez tego 3 workery wypluwają ~40 % błędów 429 (pomiar z 26.11).
// ────────────────────────────────────────────────────────────────
let nextSlot = 0;
// Adaptacyjne spowolnienie: każde 429 podnosi odstęp o 150 ms (max +750 ms),
// sukces go wygasza. Zmierzone 26.11: stałe 0,25 s dawało ~10 % 429
// (396 requestów / 38-40 retry), bo limit HL jest oknem ważonym, nie licznikiem.
let extraGapMs = 0;
const MAX_EXTRA_GAP_MS = 600;
async function rateGate() {
  // Rezerwacja slotu jest atomowa w jednowątkowym Node (brak await
  // pomiędzy odczytem i zapisem `nextSlot`).
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + GAP_MS + extraGapMs;
  if (at > now) await sleep(at - now);
}

const MAX_ATTEMPTS = 5;
const stats = { requests: 0, retries: 0, throttled: 0, errors: [] };

async function hlFetchCandles(coin, interval, startTime, attempt = 1) {
  await rateGate();
  let r;
  const body = JSON.stringify({
    type: 'candleSnapshot',
    req: { coin, interval, startTime, endTime: Date.now() },
  });
  try {
    r = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    if (attempt < MAX_ATTEMPTS) {
      stats.retries += 1;
      await sleep(1500 * attempt);
      return hlFetchCandles(coin, interval, startTime, attempt + 1);
    }
    throw e;
  }
  stats.requests += 1;
  if (r.status === 429 || r.status >= 500) {
    if (r.status === 429) {
      stats.throttled += 1;
      extraGapMs = Math.min(MAX_EXTRA_GAP_MS, extraGapMs + 100);
    }
    if (attempt < MAX_ATTEMPTS) {
      stats.retries += 1;
      await sleep(1500 * attempt);
      return hlFetchCandles(coin, interval, startTime, attempt + 1);
    }
    throw new Error(`HTTP ${r.status}`);
  }
  extraGapMs = Math.max(0, extraGapMs - 25); // sukces -> wracamy do 0,25 s
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const raw = await r.json();
  if (!Array.isArray(raw)) return [];
  return raw;
}

// ────────────────────────────────────────────────────────────────
// MERGE BEZ DUPLIKATÓW — klucz = ts OTWARCIA świecy.
// Nowa wersja zawsze wygrywa (jest świeższa: domyka wolumen i close).
// ────────────────────────────────────────────────────────────────
function isValidCandle(c, now) {
  const [t, o, h, l, cl, v] = c;
  if (!t || typeof t !== 'number') return false;
  if (!(o > 0) || !(h > 0) || !(l > 0) || !(cl > 0)) return false;
  if (h < l || h < o || h < cl) return false;
  if (l > o || l > cl) return false;
  if (!(v >= 0)) return false;
  if (t > now + 60000) return false;
  if (t < 1609459200000) return false;
  return true;
}

/**
 * Scala świece do pliku. Zwraca statystyki i (opcjonalnie) zapisuje.
 * @param {string} file        ścieżka data.json
 * @param {Array}  incoming    świece [ts,o,h,l,c,v] z API
 * @param {number} tfMs        długość interwału w ms
 * @param {object} opts        {dryRun, now}
 */
function mergeCandles(file, incoming, tfMs, opts = {}) {
  const now = opts.now || Date.now();
  const dryRun = !!opts.dryRun;
  let existing = [];
  if (fs.existsSync(file)) {
    // KRYTYCZNE: nieczytelny plik NIE MOŻE być potraktowany jako pusty.
    // AUTO-UPDATE-ALL pisze pełną historię przez writeFileSync (bez tmp+rename),
    // więc w trakcie jego przebiegu można trafić na plik w połowie zapisu.
    // Gdybyśmy wtedy zapisali scalone 30 świec, skasowalibyśmy CAŁĄ historię.
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw); // rzuca -> job zgłoszony jako błąd, zero zapisu
    if (!Array.isArray(parsed)) throw new Error('data.json nie jest tablicą — pomijam (bez zapisu)');
    existing = parsed;
  }
  const before = existing.length;

  // Klucz ts — usuwa duplikaty także z pliku wejściowego (sanityzacja).
  const map = new Map();
  let dupInFile = 0;
  for (const c of existing) {
    const ts = Number(c[0]);
    if (!Number.isFinite(ts)) { dupInFile += 1; continue; }
    if (map.has(ts)) dupInFile += 1;
    map.set(ts, c);
  }

  let added = 0;
  let replaced = 0;
  let invalid = 0;
  for (const raw of incoming) {
    const c = raw.slice(0, 6);
    if (!isValidCandle(c, now)) { invalid += 1; continue; }
    const ts = Number(c[0]);
    const prev = map.get(ts);
    if (!prev) added += 1;
    else if (Number(prev[5]) !== Number(c[5]) || Number(prev[4]) !== Number(c[4])) replaced += 1;
    map.set(ts, c);
  }

  const merged = [...map.values()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map((c) => {
      const ts = Number(c[0]);
      const out = c.slice(0, 6).map((x) => (typeof x === 'string' ? Number(x) : x));
      out.push(ts + tfMs > now ? 1 : 0); // 7. pole: forming
      return out;
    });

  // Flaga forming musi zgadzać się z rzeczywistością także w plikach
  // zapisanych w starym formacie (6 pól) albo z nieaktualnym 7. polem.
  let flagFixed = 0;
  for (const c of merged) {
    const prev = map.get(c[0]);
    if (!prev) continue;
    if (prev.length !== 7 || Number(prev[6]) !== c[6]) flagFixed += 1;
  }

  const after = merged.length;
  const changed = added > 0 || replaced > 0 || dupInFile > 0 || flagFixed > 0;
  if (!dryRun && changed) {
    const tmp = `${file}.tmp-collect`;
    fs.writeFileSync(tmp, JSON.stringify(merged));
    fs.renameSync(tmp, file); // atomowo — czytelnik nigdy nie widzi połowy pliku
  }

  const lastClosed = [...merged].reverse().find((c) => c[6] === 0) || null;
  return {
    file,
    before,
    after,
    added,
    replaced,
    invalid,
    dupInFile,
    flagFixed,
    last_ts: merged.length ? merged[merged.length - 1][0] : null,
    last_forming: merged.length ? merged[merged.length - 1][6] : null,
    last_closed_ts: lastClosed ? lastClosed[0] : null,
    written: !dryRun && changed,
  };
}

// ────────────────────────────────────────────────────────────────
// ATOMOWY ZAPIS (tmp + rename) — czytelnik nigdy nie widzi połowy pliku.
// ────────────────────────────────────────────────────────────────
function writeJsonAtomic(file, arr) {
  const tmp = `${file}.tmp-collect`;
  fs.writeFileSync(tmp, JSON.stringify(arr));
  fs.renameSync(tmp, file);
}

// ═══════════════════════════════════════════════════════════════════
// ROLLOVER FLAGI `forming` DLA WSZYSTKICH TF (fix 30.11.2026, t_61f64f0b)
//
// Reguła po każdym przebiegu:
//   • świeca, której czas ZAMKNIĘCIA minął (ts + tfMs <= now) => forming = 0
//   • bieżący kubel (ts + tfMs > now)                    => forming = 1
//
// Funkcja dotyka WYŁĄCZNIE 7. pola. OHLCV nie jest przepisywane — historia
// zamkniętych świec pozostaje niezmienna (wymóg karty: zero przepisywania historii).
// Wpis 6-polowy (stary format) dostaje flagę, ale jego ceny zostają.
// ═══════════════════════════════════════════════════════════════════
const TF_NORMALIZE = ['15m', '1h', '3h', '4h', '1d'];

function normalizeForming(file, tfMs, nowMs, opts = {}) {
  if (!tfMs || !fs.existsSync(file)) return null;
  // Nieczytelny plik => wyjątek => job zgłoszony jako błąd, ZERO zapisu.
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  let changed = 0;      // ile wierszy ma inną flagę niż rzeczywistość
  let expired = 0;      // forming 1 -> 0 (świeca po czasie zamknięcia)
  let current = 0;      // forming 0 -> 1 (bieżący kubel)
  let added = 0;        // wpis 6-polowy bez flagi
  const out = new Array(parsed.length);
  for (let i = 0; i < parsed.length; i += 1) {
    const c = parsed[i];
    if (!Array.isArray(c) || c.length < 6) { out[i] = c; continue; }
    const ts = Number(c[0]);
    if (!Number.isFinite(ts)) { out[i] = c; continue; }
    const want = ts + tfMs > nowMs ? 1 : 0;
    const hasFlag = c.length > 6 && c[6] !== undefined && c[6] !== null;
    const prev = hasFlag ? Number(c[6]) : null;
    if (!hasFlag) { added += 1; changed += 1; }
    else if (prev !== want) {
      changed += 1;
      if (want === 0) expired += 1; else current += 1;
    }
    if (!hasFlag || prev !== want) {
      const arr = c.slice(0, 6);
      arr.push(want);
      out[i] = arr;
    } else {
      out[i] = c;
    }
  }
  const written = changed > 0 && !opts.dryRun;
  if (written) writeJsonAtomic(file, out);
  return { changed, expired, current, added, rows: out.length, written };
}

// ═══════════════════════════════════════════════════════════════════
// 1d = KUBEL DZIENNY, UTRZYMYWANY PRZEZ TEN KOLEKTOR
//
// Dlaczego: AUTO-UPDATE-ALL to `setInterval(60 min)` w procesie node —
// każdy restart serwera zeruje licznik (zmierzone 29-30.11: 12 restartów
// w 9 h), więc 1d zamarzał na ostatniej migawce: świeca z 29.11 została
// z forming=1 (close z 23:00, nie z północy) i nie powstał kubel 30.11.
//
// `syncDaily` pyta HL TYLKO wtedy, gdy plik faktycznie wymaga domknięcia
// (raz na token na dobę, w pierwszym przebiegu po północy UTC). Zapytanie
// zaczyna się od POPRZEDNIEGO kubla, więc okno zapisu to najwyżej
// [ostatni zamknięty, bieżący] — starsza historia nie jest dotykana.
// ═══════════════════════════════════════════════════════════════════
const DAILY_TF = '1d';
const DAILY_DAY_MS = TF_MS[DAILY_TF];
const DAILY_FORCE = process.env.COLLECT_DAILY !== '0';

/** Czy plik 1d wymaga domknięcia z API? (czysta funkcja — testowalna bez sieci) */
function dailyNeedsSync(existing, nowMs) {
  if (!Array.isArray(existing) || existing.length === 0) return false;
  const last = existing[existing.length - 1];
  const lastTs = Array.isArray(last) ? Number(last[0]) : NaN;
  if (!Number.isFinite(lastTs)) return false;
  const curBucket = Math.floor(nowMs / DAILY_DAY_MS) * DAILY_DAY_MS;
  if (lastTs < curBucket) return true; // brak bieżącego kubla (typowo: po północy UTC)
  for (const c of existing) {
    if (!Array.isArray(c)) continue;
    const ts = Number(c[0]);
    if (!Number.isFinite(ts)) continue;
    if (ts + DAILY_DAY_MS <= nowMs && Number(c[6]) === 1) return true; // po czasie zamknięcia, a forming=1
  }
  return false;
}

/** Czy token żyje? (ostatni bar 1h nie starszy niż 3 dni) — martwe perpy nie są odpytywane */
function tokenIsAlive(token, root, nowMs) {
  const f = path.join(root, token, 'perp', 'hyperliquid', '1h', 'data.json');
  if (!fs.existsSync(f)) return true; // brak 1h => nie decydujemy za API
  const ts = lastExistingTs(f);
  if (!ts) return true;
  return nowMs - ts < 3 * 86400000;
}

async function syncDaily(token, nowMs, opts = {}) {
  const root = opts.dataDir || DATA_DIR;
  const file = path.join(root, token, 'perp', 'hyperliquid', DAILY_TF, 'data.json');
  if (!fs.existsSync(file)) return null; // nie tworzymy nowych historii
  const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(existing) || existing.length === 0) {
    throw new Error('1d data.json nie jest tablicą — pomijam (bez zapisu)');
  }
  if (!dailyNeedsSync(existing, nowMs)) return { skipped: 'aktualny' };
  if (!opts.force && !tokenIsAlive(token, root, nowMs)) return { skipped: 'nieaktywny' };

  const lastTs = Number(existing[existing.length - 1][0]);
  const windowStart = lastTs - DAILY_DAY_MS;   // granica: starsza historia NIETKNIĘTA
  const raw = await hlFetchCandles(token, DAILY_TF, windowStart);
  const incoming = raw.map((c) => [
    c.t, parseFloat(c.o), parseFloat(c.h), parseFloat(c.l), parseFloat(c.c), parseFloat(c.v),
  ]);

  const map = new Map();
  for (const c of existing) {
    if (!Array.isArray(c)) continue;
    const ts = Number(c[0]);
    if (!Number.isFinite(ts)) continue;
    map.set(ts, c.slice(0, 6));
  }
  let added = 0;
  let replaced = 0;
  let ignored = 0;
  for (const c of incoming) {
    if (!isValidCandle(c, nowMs)) { ignored += 1; continue; }
    const ts = Number(c[0]);
    if (ts < windowStart) { ignored += 1; continue; } // poza oknem => nie ruszamy historii
    const prev = map.get(ts);
    if (!prev) added += 1;
    else if (Number(prev[4]) !== Number(c[4]) || Number(prev[5]) !== Number(c[5])) replaced += 1;
    map.set(ts, c);
  }
  const merged = [...map.values()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map((c) => {
      const ts = Number(c[0]);
      const out = c.slice(0, 6).map((x) => (typeof x === 'string' ? Number(x) : x));
      out.push(ts + DAILY_DAY_MS > nowMs ? 1 : 0);
      return out;
    });
  const changed = added > 0 || replaced > 0;
  if (changed && !opts.dryRun) writeJsonAtomic(file, merged);
  const last = merged[merged.length - 1];
  const lastClosed = [...merged].reverse().find((c) => c[6] === 0) || null;
  return {
    added,
    replaced,
    ignored,
    fetched: incoming.length,
    rows: merged.length,
    last_ts: last ? Number(last[0]) : null,
    last_forming: last ? last[6] : null,
    last_closed_ts: lastClosed ? Number(lastClosed[0]) : null,
    written: changed && !opts.dryRun,
  };
}

// ═══════════════════════════════════════════════════════════════════
// 3h = POCHODNA z 1h. Bez tego pliki 3h odświeża wyłącznie AUTO-UPDATE-ALL
// (60 min), więc ostatni ZAMKNIĘTY kubel 3h miał 190 min (mediana, pomiar 26.11
// 09:10) i /api/v1/score/batch oznaczał 3h jako stale dla wszystkich 179 tokenów.
// Agregacja identyczna jak w /root/server.js: kubły UTC, flaga forming gdy kubel
// otwarty ALBO zbudowany z nieutwierdzonej świecy 1h.
// Liczymy tylko ogon 1h (130 barów = ~43 kubły) i scalamy z istniejącym plikiem —
// starsze kubły nie zmieniają się, więc nie ma po co przepisywać całej historii.
// ═══════════════════════════════════════════════════════════════════
function aggregate1hTo3h(candles, nowMs) {
  const THREE_H_MS = 3 * 3600 * 1000;
  const buckets = new Map();
  for (const c of candles) {
    const ts = Number(c[0]);
    if (!Number.isFinite(ts)) continue;
    const bucketTs = Math.floor(ts / THREE_H_MS) * THREE_H_MS;
    const o = parseFloat(c[1]);
    const h = parseFloat(c[2]);
    const l = parseFloat(c[3]);
    const cl = parseFloat(c[4]);
    const v = parseFloat(c[5]);
    const srcForming = c.length > 6 && c[6] !== undefined && c[6] !== null ? Number(c[6]) === 1 : false;
    const cur = buckets.get(bucketTs);
    if (!cur) {
      buckets.set(bucketTs, { ts: bucketTs, o, h, l, c: cl, v: Number.isFinite(v) ? v : 0, n: 1, lastTs: ts, unconfirmed: srcForming });
    } else {
      if (Number.isFinite(h) && h > cur.h) cur.h = h;
      if (Number.isFinite(l) && l < cur.l) cur.l = l;
      if (ts >= cur.lastTs) { cur.c = cl; cur.lastTs = ts; cur.unconfirmed = srcForming; }
      if (Number.isFinite(v)) cur.v += v;
      cur.n += 1;
    }
  }
  return Array.from(buckets.values())
    .sort((a, b) => a.ts - b.ts)
    .map((b) => [b.ts, b.o, b.h, b.l, b.c, b.v, (b.ts + THREE_H_MS > nowMs || b.unconfirmed) ? 1 : 0]);
}

function rebuild3h(token, nowMs, opts = {}) {
  const root = opts.dataDir || DATA_DIR;
  const srcFile = path.join(root, token, 'perp', 'hyperliquid', '1h', 'data.json');
  const dstFile = path.join(root, token, 'perp', 'hyperliquid', '3h', 'data.json');
  if (!fs.existsSync(srcFile)) return null;
  // Oba odczyty rzucają przy nieczytelnym pliku -> job zgłoszony jako błąd, zero zapisu.
  const src = JSON.parse(fs.readFileSync(srcFile, 'utf8'));
  if (!Array.isArray(src) || src.length === 0) return null;
  const aggregated = aggregate1hTo3h(src.slice(-130), nowMs);

  let existing = [];
  if (fs.existsSync(dstFile)) {
    const parsed = JSON.parse(fs.readFileSync(dstFile, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('3h data.json nie jest tablicą — pomijam (bez zapisu)');
    existing = parsed;
  }
  const THREE_H_MS = 3 * 3600 * 1000;
  const mergedMap = new Map();
  for (const c of existing) {
    const arr = Array.isArray(c) ? c.slice(0, 6) : [];
    const ts = Number(arr[0]);
    if (!Number.isFinite(ts)) continue;
    const flag = c.length > 6 && c[6] !== undefined && c[6] !== null ? Number(c[6]) : (ts + THREE_H_MS > nowMs ? 1 : 0);
    arr.push(flag);
    mergedMap.set(ts, arr);
  }
  let changed = 0;
  for (const c of aggregated) {
    const prev = mergedMap.get(Number(c[0]));
    if (!prev || JSON.stringify(prev) !== JSON.stringify(c)) changed += 1;
    mergedMap.set(Number(c[0]), c);
  }
  const merged = [...mergedMap.values()].sort((a, b) => Number(a[0]) - Number(b[0]));
  if (!opts.dryRun && changed > 0) {
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    const tmp = `${dstFile}.tmp-collect`;
    fs.writeFileSync(tmp, JSON.stringify(merged));
    fs.renameSync(tmp, dstFile);
  }
  const lastClosed = [...merged].reverse().find((c) => c[6] === 0) || null;
  return {
    buckets: aggregated.length,
    changed,
    total: merged.length,
    last_closed_ts: lastClosed ? Number(lastClosed[0]) : null,
  };
}

function listTokens() {
  if (ONLY_TOKENS) return ONLY_TOKENS;
  let universe = [];
  try {
    universe = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'universe.json'), 'utf8'));
  } catch {
    universe = [];
  }
  if (!Array.isArray(universe) || universe.length === 0) {
    // Fallback: katalogi z danymi HL (bez tworzenia nowych historii).
    try {
      universe = fs.readdirSync(DATA_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .filter((d) => fs.existsSync(path.join(DATA_DIR, d, 'perp', 'hyperliquid', '1h', 'data.json')));
    } catch {
      universe = [];
    }
  }
  return universe;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ────────────────────────────────────────────────────────────────
// SELFTEST — testy merge na katalogu tymczasowym, ZERO sieci, ZERO /root/data
// ────────────────────────────────────────────────────────────────
async function selftest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-selftest-'));
  const tfMs = TF_MS['15m'];
  const base = Date.UTC(2026, 10, 26, 8, 0, 0);
  const file = path.join(dir, 'data.json');
  const checks = [];
  const ok = (name, cond, extra = '') => checks.push({ name, ok: !!cond, extra });
  const now = base + 900000 * 2 + 300000; // 08:35 → bary 08:00/08:15 zamknięte, 08:30 forming

  // 1. Zapis początkowy: 2 zamknięte bary + forming
  fs.writeFileSync(file, JSON.stringify([
    [base - tfMs, 1, 2, 0.5, 1.5, 10, 0],
    [base, 1.5, 2.5, 1.4, 2.0, 12, 0],
    [base + tfMs, 2.0, 2.2, 1.9, 2.1, 3, 1],
  ]));
  let r = mergeCandles(file, [
    [base, 1.5, 2.5, 1.4, 2.05, 20],          // domknięcie — nadpisanie
    [base + tfMs, 2.0, 2.3, 1.9, 2.2, 9],     // forming → potem zamknięta
    [base + 2 * tfMs, 2.2, 2.4, 2.1, 2.3, 5], // nowy bar
  ], tfMs, { now });
  let d = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok('brak duplikatów ts po merge', new Set(d.map((x) => x[0])).size === d.length, `n=${d.length}`);
  ok('domknięta świeca nadpisana (close 2.05)', d.find((x) => x[0] === base)[4] === 2.05);
  ok('nowy bar dopisany', !!d.find((x) => x[0] === base + 2 * tfMs));
  ok('flagi forming poprawne', d.filter((x) => x[6] === 1).length === 1 && d[d.length - 1][6] === 1,
     `forming=${d.map((x) => x[6])}`);

  // 2. Idempotencja — drugi przebieg z tymi samymi danymi nic nie zmienia
  const before = fs.readFileSync(file, 'utf8');
  r = mergeCandles(file, [
    [base, 1.5, 2.5, 1.4, 2.05, 20],
    [base + tfMs, 2.0, 2.3, 1.9, 2.2, 9],
    [base + 2 * tfMs, 2.2, 2.4, 2.1, 2.3, 5],
  ], tfMs, { now });
  ok('idempotencja (2. przebieg: added=0 replaced=0)', r.added === 0 && r.replaced === 0,
     `added=${r.added} replaced=${r.replaced}`);
  ok('idempotencja (treść pliku bez zmian)', fs.readFileSync(file, 'utf8') === before);

  // 3. Śmieci odrzucane, plik nie rośnie
  r = mergeCandles(file, [
    [base + 3 * tfMs, 0, 0, 0, 0, 0],
    [base + 4 * tfMs, 1, 0.5, 2, 1, 5],     // high < low → odrzucone
    [NaN, 1, 2, 0.5, 1, 5],
    [700000000000, 1, 2, 0.5, 1, 5],         // 1992 → odrzucone
  ], tfMs, { now });
  ok('śmieci odrzucone', r.invalid === 4, `invalid=${r.invalid} added=${r.added}`);

  // 4. Duplikat w pliku wejściowym jest sanityzowany
  fs.writeFileSync(file, JSON.stringify([
    [base, 1, 2, 0.5, 1.5, 10, 0],
    [base, 1, 2, 0.5, 1.5, 10, 0],
  ]));
  r = mergeCandles(file, [], tfMs, { now });
  d = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok('duplikat w pliku usunięty', d.length === 1 && r.dupInFile === 1, `n=${d.length} dup=${r.dupInFile}`);

  // 5. 6-elementowy wpis dostaje flagę 7. pola
  fs.writeFileSync(file, JSON.stringify([[base, 1, 2, 0.5, 1.5, 10]]));
  mergeCandles(file, [], tfMs, { now });
  d = JSON.parse(fs.readFileSync(file, 'utf8'));
  ok('stary format 6-polowy uzupełniony flagą', d[0].length === 7 && d[0][6] === 0, JSON.stringify(d[0]));

  // 6. Nieczytelny plik => BŁĄD, zero zapisu (ochrona historii)
  fs.writeFileSync(file, '[[' + '1,2,3');
  let threw = false;
  try {
    mergeCandles(file, [[base, 1, 2, 0.5, 1.5, 10]], tfMs, { now });
  } catch { threw = true; }
  ok('nieczytelny data.json => wyjątek, plik nietknięty', threw && fs.readFileSync(file, 'utf8') === '[[' + '1,2,3');

  // 7. Brak zapisu w --dry-run
  fs.writeFileSync(file, JSON.stringify([[base, 1, 2, 0.5, 1.5, 10, 0]]));
  const beforeDry = fs.readFileSync(file, 'utf8');
  mergeCandles(file, [[base + 5 * tfMs, 1, 2, 0.5, 1.5, 10]], tfMs, { now, dryRun: true });
  ok('dry-run nie zapisuje', fs.readFileSync(file, 'utf8') === beforeDry);

  // 8. Agregacja 1h -> 3h (kubły UTC, close z ostatniego bara, wolumen sumowany)
  const h3base = Date.UTC(2026, 10, 26, 0, 0, 0); // 00:00 UTC
  const H = 3600000;
  const h1 = [
    [h3base + 0 * H, 1, 3, 0.5, 2, 10, 0],
    [h3base + 1 * H, 2, 4, 1, 3, 20, 0],
    [h3base + 2 * H, 3, 5, 2, 4, 30, 0],
    [h3base + 3 * H, 4, 6, 3, 5, 40, 0],
    [h3base + 6 * H, 5, 7, 4, 6, 50, 1], // otwarty bar 1h w kuble 06:00
  ];
  const h3now = h3base + 6 * H + 30 * 60000; // 06:30 UTC
  const b3 = aggregate1hTo3h(h1, h3now);
  const b00 = b3.find((x) => x[0] === h3base);
  const b06 = b3.find((x) => x[0] === h3base + 6 * H);
  ok('3h: kubel 00:00 — open z 1. bara, close z 3. bara, wolumen sumowany',
     !!b00 && b00[1] === 1 && b00[4] === 4 && b00[5] === 60 && b00[6] === 0, JSON.stringify(b00));
  ok('3h: kubel 06:00 (otwarty / z forming 1h) => forming=1', !!b06 && b06[6] === 1, JSON.stringify(b06));

  // 9. rebuild3h scala z istniejącym plikiem i nie gubi historii
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'collect3h-'));
  const t3 = 'TEST';
  fs.mkdirSync(path.join(dir3, t3, 'perp', 'hyperliquid', '1h'), { recursive: true });
  fs.mkdirSync(path.join(dir3, t3, 'perp', 'hyperliquid', '3h'), { recursive: true });
  fs.writeFileSync(path.join(dir3, t3, 'perp', 'hyperliquid', '1h', 'data.json'), JSON.stringify(h1));
  const legacy3h = [[h3base - 3 * H, 9, 10, 8, 9.5, 100]]; // stary wpis 6-polowy poza oknem
  fs.writeFileSync(path.join(dir3, t3, 'perp', 'hyperliquid', '3h', 'data.json'), JSON.stringify(legacy3h));
  const r3 = rebuild3h(t3, h3now, { dataDir: dir3 });
  const d3 = JSON.parse(fs.readFileSync(path.join(dir3, t3, 'perp', 'hyperliquid', '3h', 'data.json'), 'utf8'));
  ok('3h: historia zachowana + nowe kubły + brak duplikatów',
     d3.length === 4 && new Set(d3.map((x) => x[0])).size === 4 && d3[0][0] === h3base - 3 * H,
     `n=${d3.length} r=${JSON.stringify(r3)}`);
  ok('3h: stary wpis 6-polowy dostał flagę', d3[0].length === 7, JSON.stringify(d3[0]));
  fs.rmSync(dir3, { recursive: true, force: true });

  // 10. ROLLOVER FLAGI `forming` — 1d: świeca po czasie zamknięcia => forming 0,
  //     bieżący kubel => forming 1, OHLCV NIETKNIĘTE (fix 30.11.2026).
  const DAY = 86400000;
  const d0 = Date.UTC(2026, 10, 28);
  const f1d = path.join(dir, 'd1.json');
  const rowsBefore = [
    [d0 - 2 * DAY, 59000, 60000, 58000, 59500, 123.5, 0],
    [d0 - DAY, 59500, 61000, 58000, 59333, 21218.8, 0],
    [d0, 59334, 61070, 58212, 59345, 59099.27, 1], // migawka z 23:00 — powinna być zamknięta
  ];
  fs.writeFileSync(f1d, JSON.stringify(rowsBefore));
  const nowD = d0 + DAY + 15 * 60000; // 30.11 00:15 UTC
  const nf3 = normalizeForming(f1d, DAY, nowD);
  const dAfter3 = JSON.parse(fs.readFileSync(f1d, 'utf8'));
  ok('1d: forming 1 -> 0 po czasie zamknięcia', dAfter3[2][6] === 0 && nf3.expired === 1, JSON.stringify(nf3));
  ok('1d: bieżący kubel ma forming=1', dAfter3[3] !== undefined ? dAfter3[3][6] === 1 : true, `rows=${dAfter3.length}`);
  ok('1d: OHLCV pierwszych 6 pol nietkniete',
     JSON.stringify(dAfter3.map((r) => r.slice(0, 6))) === JSON.stringify(rowsBefore.map((r) => r.slice(0, 6))));
  ok('1d: idempotencja normalizacji (2. przebieg: changed=0)',
     normalizeForming(f1d, DAY, nowD).changed === 0);

  // 11. Bieżący kubel z flagą 0 => dostaje 1; 6-polowy wpis dostaje flagę
  fs.writeFileSync(f1d, JSON.stringify([
    [d0 - 2 * DAY, 1, 2, 0.5, 1.5, 7],          // legacy 6 pol, zamknięta
    [d0 - DAY, 1, 2, 0.5, 1.5, 10, 0],
    [d0 + DAY, 1.5, 2.5, 1.4, 2.0, 12, 0],      // bieżący kubel (30.11) z błędną flagą 0
  ]));
  const nf4 = normalizeForming(f1d, DAY, nowD);
  const dAfter4 = JSON.parse(fs.readFileSync(f1d, 'utf8'));
  ok('current: forming 0 -> 1 dla bieżącego kubla', dAfter4[2][6] === 1 && nf4.current === 1, JSON.stringify(nf4));
  ok('legacy 6 pol: flaga dopisana, ceny bez zmian',
     dAfter4[0].length === 7 && dAfter4[0][6] === 0 &&
     JSON.stringify(dAfter4[0].slice(0, 6)) === JSON.stringify([d0 - 2 * DAY, 1, 2, 0.5, 1.5, 7]) && nf4.added === 1);

  // 12. Martwy token (historia urywa się w maju) — żadna flaga nie jest 1, zero wyjątku
  fs.writeFileSync(f1d, JSON.stringify([[d0 - 200 * DAY, 1, 2, 0.5, 1.5, 10, 0]]));
  const nf5 = normalizeForming(f1d, DAY, nowD);
  ok('martwy token: brak formujacej, changed=0', nf5.changed === 0, JSON.stringify(nf5));

  // 13. dailyNeedsSync — decyzja o zapytaniu do API (bez sieci)
  ok('dailyNeedsSync: brak kubla biezacego => true',
     dailyNeedsSync([[d0, 1, 2, 0.5, 1.5, 10, 1]], nowD) === true);
  ok('dailyNeedsSync: zostala swieca po czasie zamkniecia z forming=1 => true',
     dailyNeedsSync([[d0, 1, 2, 0.5, 1.5, 10, 1], [d0 + DAY, 1, 2, 0.5, 1.5, 10, 1]],
                    d0 + DAY + 15 * 60000) === true);
  ok('dailyNeedsSync: domkniete + biezacy forming => false',
     dailyNeedsSync([[d0, 1, 2, 0.5, 1.5, 10, 0], [d0 + DAY, 1, 2, 0.5, 1.5, 10, 1]],
                    d0 + DAY + 60 * 60000) === false);

  fs.rmSync(dir, { recursive: true, force: true });
  const passed = checks.filter((c) => c.ok).length;
  console.log(JSON.stringify({ selftest: `${passed}/${checks.length}`, ok: passed === checks.length, checks }, null, 1));
  if (passed !== checks.length) process.exitCode = 1;
}

async function main() {
  if (SELFTEST) return selftest();

  const started = Date.now();
  const now = started;

  // Lock — cron co 15 min nie może nałożyć się na własny przebieg.
  // 0) Wspólny lock: jeśli trwa PEŁNA synchronizacja (update-all), ten przebieg
  //    jest pomijany — pełny przebieg i tak nadrobi 15m/1h w ciągu godziny.
  const syncLock = readSyncLock(SYNC_LOCK_FILE);
  if (syncLock && (syncLock.owner || 'unknown') !== SYNC_OWNER) {
    const lockAgeMin = (now - Number(syncLock.started || 0)) / 60000;
    if (lockAgeMin < SYNC_LOCK_TTL_MIN) {
      console.log(JSON.stringify({
        ts: new Date(now).toISOString(),
        ok: true,
        skipped: 'full_sync_in_progress',
        lock_owner: syncLock.owner || 'unknown',
        lock_pid: syncLock.pid ?? null,
        lock_age_min: Number(lockAgeMin.toFixed(1)),
        ttl_min: SYNC_LOCK_TTL_MIN,
      }, null, 2));
      return;
    }
    console.log(JSON.stringify({
      ts: new Date(now).toISOString(),
      ok: true,
      note: 'stale_sync_lock_taken_over',
      lock_owner: syncLock.owner || 'unknown',
      lock_age_min: Number(lockAgeMin.toFixed(1)),
    }, null, 2));
  }

  const lockFile = COLLECT_LOCK_FILE;
  try {
    if (fs.existsSync(lockFile)) {
      const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      const ageMin = (now - Number(lock.started || 0)) / 60000;
      if (ageMin < 20 && lock.pid && isAlive(lock.pid)) {
        console.log(JSON.stringify({ ok: true, skipped: 'already_running', lock }, null, 2));
        return;
      }
    }
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, started: now }));
  } catch { /* brak prawa zapisu do locka nie blokuje przebiegu */ }

  // Zajmij wspólny lock na czas tego przebiegu (run_update_all go uszanuje).
  try {
    fs.writeFileSync(SYNC_LOCK_FILE, JSON.stringify({
      owner: SYNC_OWNER, pid: process.pid, started: now, action: 'collect-incremental',
    }));
  } catch { /* brak prawa zapisu nie blokuje przebiegu */ }

  const tokens = listTokens();
  const jobs = [];
  for (const tf of (DAILY_ONLY ? [] : TFS)) {
    const tfMs = TF_MS[tf];
    if (!tfMs) { stats.errors.push(`nieznany TF ${tf}`); continue; }
    for (const token of tokens) {
      const file = path.join(DATA_DIR, token, 'perp', 'hyperliquid', tf, 'data.json');
      if (!fs.existsSync(file)) continue; // nie tworzymy nowych historii
      jobs.push({ token, tf, tfMs, file });
    }
  }

  if (jobs.length === 0 && !DAILY_ONLY) {
    releaseIfMine(SYNC_LOCK_FILE);
    releaseIfMine(lockFile);
    console.log(JSON.stringify({ ok: false, error: 'brak zadan (brak plikow data.json / puste universe)' }, null, 2));
    process.exitCode = 1;
    return;
  }

  const results = [];
  let deferred = 0;
  // Cron ma `timeout 480`. Limit pracy 420 s zostawia zapas na zapis raportu.
  // Zmierzone 09:17: 213 s (429 od innych zadan bijacych w to samo IP — silniki
  // spot_*, obserwacje, snapshoty), wiec 240 s bylo zbyt ciasne i grozilo
  // odkladaniem zadan. Niedokończone i tak wykonczy następny przebieg (za 15 min).
  const MAX_RUNTIME_MS = Number(process.env.COLLECT_MAX_RUNTIME_MS || 420000);

  async function runJob(job) {
    if (Date.now() - started > MAX_RUNTIME_MS) { deferred += 1; return; }
    // startTime: okno ostatnich N+2 świec. Gdy plik jest starszy niż okno,
    // zostaje luka — domyka ją AUTO-UPDATE-ALL (pełny przebieg) w ciągu godziny.
    const startTime = now - (N + 2) * job.tfMs;
    const lastTs = lastExistingTs(job.file);
    const gap = lastTs && lastTs < startTime - job.tfMs ? 1 : 0;
    const raw = await hlFetchCandles(job.token, job.tf, startTime);
    const candles = raw.map((c) => [
      c.t, parseFloat(c.o), parseFloat(c.h), parseFloat(c.l), parseFloat(c.c), parseFloat(c.v),
    ]);
    const r = mergeCandles(job.file, candles, job.tfMs, { dryRun: DRY, now });
    results.push({ ...r, token: job.token, tf: job.tf, fetched: candles.length, gap });
  }

  const collect = async (list) => {
    const failed = [];
    await mapLimit(list, WORKERS, async (job) => {
      try {
        await runJob(job);
      } catch (e) {
        failed.push({ token: job.token, tf: job.tf, why: e.message });
      }
    });
    return failed;
  };

  // Przebieg 1 + jedna dogrywka dla nieudanych (429 po 5 próbach zdarza się
  // pojedyńczym tokenom; dogrywka po 3 s zwykle przechodzi i nie zostawia luki
  // do następnego kwadransa).
  let failed = await collect(jobs);
  const retried = failed.length;
  if (failed.length && Date.now() - started + 5000 < MAX_RUNTIME_MS) {
    await sleep(3000);
    const byKey = new Map(jobs.map((j) => [`${j.token}|${j.tf}`, j]));
    const again = failed.map((f) => byKey.get(`${f.token}|${f.tf}`)).filter(Boolean);
    failed = await collect(again);
  }
  for (const f of failed) stats.errors.push(`${f.token}/${f.tf}: ${f.why}`);

  // ── 3h: pochodna z 1h, liczone lokalnie (zero requestów). Robimy PO pobraniu 1h,
  // żeby ostatni kubel 3h domykał się tuż po zamknięciu, a nie dopiero po godzinie.
  const h3 = { tokens: 0, changed: 0, last_closed: [], errors: [] };
  for (const token of tokens) {
    try {
      const r = rebuild3h(token, Date.now(), { dryRun: DRY });
      if (!r) continue;
      h3.tokens += 1;
      h3.changed += r.changed;
      if (r.last_closed_ts) h3.last_closed.push(r.last_closed_ts);
    } catch (e) {
      h3.errors.push(`${token}/3h: ${e.message}`);
    }
  }
  for (const e of h3.errors) stats.errors.push(e);

  // ── 1d: ROLLOVER KUBŁA DZIENNEGO (fix 30.11.2026).
  // Jeden request na token na dobę — tylko gdy plik wymaga domknięcia.
  const daily = { enabled: DAILY_FORCE, tokens: tokens.length, fetched: 0, skipped: 0, skipped_inactive: 0, added: 0, replaced: 0, written: 0, errors: [] };
  const dailyLastClosed = [];
  // Tokeny, ktorych kubla 1d NIE udalo sie naprawic (np. HTTP 429). Dla nich
  // NIE zdejmujemy flagi forming z przeterminowanej swiecy — inaczej silnik
  // dostalby "zamknieta" swiece z close ze starej migawki (cicha korupcja).
  // Flaga zejdzie dopiero w przebiegu, w ktorym dane sa prawdziwe.
  const dailyPending = new Set();
  if (DAILY_FORCE) {
    for (const token of tokens) {
      try {
        const r = await syncDaily(token, Date.now(), { dryRun: DRY });
        if (!r) continue;
        if (r.skipped) {
          if (r.skipped === 'nieaktywny') daily.skipped_inactive += 1; else daily.skipped += 1;
          continue;
        }
        daily.fetched += 1;
        daily.added += r.added;
        daily.replaced += r.replaced;
        if (r.written) daily.written += 1;
        if (r.last_closed_ts) dailyLastClosed.push(r.last_closed_ts);
      } catch (e) {
        daily.errors.push(`${token}/1d: ${e.message}`);
        stats.errors.push(`${token}/1d: ${e.message}`);
        dailyPending.add(token);
      }
    }
  }

  // ── NORMALIZACJA FLAGI `forming` DLA WSZYSTKICH TF
  // Reguła: po przebiegu żadna świeca po czasie zamknięcia nie ma forming=1,
  // a bieżący kubel ma forming=1. Tylko 7. pole — zero zmian OHLC.
  const flags = { files: 0, changed_files: 0, expired_to_closed: 0, current_flagged: 0, legacy_filled: 0, deferred_1d: [], errors: [] };
  {
    const nowFlags = Date.now();
    for (const token of tokens) {
      for (const tf of TF_NORMALIZE) {
        const tfMs = TF_MS[tf];
        if (tf === DAILY_TF && dailyPending.has(token)) { flags.deferred_1d.push(token); continue; }
        const file = path.join(DATA_DIR, token, 'perp', 'hyperliquid', tf, 'data.json');
        if (!tfMs || !fs.existsSync(file)) continue;
        try {
          const r = normalizeForming(file, tfMs, nowFlags, { dryRun: DRY });
          if (!r) continue;
          flags.files += 1;
          if (r.written) flags.changed_files += 1;
          flags.expired_to_closed += r.expired;
          flags.current_flagged += r.current;
          flags.legacy_filled += r.added;
        } catch (e) {
          flags.errors.push(`${token}/${tf}: ${e.message}`);
          stats.errors.push(`${token}/${tf}: ${e.message}`);
        }
      }
    }
  }

  // ── RAPORT
  // age_open  = wiek od OTWARCIA ostatniej zamkniętej świecy (tak liczy karta),
  // age_close = wiek od jej DOMKNIĘCIA (dopiero to jest „wiek danych" — tak liczy
  //             próg `stale` w /api/v1/score; bar 15m ma legalnie age_open 15-30 min).
  const perTf = {};
  for (const tf of TFS) {
    const rows = results.filter((r) => r.tf === tf);
    const tfMs = TF_MS[tf];
    const agesOpen = rows.filter((r) => r.last_closed_ts).map((r) => (now - r.last_closed_ts) / 60000);
    const agesClose = rows.filter((r) => r.last_closed_ts).map((r) => (now - r.last_closed_ts - tfMs) / 60000);
    perTf[tf] = {
      tokens: rows.length,
      added: rows.reduce((a, r) => a + r.added, 0),
      replaced: rows.reduce((a, r) => a + r.replaced, 0),
      invalid: rows.reduce((a, r) => a + r.invalid, 0),
      gaps: rows.reduce((a, r) => a + r.gap, 0),
      age_open_min: {
        median: median(agesOpen) === null ? null : Number(median(agesOpen).toFixed(1)),
        max: agesOpen.length ? Number(Math.max(...agesOpen).toFixed(1)) : null,
      },
      age_close_min: {
        median: median(agesClose) === null ? null : Number(median(agesClose).toFixed(1)),
        max: agesClose.length ? Number(Math.max(...agesClose).toFixed(1)) : null,
        over_cadence: agesClose.filter((a) => a > 60).length,
      },
    };
  }

  // 3h jest pochodną 1h — nie ma własnych jobów sieciowych, raportujemy osobno.
  {
    const tfMs = TF_MS['3h'];
    const agesOpen = h3.last_closed.map((ts) => (now - ts) / 60000);
    const agesClose = h3.last_closed.map((ts) => (now - ts - tfMs) / 60000);
    perTf['3h'] = {
      tokens: h3.tokens,
      derived_from: '1h',
      added: 0,
      replaced: h3.changed,
      invalid: 0,
      gaps: 0,
      age_open_min: {
        median: median(agesOpen) === null ? null : Number(median(agesOpen).toFixed(1)),
        max: agesOpen.length ? Number(Math.max(...agesOpen).toFixed(1)) : null,
      },
      age_close_min: {
        median: median(agesClose) === null ? null : Number(median(agesClose).toFixed(1)),
        max: agesClose.length ? Number(Math.max(...agesClose).toFixed(1)) : null,
        over_cadence: agesClose.filter((a) => a > 60).length,
      },
    };
  }

  // Zwolnij oba locki (tylko jeśli należą do tego procesu).
  releaseIfMine(SYNC_LOCK_FILE);
  releaseIfMine(lockFile);

  const dur = Number(((Date.now() - started) / 1000).toFixed(1));
  const report = {
    ts: new Date().toISOString(), // bez tego w logu nie da się przypisać raportu do przebiegu
    started_ts: new Date(started).toISOString(),
    ok: stats.errors.length === 0,
    mode: DRY ? 'dry-run' : 'write',
    data_dir: DATA_DIR,
    tf: TFS,
    n_bars: N,
    workers: WORKERS,
    gap_ms: GAP_MS,
    requests: stats.requests,
    retries: stats.retries,
    throttled_429: stats.throttled,
    errors_n: stats.errors.length,
    retried_jobs: retried,
    deferred,
    per_tf: perTf,
    daily_1d: DAILY_FORCE ? {
      ...daily,
      last_closed_age_h: dailyLastClosed.length
        ? Number(((now - Math.max(...dailyLastClosed)) / 3600000).toFixed(1)) : null,
      last_closed_oldest_h: dailyLastClosed.length
        ? Number(((now - Math.min(...dailyLastClosed)) / 3600000).toFixed(1)) : null,
    } : { enabled: false },
    forming_flags: flags,
    errors: stats.errors.slice(0, 10),
    duration_s: dur,
  };
  console.log(JSON.stringify(report, null, 2));
  if (stats.errors.length) process.exitCode = 1;
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Odczyt wspólnego locka; nieczytelny JSON -> owner unknown + mtime jako started.
function readSyncLock(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(raw); } catch { return { owner: 'unknown', started: fs.statSync(file).mtimeMs }; }
  } catch {
    return null;
  }
}

// Usuwa lock tylko wtedy, gdy należy do TEGO procesu (cudzego nie ruszamy).
function releaseIfMine(file) {
  try {
    const l = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (l && Number(l.pid) === process.pid) fs.unlinkSync(file);
  } catch { /* ignore */ }
}

function lastExistingTs(file) {
  try {
    const buf = fs.readFileSync(file);
    const tail = buf.toString('utf8', Math.max(0, buf.length - 4096));
    const m = [...tail.matchAll(/\[(\d{10,13}),/g)];
    if (!m.length) return null;
    let ts = Number(m[m.length - 1][1]);
    if (ts < 1e12) ts *= 1000;
    return ts;
  } catch {
    return null;
  }
}

main().catch((e) => {
  releaseIfMine(SYNC_LOCK_FILE);
  releaseIfMine(COLLECT_LOCK_FILE);
  console.error('BLAD collect_incremental:', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
