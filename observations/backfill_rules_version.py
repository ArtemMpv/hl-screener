#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backfill_rules_version.py - backfill wersji regul w context_json obserwacji.

Karta: t_7a2d7381 ([P2] Wersjonowanie regul: backfill rules_version 196/8791).

SEMANTYKA
  Rejestr <OBS_DIR>/rules_versions.json trzyma dla kazdej reguly
  AKTUALNA wersje + date, od ktorej obowiazuje ("effective from").
  Dla obserwacji z ts o dacie D:
    * regula z date <= D  -> wersja z rejestru jest wpisana do stempla,
    * regula z date  > D  -> wersja obowiazujaca w chwili ts jest NIEZNANA
      (rejestr nie trzyma historii) -> reguly NIE zapisywamy (nie zmyślamy),
    * brak jakiegokolwiek wpisu dla D -> cala obserwacja zostaje bez wersji
      (NULL) i jest liczona jako "brak" z powodem.

ZAPIS
  context_json dostaje 3 klucze (bez ruszania reszty tresci):
    "rules"                 -> {regula: wersja}   (ten sam schemat co live stamp
                               w run_observations.py -> RR.rules_stamp())
    "rules_version"         -> zwarty string "regula=wersja;..." (sortowany)
    "rules_registry_version" -> wersja rejestru, z ktorej pochodza wpisy

GWARANCJE
  * ZERO logiki decyzyjnej - zero zmian w scoringu/progach/TF/doborze monet.
  * Idempotentne: wiersz z poprawnym 'rules'/'rules_version' nie jest zapisywany.
  * Backup bazy przed zapisem (sqlite3 Connection.backup API).
  * Odczyt planu: sqlite3 mode=ro. Zapis: normalne połączenie rw, transakcja
    BEGIN IMMEDIATE (blokada zapisow -> brak lost update wobec silnika).
  * Rusza TYLKO kolumne context_json w tabeli observations.
    NIE rusza: paper_positions, obs_outcome_v2, position_manager.py.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import collections
import datetime
import hashlib
import json
import os
import sqlite3
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REGISTRY = os.environ.get("OBS_REGISTRY",
                          os.path.join(HERE, "rules_versions.json"))
