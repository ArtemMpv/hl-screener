#!/usr/bin/env python3
"""Karta t_92d2092f - raport uniwersum HL (read-only, zero zapisow).

Zrodlo prawdy: <DATA_DIR>/universe_meta.json (generowane przez server.js
refreshUniverse z API HL: meta + metaAndAssetCtxs) + <DATA_DIR>/universe.json
(aktywne perpy, isDelisted=false). Raport <=10 linii.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import collections
import json
import sqlite3

META = os.path.join(DATA_ROOT, "universe_meta.json")
UNI = os.path.join(DATA_ROOT, "universe.json")
DB = os.path.join(DATA_ROOT, "observations", "obs.sqlite")

meta = json.load(open(META))
tok = meta.get("tokens", {})
uni = json.load(open(UNI))
active = set(uni)

delisted = sorted(k for k, v in tok.items() if v.get("is_delisted"))
isolated = sorted(k for k, v in tok.items() if v.get("only_isolated"))
iso_active = [k for k in isolated if k in active]
lev = collections.Counter(v.get("max_leverage") for v in tok.values())
default_lev = lev.most_common(1)[0][0]
mn_act = [tok[k]["min_notional"] for k in uni if tok.get(k, {}).get("min_notional") is not None]

# weryfikacja: tokeny delisted nie wystepuja w nowych obserwacjach
db = sqlite3.connect("file:%s?mode=ro" % DB, uri=True)
rows = db.execute("select token, count(*) from observations group by token").fetchall()
seen = {t for t, _ in rows}
db.close()
leak = sorted(seen & set(delisted))
# ostatnie obserwacje musza miec max_leverage + min_notional
db = sqlite3.connect("file:%s?mode=ro" % DB, uri=True)
recent = db.execute(
    "select context_json from observations order by id desc limit 200").fetchall()
db.close()
both = 0
for (cj,) in recent:
    try:
        c = json.loads(cj or "{}")
    except Exception:
        continue
    if c.get("max_leverage") is not None and c.get("min_notional") is not None:
        both += 1

print("UNIERSUM HL (t_92d2092f) - zrodlo: API HL meta+metaAndAssetCtxs -> %s" % META)
print("1) tokenow w uniwersum HL: %d (aktywne %d, odrzucone %d)" % (len(tok), len(active), len(delisted)))
print("2) odrzucone - delisted (%d): %s" % (len(delisted), ",".join(delisted)))
print("3) odrzucone - isolated/strictIsolated: %d (z czego aktywnych poza delisted: %d: %s)"
      % (len(isolated), len(iso_active), ",".join(iso_active) or "brak"))
print("4) maxLeverage rozrzut: %s (default=%sx, non-default %d/%d aktywnych)"
      % (", ".join("%sx%d" % (n, l) for l, n in sorted(lev.items(), key=lambda x: (x[0] is None, x[0]))),
         default_lev,
         sum(1 for k in uni if tok.get(k, {}).get("max_leverage") != default_lev), len(active)))
print("5) minNotional efektywne (floor HL 10 USD + zaokraglenie do lotu): min %.4f / max %.4f USD; >10 USD: %d/%d aktywnych"
      % (min(mn_act), max(mn_act),
         sum(1 for k in uni if (tok.get(k, {}).get("min_notional") or 0) > 10.0001), len(active)))
print("6) KONTEKST: ostatnie 200 obserwacji z max_leverage+min_notional: %d/200" % both)
print("7) FILTR: tokeny delisted w tabeli observations: %d %s" % (len(leak), leak or "(brak)"))
print("8) FILTR: tokeny spoza aktywnego uniwersum w observations: %d (poza MARKET: %s)"
      % (len(seen - active - {"MARKET"}), sorted(seen - active - {"MARKET"}) or "brak"))
print("9) Ochrona: /observations/setups filtruje isInUniverse (server.js) + guard w ingest (run_observations.py)")
