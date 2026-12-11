#!/usr/bin/env python3
"""GEX live v2 (Deribit, public API) — 2 zapytania HTTP zamiast ~1 400.

DLACZEGO PRZEPISANE (karta t_e29ce620, audyt 2026-12-01)
--------------------------------------------------------
Stara wersja pobierala /public/ticker dla KAZDEGO instrumentu z OI > 0
(~749 BTC + ~642 ETH = ~1 400 zapytan, 2 watki, sleep 0.12 s). Deribit
odpowiadal 429/503, backoff rosl do 31.5 s na instrument (do ~11 800 s),
a cron `timeout 900` ubijal proces BEZ sladu w logu. Efekt: GEX stanal
na 2026-11-20, a /gex-snapshot serwowal stare dane z `fallback: true`
bez ostrzezenia w UI.

JAK LICZYMY TERAZ
-----------------
`get_book_summary_by_currency?kind=option` (JEDNO zapytanie na walute)
zwraca dla kazdego instrumentu: `mark_iv`, `open_interest`, `mark_price`,
`interest_rate` oraz `underlying_price` (spot). To wystarcza, zeby policzyc
gamme lokalnie modelem Blacka-76:

    F(expiry) = K + (C_mark - P_mark) * spot      # parytet put-call
    sigma     = mark_iv / 100                     # IV Deribit
    gamma     = exp(-rT) * phi(d1) / (F * sigma * sqrt(T)),  d1 = (ln(F/K) + sigma^2 T / 2) / (sigma sqrt(T))

Uwaga: `estimated_delivery_price` w book summary to NIE forward dla
wygasniecia (jest staly dla calej waluty, ~spot). Forward trzeba wziac
z parytetu — inaczej dla dlugich wygasniec gamma jest zla o 1-4%.

WALIDACJA (zmierzona 2026-12-01 na PROD, ticker.greeks.gamma Deribit):
    ETH  1.000-1.005  (rozdzielczosc API 0.1-1.2%)
    BTC  1.000-1.012  (API zaokragla gamma do 1e-5, wiec BTC jest na
                       granicy rozdzielczosci — patrz nizej)
Bonus: koniec kwantyzacji. API ticker zaokragla gamma do 1e-5, a gamma
BTC to 1e-5..2.5e-4 — czyli stara wersja miala do ~100% bledu na
pojedynczym BTC-instrumencie. Teraz gamma jest pelna precyzja.

FORMULA GEX (BEZ ZMIAN, zeby historia byla porownywalna)
    dollarGamma = gamma * OI * spot^2 * 0.01 [USD na 1% ruchu]
    call: +, put: -   (zalozenie dealera: long call, short put)

BUDZET CZASU
------------
`DEADLINE_S` (domyslnie 45 s) — twardy deadline wewnetrzny. Cron ma
wlasny `timeout`, ale job konczy sie sam i ZAWSZE zostawia wpis w logu.
"""

import datetime
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.request

VERSION = "gex-live-v2.0"

API_BASE = os.environ.get("DERIBIT_API", "https://www.deribit.com/api/v2/public/")
USER_AGENT = "hl-screener/%s (+gex_live)" % VERSION
DEADLINE_S = float(os.environ.get("GEX_DEADLINE_S", "45"))
HTTP_TIMEOUT_S = float(os.environ.get("GEX_HTTP_TIMEOUT_S", "20"))
MAX_RETRIES = int(os.environ.get("GEX_MAX_RETRIES", "4"))
# Deribit wygasaja opcje o 08:00 UTC danego dnia.
EXPIRY_HOUR_UTC = 8
# Forward z parytetu akceptujemy tylko w tym przedziale wokol spot
# (zabezpieczenie przed smieciem z nieplynnych par call/put).
PARITY_MAX_DEV = 0.20
ASSETS = ("BTC", "ETH")

INSTRUMENT_RE = re.compile(r"^(BTC|ETH)-(\d{1,2}[A-Z]{3}\d{2})-(\d+)-([CP])$")


class GexError(RuntimeError):
    """Blad, ktory konczy przebieg (nie probujemy dalej)."""


class Deadline:
    """Twardy budzet czasu — zeby job nie wisial dluzej niz cron timeout."""

    def __init__(self, budget_s):
        self.budget_s = budget_s
        self.start = time.monotonic()

    def left(self):
        return self.budget_s - (time.monotonic() - self.start)

    def check(self, what="zapytanie"):
        left = self.left()
        if left <= 0:
            raise GexError(
                "przekroczony budzet czasu (%.0f s) na %s" % (self.budget_s, what)
            )
        return left


