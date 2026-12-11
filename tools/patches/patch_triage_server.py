#!/usr/bin/env python3
"""Patch <REPO>/server.js: import + setupTriageRoutes(app) — DWIE linie, nic wiecej.

Bramki (karta t_878218c4):
  * mtime server.js >= 15 min (kolizja z AUTO-UPDATE-ALL/SPOT rozwiazana zaleznoscia karty),
  * oczekiwany md5 pliku (jesli inny — ktos edytowal, STOP),
  * idempotencja: jesli setupTriageRoutes juz jest, nic nie rob,
  * atomowy zapis tmp + os.replace, backup do <REPO>/backups/server-triage-api-<TS>/.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import time

SERVER = os.path.join(ROOT_DIR, "server.js")
EXPECT_MD5 = sys.argv[1] if len(sys.argv) > 1 else None
MIN_AGE_S = 15 * 60
MAX_AGE_WARN_S = 6 * 3600

IMPORT_ANCHOR = "import { setupBollingerConfirmRoutes } from './backend/bollingerConfirmRoutes.js'\n"
IMPORT_NEW = IMPORT_ANCHOR + "import { setupTriageRoutes } from './backend/triageRoutes.js'  // TRIAGE jako selektor: /api/v1/triage (karta t_878218c4)\n"
CALL_ANCHOR = "setupBollingerConfirmRoutes(app)\n"
CALL_NEW = CALL_ANCHOR + "setupTriageRoutes(app)  // TRIAGE: /api/v1/triage{,/candidates,/health} — tylko odczyt triage.sqlite\n"


def die(msg):
    print("STOP: " + msg)
    sys.exit(1)


def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


if not os.path.exists(SERVER):
    die("brak " + SERVER)

src = open(SERVER, encoding="utf-8").read()
before_md5 = md5(SERVER)
age_s = time.time() - os.path.getmtime(SERVER)
print("server.js md5=%s mtime_age=%.1f min size=%d" % (before_md5, age_s / 60.0, os.path.getsize(SERVER)))

if age_s < MIN_AGE_S:
    die("server.js zmieniony %.1f min temu (< 15 min) — inna karta pracuje, wroc pozniej" % (age_s / 60.0))
if age_s > MAX_AGE_WARN_S:
    print("UWAGA: mtime starszy niz 6 h (%.1f h) — sprawdz, czy plik nie jest zamrozony" % (age_s / 3600.0))
if EXPECT_MD5 and before_md5 != EXPECT_MD5:
    die("md5 %s != oczekiwany %s — ktos edytowal plik, STOP" % (before_md5, EXPECT_MD5))

if "setupTriageRoutes" in src:
    print("JUZ PATCHED: setupTriageRoutes juz jest w pliku — nic nie zmieniam")
    for i, line in enumerate(src.splitlines(), 1):
        if "TriageRoutes" in line:
            print("  %d: %s" % (i, line.strip()))
    sys.exit(0)

if src.count(IMPORT_ANCHOR) != 1:
    die("kotwica importu wystepuje %d razy (oczekiwane 1)" % src.count(IMPORT_ANCHOR))
if src.count(CALL_ANCHOR) != 1:
    die("kotwica wywolania wystepuje %d razy (oczekiwane 1)" % src.count(CALL_ANCHOR))

new = src.replace(IMPORT_ANCHOR, IMPORT_NEW, 1).replace(CALL_ANCHOR, CALL_NEW, 1)
added = new.count("\n") - src.count("\n")
print("linie dodane: %d (oczekiwane 2)" % added)
if added != 2:
    die("dodano %d linii zamiast 2" % added)

ts = time.strftime("%Y%m%d-%H%M%S")
bdir = os.path.join(ROOT_DIR, "backups", "server-triage-api-") + ts
os.makedirs(bdir, exist_ok=True)
shutil.copy2(SERVER, os.path.join(bdir, "server.js"))
print("backup:", os.path.join(bdir, "server.js"))

fd, tmp = tempfile.mkstemp(dir=ROOT_DIR, prefix=".server.js.triage-", suffix=".mjs")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    f.write(new)
os.chmod(tmp, 0o644)

check = subprocess.run(["/usr/bin/node", "--check", tmp], capture_output=True, text=True)
if check.returncode != 0:
    os.unlink(tmp)
    die("node --check nie przeszedl:\n" + check.stdout + check.stderr)
print("node --check tmp: OK")

os.replace(tmp, SERVER)
after_md5 = md5(SERVER)
print("server.js po patchu md5=%s size=%d" % (after_md5, os.path.getsize(SERVER)))
print("grep setupTriageRoutes:")
print(subprocess.run(["grep", "-n", "TriageRoutes", SERVER], capture_output=True, text=True).stdout)
print("PATCH_OK")
