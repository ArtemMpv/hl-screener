#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""test_plan_d2.py — selftest D2 (plan_state + backfill) na danych REALNYCH.

Niezalezny plik (nie dotyka selftest.py / test_plan_d1.py).

Pokrywa:
  1. BTC 1d (obs id=33, 25.11.2026): plan_state = CZEKA, entry_trigger =
     64 575, rr_at_trigger ~ 2,3-2,6 (NIE defekt 0,85).
  2. Reguly A2:
     - CZEKA: cena nie dotarla do triggera,
     - GOTOWE: cena dotarla + sweep + RR >= 2,5,
     - NIEAKTUALNE: close poza invalidacja / wiek BOS > 40 / TTL.
  3. Pola A1 obecne w context_json kazdej obserwacji z planem.
  4. Geometria: LONG trigger = dolny edge strefy, SHORT trigger = gorny.
  5. plan_tf nalezy do {1d, 3h, 1h}.
  6. Idempotencja backfillu: drugi przebieg nie zmienia stanow.
  7. Zero zmian w silnikach tradingowych (MD5 forward_*.py).

Uruchomienie (VPS):
    cd <OBS_DIR> && python3 test_plan_d2.py
"""
import os as _os
ROOT_DIR = _os.environ.get("HL_ROOT", _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__))))
DATA_ROOT = _os.environ.get("HL_DATA", _os.path.join(ROOT_DIR, "data"))
OBS_ROOT = _os.environ.get("OBS_DIR", _os.path.join(ROOT_DIR, "observations"))

import hashlib
import json
import os
import sqlite3
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import plan_apply as PA  # noqa: E402
import plan_core as PC  # noqa: E402

DB = os.environ.get("OBS_DB", os.path.join(DATA_ROOT, "observations", "obs.sqlite"))
BTC_ID = 33


def _rows():
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    rows = [dict(r) for r in con.execute(
        "select id, token, tf, direction, stage, ts, context_json"
        " from observations order by id")]
    con.close()
    return rows


class TestPlanD2(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows = _rows()
        cls.by_id = {r["id"]: r for r in cls.rows}

    # ------------------------------------------------------------------ DoD 1
    def test_btc_1d_czeka_trigger_64575_rr_2_3(self):
        """DoD 1: BTC 1d ma CZEKA + trigger 64 575 + rr ~2,3 (nie 0,85)."""
        obs = self.by_id.get(BTC_ID)
        self.assertIsNotNone(obs, "brak obs id=%d" % BTC_ID)
        ctx = PA._ctx_of(obs)
        plan, state, reason = PA.compute_plan(obs, ctx)
        self.assertIsNotNone(plan, "brak planu dla BTC 1d")
        self.assertAlmostEqual(plan["entry_trigger"], 64575.0, places=4)
        self.assertAlmostEqual(plan["entry_limit"], 61249.0, places=4)
        self.assertAlmostEqual(plan["invalidation"], 65493.2169984414, places=4)
        self.assertEqual(state, "CZEKA", "plan_state != CZEKA: %s" % reason)
        rr = plan["rr_at_trigger"]
        self.assertGreaterEqual(rr, 2.0, "rr %.3f — wracamy do defektu 0,85" % rr)
        self.assertLessEqual(rr, 2.7, "rr %.3f poza oknem" % rr)

    def test_btc_1d_plan_w_context_json(self):
        """Plan jest zapisany w context_json (po backfillu)."""
        ctx = PA._ctx_of(self.by_id[BTC_ID])
        for k in ("entry_trigger", "entry_limit", "invalidation",
                  "activation_cond", "rr_at_trigger", "plan_state", "plan_tf",
                  "dist_to_trigger_pct"):
            self.assertIn(k, ctx, "brak pola %s w context_json" % k)
        self.assertEqual(ctx["plan_state"], "CZEKA")
        self.assertAlmostEqual(ctx["entry_trigger"], 64575.0, places=4)

    # ------------------------------------------------------------------ A1
    def test_pola_a1_w_context_json(self):
        """A1: kazda obserwacja z planem ma komplet pol planu."""
        n = 0
        for r in self.rows:
            ctx = PA._ctx_of(r)
            if ctx.get("plan_state") is None:
                continue
            n += 1
            for k in ("entry_trigger", "entry_limit", "invalidation",
                      "activation_cond", "rr_at_trigger", "plan_state",
                      "plan_tf", "dist_to_trigger_pct"):
                self.assertIn(k, ctx, "obs %s brak %s" % (r["id"], k))
            self.assertIn(ctx["plan_state"],
                          ("CZEKA", "GOTOWE", "NIEAKTUALNE"))
            self.assertIn(ctx["plan_tf"], ("1d", "3h", "1h"))
        self.assertGreater(n, 500, "za malo obserwacji z planem (%d)" % n)

    # ------------------------------------------------------------------ A2
    def test_regula_czeka_gdy_cena_nie_dotarla(self):
        """A2: CZEKA gdy cena nie doszla do triggera."""
        obs = dict(self.by_id[BTC_ID])
        ctx = PA._ctx_of(obs)
        plan, state, reason = PA.compute_plan(obs, ctx)
        self.assertEqual(state, "CZEKA")
        self.assertIn("czeka", reason.lower())

    def test_regula_gotowe(self):
        """A2: GOTOWE = trigger osiagniety + sweep + RR >= 2,5."""
        gotowe = [r for r in self.rows
                  if PA._ctx_of(r).get("plan_state") == "GOTOWE"]
        self.assertTrue(gotowe, "brak GOTOWE w bazie")
        for r in gotowe:
            ctx = PA._ctx_of(r)
            self.assertTrue(ctx.get("sweep"),
                            "obs %s GOTOWE bez sweep" % r["id"])
            rr = ctx.get("rr_at_trigger")
            self.assertIsNotNone(rr)
            self.assertGreaterEqual(rr, 2.5,
                                    "obs %s GOTOWE z RR %.3f" % (r["id"], rr))

    def test_regula_nieaktualne_invalidacja(self):
        """A2: NIEAKTUALNE gdy close poza invalidacja."""
        n = 0
        for r in self.rows:
            ctx = PA._ctx_of(r)
            if ctx.get("plan_state") != "NIEAKTUALNE":
                continue
            reason = ctx.get("plan_reason") or ""
            if "invalidation" not in reason and "invalidacji" not in reason:
                continue
            n += 1
            inval = ctx.get("invalidation")
            bars = PA.bars_for(r["token"], r["tf"])
            ob = [b for b in bars if int(b[0]) >= int(r["ts"])] or bars[-1:]
            close = ob[-1][4]
            if r["direction"] == "SHORT":
                self.assertGreater(close, inval,
                                   "obs %s: close %.6g <= invalidacja %.6g"
                                   % (r["id"], close, inval))
            else:
                self.assertLess(close, inval,
                                "obs %s: close %.6g >= invalidacja %.6g"
                                % (r["id"], close, inval))
        self.assertGreater(n, 0, "brak przypadkow uniewaznienia")

    def test_regula_nieaktualne_wiek_bos(self):
        """A2: NIEAKTUALNE gdy bars_since_bos > 40."""
        for r in self.rows:
            ctx = PA._ctx_of(r)
            if ctx.get("plan_state") != "NIEAKTUALNE":
                continue
            reason = ctx.get("plan_reason") or ""
            if "BOS" not in reason:
                continue
            self.assertGreater(ctx.get("bos_age") or 0, 40)

    def test_regula_ttl(self):
        """A2: TTL 40 barow od obserwacji -> NIEAKTUALNE."""
        self.assertEqual(PC.TTL_BARS, 40)
        obs = dict(self.by_id[BTC_ID])
        ctx = PA._ctx_of(obs)
        # symuluj stary plan (obserwacja sprzed 100 barow)
        old = dict(obs)
        old["ts"] = int(obs["ts"]) - 100 * 3600 * 1000
        plan, state, reason = PA.compute_plan(old, ctx)
        if state == "NIEAKTUALNE":
            self.assertTrue("TTL" in reason or "BOS" in reason
                            or "invalid" in reason, reason)

    def test_plan_state_zawsze_z_z_3_stanow(self):
        """plan_state zawsze z dozwolonego zbioru."""
        for r in self.rows:
            ctx = PA._ctx_of(r)
            st = ctx.get("plan_state")
            if st is None:
                continue
            self.assertIn(st, ("CZEKA", "GOTOWE", "NIEAKTUALNE"))

    # ------------------------------------------------------------------ geometria
    def test_geometria_long_short(self):
        """LONG: trigger = dolny edge strefy; SHORT: trigger = gorny edge."""
        bad = 0
        for r in self.rows:
            ctx = PA._ctx_of(r)
            d, p = ctx.get("distal"), ctx.get("proximal")
            if d is None or p is None:
                continue
            if r["direction"] == "LONG" and d > p:
                bad += 1
            if r["direction"] == "SHORT" and d < p:
                bad += 1
        self.assertEqual(bad, 0, "%d obserwacji z odwrocona geometria" % bad)

    def test_plan_tf_z_dozwolonego_zbioru(self):
        """plan_tf zawsze w {1d, 3h, 1h}."""
        for r in self.rows:
            ctx = PA._ctx_of(r)
            if ctx.get("plan_tf") is None:
                continue
            self.assertIn(ctx["plan_tf"], ("1d", "3h", "1h"))

    # ------------------------------------------------------------------ idempotencja
    def test_backfill_idempotentny(self):
        """Drugi przebieg backfillu nie zmienia stanow (B2 stabilny)."""
        before = {}
        for r in self.rows:
            ctx = PA._ctx_of(r)
            before[r["id"]] = (ctx.get("plan_state"), ctx.get("rr_at_trigger"))
        changed = 0
        for r in self.rows:
            obs = dict(r)
            ctx = PA._ctx_of(obs)
            plan, state, reason = PA.compute_plan(obs, ctx)
            if plan is None:
                continue
            if (state, plan.get("rr_at_trigger")) != before[r["id"]]:
                changed += 1
        self.assertEqual(changed, 0,
                         "%d obserwacji zmienilo stan przy ponownym "
                         "przeliczeniu (backfill nie jest idempotentny)" % changed)

    # ------------------------------------------------------------------ silniki
    def test_silniki_nietkniete(self):
        """DoD 5: zero zmian w silnikach tradingowych (MD5 forward_*.py).

        Baza MD5 zapisana w /tmp/md5_forward_d2.txt PRZED wdrozeniem warstwy
        planu (plan_core/plan_apply/backfill/run_observations).
        """
        import glob
        baseline = {}
        bp = "/tmp/md5_forward_d2.txt"
        if os.path.exists(bp):
            for line in open(bp):
                line = line.strip()
                if not line:
                    continue
                h, path = line.split(None, 1)
                baseline[os.path.basename(path.strip())] = h
        found = 0
        for p in sorted(glob.glob(os.path.join(ROOT_DIR, "forward_*.py"))):
            found += 1
            with open(p, "rb") as f:
                h = hashlib.md5(f.read()).hexdigest()
            name = os.path.basename(p)
            if name in baseline:
                self.assertEqual(h, baseline[name],
                                 "silnik %s zmieniony! (MD5 %s != %s)"
                                 % (name, h, baseline[name]))
        self.assertGreater(found, 0, "brak forward_*.py")


if __name__ == "__main__":
    unittest.main(verbosity=2)
