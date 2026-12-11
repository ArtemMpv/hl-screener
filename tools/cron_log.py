#!/usr/bin/env python3
"""cron_log.py — journal przebiegów cron: JEDNA linia JSON na `start` i na `end`.

Karta t_ca1693c8. Cel: cicha awaria joba (nie ruszył / wyszedł z błędem / plik 0 B /
zawiesił się bez `end`) musi być widoczna w `/api/v1/state`, a nie ukryta za
`errors: null`.

Zasada: ZERO zmian w logice silników. Joby są owijane przez `tools/cronwrap.sh`,
który emituje `start` przed i `end` po przebiegu (z `rc`, `dur_s`, opcjonalnie `rows`).
Silnik, który chce zaraportować liczbę przetworzonych wierszy, może wywołać
`set_rows(n)` — to jedyna (opcjonalna) zmiana po stronie joba.

Plik journalu: `$CRON_LOG_DIR/journal.jsonl`, domyślnie `<DATA_DIR>/cron_log/journal.jsonl`
(`DATA_DIR` z env, domyślnie `<DATA_DIR>`). Rotacja przy `CRON_LOG_MAX_BYTES` (16 MB),
trzymane `CRON_LOG_KEEP` (2) pliki.

Schemat linii (kontrakt /api/v1/state → jobs[]):
  {"job":"ichimoku_rsi","event":"start|end","ts":"2026-12-01T20:45:00Z","ts_ms":1796157900000,
   "run_id":"...","exit":0|1|null,"rc":0,"dur_s":12.345,"rows":196,"skipped":false,
   "note":"...","pid":1234,"host":"ubuntu"}

`exit` = znormalizowany wynik (0 = ok, 1 = błąd/timeout/skip); `rc` = surowy kod wyjścia.
Przy `event="start"` pole `exit` jest `null` (jeszcze nie wiadomo) — konsument ma czytać `end`.

CLI:
  cron_log.py start --job NAME [--note TEXT] [--run-id ID]
  cron_log.py end   --job NAME --rc 0 [--dur-s 12.3] [--rows N]
                    [--rows-from FILE [--rows-key KLUCZ]] [--skip-exit "111"] [--run-id ID]
  cron_log.py tail  [--job NAME] [-n 20]

API w jobie (opcjonalne):
  from cron_log import set_rows, emit, run
  set_rows(196)                        # wrapper dolepi `rows` do linii `end`
  with run("moj_job") as r:            # alternatywa dla wrappera: start+end w procesie
      ...; r.rows = 196
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

from __future__ import annotations

import argparse
import fcntl
import json
import os
import socket
import sys
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

MAX_BYTES = int(os.environ.get("CRON_LOG_MAX_BYTES") or 16 * 1024 * 1024)
KEEP_ROTATED = max(0, int(os.environ.get("CRON_LOG_KEEP") or 2))
HOST = socket.gethostname()


# --------------------------------------------------------------------- ścieżki
def data_dir() -> Path:
    return Path(os.environ.get("DATA_DIR") or DATA_ROOT)


def log_dir() -> Path:
    d = os.environ.get("CRON_LOG_DIR")
    return Path(d) if d else data_dir() / "cron_log"


def journal_path() -> Path:
    return log_dir() / "journal.jsonl"


def rows_dir() -> Path:
    """Sidecar `rows`/`start`: job pisze licznik, wrapper/CLI czyta i dolepia do `end`."""
    return log_dir() / "rows"


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# --------------------------------------------------------------------- zapis
def _rotate(fp: Path) -> None:
    if KEEP_ROTATED <= 0:
        try:
            fp.unlink()
        except FileNotFoundError:
            pass
        return
    # journal.1 -> journal.2 -> ... ; najstarszy wypada
    for i in range(KEEP_ROTATED, 0, -1):
        src = fp.with_name(fp.name + (f".{i}" if i > 1 else ""))
        dst = fp.with_name(fp.name + f".{i + 1}")
        if src.exists():
            os.replace(src, dst)
    os.replace(fp, fp.with_name(fp.name + ".1"))


def emit(job: str, event: str, *, exit_code=None, rc=None, dur_s=None,
         rows=None, note=None, run_id=None, skipped=None, extra=None) -> dict:
    """Dopisuje JEDNĄ linię JSON do journalu (atomowo, flock). Nigdy nie rzuca."""
    if event not in ("start", "end"):
        raise ValueError(f"event musi być 'start' albo 'end' (jest {event!r})")
    rec = {
        "job": str(job),
        "event": event,
        "ts": utc_now(),
        "ts_ms": int(time.time() * 1000),
        "run_id": run_id or os.environ.get("CRON_LOG_RUN_ID") or uuid.uuid4().hex[:16],
        "exit": exit_code,
        "rc": rc,
        "dur_s": None if dur_s is None else round(float(dur_s), 3),
        "rows": None if rows is None else int(rows),
        "skipped": bool(skipped) if skipped is not None else None,
        "note": note,
        "pid": os.getpid(),
        "host": HOST,
    }
    if extra:
        rec.update({k: v for k, v in extra.items() if k not in rec})
    line = json.dumps(rec, ensure_ascii=False, separators=(",", ":"))
    try:
        d = log_dir()
        d.mkdir(parents=True, exist_ok=True)
        fp = journal_path()
        # O_APPEND + flock: równoległe joby nie przemieszają linii (jedna linia << PIPE_BUF)
        fd = os.open(fp, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            os.write(fd, (line + "\n").encode("utf-8"))
            os.fsync(fd)
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(fd)
        try:
            if fp.stat().st_size > MAX_BYTES:
                _rotate(fp)
        except OSError:
            pass
        if event == "start":
            try:
                rd = rows_dir()
                rd.mkdir(parents=True, exist_ok=True)
                (rd / f"{rec['run_id']}.start").write_text(str(time.time()), encoding="utf-8")
            except OSError:
                pass
        print(line, flush=True)
    except Exception as e:  # journal NIE MOŻE wywalić joba
        print(f"cron_log: zapis journalu nieudany ({e})", file=sys.stderr, flush=True)
    return rec


# --------------------------------------------------------------------- API dla jobów
def set_rows(n) -> None:
    """Job raportuje liczbę przetworzonych wierszy; wrapper dolepi ją do `end`."""
    run_id = os.environ.get("CRON_LOG_RUN_ID")
    if not run_id:
        return
    try:
        rd = rows_dir()
        rd.mkdir(parents=True, exist_ok=True)
        (rd / f"{run_id}.rows").write_text(str(int(n)), encoding="utf-8")
    except Exception as e:  # pragma: no cover — observability nie może psuć joba
        print(f"cron_log: set_rows nieudany ({e})", file=sys.stderr, flush=True)


@contextmanager
def run(job: str, note=None):
    """Alternatywa dla wrappera: `start` + `end` w tym samym procesie."""
    t0 = time.monotonic()
    run_id = uuid.uuid4().hex[:16]
    emit(job, "start", run_id=run_id, note=note)

    class _Ctx:
        rows = None
        note = None

    ctx = _Ctx()
    code = 0
    try:
        yield ctx
    except BaseException as e:
        code = 1
        ctx.note = f"{type(e).__name__}: {e}"[:240]
        raise
    finally:
        emit(job, "end", exit_code=0 if code == 0 else 1, rc=code,
             dur_s=time.monotonic() - t0, rows=ctx.rows, run_id=run_id,
             note=ctx.note or note)
        _cleanup_run(run_id)


# --------------------------------------------------------------------- odczyt rows
def _dig(obj, dotted_key: str):
    cur = obj
    for part in dotted_key.split("."):
        if isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (ValueError, IndexError):
                return None
        elif isinstance(cur, dict):
            cur = cur.get(part)
        else:
            return None
        if cur is None:
            return None
    return cur


def read_rows(rows_from=None, rows_key=None, run_id=None) -> int | None:
    if run_id:
        p = rows_dir() / f"{run_id}.rows"
        try:
            return int(p.read_text(encoding="utf-8").strip())
        except Exception:
            pass
    if not rows_from:
        return None
    try:
        data = json.loads(Path(rows_from).read_text(encoding="utf-8"))
    except Exception:
        return None
    val = _dig(data, rows_key) if rows_key else data
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def read_start_epoch(run_id) -> float | None:
    """Znacznik `start` zapisany przez linię `start` — źródło `dur_s` (bez GNU date %N)."""
    if not run_id:
        return None
    try:
        return float((rows_dir() / f"{run_id}.start").read_text(encoding="utf-8").strip())
    except Exception:
        return None


def _cleanup_run(run_id) -> None:
    if not run_id:
        return
    for suffix in (".start", ".rows"):
        try:
            (rows_dir() / f"{run_id}{suffix}").unlink()
        except OSError:
            pass


# --------------------------------------------------------------------- CLI
def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Journal przebiegów cron (start/end).")
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("start", help="linia start")
    s.add_argument("--job", required=True)
    s.add_argument("--note")
    s.add_argument("--run-id")

    e = sub.add_parser("end", help="linia end")
    e.add_argument("--job", required=True)
    e.add_argument("--rc", type=int, default=0)
    e.add_argument("--dur-s", type=float, default=None)
    e.add_argument("--rows", type=int, default=None)
    e.add_argument("--rows-from", default=None)
    e.add_argument("--rows-key", default=None)
    e.add_argument("--skip-exit", default="", help="kody traktowane jak 'pominięty' (np. 111)")
    e.add_argument("--note")
    e.add_argument("--run-id")

    t = sub.add_parser("tail", help="ostatnie linie journalu (czytelnie)")
    t.add_argument("--job", default=None)
    t.add_argument("-n", type=int, default=20)

    a = ap.parse_args(argv)

    if a.cmd == "start":
        emit(a.job, "start", run_id=a.run_id, note=a.note)
        return 0

    if a.cmd == "end":
        skip_codes = {x.strip() for x in str(a.skip_exit).split(",") if x.strip()}
        skipped = bool(skip_codes) and str(a.rc) in skip_codes
        rows = a.rows if a.rows is not None else read_rows(a.rows_from, a.rows_key, a.run_id)
        dur = a.dur_s
        if dur is None:
            started = read_start_epoch(a.run_id)
            if started is not None:
                dur = time.time() - started
        note = a.note
        if skipped:
            note = (note + " · " if note else "") + f"pominięty (rc={a.rc}, poprzedni przebieg trwa)"
        emit(a.job, "end",
             exit_code=0 if (a.rc == 0 or skipped) else 1,
             rc=a.rc, dur_s=dur, rows=rows, note=note,
             run_id=a.run_id, skipped=True if skipped else None)
        _cleanup_run(a.run_id)
        return 0

    if a.cmd == "tail":
        fp = journal_path()
        if not fp.exists():
            print(f"brak journalu: {fp}", file=sys.stderr)
            return 1
        lines = fp.read_text(encoding="utf-8", errors="replace").splitlines()
        if a.job:
            lines = [ln for ln in lines if f'"job":"{a.job}"' in ln]
        for ln in lines[-a.n:]:
            print(ln)
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