def _http_get_json(url, deadline, timeout=HTTP_TIMEOUT_S):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    # min() — nie czekamy dluzej niz zostalo w budzecie
    tmo = max(1.0, min(timeout, deadline.left()))
    with urllib.request.urlopen(req, timeout=tmo) as resp:
        return json.loads(resp.read().decode("utf-8"))


def api(method, params=None, deadline=None):
    """GET na public API Deribit z ponawianiem 429/5xx i respektowaniem Retry-After.

    Zwraca (result, n_requests). Kazda proba liczy sie jako zapytanie.
    """
    deadline = deadline or Deadline(DEADLINE_S)
    qs = "&".join("%s=%s" % (k, v) for k, v in (params or {}).items())
    url = API_BASE + method + (("?" + qs) if qs else "")
    last_err = None
    for attempt in range(MAX_RETRIES):
        deadline.check(method)
        try:
            payload = _http_get_json(url, deadline)
        except urllib.error.HTTPError as e:
            last_err = "HTTP %s na %s" % (e.code, method)
            # 429 = rate limit, 5xx = przejsciowy blad Deribit — ponawiamy
            if e.code == 429 or 500 <= e.code < 600:
                raw = e.headers.get("Retry-After") if e.headers else None
                try:
                    wait = float(raw) if raw is not None else None
                except (TypeError, ValueError):
                    wait = None
                if wait is None:
                    wait = min(1.0 * (2 ** attempt), 8.0)
                wait = min(wait, max(0.0, deadline.left()))
                time.sleep(wait)
                continue
            raise GexError(last_err)
        except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
            last_err = "%s: %s na %s" % (type(e).__name__, e, method)
            time.sleep(min(1.0 * (2 ** attempt), max(0.0, deadline.left())))
            continue

        if "error" in payload and payload["error"]:
            raise GexError(
                "API error %s: %s" % (
                    (payload["error"] or {}).get("code"),
                    (payload["error"] or {}).get("message"),
                )
            )
        return payload["result"], attempt + 1
    raise GexError("wyczerpane proby (%d): %s" % (MAX_RETRIES, last_err))


def _phi(x):
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def b76_gamma(forward, strike, t_years, sigma, rate=0.0):
    """Gamma Blacka-76 (per 1 jednostke instrumentu bazowego). None gdy argumenty zle."""
    if not forward or not strike or not sigma or not t_years:
        return None
    if forward <= 0 or strike <= 0 or sigma <= 0 or t_years <= 0:
        return None
    v = sigma * math.sqrt(t_years)
    if v <= 0:
        return None
    d1 = (math.log(forward / strike) + 0.5 * v * v) / v
    return math.exp(-rate * t_years) * _phi(d1) / (forward * v)


def _parse_instruments(book, cur, now):
    """Filtr + normalizacja wierszy book summary.

    zostawiamy tylko: poprawna nazwa instrumentu, OI > 0, mark_iv > 0,
    mark_price > 0 i wygasniecie w przyszlosci.
    """
    out = []
    for row in book:
        name = row.get("instrument_name") or ""
        m = INSTRUMENT_RE.match(name)
        if not m or m.group(1) != cur:
            continue
        oi = row.get("open_interest") or 0
        iv = row.get("mark_iv")
        mark = row.get("mark_price")
        if oi <= 0 or not iv or float(iv) <= 0 or not mark or float(mark) <= 0:
            continue
        try:
            expiry = datetime.datetime.strptime(m.group(2), "%d%b%y").replace(
                tzinfo=datetime.timezone.utc
            ) + datetime.timedelta(hours=EXPIRY_HOUR_UTC)
        except ValueError:
            continue
        if expiry <= now:
            continue
        out.append(
            {
                "name": name,
                "expiry_key": m.group(2),
                "expiry": expiry,
                "t_years": (expiry - now).total_seconds() / (365.0 * 86400.0),
                "strike": float(m.group(3)),
                "type": m.group(4),
                "oi": float(oi),
                "iv": float(iv) / 100.0,
                "mark": float(mark),
                "rate": float(row.get("interest_rate") or 0.0),
            }
        )
    return out


