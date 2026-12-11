#!/usr/bin/env python3
"""Cykl godzinowy GEX live (BTC/ETH z Deribit) — wersja v2 (karta t_e29ce620).

Zapisuje:
  <DATA_DIR>/gex_live/latest.json    — czyta /gex-snapshot (schemat bez zmian)
  <DATA_DIR>/gex_live/status.json    — status ostatniego przebiegu (czyta /api/v1/state i /gex-snapshot)
  <DATA_DIR>/gex_live/runs.jsonl     — historia przebiegow (1 linia JSON = 1 przebieg, rotacja 2000 linii)
  <DATA_DIR>/gex_history/YYYY-MM-DD.json — dzienna historia (format jak dawniej)

DLACZEGO v2: stara wersja nie logowala NIC przed rozpoczeciem pracy, wiec
`timeout 900` ubijal ja bez sladu ("cicho martwy 11 dni"). Teraz PIERWSZA
linia logu to `event=start`, ostatnia to `event=finish` ze statusem, czasem,
liczba instrumentow i liczba zapytan HTTP. Brak `finish` = proces zostal
ubity z zewnatrz (widac to golym okiem w logu).

Kody wyjscia:
  0 — ok (oba aktywa policzone, pliki zapisane)
  2 — dane niepelne (ktos nie policzony) — latest.json NIE zostaje nadpisany
  3 — blad krytyczny (wyjatek) — latest.json NIE zostaje nadpisany
"""

import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import datetime
import json
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
# Kolejnosc ma znaczenie: katalog wlasny joba MUSI byc pierwszy w sys.path,
# inaczej `import gex_live` lapie kopie z <REPO> (stara wersja) — przypadek
# zlapany w tescie sandboxowym 2026-12-01.
for _p in (ROOT_DIR, HERE):
    if _p in sys.path:
        sys.path.remove(_p)
    sys.path.insert(0, _p)
import gex_live  # noqa: E402

LIVE_DIR = os.environ.get("GEX_LIVE_DIR", os.path.join(DATA_ROOT, "gex_live"))
HIST_DIR = os.environ.get("GEX_HIST_DIR", os.path.join(DATA_ROOT, "gex_history"))
LATEST = os.path.join(LIVE_DIR, "latest.json")
STATUS = os.path.join(LIVE_DIR, "status.json")
RUNS = os.path.join(LIVE_DIR, "runs.jsonl")
RUNS_MAX_LINES = int(os.environ.get("GEX_RUNS_MAX_LINES", "2000"))
ASSETS = ("BTC", "ETH")


def log(event, **kw):
    """Jedna linia JSON na zdarzenie — log jest czytelny dla czlowieka i dla grep/jq."""
    rec = {"ts": datetime.datetime.now(datetime.timezone.utc).isoformat(), "event": event}
    rec.update(kw)
    line = json.dumps(rec, ensure_ascii=False, sort_keys=False)
    print(line, flush=True)
    return rec


