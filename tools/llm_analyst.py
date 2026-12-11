#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
llm_analyst.py — FAZA 1: LLM jako KONTRAPROPOZYCJA do deterministycznej oceny setupu.

Cel: zmierzyć, czy LLM (darmowy model) dodaje informację ponad deterministyczny
`signal_confidence` (karta t_b3dbbb35 / G). FAZA 1 = POMIAR, ZERO wpływu na wejście,
score, selektor, sizing.

Architektura:
  collect  -> wybiera <=20 setupów T2 na cykl, buduje payloady (read-only z VPS)
  analyze  -> buduje prompt, woła LLM (packet -> runcrate fallback), parsuje JSON
  apply    -> zapisuje llm_confidence/llm_rationale/llm_model/llm_ts do context_json
  report   -> Spearman(llm, deterministyczny), rozrzut, tokeny in/out, werdykt

ZASADY:
  * LLM NIE wpływa na score/selektor/wejscie — zapis tylko w context_json pod prefiksem llm_*.
  * Klucze API zostaja na maszynie lokalnej (env), VPS dostaje tylko SQL przez SSH.
  * Zero platnych modeli: packet (deepseek-v4-1-flash) -> runcrate (DeepSeek-V4.1-Flash).
"""

import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

from __future__ import annotations

import argparse
import json
import math
import os
import statistics
import subprocess
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

# ---------------------------------------------------------------- konfiguracja

OBS_DB = os.path.join(DATA_ROOT, "observations", "obs.sqlite")
VPS_HOST = os.environ.get("HL_VPS_HOST", "http://127.0.0.1:54450")
VPS_USER = "root"
WORK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "llm_analyst_work.json")

MAX_SETUPS = 20          # twardy limit: faza 1 analizuje max 20 setupow T2 na cykl
LOOKBACK_H = 72         # okno wyboru kandydatow T2 (godziny)
TF_PRIOR_MIN_N = 8      # minimalna probka TF, zeby prior byl raportowalny

# providerzy (w kolejnosci). model + baza + klucz w env.
PROVIDERS: List[Dict[str, Any]] = [
    {
        "name": "packet",
        "base": "https://api.packet.ai/v1",
        "model": "deepseek-ai-deepseek-v4-1-flash-1017",
        "key_env": "PACKET_API_KEY",
        "tries": 1,          # packet jest czesto 429 — szybki fail, nie marnuj czasu
    },
    {
        "name": "runcrate",
        "base": "https://api.runcrate.ai/v1",
        "model": "deepseek-ai/DeepSeek-V4.1-Flash",
        "key_env": "RUNCRATE_API_KEY",
        "tries": 4,
    },
]

SYSTEM_PROMPT = (
    "Jesteś analitykiem setupow tradingowych. Dostajesz jeden setup z rynku krypto. "
    "Oceniasz wiarygodnosc setupa w skali 0-100 i uzasadniasz ocene w 1-2 zdaniach. "
    "Nie znasz przyszlych cen. Nie przewiduj rynku — oceniaj jakosc samego setupa: "
    "geometrie (RR, kompletnosc poziomow), spojnosc z kontekstem rynku i TF, "
    "oraz jakosc sygnału detektora. "
    "Odpowiedz WYLACZNIE JSON: {\"confidence\": <liczba 0-100>, \"rationale\": \"<1-2 zdania po polsku>\"}"
)


# ---------------------------------------------------------------- ssh helper

def _ssh_password() -> str:
    out = subprocess.run(
        ["security", "find-generic-password", "-s", "VPS-IONOS", "-a", "root", "-w"],
        capture_output=True, text=True, check=True)
    return out.stdout.strip()


def ssh_run(remote_cmd: str, stdin_data: Optional[str] = None) -> str:
    """Wykonuje komende na VPS (haslo z Keychain, nigdy w pliku/argumentach)."""
    env = dict(os.environ)
    env["SSHPASS"] = _ssh_password()
    cmd = [
        "sshpass", "-e", "ssh",
        "-o", "StrictHostKeyChecking=no",
        "-o", "LogLevel=ERROR",
        f"{VPS_USER}@{VPS_HOST}", remote_cmd,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, env=env,
                         input=stdin_data if stdin_data is not None else None, timeout=300)
    if res.returncode != 0:
        raise RuntimeError(f"ssh failed rc={res.returncode}: {res.stderr[:400]}")
    return res.stdout


def remote_python(code: str) -> str:
    """Wykonuje kod python na VPS (przekazany przez stdin, nie przez argv)."""
    wrapper = "python3 - <<'__PYEOF__'\n" + code + "\n__PYEOF__"
    return ssh_run(wrapper)


# ---------------------------------------------------------------- collect

COLLECT_CODE = r'''
import json, sqlite3, time, collections
db = "@@DB@@"
lookback_ms = int(time.time() * 1000) - @@LH@@ * 3600 * 1000
con = sqlite3.connect("file:%s?mode=ro" % db, uri=True)
con.row_factory = sqlite3.Row

rows = con.execute(
    "SELECT id, ts, token, tf, direction, stage, score_q, context_json "
    "FROM observations WHERE json_extract(context_json,'$.tier')='T2' AND ts >= ?",
    (lookback_ms,)).fetchall()

# --- pula dla percentylu: wszystkie obserwacje z score_q, per (engine, tf)
pool2 = collections.defaultdict(list)
for r in con.execute("SELECT tf, score_q, context_json FROM observations WHERE score_q IS NOT NULL"):
    try:
        d = json.loads(r["context_json"] or "{}")
    except Exception:
        continue
    eng = d.get("detector") or d.get("engine") or "?"
    pool2[(eng, r["tf"])].append(r["score_q"])

def pctile(engine, tf, sq):
    vals = sorted(pool2.get((engine, tf), []))
    if not vals or sq is None:
        return None
    lo = sum(1 for v in vals if v < sq)
    hi = sum(1 for v in vals if v <= sq)
    return round(100.0 * (lo + hi) / (2.0 * len(vals)), 1)

# --- TF prior z outcome_v2 (mierzony, nie zmyślony)
tf_prior = {}
for r in con.execute(
    "SELECT o.tf, COUNT(*) n, SUM(CASE WHEN v.outcome_v2='tp' THEN 1 ELSE 0 END) tp, "
    "AVG(v.r_v2) ar FROM observations o JOIN obs_outcome_v2 v ON v.obs_id=o.id "
    "GROUP BY o.tf"):
    tf_prior[r["tf"]] = {"n": r["n"], "tp": r["tp"],
                         "wr": round(100.0 * r["tp"] / r["n"], 1) if r["n"] else None,
                         "avg_r": round(r["ar"], 3) if r["ar"] is not None else None}

out = []
for r in rows:
    try:
        d = json.loads(r["context_json"] or "{}")
    except Exception:
        continue
    eng = d.get("detector") or d.get("engine") or "?"
    sq = r["score_q"] if r["score_q"] is not None else d.get("score_final")
    det = d.get("signal_confidence")
    out.append({
        "obs_id": r["id"], "ts": r["ts"], "token": r["token"], "tf": r["tf"],
        "direction": r["direction"], "stage": r["stage"], "score_q": sq,
        "engine": eng,
        "det_signal_confidence": det,               # z karty G, jesli juz jest
        "det_percentile": pctile(eng, r["tf"], sq),
        "levels": {k: d.get(k) for k in ("entry", "entry_trigger", "sl", "tp1", "tp2",
                                         "rr", "rr_at_trigger", "atr", "plan_rr")},
        "market": {k: d.get(k) for k in ("dominant_dir", "dominant_tf", "sector_flow",
                                         "sector_z", "rsi_1d", "regime", "trend_dir",
                                         "trend_tf", "divergence", "has_bos",
                                         "has_structure", "unmitigated")},
        "warnings": (d.get("warnings") or [])[:4],
        "geom_warnings": (d.get("geom_warnings") or [])[:3],
        "score_base": d.get("score_base"), "score_final": d.get("score_final"),
        "penalties": d.get("penalties"),
    })

print(json.dumps({"tf_prior": tf_prior, "candidates": out,
                  "collected_at": int(time.time() * 1000)}, ensure_ascii=False))
'''


def cmd_collect(args) -> int:
    code = (COLLECT_CODE.replace("@@DB@@", OBS_DB)
                     .replace("@@LH@@", str(args.lookback_h)))
    raw = remote_python(code)
    data = json.loads(raw.strip().splitlines()[-1])
    cands = data["candidates"]

    # --- selekcja: max 20 T2 na cykl
    # a) 10 najwyzszych score_q (jakoosc absolutna)
    # b) 10 o najwiekszym rozrzucie ocen deterministycznych (score_q vs percentile
    #    vs signal_confidence — rozjazd skladowych = "rozrzut ocen")
    def spread(c):
        vals = [c["score_q"], c["det_percentile"], c["det_signal_confidence"]]
        vals = [v for v in vals if isinstance(v, (int, float))]
        if len(vals) < 2:
            return 0.0
        return max(vals) - min(vals)

    # a) 10 najwyzszych score_q (jakosc absolutna)
    # b) 10 o najwiekszym rozrzucie ocen deterministycznych (score_q vs percentile
    #    w module+TF — rozjazd = "rozrzut ocen")
    # DYWERSYFIKACJA: max 2 na token i max 4 na (engine, tf), zeby 20 setupow
    # nie bylo 20 identycznych wierszy (zmierzalosc rozrzutu, nie duplikatow).
    by_score = sorted(cands, key=lambda c: (c["score_q"] or 0), reverse=True)
    by_spread = sorted(cands, key=lambda c: (spread(c), c["score_q"] or 0), reverse=True)

    picked: List[Dict[str, Any]] = []
    seen = set()
    tok_cnt: Dict[str, int] = {}
    engtf_cnt: Dict[str, int] = {}

    def try_add(c):
        if c["obs_id"] in seen:
            return False
        key = (c["engine"], c["tf"])
        if tok_cnt.get(c["token"], 0) >= 2 or engtf_cnt.get(key, 0) >= 4:
            return False
        seen.add(c["obs_id"])
        tok_cnt[c["token"]] = tok_cnt.get(c["token"], 0) + 1
        engtf_cnt[key] = engtf_cnt.get(key, 0) + 1
        picked.append(c)
        return True

    for c in by_score[:10] + by_spread[:10]:
        if len(picked) >= MAX_SETUPS:
            break
        try_add(c)
    # doladowanie z reszty (gdy dywersyfikacja odrzucila kandydatow)
    if len(picked) < MAX_SETUPS:
        for c in by_score + by_spread:
            if len(picked) >= MAX_SETUPS:
                break
            try_add(c)

    for c in picked:
        c["det_spread"] = round(spread(c), 1)
        c["det_ref"] = c["det_signal_confidence"] if isinstance(c["det_signal_confidence"], (int, float)) \
            else c["det_percentile"]          # fallback: percentile z puli (engine, tf)
        c["det_ref_source"] = "signal_confidence" if isinstance(c["det_signal_confidence"], (int, float)) \
            else "percentile_engine_tf"

    data["selected"] = picked
    data["n_candidates"] = len(cands)
    data["n_selected"] = len(picked)
    save_work(data)
    print(f"[collect] kandydatow T2={len(cands)} wybrano={len(picked)} "
          f"(lookback {args.lookback_h}h)")
    for c in picked:
        print(f"  {c['token']:<10} {c['tf']:<4} {c['direction']:<6} "
              f"score_q={c['score_q']} pct={c['det_percentile']} "
              f"det_ref={c['det_ref']} ({c['det_ref_source']}) spread={c['det_spread']}")
    return 0


# ---------------------------------------------------------------- prompt

def build_prompt(c: Dict[str, Any], tf_prior: Dict[str, Any]) -> str:
    lv = c["levels"] or {}
    mk = c["market"] or {}
    prior = tf_prior.get(c["tf"]) or {}
    det = c.get("det_ref")
    det_src = c.get("det_ref_source")

    def f(v, nd=4):
        return v if isinstance(v, (int, float)) else None

    lines = [
        f"Token: {c['token']}  TF: {c['tf']}  Kierunek: {c['direction']}  Silnik: {c['engine']}",
        f"Poziomy: entry={f(lv.get('entry'))} trigger={f(lv.get('entry_trigger'))} "
        f"sl={f(lv.get('sl'))} tp1={f(lv.get('tp1'))} tp2={f(lv.get('tp2'))} "
        f"rr={f(lv.get('rr'))} rr_at_trigger={f(lv.get('rr_at_trigger'))} atr={f(lv.get('atr'))}",
        f"Deterministyczna ocena systemu (nie musisz jej potwierdzac, ale mozesz sie do niej odwolac): "
        f"score_q={c['score_q']} score_final={c.get('score_final')} "
        f"percentile_w_ module+TF={c.get('det_percentile')} "
        f"signal_confidence={det} ({det_src})",
        f"Kontekst rynku: dominujacy_kierunek={mk.get('dominant_dir')} "
        f"dominujacy_tf={mk.get('dominant_tf')} sector_flow={mk.get('sector_flow')} "
        f"sector_z={mk.get('sector_z')} rsi_1d={f(mk.get('rsi_1d'),2)} "
        f"regime={mk.get('regime')} trend={mk.get('trend_dir')}/{mk.get('trend_tf')} "
        f"divergence={mk.get('divergence')} BOS={mk.get('has_bos')} "
        f"struktura={mk.get('has_structure')} unmitigated={mk.get('unmitigated')}",
        f"TF-prior (zmierzony na outcome_v2, n={prior.get('n')}): "
        f"WR={prior.get('wr')}% avg_r={prior.get('avg_r')} "
        f"(priorytet: 1d 1.0 / 3h 0.85 / 1h 0.6 — ale uzyj TYLKO zmierzonej wartosci dla tego TF)",
    ]
    if c.get("warnings"):
        lines.append(f"Ostrzezenia systemu: {'; '.join(str(w) for w in c['warnings'][:4])}")
    if c.get("geom_warnings"):
        lines.append(f"Uwagi geometrii: {'; '.join(str(w) for w in c['geom_warnings'][:3])}")
    lines.append(
        "Ocen wiarygodnosc setupa 0-100 (0 = slaby, 50 = neutralny, 100 = bardzo dobry) "
        "i dodaj 1-2 zdania uzasadnienia po polsku. Tylko JSON.")
    return "\n".join(lines)


# ---------------------------------------------------------------- llm client

def _http_post(url: str, key: str, body: Dict[str, Any], timeout: int = 90) -> Tuple[int, Dict[str, Any]]:
    import urllib.request
    import urllib.error
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url, data=data, method="POST",
        headers={"Authorization": f"Bearer {key}",
                 "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw[:500]}


def call_llm(prompt: str, max_tokens: int = 900, tries: int = 4) -> Dict[str, Any]:
    """Probuje providerow po kolei; zwraca {confidence, rationale, provider, model, usage}."""
    last_err = None
    for prov in PROVIDERS:
        key = os.environ.get(prov["key_env"], "").strip()
        if not key:
            last_err = f"brak klucza {prov['key_env']}"
            continue
        body = {
            "model": prov["model"],
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": prompt},
            ],
            "max_tokens": max_tokens,
            "temperature": 0.2,
        }
        for attempt in range(prov.get("tries", tries)):
            code, resp = _http_post(prov["base"] + "/chat/completions", key, body)
            if code == 200:
                try:
                    msg = resp["choices"][0]["message"]
                except Exception:
                    msg = {}
                # UWAGA: deepseek-v4.1-flash generuje reasoning_content i przy malym
                # max_tokens ucina odpowiedz. Bierzemy wylacznie `content`
                # (jesli pusto -> blad, nie parsujemy smieci z reasoningu).
                txt = (msg.get("content") or "").strip()
                if not txt:
                    rc = (msg.get("reasoning_content") or "").strip()
                    last_err = f"{prov['name']}: pusty content (len(reasoning)={len(rc)})"
                    if attempt + 1 < prov.get("tries", tries):
                        time.sleep(2)
                        continue
                    break
                parsed = parse_verdict(txt)
                usage = resp.get("usage") or {}
                parsed.update({
                    "provider": prov["name"], "model": prov["model"],
                    "raw": txt[:600],
                    "usage": {"in": usage.get("prompt_tokens"),
                              "out": usage.get("completion_tokens"),
                              "total": usage.get("total_tokens")},
                })
                return parsed
            last_err = f"{prov['name']} http {code}: {str(resp)[:200]}"
            if code in (429, 500, 502, 503, 504):
                time.sleep(min(20, 3 * (attempt + 1)))
                continue
            break  # 4xx inne niz 429 — nie ma sensu powtarzac
    return {"confidence": None, "rationale": None, "provider": None, "model": None,
            "usage": {"in": 0, "out": 0, "total": 0}, "error": last_err}


def parse_verdict(text: str) -> Dict[str, Any]:
    t = (text or "").strip()
    start, end = t.find("{"), t.rfind("}")
    if start >= 0 and end > start:
        for cand in (t[start:end + 1], t[start:end + 1].replace("\n", " ")):
            try:
                d = json.loads(cand)
                if isinstance(d, dict):
                    conf = d.get("confidence")
                    try:
                        conf = int(round(float(conf)))
                    except Exception:
                        conf = None
                    if conf is not None:
                        conf = max(0, min(100, conf))
                    rat = d.get("rationale") or d.get("rationale_pl") or ""
                    return {"confidence": conf, "rationale": str(rat).strip()[:400]}
            except Exception:
                continue
    # fallback: pierwsza liczba 0-100 z tekstu
    import re
    m = re.search(r"\b(\d{1,3})\b", t)
    return {"confidence": int(m.group(1)) if m and int(m.group(1)) <= 100 else None,
            "rationale": t[:300]}


# ---------------------------------------------------------------- analyze

def cmd_analyze(args) -> int:
    data = load_work()
    if not data.get("selected"):
        print("[analyze] brak zaznaczonych setupow — najpierw `collect`", file=sys.stderr)
        return 2
    tf_prior = data.get("tf_prior") or {}
    results = []
    done = data.get("analyses") or {}
    for i, c in enumerate(data["selected"], 1):
        # RESUME: pomiń setupy juz ocenione (nie pal tokenow drugi raz)
        prev = done.get(str(c["obs_id"]))
        if prev and (prev.get("llm") or {}).get("confidence") is not None:
            print(f"[analyze {i}/{len(data['selected'])}] {c['token']:<10} {c['tf']:<4} "
                  f"llm={prev['llm']['confidence']} (pominieto - juz ocenione)")
            continue
        prompt = build_prompt(c, tf_prior)
        r = call_llm(prompt)
        if r.get("confidence") is None:
            # backoff: packet jest mocno rate-limitowany, sprobuj ponownie po chwili
            time.sleep(20)
            r = call_llm(prompt)
        c["llm"] = r
        c["llm_prompt_chars"] = len(prompt)
        results.append(r)
        print(f"[analyze {i}/{len(data['selected'])}] {c['token']:<10} {c['tf']:<4} "
              f"llm={r.get('confidence')} via {r.get('provider')} "
              f"in={r['usage']['in']} out={r['usage']['out']}"
              + (f" ERR={r['error'][:120]}" if r.get("error") else ""))
        data.setdefault("analyses", {})[str(c["obs_id"])] = {
            "prompt": prompt, "llm": r, "token": c["token"], "tf": c["tf"]}
        save_work(data)   # zapis po kazdym setupie (przerwanie nie gubi wynikow)
    save_work(data)
    ok = sum(1 for r in results if r.get("confidence") is not None)
    tin = sum((r["usage"]["in"] or 0) for r in results)
    tout = sum((r["usage"]["out"] or 0) for r in results)
    print(f"[analyze] sukces={ok}/{len(results)} tokeny in={tin} out={tout} total={tin + tout}")
    return 0


# ---------------------------------------------------------------- apply

APPLY_CODE = r'''
import json, sqlite3, os, time, shutil
db = "@@DB@@"
payload_path = "/tmp/llm_apply_payload.json"
backup_path = os.path.join(DATA_ROOT, "observations", "llm_ctx_backup.json")
payload = json.load(open(payload_path, encoding="utf-8"))

con = sqlite3.connect(db)
con.execute("PRAGMA busy_timeout=15000")
cur = con.cursor()
ts = int(time.time() * 1000)

# --- backup starych context_json dla dotykanych id (odwracalnosc)
old = {}
for item in payload["items"]:
    cid = item.get("obs_id")
    row = cur.execute("SELECT context_json FROM observations WHERE id=?", (cid,)).fetchone()
    if row:
        old[str(cid)] = row[0]
try:
    prev = {}
    if os.path.exists(backup_path):
        prev = json.load(open(backup_path, encoding="utf-8"))
    prev.update(old)
    json.dump(prev, open(backup_path, "w", encoding="utf-8"), ensure_ascii=False)
except Exception as e:
    print(json.dumps({"error": "backup_failed: %s" % e}))

applied = 0
skipped = 0
for item in payload["items"]:
    cid = item.get("obs_id")
    llm = item.get("llm") or {}
    conf = llm.get("confidence")
    if conf is None:
        skipped += 1
        continue
    rationale = (llm.get("rationale") or "")[:400]
    model = llm.get("model") or ""
    row = cur.execute("SELECT context_json FROM observations WHERE id=?", (cid,)).fetchone()
    if not row:
        skipped += 1
        continue
    ctx = json.loads(row[0] or "{}")
    ctx["llm_confidence"] = conf
    ctx["llm_rationale"] = rationale
    ctx["llm_model"] = model
    ctx["llm_ts"] = ts
    cur.execute("UPDATE observations SET context_json=? WHERE id=?",
                (json.dumps(ctx, ensure_ascii=False), cid))
    applied += 1
con.commit()
print(json.dumps({"applied": applied, "skipped": skipped, "ts": ts,
                  "backup": backup_path}))
'''


def cmd_apply(args) -> int:
    data = load_work()
    items = []
    for c in data.get("selected", []):
        a = (data.get("analyses") or {}).get(str(c["obs_id"]))
        if not a:
            continue
        items.append({"obs_id": c["obs_id"], "llm": a["llm"]})
    if not items:
        print("[apply] brak wynikow LLM — najpierw `analyze`", file=sys.stderr)
        return 2
    payload = json.dumps({"items": items}, ensure_ascii=False)
    code = APPLY_CODE.replace("@@DB@@", OBS_DB)
    env = dict(os.environ)
    env["SSHPASS"] = _ssh_password()
    ssh_base = ["sshpass", "-e", "ssh", "-o", "StrictHostKeyChecking=no",
                "-o", "LogLevel=ERROR", f"{VPS_USER}@{VPS_HOST}"]
    # 1) payload przez stdin do pliku (heredoc zjada stdin, wiec nie przez python -)
    res = subprocess.run(ssh_base + ["cat > /tmp/llm_apply_payload.json"],
                         input=payload, capture_output=True, text=True, env=env, timeout=120)
    if res.returncode != 0:
        print(res.stderr[:600], file=sys.stderr)
        return 1
    # 2) skrypt przez osobny kanal (base64, bez heredocu)
    import base64
    b64 = base64.b64encode(code.encode("utf-8")).decode("ascii")
    res = subprocess.run(
        ssh_base + [f"echo {b64} | base64 -d > /tmp/llm_apply.py && python3 /tmp/llm_apply.py"],
        capture_output=True, text=True, env=env, timeout=300)
    if res.returncode != 0:
        print(res.stderr[:600], file=sys.stderr)
        return 1
    out = res.stdout.strip().splitlines()[-1]
    print("[apply]", out)
    return 0


# ---------------------------------------------------------------- report

def spearman(xs: List[float], ys: List[float]) -> Optional[float]:
    if len(xs) < 3:
        return None

    def ranks(v):
        order = sorted(range(len(v)), key=lambda i: v[i])
        r = [0.0] * len(v)
        i = 0
        while i < len(order):
            j = i
            while j + 1 < len(order) and v[order[j + 1]] == v[order[i]]:
                j += 1
            avg = (i + j) / 2.0 + 1.0
            for k in range(i, j + 1):
                r[order[k]] = avg
            i = j + 1
        return r

    rx, ry = ranks(xs), ranks(ys)
    mx, my = sum(rx) / len(rx), sum(ry) / len(ry)
    num = sum((a - mx) * (b - my) for a, b in zip(rx, ry))
    den = math.sqrt(sum((a - mx) ** 2 for a in rx) * sum((b - my) ** 2 for b in ry))
    return round(num / den, 3) if den else None


def cmd_report(args) -> int:
    data = load_work()
    sel = data.get("selected") or []
    pairs = []
    for c in sel:
        a = (data.get("analyses") or {}).get(str(c["obs_id"]))
        if not a:
            continue
        llm = a["llm"] or {}
        det = c.get("det_ref")
        if llm.get("confidence") is None or not isinstance(det, (int, float)):
            continue
        pairs.append((float(det), float(llm["confidence"]), c))
    n = len(pairs)
    rho = spearman([p[0] for p in pairs], [p[1] for p in pairs]) if n >= 3 else None
    diffs = [p[1] - p[0] for p in pairs]
    lls = [p[1] for p in pairs]
    dts = [p[0] for p in pairs]
    tin = sum(((data["analyses"][str(c["obs_id"])]["llm"]["usage"]["in"] or 0) for c in sel
               if str(c["obs_id"]) in (data.get("analyses") or {})), 0)
    tout = sum(((data["analyses"][str(c["obs_id"])]["llm"]["usage"]["out"] or 0) for c in sel
                if str(c["obs_id"]) in (data.get("analyses") or {})), 0)
    prov = next((c["provider"] for c in
                 ((data.get("analyses") or {}).get(str(s["obs_id"]), {}).get("llm") or {})
                 for s in sel if c.get("provider")), None)
    model = next((c["model"] for c in
                  ((data.get("analyses") or {}).get(str(s["obs_id"]), {}).get("llm") or {})
                  for s in sel if c.get("model")), None)

    # rozrzut: sd różnicy, min/max obu skal, średnia |różnica|
    sd_diff = round(statistics.pstdev(diffs), 2) if n >= 2 else None
    mad = round(sum(abs(d) for d in diffs) / n, 2) if n else None
    # ile ocen LLM w obszarze +-15 od deterministycznej (zgodność)
    agree = sum(1 for d in diffs if abs(d) <= 15)

    report = {
        "n_evaluated": n,
        "n_selected": len(sel),
        "n_candidates": data.get("n_candidates"),
        "provider": prov, "model": model,
        "spearman_llm_vs_det": rho,
        "det_source": sel[0].get("det_ref_source") if sel else None,
        "llm_mean": round(sum(lls) / n, 1) if n else None,
        "llm_min": min(lls) if n else None, "llm_max": max(lls) if n else None,
        "det_mean": round(sum(dts) / n, 1) if n else None,
        "sd_diff": sd_diff, "mean_abs_diff": mad,
        "agree_within_15": agree,
        "tokens_in": tin, "tokens_out": tout, "tokens_total": tin + tout,
        "tokens_per_setup": round((tin + tout) / n, 1) if n else None,
        "pairs": [{"token": p[2]["token"], "tf": p[2]["tf"], "det": p[0], "llm": p[1],
                   "rationale": (data["analyses"][str(p[2]["obs_id"])]["llm"].get("rationale") or "")[:200]}
                  for p in pairs],
    }
    # werdykt
    if rho is None:
        verdict = "NIE MOZNA — za malo ocen"
    elif rho >= 0.6 and (sd_diff or 99) < 25:
        verdict = ("TAK — LLM silnie koreluje z deterministycznym i nie dodaje "
                   "duzego rozrzutu; faza 2 ma sens jako walidacja, nie jako zrodlo prawdy")
    elif rho >= 0.4:
        verdict = ("CZESCIOWO — korelacja umiarkowana; faza 2 ma sens tylko jako "
                   "analyst/uzupełnienie, nie jako gate wejscia")
    else:
        verdict = ("NIE — LLM slabo koreluje z deterministycznym; faza 2 (LLM na "
                   "wiekszym zbiorze) nie ma sensu na tym modelu")
    report["verdict"] = verdict
    # koszt skalowany
    report["cost_1500_cycle"] = {
        "tokens_in": round(tin / max(1, n) * 1500),
        "tokens_out": round(tout / max(1, n) * 1500),
        "tokens_total": round((tin + tout) / max(1, n) * 1500),
        "calls": 1500,
    }
    out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "llm_analyst_report.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=1)
    data["report"] = report
    save_work(data)
    print(json.dumps({k: v for k, v in report.items() if k != "pairs"},
                     ensure_ascii=False, indent=1))
    return 0


# ---------------------------------------------------------------- work file

def save_work(data: Dict[str, Any]) -> None:
    with open(WORK, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)


def load_work() -> Dict[str, Any]:
    if not os.path.exists(WORK):
        return {}
    with open(WORK, encoding="utf-8") as f:
        return json.load(f)


# ---------------------------------------------------------------- main

def main() -> int:
    ap = argparse.ArgumentParser(description="LLM jako analityk setupow — faza 1 (pomiar)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("collect"); c.add_argument("--lookback-h", type=int, default=LOOKBACK_H)
    c.set_defaults(func=cmd_collect)
    sub.add_parser("analyze").set_defaults(func=cmd_analyze)
    sub.add_parser("apply").set_defaults(func=cmd_apply)
    sub.add_parser("report").set_defaults(func=cmd_report)
    args = ap.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