def _forwards_by_expiry(rows, spot):
    """Forward per wygasniecie z parytetu put-call.

    F = K + (C_mark - P_mark) * spot  (opcje Deribit sa kwotowane w monecie bazowej)
    Biore mediane kandydatow z pasma +-PARITY_MAX_DEV od spot; jesli brak par
    call/put — fallback na spot (i to jawnie odnotowuje w `fallback_expiries`).
    """
    by_exp = {}
    for r in rows:
        by_exp.setdefault(r["expiry_key"], []).append(r)

    forwards, from_spot = {}, []
    for exp_key, group in by_exp.items():
        calls = {r["strike"]: r for r in group if r["type"] == "C"}
        puts = {r["strike"]: r for r in group if r["type"] == "P"}
        cand = []
        for strike in set(calls) & set(puts):
            if spot and abs(strike - spot) > PARITY_MAX_DEV * spot:
                continue
            fwd = strike + (calls[strike]["mark"] - puts[strike]["mark"]) * spot
            if spot and abs(fwd - spot) > PARITY_MAX_DEV * spot:
                continue
            if fwd > 0:
                cand.append(fwd)
        if cand:
            cand.sort()
            n = len(cand)
            forwards[exp_key] = cand[n // 2] if n % 2 else 0.5 * (cand[n // 2 - 1] + cand[n // 2])
        else:
            forwards[exp_key] = spot
            from_spot.append(exp_key)
    return forwards, from_spot, len(by_exp)


def calc(cur, deadline=None, now=None):
    """Liczy GEX dla jednej waluty. Zwraca dict (schemat zgodny ze stara wersja + pola audytowe)."""
    deadline = deadline or Deadline(DEADLINE_S)
    now = now or datetime.datetime.now(datetime.timezone.utc)
    started = time.monotonic()

    book, requests = api(
        "get_book_summary_by_currency", {"currency": cur, "kind": "option"}, deadline
    )
    if not isinstance(book, list) or not book:
        raise GexError("puste book summary dla %s" % cur)

    spot = None
    for row in book:
        if row.get("underlying_price"):
            spot = float(row["underlying_price"])
            break
    if not spot:
        raise GexError("brak spot (underlying_price) dla %s" % cur)

    rows = _parse_instruments(book, cur, now)
    if not rows:
        raise GexError("brak instrumentow z OI>0 i waznym wygasnieciem dla %s" % cur)

    forwards, from_spot, n_expiries = _forwards_by_expiry(rows, spot)

    call = put = 0.0
    strikes = {}
    gross = 0.0
    n = 0
    for r in rows:
        fwd = forwards.get(r["expiry_key"]) or spot
        gamma = b76_gamma(fwd, r["strike"], r["t_years"], r["iv"], r["rate"])
        if gamma is None:
            continue
        dollar = gamma * r["oi"] * (spot ** 2) * 0.01
        signed = dollar if r["type"] == "C" else -dollar
        if r["type"] == "C":
            call += dollar
        else:
            put -= dollar
        strikes[r["strike"]] = strikes.get(r["strike"], 0.0) + signed
        gross += abs(signed)
        n += 1

    if n == 0:
        raise GexError("nie policzono gammy dla zadnego instrumentu %s" % cur)

    net = call + put
    below = {k: v for k, v in strikes.items() if k < spot}
    above = {k: v for k, v in strikes.items() if k > spot}
    # call/put ratio liczone z wartosci bezwzglednych (put jest ujemny)
    put_abs = abs(put)

    return {
        "asset": cur,
        "spot": round(spot, 1),
        "instrumentow": n,
        "pokrycie": "%d/%d" % (n, len(rows)),
        "netGamma": round(net, 2),
        "callGamma": round(call, 2),
        "putGamma": round(put, 2),
        "bias": "BULLISH" if net > 0 else "BEARISH" if net < 0 else "NEUTRAL",
        "support": min(below, key=lambda k: below[k]) if below else None,
        "resistance": max(above, key=lambda k: above[k]) if above else None,
        "timestamp": now.isoformat(),
        "source": "Deribit (live)",
        "fallback": False,
        # ---- pola audytowe (nowe w v2) ----
        "method": "deribit book_summary + black76(mark_iv, parity_forward)",
        "engine": VERSION,
        "requests": requests,
        "duration_s": round(time.monotonic() - started, 3),
        "expiries": n_expiries,
        "forward_from_spot": sorted(from_spot),
        "grossGamma": round(gross, 2),
    }


def calc_all(assets=ASSETS, deadline=None):
    """Liczy wszystkie waluty; blad jednej nie zabija drugiej."""
    deadline = deadline or Deadline(DEADLINE_S)
    out, errors = {}, {}
    for cur in assets:
        try:
            out[cur] = calc(cur, deadline=deadline)
        except GexError as e:
            errors[cur] = str(e)
    return out, errors


if __name__ == "__main__":
    dl = Deadline(DEADLINE_S)
    res, errs = calc_all(deadline=dl)
    print(json.dumps({"result": res, "errors": errs}, indent=2, ensure_ascii=False))
    sys.exit(0 if res and not errs else 2)