def atomic_write_json(path, obj):
    """Zapis atomowy: tmp -> fsync -> rename. Przerwany proces nie zostawia polowy pliku."""
    tmp = path + ".tmp.%d" % os.getpid()
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def append_run(rec):
    """Dopisuje przebieg do runs.jsonl, przycina plik gdy przekroczy RUNS_MAX_LINES."""
    try:
        with open(RUNS, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        # rotacja: trzymaj ostatnie RUNS_MAX_LINES linii
        try:
            if os.path.getsize(RUNS) > 400 * RUNS_MAX_LINES:
                with open(RUNS, "r", encoding="utf-8") as f:
                    lines = f.readlines()
                if len(lines) > RUNS_MAX_LINES:
                    with open(RUNS, "w", encoding="utf-8") as f:
                        f.writelines(lines[-RUNS_MAX_LINES:])
        except OSError:
            pass
    except OSError as e:
        log("warn", msg="nie zapisano runs.jsonl: %s" % e)


def write_status(rec):
    try:
        atomic_write_json(STATUS, rec)
    except OSError as e:
        log("warn", msg="nie zapisano status.json: %s" % e)


def history_payload(out, today):
    hist = {}
    for cur, key in (("BTC", "btc"), ("ETH", "eth")):
        v = out.get(cur)
        if not v:
            continue
        hist[key] = {
            "date": today,
            "netGamma": v["netGamma"],
            "bias": v["bias"],
            "callGamma": v["callGamma"],
            "putGamma": v["putGamma"],
            "currentPrice": v["spot"],
            "support": v["support"],
            "resistance": v["resistance"],
            "squeezeRisk": "Deribit live",
            "timestamp": v["timestamp"],
            "source": "Deribit (live)",
            "fallback": False,
        }
    return hist


def main():
    started = time.monotonic()
    started_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    os.makedirs(LIVE_DIR, exist_ok=True)
    os.makedirs(HIST_DIR, exist_ok=True)

    # marker startu MUSI byc pierwszy — inaczej zewnetrzny kill jest niewidoczny
    log("start", engine=gex_live.VERSION, pid=os.getpid(),
        deadline_s=gex_live.DEADLINE_S, dirs={"live": LIVE_DIR, "hist": HIST_DIR})

    base = {
        "engine": gex_live.VERSION,
        "last_start": started_iso,
        "deadline_s": gex_live.DEADLINE_S,
    }

    try:
        deadline = gex_live.Deadline(gex_live.DEADLINE_S)
        out, errors = gex_live.calc_all(assets=ASSETS, deadline=deadline)
    except Exception as e:  # noqa: BLE001 — job musi zawsze zostawic slad
        duration = round(time.monotonic() - started, 3)
        tb = traceback.format_exc(limit=3)
        log("finish", status="error", duration_s=duration, error="%s: %s" % (type(e).__name__, e))
        write_status(dict(base, status="error", duration_s=duration,
                          last_end=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                          last_error="%s: %s" % (type(e).__name__, e), traceback=tb,
                          assets={}))
        append_run(dict(base, status="error", duration_s=duration,
                        error="%s: %s" % (type(e).__name__, e)))
        return 3

    duration = round(time.monotonic() - started, 3)
    per_asset = {
        cur: {
            "instrumentow": v["instrumentow"],
            "pokrycie": v["pokrycie"],
            "netGamma": v["netGamma"],
            "bias": v["bias"],
            "timestamp": v["timestamp"],
            "requests": v["requests"],
            "expiries": v["expiries"],
        }
        for cur, v in out.items()
    }
    total_instruments = sum(v["instrumentow"] for v in out.values())
    total_requests = sum(v["requests"] for v in out.values())

    # Bramka jakosci: nie nadpisujemy dobrego latest.json niepelnymi danymi.
    missing = [cur for cur in ASSETS if cur not in out or not out[cur]["instrumentow"]]
    if missing:
        payload = dict(base, status="error", duration_s=duration,
                       last_end=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                       last_error="niepoliczone aktywa: %s (%s)" % (
                           ",".join(missing), "; ".join("%s: %s" % (k, v) for k, v in errors.items())),
                       assets=per_asset, instrumentow=total_instruments,
                       requests=total_requests)
        log("finish", status="error", duration_s=duration, missing=missing,
            errors=errors, instrumentow=total_instruments, requests=total_requests,
            note="latest.json NIE nadpisany")
        write_status(payload)
        append_run(dict(base, status="error", duration_s=duration, missing=missing,
                        errors=errors, instrumentow=total_instruments, requests=total_requests))
        return 2

    # 1) latest.json — najpierw, bo to czyta /gex-snapshot
    atomic_write_json(LATEST, out)

    # 2) dzienna historia
    today = datetime.datetime.now(datetime.timezone.utc).date().isoformat()
    hist_path = os.path.join(HIST_DIR, today + ".json")
    try:
        atomic_write_json(hist_path, history_payload(out, today))
    except OSError as e:
        log("warn", msg="nie zapisano historii %s: %s" % (hist_path, e))

    # 3) status + runs
    payload = dict(base, status="ok", duration_s=duration,
                   last_ok=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                   last_error=None, assets=per_asset,
                   instrumentow=total_instruments, requests=total_requests,
                   snapshot_ts=out["BTC"]["timestamp"] if "BTC" in out else None)
    write_status(payload)
    append_run(dict(base, status="ok", duration_s=duration, instrumentow=total_instruments,
                    requests=total_requests, net={"BTC": out.get("BTC", {}).get("netGamma"),
                                                  "ETH": out.get("ETH", {}).get("netGamma")}))

    log("finish", status="ok", duration_s=duration, instrumentow=total_instruments,
        requests=total_requests, latest=LATEST, history=hist_path,
        assets=per_asset)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as e:  # noqa: BLE001 — nawet nieoczekiwany blad ma kod wyjscia
        log("finish", status="error", error="%s: %s" % (type(e).__name__, e))
        sys.exit(3)
