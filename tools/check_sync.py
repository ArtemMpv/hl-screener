#!/usr/bin/env python3
"""Sprawdza, czy lokalne repo jest zgodne z produkcja (VPS <REPO>).

Uzycie:
    python3 tools/check_sync.py            # tylko sprawdzenie, kod wyjscia 0/1
    python3 tools/check_sync.py --fetch    # najpierw pobierz swiezy stan z VPS

Wymaga: sshpass + haslo w Keychain (VPS-IONOS / root).
Zrodlo prawdy = VPS. Ten skrypt NIGDY nic nie wysyla - tylko czyta.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib
import os
import subprocess
import sys
import tempfile

HOST = "root@127.0.0.1"
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SSH_OPTS = ["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null"]


def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def ssh(cmd):
    env = dict(os.environ)
    env["SSHPASS"] = subprocess.check_output(
        ["security", "find-generic-password", "-s", "VPS-IONOS", "-a", "root", "-w"]
    ).decode().strip()
    return subprocess.run(["sshpass", "-e", "ssh"] + SSH_OPTS + [HOST, cmd],
                          capture_output=True, env=env, timeout=180)


def fetch(dst, remote_path):
    env = dict(os.environ)
    env["SSHPASS"] = subprocess.check_output(
        ["security", "find-generic-password", "-s", "VPS-IONOS", "-a", "root", "-w"]
    ).decode().strip()
    subprocess.run(["sshpass", "-e", "scp"] + SSH_OPTS + ["-r", HOST + ":" + remote_path + "/.", dst],
                   check=True, capture_output=True, env=env, timeout=300)


# Pliki na produkcji, ktore nie sa zywym kodem: backupy, patche jednorazowe, artefakty.
JUNK_MARKERS = (".bak", ".backup", ".pre-", ".pre_", "_patch", "patch_", ".orig", ".save")


def is_junk(name):
    low = name.lower()
    return any(m in low for m in JUNK_MARKERS)


def compare(local_dir, prod_dir, label, skip_bak=True):
    same = diff = missing = 0
    problems = []
    for dirpath, _dirnames, filenames in os.walk(prod_dir):
        for fn in filenames:
            if skip_bak and is_junk(fn):
                continue
            p = os.path.join(dirpath, fn)
            rel = os.path.relpath(p, prod_dir)
            lp = os.path.join(local_dir, rel)
            if not os.path.exists(lp):
                missing += 1
                problems.append(("BRAK-LOKALNIE", rel))
            elif md5(lp) != md5(p):
                diff += 1
                problems.append(("ROZJAZD", rel))
            else:
                same += 1
    print("%-10s zgodne=%-4d rozjazd=%-3d brak=%-3d %s"
          % (label, same, diff, missing, "OK" if not problems else "<-- do naprawy"))
    for kind, rel in problems[:20]:
        print("    %-15s %s" % (kind, rel))
    if len(problems) > 20:
        print("    ... i %d wiecej" % (len(problems) - 20))
    return len(problems)


def main():
    do_fetch = "--fetch" in sys.argv
    tmp = tempfile.mkdtemp(prefix="sync_check_")
    be = os.path.join(tmp, "backend")
    src = os.path.join(tmp, "src")
    os.makedirs(be)
    os.makedirs(src)

    if do_fetch:
        print("Pobieram swiezy stan z VPS...")
        fetch(be, os.path.join(ROOT_DIR, "backend"))
        fetch(src, os.path.join(ROOT_DIR, "src"))
        # tylko konkretne pliki z <REPO> - nie caly katalog (moglby ciagnac GB)
        ssh("true")  # sprawdzenie lacza
        env = dict(os.environ)
        env["SSHPASS"] = subprocess.check_output(
            ["security", "find-generic-password", "-s", "VPS-IONOS", "-a", "root", "-w"]
        ).decode().strip()
        for name in ("server.js", "mf_sectors.mjs", "package.json"):
            subprocess.run(["sshpass", "-e", "scp"] + SSH_OPTS
                           + [HOST + ":<REPO>/" + name, os.path.join(tmp, name)],
                           capture_output=True, env=env, timeout=120)

    if not do_fetch:
        print("UWAGA: bez --fetch nie ma z czym porownywac (brak lokalnej kopii produkcji).")
        print("Uruchom: python3 tools/check_sync.py --fetch")
        return 2

    # pusty katalog = nic nie pobrano, nie znaczy "zgodne"
    for d, label in ((be, "backend"), (src, "src")):
        if not any(os.scandir(d)):
            print("BLAD: nie pobrano %s z VPS - nie moge porownac." % label)
            return 2

    bad = 0
    bad += compare(os.path.join(REPO, "backend"), be, "backend/")
    bad += compare(os.path.join(REPO, "src"), src, "src/")

    # server.js w korzeniu
    p_local = os.path.join(REPO, "server.js")
    p_prod = os.path.join(tmp, "server.js")
    if os.path.exists(p_prod):
        ok = os.path.exists(p_local) and md5(p_local) == md5(p_prod)
        print("%-10s %s" % ("server.js", "OK" if ok else "<-- ROZJAZD"))
        bad += 0 if ok else 1

    print()
    if bad:
        print("WYNIK: repo NIE zgadza sie z produkcja (%d problemow)."
              % bad)
        print("Nie deployuj z repo. Zrodlo prawdy = VPS <REPO>.")
        return 1
    print("WYNIK: repo zgadza sie z produkcja.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
