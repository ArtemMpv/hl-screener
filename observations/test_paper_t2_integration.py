#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_paper_t2_integration.py — testy INTEGRACYJNE paper T2 na KOPII bazy.

Karta t_fa2250f4 (decyzja PAPER-T2 z 30.11.2026, kryteria A1/A2/A3/A6/A9).
Testy dzialaja na KOPII `obs.sqlite` — zrodlo jest otwierane tylko do
skopiowania, na koncu sprawdzamy, ze jego suma kontrolna sie nie zmienila.
Swiece sa syntetyczne (wymuszona aktywacja -> wypelnienie), bo prawdziwe
wypelnienie to zdarzenie rynkowe — na produkcji NIE fabrykujemy fillu.

Uruchomienie (kopie robi test sam):
  OBS_DB_COPY=/sciezka/do/obs.sqlite python3 test_paper_t2_integration.py -v
  # domyslnie <OBS_DIR>/obs.sqlite (VPS); lokalnie:
  OBS_DB_COPY=./data/obs_copy.sqlite python3 test_paper_t2_integration.py -v
Bez dostepnej kopii testy sa POMIJANE (skip), nie czerwone.
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import observations_db as ODB        # noqa: E402
import run_observations as RO        # noqa: E402

SRC_DB = os.environ.get("OBS_DB_COPY", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
H = 3600_000


def _md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _copy_db(src, dst):
    shutil.copyfile(src, dst)
    for suf in ("-wal", "-shm"):
        if os.path.exists(src + suf):
            shutil.copyfile(src + suf, dst + suf)


class TestPaperT2Integration(unittest.TestCase):
    """Realny `obs.sqlite` -> dokladnie 1 pozycja dla T2 z kompletem planu."""

    @classmethod
    def setUpClass(cls):
        if not os.path.exists(SRC_DB):
            raise unittest.SkipTest("brak kopii bazy: %s" % SRC_DB)

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="paper_t2_int_")
        src_md5 = _md5(SRC_DB)
        self.src_md5 = src_md5
        self.path = os.path.join(self.tmp, "obs.sqlite")
        _copy_db(SRC_DB, self.path)
        self.con = ODB.open_db(self.path)
        RO.paper_init(self.con)
        self.n_pos_before = self.con.execute(
            "SELECT COUNT(*) FROM paper_positions").fetchone()[0]
        self.logs = []
        self._log = RO.log
        RO.log = self.logs.append

    def tearDown(self):
        RO.log = self._log
        self.con.close()
        # baza ZRODLOWA musi byc nietknieta
        self.assertEqual(_md5(SRC_DB), self.src_md5,
                         "test nie moze zmienic zrodlowej bazy")
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ------------------------------------------------------------------ helpers
    def _t2_rows(self):
        rows = self.con.execute(
            "SELECT id, ts, token, tf, direction, context_json FROM observations"
            " WHERE kind='alert'"
            "   AND json_extract(context_json,'$.tier')='T2'").fetchall()
        out = []
        for r in rows:
            ctx = r["context_json"]
            if isinstance(ctx, str):
                try:
                    ctx = json.loads(ctx)
                except ValueError:
                    ctx = {}
            out.append((dict(r), ctx or {}))
        return out

    def _gates(self, ctx, side):
        """Te same bramki co paper_open, zeby wybrac wiersz, ktory MA przejsc."""
        plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}
        if not plan or str(plan.get("state") or "") != "WAIT":
            return None
        if str(ctx.get("plan_state") or "").upper() == "SUPERSEDED":
            return None
        lv = RO._paper_levels(ctx)
        if lv["entry_src"] != "v2" or lv["sl"] is None or lv["trigger"] is None:
            return None
        tp = lv["tp1"] if lv["tp1"] is not None else lv["tp2"]
        if tp is None or not RO._paper_geom_ok(side, lv["entry"], lv["sl"], tp):
            return None
        rr = RO._paper_rr_entry(lv["entry"], lv["sl"], tp)
        if rr is None or rr < RO.PAPER_MIN_RR_ENTRY:
            return None
        return lv, rr

    def _pick_real_t2(self):
        """(row, lv, rr) pierwszego realnego T2 przechodzacego bramki."""
        for r, ctx in self._t2_rows():
            side = str(r["direction"] or "").upper()
            g = self._gates(ctx, side)
            if g:
                return r, g[0], g[1]
        return None, None, None

    def _fill_bars(self, side, lv, plan_ts, tf_step=H):
        """Swiece: bar0 spokojny, bar1 AKTYWACJA, bar2 WYPELNIENIE (poziom V2).

        LONG : high >= trigger (bar1), potem low <= entry (bar2),
        SHORT: low  <= trigger (bar1), potem high >= entry (bar2).
        """
        e, t = float(lv["entry"]), float(lv["trigger"])
        lg = side == "LONG"
        mid = (e + t) / 2.0
        if lg:
            bar0 = [plan_ts, mid, mid, mid - abs(e - t) * 0.1, mid]
            bar1 = [plan_ts + tf_step, mid, t + abs(e - t) * 0.5,
                    mid, t + abs(e - t) * 0.2]          # aktywacja, bez fillu
            bar2 = [plan_ts + 2 * tf_step, t, e + abs(e - t) * 0.5,
                    e - abs(e - t) * 0.5, e]            # fill po entry
        else:
            bar0 = [plan_ts, mid, mid + abs(e - t) * 0.1, mid, mid]
            bar1 = [plan_ts + tf_step, mid, mid,
                    t - abs(e - t) * 0.5, t - abs(e - t) * 0.2]
            bar2 = [plan_ts + 2 * tf_step, t, e + abs(e - t) * 0.5,
                    e - abs(e - t) * 0.5, e]
        return [bar0, bar1, bar2]

    def _bars_fn(self, token, tf, bars):
        """Swiece tylko dla wskazanej pary (token, tf) — reszta bez danych."""
        def fn(t, f, since_ms):
            if (t, f) != (token, tf):
                return []
            return [b for b in bars if b[0] >= since_ms]
        return fn

    def _open(self, bars_fn, now):
        return RO.paper_open(self.con, now, limit=None, bars_fn=bars_fn,
                             funding={})

    # -------------------------------------------------------------- A1/A2
    def test_a1_realny_t2_otwiera_dokladnie_jedna_pozycje(self):
        r, lv, rr = self._pick_real_t2()
        if r is None or lv is None:
            self.skipTest("brak realnego T2 z kompletem poziomow po bramkach")
        plan = (r["context_json"] if isinstance(r["context_json"], dict)
                else json.loads(r["context_json"]))["plan"]
        plan_ts = int(plan.get("plan_ts") or r["ts"])
        bars = self._fill_bars(str(r["direction"]).upper(), lv, plan_ts)
        now = plan_ts + 3 * H
        out = self._open(self._bars_fn(r["token"], r["tf"], bars), now)

        self.assertEqual(out["opened"], 1, out)
        rows = self.con.execute(
            "SELECT * FROM paper_positions WHERE obs_id=?", (r["id"],)).fetchall()
        self.assertEqual(len(rows), 1, "dokladnie 1 wiersz dla obs_id")
        p = rows[0]
        # A2: poziom wejscia = poziom planu (V2), nie close/trigger
        self.assertAlmostEqual(float(p["entry"]), float(lv["entry"]))
        self.assertAlmostEqual(float(p["sl"]), float(lv["sl"]))
        if lv["tp1"] is not None:
            self.assertAlmostEqual(float(p["tp1"]), float(lv["tp1"]))
        if lv["tp2"] is not None:
            self.assertAlmostEqual(float(p["tp2"]), float(lv["tp2"]))
        # opened_ts = bar WYPELNIENIA (bar2), nie ts obserwacji
        self.assertEqual(int(p["opened_ts"]), int(bars[2][0]))
        self.assertIn("entry=v2", p["exit_reason"])
        self.assertIn("act=%d" % int(bars[1][0]), p["exit_reason"])
        # A8: brak look-aheadu
        self.assertGreaterEqual(int(p["opened_ts"]), int(r["ts"]))
        self.assertGreaterEqual(int(p["opened_ts"]), plan_ts)
        # cale otwarcie: tylko ten jeden wiersz
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions").fetchone()[0],
            self.n_pos_before + 1)
        self.assertGreaterEqual(float(rr or 0.0), RO.PAPER_MIN_RR_ENTRY)

    # -------------------------------------------------------------- A6
    def test_a6_realny_rozjazd_plan_rr_vs_geometria_odrzucony(self):
        """Wiersz z `plan.rr >= 2` i geometria < 2 (lilben_limit) -> 0 pozycji."""
        hit = None
        for r, ctx in self._t2_rows():
            plan = ctx.get("plan") if isinstance(ctx.get("plan"), dict) else {}
            side = str(r["direction"] or "").upper()
            lv = RO._paper_levels(ctx)
            tp = lv["tp1"] if lv["tp1"] is not None else lv["tp2"]
            if lv["entry"] is None or lv["sl"] is None or tp is None:
                continue
            rr_geom = RO._paper_rr_entry(lv["entry"], lv["sl"], tp)
            rr_plan = plan.get("rr")
            if rr_geom is None or rr_plan is None:
                continue
            if rr_plan >= RO.PAPER_MIN_RR_ENTRY and rr_geom < RO.PAPER_MIN_RR_ENTRY:
                hit = (r, lv, rr_geom, rr_plan, side)
                break
        if hit is None:
            self.skipTest("brak wiersza z rozjazdem plan.rr vs geometria")
        r, lv, rr_geom, rr_plan, side = hit
        plan = (r["context_json"] if isinstance(r["context_json"], dict)
                else json.loads(r["context_json"]))["plan"]
        plan_ts = int(plan.get("plan_ts") or r["ts"])
        bars = self._fill_bars(side, lv, plan_ts)
        out = self._open(self._bars_fn(r["token"], r["tf"], bars),
                         plan_ts + 3 * H)
        self.assertEqual(out["opened"], 0, out)
        why = "rr<2.0 (rr_entry=%.2f)" % rr_geom
        # powod wystepuje w lejku (moga go dzielic inne realne wiersze)
        self.assertGreaterEqual(out["reasons"].get(why, 0), 1, out)
        self.assertLess(rr_geom, rr_plan)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions WHERE obs_id=?",
            (r["id"],)).fetchone()[0], 0)

    # -------------------------------------------------------------- A3
    def test_a3_niekompletny_plan_i_inne_rodzaje_nie_otwieraja(self):
        """Seedy na kopii bazy: niekompletny plan / brak planu / inny rodzaj."""
        base = self.con.execute(
            "SELECT token, tf, direction, ts, context_json FROM observations"
            " WHERE kind='alert'"
            "   AND json_extract(context_json,'$.tier')='T2'"
            "   AND json_extract(context_json,'$.plan.entry') IS NOT NULL"
            " LIMIT 1").fetchone()
        if base is None:
            self.skipTest("brak wiersza bazowego do zbudowania seedow")
        ctx0 = base["context_json"]
        ctx0 = json.loads(ctx0) if isinstance(ctx0, str) else dict(ctx0)
        plan0 = dict(ctx0["plan"])
        ts = int(base["ts"])

        def seed(token, ctx, kind="alert", tier="T2", direction=None):
            c = json.loads(json.dumps(ctx))
            c["tier"] = tier
            return ODB.insert_observation(self.con, dict(
                ts=ts, kind=kind, source="engine", token=token,
                tf=base["tf"], direction=direction or base["direction"],
                stage=6, score_q=70, context=c))

        # (a) sam entry (bez sl)
        pa = dict(plan0)
        pa.pop("sl", None)
        seed("SEED_A", {"tier": "T2", "plan_state": "CZEKA", "plan": pa})
        # (b) bez TP
        pb = dict(plan0)
        pb.pop("tp1", None)
        pb.pop("tp2", None)
        seed("SEED_B", {"tier": "T2", "plan_state": "CZEKA", "plan": pb})
        # (c) brak planu
        seed("SEED_C", {"tier": "T2", "plan_state": "CZEKA"})
        # (d) plan nie czeka na aktywacje
        pd = dict(plan0)
        pd["state"] = "GOTOWE"
        seed("SEED_D", {"tier": "T2", "plan_state": "GOTOWE", "plan": pd})
        # (e) archiwum C1
        seed("SEED_E", {"tier": "T2", "plan_state": "SUPERSEDED",
                        "plan": dict(plan0)})
        # (f) inny rodzaj niz alert (propozycja) i inny tier niz T2
        seed("SEED_F", dict(ctx0), kind="propozycja")
        seed("SEED_G", dict(ctx0), tier="T1")
        seed("SEED_H", dict(ctx0), kind="struktura")

        out = self._open(lambda t, f, s: [], ts + 3 * H)
        self.assertEqual(out["opened"], 0, out)
        # kazdy seed ma INNY powod (liczniki moga byc >1 przez realne wiersze)
        for why in ("brak sl", "brak tp", "brak planu",
                    "plan nieaktywny (state=GOTOWE)"):
            self.assertGreaterEqual(out["reasons"].get(why, 0), 1, out)
        self.assertEqual(out["superseded"], 1, out)
        seeded = [r[0] for r in self.con.execute(
            "SELECT obs_id FROM paper_positions")]
        for tok in ("SEED_A", "SEED_B", "SEED_C", "SEED_D", "SEED_E",
                    "SEED_F", "SEED_G", "SEED_H"):
            oid = self.con.execute(
                "SELECT id FROM observations WHERE token=?", (tok,)).fetchone()
            if oid is not None:
                self.assertNotIn(oid[0], seeded, "seed %s nie moze otworzyc" % tok)

    # -------------------------------------------------------------- A9
    def test_a9_dwa_przebiegi_bez_duplikatu(self):
        r, lv, _rr = self._pick_real_t2()
        if r is None or lv is None:
            self.skipTest("brak realnego T2 z kompletem poziomow po bramkach")
        plan = (r["context_json"] if isinstance(r["context_json"], dict)
                else json.loads(r["context_json"]))["plan"]
        plan_ts = int(plan.get("plan_ts") or r["ts"])
        bars = self._fill_bars(str(r["direction"]).upper(), lv, plan_ts)
        fn = self._bars_fn(r["token"], r["tf"], bars)
        now = plan_ts + 3 * H
        out1 = self._open(fn, now)
        out2 = self._open(fn, now + H)
        self.assertEqual(out1["opened"], 1, out1)
        self.assertEqual(out2["opened"], 0, out2)
        self.assertEqual(self.con.execute(
            "SELECT COUNT(*) FROM paper_positions WHERE obs_id=?",
            (r["id"],)).fetchone()[0], 1)

    # ------------------------------------------------------- lejek (A10)
    def test_a10_lejek_ma_rozroznialne_powody(self):
        out = self._open(lambda t, f, s: [], 1796038800000)
        self.assertEqual(out["opened"], 0, out)
        self.assertGreaterEqual(out["t2_candidates"], 1)
        self.assertTrue(out["reasons"], "lejek musi podac powody pominięcia")
        joined = "\n".join(self.logs)
        self.assertIn("paper: T2=", joined)
        self.assertIn("superseded=", joined)


if __name__ == "__main__":
    unittest.main(verbosity=2)
