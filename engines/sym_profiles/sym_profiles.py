#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""sym_profiles — silnik symulacji offline profili ryzyka A/B/C.

Czyta kopie bazy obserwacji (read-only) + swiece z <DATA_DIR>, liczy wynik
trzech profili na TYM SAMYM setupie i zapisuje per setup per profil do
tabeli `sym_profiles` w bazie wynikowej. Nie pisze nic do produkcji.

Profile (definicja w config.json):
  A  - entry z planu, SL z planu, zamkniecie CALOSC na TP1
  B  - entry z planu, po TP1 polowa pozycji zamknieta, SL -> break-even,
       reszta jedzie do TP2 (albo SL/BE/timeout)
  C  - entry cofniete w strone SL o k*ATR, SL = plan_sl * m (odleglosc
       skalowana m), size tak, by ryzyko USD = budzet

Determinizm: seed z configu steruje RNG (tie-break, kolejka setupow).
Ten sam seed + ta sama wersja danych => identyczne `r`.
"""
import argparse
import hashlib
import json
import os
import random
import shutil
import sqlite3
import sys
import time
from datetime import datetime, timezone

TF_DIRS = ("1h", "3h", "1d")


# ---------------------------------------------------------------- utils
def md5_file(path, limit=None):
    h = hashlib.md5()
    with open(path, "rb") as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def load_candles(path):
    """Zwraca liste (t_ms, o, h, l, c) posortowana rosnaco (bez swec zerujacych)."""
    try:
        with open(path, "r") as f:
            raw = json.load(f)
    except Exception:
        return []
    rows = raw.get("candles") if isinstance(raw, dict) else raw
    out = []
    for r in rows or []:
        try:
            if isinstance(r, dict):
                t = int(r["t"]); flag = int(r.get("flag", 0))
                o, h, l, c = float(r["o"]), float(r["h"]), float(r["l"]), float(r["c"])
            else:
                t = int(r[0]); flag = int(r[6]) if len(r) > 6 else 0
                o, h, l, c = float(r[1]), float(r[2]), float(r[3]), float(r[4])
        except (TypeError, ValueError, IndexError):
            continue
        if flag:
            continue
        out.append((t, o, h, l, c))
    out.sort(key=lambda x: x[0])
    return out


def atr_series(candles, period):
    """ATR (Wilder) na indeksie i = ATR z barow i-period..i-1 (bez i)."""
    n = len(candles)
    atr = [None] * n
    if n < period + 1:
        return atr
    trs = [0.0] * n
    trs[0] = candles[0][2] - candles[0][3]
    for i in range(1, n):
        h, l, pc = candles[i][2], candles[i][3], candles[i - 1][4]
        trs[i] = max(h - l, abs(h - pc), abs(l - pc))
    a = sum(trs[1:period + 1]) / period
    atr[period] = a
    for i in range(period + 1, n):
        a = (a * (period - 1) + trs[i]) / period
        atr[i] = a
    return atr


def find_candle_file(data_root, token, tf):
    for src in ("hyperliquid", "binance_perp", "bybit"):
        p = os.path.join(data_root, token, "perp", src, tf, "data.json")
        if os.path.exists(p):
            return p
    return None


# ---------------------------------------------------------------- SQL
SCHEMA = """
CREATE TABLE IF NOT EXISTS sym_profiles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  setup_id    INTEGER NOT NULL,
  profile     TEXT    NOT NULL,
  variant_k   REAL,
  variant_m   REAL,
  r           REAL,
  exit_kind   TEXT,
  -- kontekst (dodatkowe kolumny, nie wplywaja na DoD)
  obs_id      INTEGER,
  token       TEXT,
  tf          TEXT,
  engine      TEXT,
  direction   TEXT,
  setup_ts    INTEGER,
  entry       REAL,
  sl          REAL,
  tp1         REAL,
  tp2         REAL,
  atr         REAL,
  risk_px     REAL,
  risk_usd    REAL,
  notional_usd REAL,
  bars_held   INTEGER,
  exit_price  REAL,
  UNIQUE (setup_id, profile, variant_k, variant_m)
);
CREATE INDEX IF NOT EXISTS ix_sym_profiles_setup ON sym_profiles(setup_id);
CREATE TABLE IF NOT EXISTS sym_profiles_meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
"""


# ---------------------------------------------------------------- silnik
def sim_profile_a(c, entry, sl, tp1, dirn, risk_px, cfg):
    """A: entry z planu, SL z planu, zamkniecie calosci na TP1."""
    i = c["i"]
    end = min(i + cfg["max_hold_bars"], len(c["candles"]) - 1)
    for t in range(i, end + 1):
        _, _, h, l, cl = c["candles"][t]
        hit_sl = (l <= sl) if dirn > 0 else (h >= sl)
        hit_tp = (h >= tp1) if dirn > 0 else (l <= tp1)
        if hit_sl:  # tie-break sl_first: w razie ambiguglosci liczymy SL
            return dict(r=(-1.0 if dirn > 0 else -1.0), exit_kind="sl",
                        exit_price=sl, bars=t - i)
        if hit_tp:
            return dict(r=dirn * (tp1 - entry) / risk_px, exit_kind="tp1",
                        exit_price=tp1, bars=t - i)
    _, _, _, _, cl = c["candles"][end]
    return dict(r=dirn * (cl - entry) / risk_px, exit_kind="timeout",
                exit_price=cl, bars=end - i)


def sim_profile_b(c, entry, sl, tp1, tp2, dirn, risk_px, cfg):
    """B: TP1 -> polowa zamknieta + SL na BE, reszta do TP2 (albo SL/BE/timeout)."""
    i = c["i"]
    frac = float(cfg["profiles"]["B"].get("tp1_fraction", 0.5))
    end = min(i + cfg["max_hold_bars"], len(c["candles"]) - 1)
    half_done = False
    r = 0.0
    for t in range(i, end + 1):
        _, _, h, l, cl = c["candles"][t]
        cur_sl = entry if half_done else sl  # po TP1 -> break-even
        hit_sl = (l <= cur_sl) if dirn > 0 else (h >= cur_sl)
        hit_tp1 = (h >= tp1) if dirn > 0 else (l <= tp1)
        hit_tp2 = (tp2 is not None) and ((h >= tp2) if dirn > 0 else (l <= tp2))
        if hit_sl:
            r += (1.0 - frac if half_done else 1.0) * dirn * (cur_sl - entry) / risk_px
            return dict(r=r, exit_kind=("be_stop" if half_done else "sl"),
                        exit_price=cur_sl, bars=t - i)
        if not half_done and hit_tp1:
            r += frac * dirn * (tp1 - entry) / risk_px
            half_done = True
            # reszta jedzie dalej do TP2
        if half_done and hit_tp2 and t > i:
            r += (1.0 - frac) * dirn * (tp2 - entry) / risk_px
            return dict(r=r, exit_kind="tp2", exit_price=tp2, bars=t - i)
    _, _, _, _, cl = c["candles"][end]
    rem = (1.0 - frac) if half_done else 1.0
    r += rem * dirn * (cl - entry) / risk_px
    return dict(r=r, exit_kind=("timeout_after_tp1" if half_done else "timeout"),
                exit_price=cl, bars=end - i)


def sim_profile_c(c, plan_entry, plan_sl, tp1, dirn, k, m, atr_val, cfg):
    """C: entry cofniety o k*ATR w strone SL, SL = plan_sl * m (odleglosc * m).

    Wejscie C musi zostac osiagniete cena (fill na entry_c) — bez tego wariant
    nie jest wykonalny. min_risk_frac odsiewa warianty z degenetycznie
    malym ryzykiem (R rzedu setek).
    """
    if atr_val is None or atr_val <= 0:
        return None
    risk_base = abs(plan_entry - plan_sl)
    if risk_base <= 0:
        return None
    # nowy SL: odleglosc od plan_entry skalowana m (w strone SL)
    sl_c = plan_entry - dirn * (m * risk_base)
    # nowy entry: k*ATR w strone SL
    entry_c = plan_entry - dirn * (k * atr_val)
    if dirn > 0 and not (sl_c < entry_c):
        return None
    if dirn < 0 and not (sl_c > entry_c):
        return None
    risk_c = abs(entry_c - sl_c)
    if risk_c <= 0:
        return None
    if risk_c < float(cfg.get("min_risk_frac", 0.0)) * risk_base:
        return None
    # fill C: cena musi dotknac entry_c w oknie entry_wait_bars od ts
    candles = c["candles"]
    i0 = c.get("i0", c["i"])
    fill = None
    for t in range(i0, min(i0 + int(cfg["entry_wait_bars"]), len(candles))):
        _, _, h, l, _ = candles[t]
        if l <= entry_c <= h:
            fill = t
            break
    if fill is None:
        return None
    res = sim_profile_a(dict(candles=candles, i=fill), entry_c, sl_c, tp1,
                         dirn, risk_c, cfg)
    res["entry"] = entry_c
    res["sl"] = sl_c
    res["risk_px"] = risk_c
    return res


# ---------------------------------------------------------------- dane
def collect_setups(cfg, rng):
    db = cfg["source_db"]
    con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
    con.row_factory = sqlite3.Row
    kinds = ",".join("'%s'" % k for k in cfg["kinds"])
    q = ("SELECT id, ts, kind, token, tf, direction, status, context_json "
         "FROM observations WHERE kind IN (%s) ORDER BY id" % kinds)
    setups = []
    for r in con.execute(q):
        try:
            d = json.loads(r["context_json"] or "{}")
        except Exception:
            continue
        e, s, t1 = d.get("entry"), d.get("sl"), d.get("tp1")
        if e is None or s is None or t1 is None:
            continue
        tf = r["tf"]
        if tf not in TF_DIRS:
            continue
        cf = find_candle_file(cfg["data_root"], r["token"], tf)
        if not cf:
            continue
        dirn = 1 if str(r["direction"]).upper() == "LONG" else -1
        if dirn > 0 and not (s < e < t1):
            continue
        if dirn < 0 and not (s > e > t1):
            continue
        setups.append(dict(
            obs_id=r["id"], setup_id=r["id"], ts=r["ts"], kind=r["kind"],
            token=r["token"], tf=tf, engine=d.get("engine") or "ichimoku_rsi",
            direction=r["direction"], entry=float(e), sl=float(s),
            tp1=float(t1), tp2=(float(d["tp2"]) if d.get("tp2") is not None else None),
            atr_ctx=d.get("atr"), candle_file=cf,
        ))
    con.close()
    rng.shuffle(setups)  # seed -> kolejka setupow (deterministyczna)
    setups = setups[: cfg["max_setups"]]
    return setups


def data_version(cfg, setups):
    """Wersja danych: md5 bazy zrodlowej + hash listy plikow swiec."""
    h = hashlib.md5()
    h.update(md5_file(cfg["source_db"]).encode())
    wal = cfg["source_db"] + "-wal"
    if os.path.exists(wal):
        h.update(md5_file(wal).encode())
    for s in sorted(setups, key=lambda x: (x["token"], x["tf"])):
        st = os.stat(s["candle_file"])
        h.update(("%s|%s|%d|%d\n" % (s["token"], s["tf"], st.st_size, int(st.st_mtime))).encode())
    return h.hexdigest()


# ---------------------------------------------------------------- run
def run(cfg, out_db, verify_idempotent=False):
    t0 = time.time()
    seed = int(cfg["seed"])
    rng = random.Random(seed)
    setups = collect_setups(cfg, random.Random(seed))

    os.makedirs(os.path.dirname(out_db), exist_ok=True)
    if os.path.exists(out_db):
        os.remove(out_db)
    # kopia bazy zrodlowej (dowod zerowego zapisu do PROD) - przez backup API,
    # zeby uwzglednic WAL (kopiowanie pliku gubi dane z -wal).
    src = sqlite3.connect(cfg["source_db"])
    dst = sqlite3.connect(out_db)
    src.backup(dst)
    dst.close(); src.close()
    prod_rows_before = sqlite3.connect("file:%s?mode=ro" % cfg["source_db"], uri=True).execute(
        "SELECT COUNT(*) FROM paper_positions").fetchone()[0]
    con = sqlite3.connect(out_db)
    con.executescript(SCHEMA)
    con.commit()

    atr_period = int(cfg["atr_period"])
    entry_wait = int(cfg["entry_wait_bars"])
    budget = float(cfg["risk_budget_usd"])

    rows = []
    used_candles = {}
    resolved = 0
    for idx, s in enumerate(setups):
        candles = used_candles.get(s["candle_file"])
        if candles is None:
            candles = load_candles(s["candle_file"])
            used_candles[s["candle_file"]] = candles
        if len(candles) < atr_period + 2:
            continue
        # indeks fillu: pierwsza swieca >= ts, w ktorej cena dotyka entry
        lo, hi = 0, len(candles)
        while lo < hi:
            mid = (lo + hi) // 2
            if candles[mid][0] < s["ts"]:
                lo = mid + 1
            else:
                hi = mid
        i = lo
        if i >= len(candles):
            continue
        fill = None
        for t in range(i, min(i + entry_wait, len(candles))):
            _, _, h, l, _ = candles[t]
            if l <= s["entry"] <= h:
                fill = t
                break
        if fill is None:
            continue  # setup bez fillu -> brak wyniku (nie zapisywany)
        atr_arr = atr_series(candles, atr_period)
        atr_val = atr_arr[fill - 1] if fill >= 1 else None
        if atr_val is None or atr_val <= 0:
            atr_val = s["atr_ctx"]
        if atr_val is None or atr_val <= 0:
            continue
        ctx = dict(candles=candles, i=fill, i0=i)
        dirn = 1 if str(s["direction"]).upper() == "LONG" else -1
        risk_px = abs(s["entry"] - s["sl"])
        if risk_px <= 0:
            continue
        resolved += 1

        # --- A
        resA = sim_profile_a(ctx, s["entry"], s["sl"], s["tp1"], dirn, risk_px, cfg)
        rows.append(dict(setup_id=s["setup_id"], profile="A", variant_k=None, variant_m=None,
                         r=resA["r"], exit_kind=resA["exit_kind"], obs_id=s["obs_id"],
                         token=s["token"], tf=s["tf"], engine=s["engine"],
                         direction=s["direction"], setup_ts=s["ts"], entry=s["entry"],
                         sl=s["sl"], tp1=s["tp1"], tp2=s["tp2"], atr=atr_val,
                         risk_px=risk_px, risk_usd=budget,
                         notional_usd=budget * s["entry"] / risk_px,
                         bars_held=resA["bars"], exit_price=resA["exit_price"]))
        # --- B
        resB = sim_profile_b(ctx, s["entry"], s["sl"], s["tp1"], s["tp2"], dirn, risk_px, cfg)
        rows.append(dict(setup_id=s["setup_id"], profile="B", variant_k=None, variant_m=None,
                         r=resB["r"], exit_kind=resB["exit_kind"], obs_id=s["obs_id"],
                         token=s["token"], tf=s["tf"], engine=s["engine"],
                         direction=s["direction"], setup_ts=s["ts"], entry=s["entry"],
                         sl=s["sl"], tp1=s["tp1"], tp2=s["tp2"], atr=atr_val,
                         risk_px=risk_px, risk_usd=budget,
                         notional_usd=budget * s["entry"] / risk_px,
                         bars_held=resB["bars"], exit_price=resB["exit_price"]))
        # --- C (warianty k/m z configu)
        for v in cfg["profiles"]["C"]["variants"]:
            k, m = float(v["k"]), float(v["m"])
            resC = sim_profile_c(ctx, s["entry"], s["sl"], s["tp1"], dirn, k, m, atr_val, cfg)
            if resC is None:
                continue
            e_c = resC["entry"]; sl_c = resC["sl"]; risk_c = resC["risk_px"]
            rows.append(dict(setup_id=s["setup_id"], profile="C", variant_k=k, variant_m=m,
                             r=resC["r"], exit_kind=resC["exit_kind"], obs_id=s["obs_id"],
                             token=s["token"], tf=s["tf"], engine=s["engine"],
                             direction=s["direction"], setup_ts=s["ts"], entry=e_c,
                             sl=sl_c, tp1=s["tp1"], tp2=s["tp2"], atr=atr_val,
                             risk_px=risk_c, risk_usd=budget,
                             notional_usd=budget * e_c / risk_c,
                             bars_held=resC["bars"], exit_price=resC["exit_price"]))

    cols = ["setup_id", "profile", "variant_k", "variant_m", "r", "exit_kind", "obs_id",
            "token", "tf", "engine", "direction", "setup_ts", "entry", "sl", "tp1", "tp2",
            "atr", "risk_px", "risk_usd", "notional_usd", "bars_held", "exit_price"]
    ph = ",".join("?" * len(cols))
    con.executemany("INSERT OR REPLACE INTO sym_profiles (%s) VALUES (%s)" % (",".join(cols), ph),
                    [tuple(round(r[c], 10) if isinstance(r[c], float) else r[c] for c in cols)
                     for r in rows])

    dv = data_version(cfg, setups)
    meta = {
        "seed": str(seed),
        "data_version": dv,
        "engine_version": cfg["engine_version"],
        "config_sha256": hashlib.sha256(
            json.dumps(cfg, sort_keys=True).encode()).hexdigest(),
        "source_db": cfg["source_db"],
        "source_db_md5": md5_file(cfg["source_db"]),
        "candle_hash_input": dv,
        "started_at": datetime.now(timezone.utc).isoformat(),
        "setups_seen": str(len(setups)),
        "setups_resolved": str(resolved),
        "rows_written": str(len(rows)),
        "variants_c": json.dumps(cfg["profiles"]["C"]["variants"]),
        "paper_positions_before": str(prod_rows_before),
    }
    con.executemany("INSERT OR REPLACE INTO sym_profiles_meta (key,value) VALUES (?,?)",
                    list(meta.items()))
    con.commit()

    prod_rows_after = sqlite3.connect("file:%s?mode=ro" % cfg["source_db"], uri=True).execute(
        "SELECT COUNT(*) FROM paper_positions").fetchone()[0]
    con.execute("INSERT OR REPLACE INTO sym_profiles_meta (key,value) VALUES (?,?)",
                ("paper_positions_after", str(prod_rows_after)))
    con.commit()

    dur = time.time() - t0
    con.execute("INSERT OR REPLACE INTO sym_profiles_meta (key,value) VALUES (?,?)",
                ("duration_sec", "%.3f" % dur))
    con.commit()

    sig = hashlib.md5(
        json.dumps([[r["setup_id"], r["profile"], r["variant_k"], r["variant_m"],
                     round(r["r"], 10), r["exit_kind"]] for r in rows],
                   sort_keys=True).encode()).hexdigest()
    con.execute("INSERT OR REPLACE INTO sym_profiles_meta (key,value) VALUES (?,?)",
                ("rows_signature", sig))
    con.commit()

    print(json.dumps({
        "setups_seen": len(setups), "setups_resolved": resolved,
        "rows": len(rows), "duration_sec": round(dur, 2),
        "paper_positions_before": prod_rows_before,
        "paper_positions_after": prod_rows_after,
        "data_version": dv, "seed": seed, "rows_signature": sig,
        "out_db": out_db,
    }, indent=2))

    if verify_idempotent:
        cfg2 = dict(cfg)
        cfg2["out_db"] = out_db + ".rerun"
        run(cfg2, out_db + ".rerun", verify_idempotent=False)
        a = sqlite3.connect(out_db).execute(
            "SELECT setup_id,profile,variant_k,variant_m,r,exit_kind FROM sym_profiles "
            "ORDER BY setup_id,profile,variant_k,variant_m").fetchall()
        b = sqlite3.connect(out_db + ".rerun").execute(
            "SELECT setup_id,profile,variant_k,variant_m,r,exit_kind FROM sym_profiles "
            "ORDER BY setup_id,profile,variant_k,variant_m").fetchall()
        same = (a == b)
        print(json.dumps({"idempotent": same, "rows_a": len(a), "rows_b": len(b)}))
        return 0 if same else 2
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--verify-idempotent", action="store_true")
    a = ap.parse_args()
    with open(a.config) as f:
        cfg = json.load(f)
    out = a.out or cfg["out_db"]
    return run(cfg, out, a.verify_idempotent)


if __name__ == "__main__":
    sys.exit(main())
