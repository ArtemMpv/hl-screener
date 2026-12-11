"""
stat_setupow.py — skutecznosc setupow po czasie + rozbicie po dywergencji i etapie.

Liczy zwrot forward (1/5/20 barow) w kierunku setupu dla kazdej obserwacji.
Grupuje po: plan_state, div_score (kubelki), stage, role, kierunek, TF.
Zapisuje <OBS_DIR>/stat_setupow.json + latest.txt.

Karta t_3fa56d5e (P1) — sekcja PAPER (na koncu raportu):
  * metryki **PER WIERSZ** (paper_positions) i **PER SETUP** obok siebie,
    kazda z JAWNYM mianownikiem: wiersze != setupy, bo TP1 tworzy dwie
    odnogi (`tp1` = wygrana, `rest` = reszta na BE) na JEDEN setup,
  * `be` z odnogi `rest` NIGDY nie jest liczone jako przegrana (osobny
    kubelek `be`, poza mianownikiem WR),
  * kubełki `rr_entry` (<1,0 / 1,0-1,5 / 1,5-2,0 / >=2,0) z WR i srednim R
    za okno 7 dni + jawny komunikat „za mala proba" do progu 100 setupow.
Wszystko jest ODCZYTEM: ten skrypt nie zmienia logiki wejscia ani rozliczen.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import sqlite3, json, os, time
import numpy as np

DB = os.path.join(DATA_ROOT, "observations", "obs.sqlite")
DATA = DATA_ROOT
OUT_JSON = os.path.join(DATA_ROOT, "observations", "stat_setupow.json")
OUT_TXT = os.path.join(DATA_ROOT, "observations", "stat_setupow_latest.txt")
HORIZONS = (1, 5, 20)


def load(token, tf):
    p = "%s/%s/perp/hyperliquid/%s/data.json" % (DATA, token, tf)
    if not os.path.exists(p):
        return None
    a = np.array(json.load(open(p)), dtype=np.float64)
    return a if len(a) > 50 else None


def idx_of_ts(a, ts_ms):
    i = int(np.searchsorted(a[:, 0], ts_ms, side="left"))
    return i if i < len(a) else None


def fwd_return(a, i, side, h):
    j = i + h
    if j >= len(a) or i >= len(a):
        return None
    c0, c1 = a[i, 4], a[j, 4]
    if c0 <= 0:
        return None
    r = (c1 - c0) / c0 * 100.0
    return r if str(side).upper() == "LONG" else -r


def agg(sub, h):
    v = [r.get("fwd%d" % h) for r in sub if r.get("fwd%d" % h) is not None]
    if len(v) < 5:
        return None
    v = np.array(v, dtype=float)
    return dict(n=int(len(v)), mean=round(float(v.mean()), 2),
                med=round(float(np.median(v)), 2),
                wr=round(float((v > 0).mean() * 100), 1),
                hit1=round(float((v > 1).mean() * 100), 1))


def div_bucket(s):
    if s is None or s == 0:
        return "0"
    if s >= 80:
        return "80+"
    if s >= 60:
        return "60-79"
    if s >= 40:
        return "40-59"
    return "1-39"


# ===========================================================================
# PAPER — metryki per WIERSZ i per SETUP (karta t_3fa56d5e)
#
# Definicje (jedno miejsce prawdy w raporcie):
#   * WIERSZ  = jeden wiersz `paper_positions` (odnoga pozycji),
#   * SETUP   = grupa odnóg jednego zlecenia: `track` + (`ladder_id` dla
#               drabinki LADDER_N>1, inaczej `obs:<obs_id>`). TP1 daje
#               DWA wiersze (leg='tp1' + leg='rest') na JEDEN setup,
#   * ZAMKNIETY wiersz = `closed_ts IS NOT NULL`,
#   * `be`/`be_timeout` to wyjscie PO kosztach, nie przegrana: setup z samym
#     BE laduje w kubelku `be` i NIE wchodzi do mianownika WR setupow,
#   * PF liczony JEDNA definicja co `backend/paperPf.js` (kanon):
#     PF = SUM(pnl_pct>0) / |SUM(pnl_pct<0)| po wierszach zamknietych,
#     bez wagi `size_pct` -> `pf_basis = pnl_pct_net_closed_unweighted`,
#   * R setupu = srednia wazona `size_pct` z `r_multiple` odnóg zamknietych
#     (TP1 polowi pozycji: 0.5*R_tp1 + 0.5*R_rest, nie suma dwoch R).
# ===========================================================================
PAPER_WINDOW_DAYS = 7
SETUP_SAMPLE_MIN = 100          # prog wniosku predykcyjnego o rr_entry
PF_BASIS = "pnl_pct_net_closed_unweighted"
EXIT_ALIASES = {"timeout": "ttl"}
WIN_LABELS = ("tp1", "tp2")
FLAT_LABELS = ("be", "be_timeout")
RR_BUCKETS = (("<1,0", 0.0, 1.0), ("1,0-1,5", 1.0, 1.5),
              ("1,5-2,0", 1.5, 2.0), (">=2,0", 2.0, None))
TRACKS = ("auto", "artem_reviewed")


def _exit_label(exit_reason):
    """Etykieta wyjscia — ta sama normalizacja co `run_observations._exit_label`."""
    lab = str(exit_reason or "").split(";")[0].strip().lower()
    return EXIT_ALIASES.get(lab, lab)


def _show_label(lab):
    """Etykieta do raportu: wiersze OTWARTE maja `exit_reason` = 'OPEN:entry=...'."""
    return "open" if str(lab).startswith("open") else lab


def _setup_id(r):
    """Klucz setupu: track + (ladder_id | obs:<obs_id>)."""
    track = str(r.get("track") or "auto")
    ladder = r.get("ladder_id")
    return "%s:%s" % (track, ladder if ladder else "obs:%s" % r.get("obs_id"))


def _pf(pnls):
    """PF z listy pnl_pct (kanon `paperPf.js`) + skladniki do kontroli."""
    gw = sum(p for p in pnls if p > 0)
    gl = sum(-p for p in pnls if p < 0)
    pf = round(gw / gl, 6) if gl > 0 else None
    return pf, round(gw, 4), round(gl, 4)


def _mean(vals):
    vals = [v for v in vals if v is not None]
    return round(float(sum(vals)) / len(vals), 4) if vals else None


def _num(v):
    try:
        f = float(v)
        return f
    except (TypeError, ValueError):
        return None


def _rr_entry(r):
    """rr_entry setupu: `context_json.rr_entry` (nowe wiersze, karta t_3fa56d5e)
    albo GEOMETRIA z wiersza (historia): |TP-entry| / |entry-risk_sl|.

    Fallback na geometrie jest konieczny: wiersze otwarte przed wdrozeniem
    instrumentacji nie maja `context_json`, a metryka ma byc liczona tak samo
    dla calej proby. `risk_sl` (poziom z planu) jest niezmienny przez zycie
    pozycji — po TP1 `sl` idzie na entry i daloby 0 w mianowniku.
    """
    cj = r.get("context_json")
    if cj:
        try:
            ctx = json.loads(cj) if isinstance(cj, str) else cj
            if isinstance(ctx, dict) and _num(ctx.get("rr_entry")) is not None:
                return _num(ctx.get("rr_entry"))
        except Exception:                                      # noqa: BLE001
            pass
    entry = _num(r.get("entry"))
    sl = _num(r.get("risk_sl"))
    if sl is None:
        sl = _num(r.get("sl"))
    tp = _num(r.get("tp1"))
    if tp is None:
        tp = _num(r.get("tp2"))
    if entry is None or sl is None or tp is None:
        return None
    risk = abs(entry - sl)
    if risk <= 0:
        return None
    return abs(tp - entry) / risk


def _rr_bucket(rr):
    if rr is None:
        return "brak"
    for name, lo, hi in RR_BUCKETS:
        if lo is not None and rr < lo:
            continue
        if hi is not None and rr >= hi:
            continue
        return name
    return ">=2,0"


def _setup_outcome(legs):
    """Wynik setupu (kolejnosc: wygrana -> otwarty -> be -> sl -> ttl po znaku).

    `tp1`/`tp2` rozstrzyga setup NIEZALEZNIE od reszty (BE z `rest` nie jest
    przegrana). Setup z otwarta jeszcze noga jest nierozstrzygniety (poza
    mianownikiem), chyba ze ktoras noga juz dotknela celu.
    """
    labs = [_exit_label(l.get("exit_reason")) for l in legs]
    closed = [l for l in legs if l.get("closed_ts") is not None]
    if "tp2" in labs:
        return "tp2"
    if "tp1" in labs:
        return "tp1"
    if len(closed) < len(legs):
        return "open"
    if labs and all(x in FLAT_LABELS for x in labs):
        return "be"
    if "sl" in labs:
        return "sl"
    w = sum((_num(l.get("pnl_pct")) or 0.0) * (_num(l.get("size_pct")) or 0.0)
            for l in legs)
    return "ttl+" if w > 0 else "ttl-"


def _setup_r(legs):
    """R setupu = srednia wazona `size_pct` z R odnóg zamknietych."""
    num = den = 0.0
    for l in legs:
        if l.get("closed_ts") is None:
            continue
        r = _num(l.get("r_multiple"))
        if r is None:
            continue
        w = _num(l.get("size_pct")) or 0.0
        num += r * w
        den += w
    return round(num / den, 4) if den > 0 else None


def _paper_block(rows):
    """Metryki jednego zbioru wierszy: per WIERSZ i per SETUP, z mianownikami."""
    rows = list(rows)
    closed = [r for r in rows if r.get("closed_ts") is not None]

    # ---- per wiersz ------------------------------------------------------
    wpnl = [(_num(r.get("pnl_pct")) if _num(r.get("pnl_pct")) is not None
             else 0.0) for r in closed]
    w_wins = sum(1 for p in wpnl if p > 0)
    w_pf, w_gw, w_gl = _pf(wpnl)
    by_row = dict(
        rows=len(rows), closed=len(closed), open=len(rows) - len(closed),
        wins=w_wins, losses=sum(1 for p in wpnl if p < 0),
        wr=round(100.0 * w_wins / len(closed), 1) if closed else None,
        avg_r=_mean([_num(r.get("r_multiple")) for r in closed]),
        pf=w_pf, pf_basis=PF_BASIS,
        gross_win_pct=w_gw, gross_loss_pct=w_gl,
        pnl_sum_pct=round(sum(wpnl), 4) if wpnl else None,
    )

    # ---- per setup -------------------------------------------------------
    groups = {}
    for r in rows:
        groups.setdefault(_setup_id(r), []).append(r)
    outcomes, rr_vals, r_vals, setup_rows = {}, [], [], []
    for sid, legs in groups.items():
        oc = _setup_outcome(legs)
        outcomes[oc] = outcomes.get(oc, 0) + 1
        rr = next((x for x in (_rr_entry(l) for l in legs) if x is not None),
                  None)
        sr = _setup_r(legs)
        setup_rows.append(dict(setup_id=sid, outcome=oc, rr_entry=rr,
                               r=sr, legs=len(legs),
                               tokens=sorted({str(l.get("token")) for l in legs})))
        if sr is not None:
            r_vals.append(sr)
    wins_s = outcomes.get("tp1", 0) + outcomes.get("tp2", 0)
    losses_s = outcomes.get("sl", 0) + outcomes.get("ttl-", 0)
    decided = wins_s + losses_s
    by_setup = dict(
        setups=len(groups), decided=decided, wins=wins_s, losses=losses_s,
        open=outcomes.get("open", 0), be=outcomes.get("be", 0),
        ttl_win=outcomes.get("ttl+", 0),
        wr=round(100.0 * wins_s / decided, 1) if decided else None,
        avg_r=_mean(r_vals), outcomes=outcomes,
        outcomes_literal="be i open POZA mianownikiem WR (be nie jest przegrana)",
    )
    return dict(by_row=by_row, by_setup=by_setup, setups=setup_rows,
                rr_entries=rr_vals)


def _print_paper_block(out, label, blk):
    br, bs = blk["by_row"], blk["by_setup"]
    out("\n--- %s ---" % label)
    out("WIERSZE (paper_positions): %d | zamkniete: %d | otwarte: %d"
        % (br["rows"], br["closed"], br["open"]))
    out("SETUPY (track+obs_id/ladder_id): %d | rozstrzygniete: %d"
        " | otwarte: %d | be: %d"
        % (bs["setups"], bs["decided"], bs["open"], bs["be"]))
    if br["closed"] != bs["decided"]:
        out("UWAGA: %d zamknietych WIERSZY != %d rozstrzygnietych SETUPOW —"
            " TP1 tworzy 2 wiersze (tp1+rest) na 1 setup; metryki maja ROZNE"
            " mianowniki i nie wolno ich porownywac wprost."
            % (br["closed"], bs["decided"]))
    out("%-22s %6s %7s %9s %8s" % ("metryka", "N", "WR%", "avgR", "PF"))
    out("%-22s %6d %7s %9s %8s"
        % ("PER WIERSZ (zamkn.)", br["closed"],
           "-" if br["wr"] is None else "%.1f" % br["wr"],
           "-" if br["avg_r"] is None else "%+.3f" % br["avg_r"],
           "-" if br["pf"] is None else "%.4f" % br["pf"]))
    out("%-22s %6d %7s %9s %8s"
        % ("PER SETUP (rozstrz.)", bs["decided"],
           "-" if bs["wr"] is None else "%.1f" % bs["wr"],
           "-" if bs["avg_r"] is None else "%+.3f" % bs["avg_r"], "-"))
    out("  mianownik PF: %s (gw=%.4f gl=%.4f pnl_sum=%s)"
        % (br["pf_basis"], br["gross_win_pct"], br["gross_loss_pct"],
           br["pnl_sum_pct"]))
    oc = bs["outcomes"]
    out("  rozklad wyjsc SETUPOW: " + " ".join(
        "%s=%d" % (k, oc[k]) for k in
        ("tp2", "tp1", "sl", "be", "ttl+", "ttl-", "open") if oc.get(k)))
    out("  %s" % bs["outcomes_literal"])


def _paper_section(out, rows_all, now_ms):
    """Sekcja PAPER: mianowniki, per wiersz/setup, kubełki rr_entry (7 dni)."""
    out("\n" + "=" * 78)
    out("PAPER — PER WIERSZ vs PER SETUP + rr_entry (karta t_3fa56d5e)")
    out("=" * 78)
    blocks = {}
    for tr in TRACKS:
        blocks[tr] = _paper_block(
            [r for r in rows_all if str(r.get("track") or "auto") == tr])
    blocks["all"] = _paper_block(rows_all)

    for tr in ("all",) + TRACKS:
        br = blocks[tr]["by_row"]
        out("\n[tor=%s] wiersze=%d (zamkniete=%d) | setupy=%d (rozstrzygniete=%d,"
            " otwarte=%d, be=%d) | WR wiersze=%s%% | WR setupy=%s%%"
            % (tr, br["rows"], br["closed"], blocks[tr]["by_setup"]["setups"],
               blocks[tr]["by_setup"]["decided"],
               blocks[tr]["by_setup"]["open"], blocks[tr]["by_setup"]["be"],
               "-" if br["wr"] is None else "%.1f" % br["wr"],
               "-" if blocks[tr]["by_setup"]["wr"] is None
               else "%.1f" % blocks[tr]["by_setup"]["wr"]))
        _print_paper_block(out, "szczegoly tor=%s" % tr, blocks[tr])

    # ---- kubełki rr_entry za okno 7 dni --------------------------------
    since = int(now_ms) - PAPER_WINDOW_DAYS * 86400_000
    win_rows = [r for r in rows_all if int(r.get("opened_ts") or 0) >= since]
    blk = _paper_block(win_rows)
    out("\n=== rr_entry — KUBELKI (okno %d dni, mianownik: ROZSTRZYGNIETE setupy) ==="
        % PAPER_WINDOW_DAYS)
    out("wiersze w oknie: %d (zamkniete %d) | setupy: %d (rozstrzygniete %d)"
        % (blk["by_row"]["rows"], blk["by_row"]["closed"],
           blk["by_setup"]["setups"], blk["by_setup"]["decided"]))
    buckets = {name: [] for name, _lo, _hi in RR_BUCKETS}
    buckets["brak"] = []
    for s in blk["setups"]:
        buckets[_rr_bucket(s["rr_entry"])].append(s)
    out("%-10s %8s %8s %7s %9s %6s" % ("rr_entry", "setupy", "rozstrz.",
                                       "WR%", "avgR", "PF"))
    sample = {}
    for name, _lo, _hi in RR_BUCKETS:
        sub = buckets[name]
        dec = [s for s in sub if s["outcome"] in
               ("tp1", "tp2", "sl", "ttl+", "ttl-")]
        w = sum(1 for s in dec if s["outcome"] in ("tp1", "tp2", "ttl+"))
        pf, _gw, _gl = _pf([s["r"] for s in dec if s["r"] is not None])
        sample[name] = dict(setups=len(sub), decided=len(dec),
                            wr=round(100.0 * w / len(dec), 1) if dec else None,
                            avg_r=_mean([s["r"] for s in dec]))
        out("%-10s %8d %8d %7s %9s %6s"
            % (name, len(sub), len(dec),
               "-" if not dec else "%.1f" % (100.0 * w / len(dec)),
               "-" if sample[name]["avg_r"] is None
               else "%+.3f" % sample[name]["avg_r"],
               "-" if pf is None else "%.2f" % pf))
    if buckets["brak"]:
        out("brak geometrii (nie da sie policzyc rr_entry): %d setupow"
            % len(buckets["brak"]))
    out("  (Rsetup = srednia wazona size_pct z R odnóg; PF tu liczony z R setupow)")

    # ---- werdykt probkowy ----------------------------------------------
    out("\n--- rr_entry: czy metryka ma wartosc predykcyjna ---")
    for scope, cnt, extra in (
            ("okno %d dni" % PAPER_WINDOW_DAYS, blk["by_setup"]["decided"], ""),
            ("cala historia", blocks["all"]["by_setup"]["decided"], "")):
        if cnt < SETUP_SAMPLE_MIN:
            out("  %-14s rozstrzygniete setupy=%d < %d -> ZA MALA PROBA,"
                " wniosek o bramce RR ODLOZONY (prog: %d setupow)"
                % (scope, cnt, SETUP_SAMPLE_MIN, SETUP_SAMPLE_MIN))
            continue
        hi = [s for s in (blk["setups"] if scope.startswith("okno")
                          else blocks["all"]["setups"])
              if (s["rr_entry"] or 0) >= 2.0
              and s["outcome"] in ("tp1", "tp2", "sl", "ttl+", "ttl-")]
        rest = [s for s in (blk["setups"] if scope.startswith("okno")
                            else blocks["all"]["setups"])
                if (s["rr_entry"] or 0) < 2.0
                and s["outcome"] in ("tp1", "tp2", "sl", "ttl+", "ttl-")]
        def _wr(sub):
            if not sub:
                return None
            return 100.0 * sum(1 for s in sub
                               if s["outcome"] in ("tp1", "tp2", "ttl+")) \
                / len(sub)
        a, b = _wr(hi), _wr(rest)
        if a is None or b is None:
            out("  %-14s rozstrzygniete=%d, ale jeden z podzbiorow jest pusty"
                " (rr>=2,0: %d, rr<2,0: %d) -> BRAK WNIOSKU"
                % (scope, cnt, len(hi), len(rest)))
            continue
        d = a - b
        verdict = ("PROPOZYCJA DLA PM: rr_entry>=2,0 ma WR lepszy o %+.1f pp"
                   " (> +5 pp) — decyzja o bramce nalezy do Billa, nie do automatu"
                   % d) if d > 5 else \
                  ("ZAMKNIETE JAKO ZMIERZONE I NIEISTOTNE: delta %+.1f pp"
                   " (<= +5 pp)" % d)
        out("  %-14s N=%d | rr>=2,0: N=%d WR=%.1f%% | rr<2,0: N=%d WR=%.1f%%"
            " | delta=%+.1f pp -> %s"
            % (scope, cnt, len(hi), a, len(rest), b, d, verdict))
    return dict(blocks={k: dict(by_row=v["by_row"], by_setup=v["by_setup"])
                        for k, v in blocks.items()},
                rr_buckets=sample, window_days=PAPER_WINDOW_DAYS,
                window_setups=blk["by_setup"]["setups"],
                window_decided=blk["by_setup"]["decided"],
                sample_threshold=SETUP_SAMPLE_MIN)


def _paper_load(con):
    """Wiersze paper_positions (dict) — bez zmian w bazie, sam odczyt."""
    try:
        cols = {r[1] for r in con.execute("PRAGMA table_info(paper_positions)")}
    except Exception:                                          # noqa: BLE001
        return []
    if not cols:
        return []
    con.row_factory = sqlite3.Row
    return [dict(r) for r in con.execute(
        "SELECT * FROM paper_positions ORDER BY id")]


def main():
    con = sqlite3.connect(DB)
    rows = list(con.execute("""select id, ts, token, tf, direction, stage, context_json
                               from observations"""))
    cache, recs = {}, []
    for oid, ts, tok, tf, side, stage, cj in rows:
        k = (tok, tf)
        if k not in cache:
            cache[k] = load(tok, tf)
        a = cache[k]
        if a is None:
            continue
        i = idx_of_ts(a, ts)
        if i is None:
            continue
        try:
            d = json.loads(cj or "{}")
        except Exception:
            d = {}
        rec = dict(id=oid, token=tok, tf=tf, side=side, stage=stage,
                   plan_state=d.get("plan_state"), div=div_bucket(d.get("div_score")),
                   div_raw=d.get("div_score"), role=d.get("role"), ts=ts)
        for h in HORIZONS:
            rec["fwd%d" % h] = fwd_return(a, i, side, h)
        recs.append(rec)

    lines = []

    def out(s=""):
        lines.append(s)
        print(s)

    out("=== STATYSTYKI SETUPOW (%s) ===" % time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime()))
    out("obserwacji: %d | z forward: %d" % (len(rows), len(recs)))

    groups = {
        "plan_state": lambda r: r["plan_state"] or "None",
        "div_score": lambda r: r["div"],
        "stage": lambda r: "stage %s" % r["stage"],
        "role": lambda r: r["role"] if r["role"] is not None else "None",
        "kierunek": lambda r: r["side"],
        "tf": lambda r: r["tf"],
    }

    result = {}
    for gname, keyf in groups.items():
        out("\n--- wg %s (h=1/5/20) ---" % gname)
        out("%-16s %-3s %6s %8s %8s %7s %7s" % (gname, "h", "N", "mean", "med", "WR%", ">1%"))
        keys = sorted({str(keyf(r)) for r in recs})
        result[gname] = {}
        for k in keys:
            sub = [r for r in recs if str(keyf(r)) == k]
            result[gname][k] = {}
            for h in HORIZONS:
                s = agg(sub, h)
                if not s:
                    continue
                result[gname][k]["h%d" % h] = s
                out("%-16s %-3d %6d %8.2f %8.2f %7.1f %7.1f"
                    % (k, h, s["n"], s["mean"], s["med"], s["wr"], s["hit1"]))

    out("\n=== CZY ODRZUCENIE BYLO SLUSZNE (h=20) ===")
    for name, sel in (("NIEAKTUALNE", lambda r: r["plan_state"] == "NIEAKTUALNE"),
                      ("CZEKA+GOTOWE", lambda r: r["plan_state"] in ("CZEKA", "GOTOWE"))):
        s = agg([r for r in recs if sel(r)], 20)
        if s:
            out("  %-14s N=%-4d mean=%+6.2f%% med=%+6.2f%% WR=%.1f%% >1%%=%.1f%%"
                % (name, s["n"], s["mean"], s["med"], s["wr"], s["hit1"]))

    # Karta t_3fa56d5e: sekcja PAPER (odczyt paper_positions, zero zapisow).
    result["paper"] = _paper_section(out, _paper_load(con), int(time.time() * 1000))

    json.dump(dict(records=recs, agg=result), open(OUT_JSON, "w"))
    open(OUT_TXT, "w").write("\n".join(lines))
    out("\nzapisano: %s + %s" % (OUT_JSON, OUT_TXT))


if __name__ == "__main__":
    main()