DB = os.environ.get("OBS_DB", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
BACKUP_DIR = os.environ.get("OBS_BACKUP_DIR", os.path.join(ROOT_DIR, "backups"))
REPORT = os.environ.get("OBS_REPORT", os.path.join(DATA_ROOT, "module_report", "rules_coverage.json"))


def utcnow_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(msg):
    sys.stdout.write("[%s] %s\n" % (utcnow_iso(), msg))
    sys.stdout.flush()


def load_registry():
    with open(REGISTRY, "r", encoding="utf-8") as f:
        data = json.load(f)
    rules = data.get("rules") or {}
    clean = {}
    for name, meta in rules.items():
        if not isinstance(meta, dict):
            continue
        ver, d = meta.get("version"), meta.get("date")
        if not ver or not d:
            continue          # wersja bez daty nie niesie informacji o okresie
        clean[name] = {"version": ver, "date": d}
    return {
        "registry_version": data.get("registry_version"),
        "updated_utc": data.get("updated_utc"),
        "rules": clean,
        "path": REGISTRY,
    }


def obs_date(ts_ms):
    return datetime.datetime.fromtimestamp(
        ts_ms / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")


def effective_stamp(reg, ts_ms):
    """{regula: wersja} obowiazujace w chwili ts (rejestr nie ma historii)."""
    d = obs_date(ts_ms)
    return {n: m["version"] for n, m in reg["rules"].items() if m["date"] <= d}


def rules_version_string(stamp):
    return ";".join("%s=%s" % (k, stamp[k]) for k in sorted(stamp))


def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def backup_db(tag):
    os.makedirs(BACKUP_DIR, exist_ok=True)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
    dst = os.path.join(BACKUP_DIR, "obs.sqlite.bak-%s-%s" % (tag, stamp))
    src = sqlite3.connect(DB)
    out = sqlite3.connect(dst)
    with out:
        src.backup(out)
    out.close()
    src.close()
    return dst


def scan_top_level(raw):
    """Lista (klucz, key_start, key_end, val_start, val_end, wartosc) dla kluczy
    NAJWYZSZEGO poziomu obiektu JSON. Uwaga: klucze moga sie powtarzac."""
    if not raw.startswith("{"):
        raise ValueError("nie obiekt JSON")
    dec = json.JSONDecoder()
    i, n = 1, len(raw)
    depth = 1
    expect_key = True
    res = []
    while i < n:
        c = raw[i]
        if c == "{":
            depth += 1
            expect_key = (depth == 1)
            i += 1
            continue
        if c == "[":
            depth += 1
            expect_key = False
            i += 1
            continue
        if c in "}]":
            depth -= 1
            expect_key = False
            i += 1
            continue
        if c == ",":
            expect_key = (depth == 1)
            i += 1
            continue
        if c == ":":
            expect_key = False
            i += 1
            continue
        if c == '"':
            if depth == 1 and expect_key:
                key, k_end = dec.raw_decode(raw, i)
                k = k_end
                while k < n and raw[k] in " \t":
                    k += 1
                if raw[k] != ":":
                    raise ValueError("brak ':' po kluczu %r" % key)
                v_start = k + 1
                while v_start < n and raw[v_start] in " \t":
                    v_start += 1
                val, v_end = dec.raw_decode(raw, v_start)
                res.append((key, i, k_end, v_start, v_end, val))
                i = v_end
                expect_key = False
                continue
            _, j = dec.raw_decode(raw, i)
            i = j
            continue
        i += 1
    return res


def _remove_occurrence(raw, occ):
    """Usuwa jeden wystapienie klucza (wraz z przecinkiem) z tekstu JSON."""
    key, k_start, k_end, v_start, v_end, val = occ
    j = k_start - 1
    while j >= 0 and raw[j] in " \t":
        j -= 1
    prev_comma = j >= 0 and raw[j] == ","
    k = v_end
    while k < len(raw) and raw[k] in " \t":
        k += 1
    next_comma = k < len(raw) and raw[k] == ","
    if prev_comma:
        return raw[:j] + raw[v_end:]
    if next_comma:
        return raw[:k_start] + raw[k + 1:]
    return raw[:k_start] + raw[v_end:]


def upsert_context(raw, additions):
    """Wstawia/aktualizuje klucze na najwyzszym poziomie JSON-a.

    additions: dict {klucz: wartosc python}
    * klucz juz istnieje  -> wartosc podmieniona IN PLACE (pozycja klucza bez zmian)
    * klucz nie istnieje  -> dopisany na koncu obiektu
    * klucz wystepuje wiecej niz raz -> duplikaty usuniete, zostaje jedna instancja
    Reszta tresci JSON pozostaje bajt w bajt.
    """
    s = raw.rstrip()
    if not s or not s.startswith("{") or not s.endswith("}"):
        return None
    occs = scan_top_level(s)
    # 1) usun duplikaty (zachowaj pierwsza instancje)
    for key in additions:
        ko = [o for o in occs if o[0] == key]
        if len(ko) <= 1:
            continue
        for o in reversed(ko[1:]):
            s = _remove_occurrence(s, o)
        occs = scan_top_level(s)
    # 2) podmien wartosci istniejacych kluczy
    for key, val in additions.items():
        ko = [o for o in occs if o[0] == key]
        if not ko:
            continue
        newv = json.dumps(val, ensure_ascii=False,
                          sort_keys=isinstance(val, dict))
        o = ko[0]
        s = s[:o[3]] + newv + s[o[4]:]
        occs = scan_top_level(s)
    # 3) dopisz brakujace klucze
    missing = [k for k in additions if not any(o[0] == k for o in occs)]
    if missing:
        add = ", ".join(
            "%s: %s" % (json.dumps(k),
                        json.dumps(additions[k], ensure_ascii=False,
                                   sort_keys=isinstance(additions[k], dict)))
            for k in missing)
        body = s[:-1]
        if body.strip() != "{":
            body += ", "
        s = body + add + "}"
    return s


def patch_context(raw, stamp, want_rv, reg):
    """Chirurgiczna wstawka 3 kluczy do obiektu JSON (reszta bajt w bajt).

    UWAGA: 'rules' moze juz istniec (live stamp z run_observations.py) - wtedy
    NIE doklejamy drugiego 'rules' (zduplikowany klucz = niepoprawny JSON),
    tylko podmieniamy wartosc na miejscu.
    """
    additions = {
        "rules": stamp,
        "rules_version": want_rv,
        "rules_registry_version": reg["registry_version"],
    }
    return upsert_context(raw, additions)


def top_level_dup_keys(raw):
    """Zwraca liste kluczy top-level wystepujacych wiecej niz raz (pustka = OK)."""
    try:
        occs = scan_top_level(raw)
    except Exception:
        return []
    cnt = collections.Counter(o[0] for o in occs)
    return sorted(k for k, n in cnt.items() if n > 1)


def plan_readonly(reg):
    """Plan zmian liczony w trybie ro (dowod read-only + plan stanu przed)."""
    con = sqlite3.connect("file:%s?mode=ro" % DB, uri=True)
    rows = con.execute("SELECT id, ts, context_json FROM observations").fetchall()
    con.close()
    need, already, no_ver, broken = [], 0, 0, 0
    for rid, ts, raw in rows:
        stamp = effective_stamp(reg, ts)
        if not stamp:
            no_ver += 1
            try:
                json.loads(raw)
            except Exception:
                broken += 1
            continue
        try:
            ctx = json.loads(raw)
        except Exception:
            broken += 1
            continue
        want = rules_version_string(stamp)
        dups = top_level_dup_keys(raw)
        if (isinstance(ctx, dict) and ctx.get("rules") == stamp
                and ctx.get("rules_version") == want
                and ctx.get("rules_registry_version") == reg["registry_version"]
                and not dups):
            already += 1
        else:
            need.append(rid)
    return len(rows), need, already, no_ver, broken


def apply_write(reg):
    """Zapis w jednej transakcji: stan wierszy czytany w TRESCI tej samej transakcji."""
    con = sqlite3.connect(DB, timeout=120)
    con.execute("PRAGMA busy_timeout=120000")
    cur = con.cursor()
    cur.execute("BEGIN IMMEDIATE")
    rows = cur.execute("SELECT id, ts, context_json FROM observations").fetchall()
    updates, skipped, no_ver, broken = [], 0, 0, 0
    for rid, ts, raw in rows:
        stamp = effective_stamp(reg, ts)
        if not stamp:
            no_ver += 1
            continue
        try:
            orig = json.loads(raw)
        except Exception:
            broken += 1
            continue
        if not isinstance(orig, dict):
            broken += 1
            continue
        want = rules_version_string(stamp)
        dups = top_level_dup_keys(raw)
        if (orig.get("rules") == stamp and orig.get("rules_version") == want
                and orig.get("rules_registry_version") == reg["registry_version"]
                and not dups):
            skipped += 1
            continue
        new_raw = patch_context(raw, stamp, want, reg)
        if new_raw is None:
            broken += 1
            continue
        try:
            chk = json.loads(new_raw)
        except Exception:
            broken += 1
            continue
        # twardy warunek: nic z oryginalu nie moze zniknac ani sie zmienic
        if any(chk.get(k) != v for k, v in orig.items()):
            broken += 1
            continue
        if chk.get("rules") != stamp or chk.get("rules_version") != want:
            broken += 1
            continue
        # wynik musi byc poprawnym JSON-em: bez zduplikowanych kluczy top-level
        if top_level_dup_keys(new_raw):
            broken += 1
            continue
        updates.append((new_raw, rid))
    cur.executemany("UPDATE observations SET context_json=? WHERE id=?", updates)
    con.commit()
    con.close()
    return len(rows), len(updates), skipped, no_ver, broken


def collect_stats(reg):
    uri = "file:%s?mode=ro" % DB
    con = sqlite3.connect(uri, uri=True)
    rows = con.execute("SELECT ts, context_json FROM observations").fetchall()
    con.close()
    total = len(rows)
    with_v = without = 0
    reasons = collections.Counter()
    by_version = collections.Counter()
    by_rule = collections.defaultdict(collections.Counter)
    per_day = collections.defaultdict(lambda: [0, 0])
    dup_rows = 0
    dates = [m["date"] for m in reg["rules"].values()]
    oldest = min(dates) if dates else None
    newest = max(dates) if dates else None
    for ts, ctxj in rows:
        d = obs_date(ts)
        per_day[d][0] += 1
        try:
            ctx = json.loads(ctxj)
        except Exception:
            ctx = None
        if top_level_dup_keys(ctxj):
            dup_rows += 1
        if isinstance(ctx, dict) and ctx.get("rules"):
            with_v += 1
            per_day[d][1] += 1
            by_version[ctx.get("rules_version") or ""] += 1
            for k, v in (ctx.get("rules") or {}).items():
                by_rule[k][v] += 1
        else:
            without += 1
            if not isinstance(ctx, dict):
                reasons["context_json nieparsowalny"] += 1
            elif oldest and d < oldest:
                reasons["brak wpisu w rejestrze dla tego okresu (ts < %s)" % oldest] += 1
            else:
                reasons["brak wpisu w rejestrze dla tego okresu"] += 1
    in_tot = in_with = 0
    for d, (tot, w) in per_day.items():
        if oldest and d >= oldest:
            in_tot += tot
            in_with += w
    return {
        "total": total,
        "z_wersja": with_v,
        "bez_wersji": without,
        "suma_kontrolna": with_v + without,
        "pokrycie_pct_all": round(100.0 * with_v / total, 2) if total else None,
        "okres_rejestru": {"od": oldest, "do": newest},
        "w_okresie_rejestru": {
            "total": in_tot,
            "z_wersja": in_with,
            "bez_wersji": in_tot - in_with,
            "pokrycie_pct": round(100.0 * in_with / in_tot, 2) if in_tot else None,
        },
        "bez_wersji_powody": dict(reasons),
        "rozklad_po_wersjach": dict(by_version),
        "rozklad_po_regulach": {k: dict(v) for k, v in sorted(by_rule.items())},
        "per_dzien": {k: {"total": v[0], "z_wersja": v[1]} for k, v in sorted(per_day.items())},
        "context_json_z_duplikatem_klucza": dup_rows,
    }


def main():
    reg = load_registry()
    log("rejestr %s ver=%s updated=%s regul=%d"
        % (reg["path"], reg["registry_version"], reg["updated_utc"], len(reg["rules"])))
    if not reg["rules"]:
        log("BLAD: pusty rejestr - przerywam")
        return 2

    md5_before = md5(DB)
    tot, need, already, no_ver, broken = plan_readonly(reg)
    log("PRZED: obserwacji=%d do_zapisu=%d juz_ok=%d bez_wersji=%d niepars=%d"
        % (tot, len(need), already, no_ver, broken))

    backup = None
    if need:
        backup = backup_db("rules")
        log("backup: %s (%d B)" % (backup, os.path.getsize(backup)))
        tot2, applied, skipped, no_ver2, broken2 = apply_write(reg)
        log("PO: zapisano=%d pominieto_idempotentnie=%d bez_wersji=%d niepars=%d"
            % (applied, skipped, no_ver2, broken2))
    else:
        applied = 0
        log("brak zmian (idempotentne)")

    # kontrola idempotencji: drugi plan musi byc pusty
    tot3, need3, already3, no_ver3, broken3 = plan_readonly(reg)
    log("KONTROLA idempotencji: do_zapisu_po_przebiegu=%d (0 = OK) juz_ok=%d" % (len(need3), already3))
    if need3:
        log("UWAGA: %d wierszy nadal wymaga zapisu" % len(need3))

    md5_after = md5(DB)
    stats = collect_stats(reg)

    # raport jest przykladowy: kolejne przebiegi (kontrola idempotencji)
    # nie moga zetrzec informacji o pierwszym zapisie (backup, md5 przed).
    prev = {}
    if os.path.exists(REPORT):
        try:
            with open(REPORT, "r", encoding="utf-8") as f:
                prev = json.load(f)
        except Exception:
            prev = {}
    prev_runs = prev.get("runs") or []
    run_entry = {
        "utc": utcnow_iso(),
        "plan_zmian": len(need),
        "zapisano": applied,
        "backup": backup,
        "md5_before": md5_before,
        "md5_after": md5_after,
        "do_zapisu_po_przebiegu": len(need3),
    }
    prev_runs.append(run_entry)

    first_backup = prev.get("backup") or backup
    first_md5_before = prev.get("md5_before") or md5_before
    report = {
        "generated_utc": utcnow_iso(),
        "card": "t_7a2d7381",
        "db": DB,
        "registry": {
            "path": reg["path"],
            "registry_version": reg["registry_version"],
            "updated_utc": reg["updated_utc"],
            "rules": reg["rules"],
            "semantyka": ("kazda regula ma aktualna wersje + date 'effective from'; "
                          "obserwacje sprzed daty reguly dostaja tylko te reguly, "
                          "ktorych date <= ts; reszta pozostaje bez wersji"),
        },
        "backup": first_backup,
        "md5_before": first_md5_before,
        "md5_after": md5_after,
        "runs": prev_runs,
        "run": {
            "total_przed": tot,
            "plan_zmian": len(need),
            "zapisano": applied,
            "już_poprawnych_przed": already,
            "bez_wersji_przed": no_ver,
            "context_json_nieparsowalny": broken,
            "do_zapisu_po_przebiegu": len(need3),
            "idempotentne": len(need3) == 0,
        },
        "coverage": stats,
    }
    os.makedirs(os.path.dirname(REPORT), exist_ok=True)
    with open(REPORT, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)
    log("raport: %s" % REPORT)
    print(json.dumps(stats, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
