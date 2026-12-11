#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_layers.py — test jednostkowy T1+T2 (karta t_495d1a19).

Fixture: 3 tokeny
  - AAA: 1 silnik, 1 sygnal
  - BBB: 2 silniki, 2 sygnaly
  - CCC: 2 silniki, 4 sygnaly
Sprawdza: grupowanie per token, warstwy, overlap_count, engine_set,
liczenie warstw ze swiec (BB compression + percentyl RSI) oraz
BRak jakiegokolwiek importu klienta LLM w module.
"""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import layers_core as LC   # noqa: E402

NOW = 1_700_000_000_000


def _ctx(engine, tf="1h", variant=None, extra=None):
    d = {
        "engine": engine,
        "tf": tf,
        "has_bos": True,
        "zone_low": 100.0,
        "zone_high": 101.0,
        "sweep": False,
        "unmitigated": True,
        "trend_dir": "UP",
        "dominant_tf": "1d",
        "trend_tf": "4h",
        "divergence": {"bycza": False, "niedzwiedzia": True, "kind": "bearish",
                       "tf": "3h", "source": engine},
        "divergence_by_tf": {"3h": {"bycza": False, "niedzwiedzia": True}},
        "bos_age": 7,
        "rsi_1d": 33.1,
    }
    if variant:
        d["variant"] = variant
    if extra:
        d.update(extra)
    return d


def _sig(id_, token, engine, tf="1h", kind="struktura", ts=None, extra=None):
    return {"id": id_, "ts": ts or NOW, "kind": kind, "source": "engine",
            "token": token, "tf": tf, "direction": "LONG", "stage": 4,
            "score_q": 55, "engine": engine, "ctx": _ctx(engine, tf, extra=extra)}


def _candles(n=120, base=100.0):
    """Proste swiece rosnace (close lekko rosnie), [ts,o,h,l,c,v]."""
    out = []
    for i in range(n):
        c = base + i * 0.5
        out.append([NOW - (n - i) * 3_600_000, c - 0.2, c + 0.4, c - 0.4, c, 100.0])
    return out


FIXTURE = {
    "AAA": [_sig(1, "AAA", "bollinger_confirm", "15m")],
    "BBB": [_sig(2, "BBB", "bollinger_confirm", "1h"),
            _sig(3, "BBB", "ichimoku_rsi", "3h", kind="propozycja")],
    "CCC": [_sig(4, "CCC", "bollinger_confirm", "1h"),
            _sig(5, "CCC", "ichimoku_rsi", "3h", kind="propozycja"),
            _sig(6, "CCC", "ichimoku_rsi", "1d", kind="alert"),
            _sig(7, "CCC", "forward_lilben", "1h", kind="struktura")],
}


class TestT1T2(unittest.TestCase):

    def test_grouping_per_token(self):
        entries = LC.build_triage(FIXTURE, lambda t: {})
        self.assertEqual([e["token"] for e in entries], ["AAA", "BBB", "CCC"])
        self.assertEqual(entries[0]["signal_count"], 1)
        self.assertEqual(entries[1]["signal_count"], 2)
        self.assertEqual(entries[2]["signal_count"], 4)

    def test_overlap_and_engine_set(self):
        entries = {e["token"]: e for e in LC.build_triage(FIXTURE, lambda t: {})}
        self.assertEqual(entries["AAA"]["overlap_count"], 1)
        self.assertEqual(entries["AAA"]["engine_set"], ["bollinger_confirm"])
        self.assertEqual(entries["BBB"]["overlap_count"], 2)
        self.assertEqual(entries["BBB"]["engine_set"], ["bollinger_confirm", "ichimoku_rsi"])
        self.assertEqual(entries["CCC"]["overlap_count"], 3)
        self.assertEqual(entries["CCC"]["engine_set"],
                         ["bollinger_confirm", "forward_lilben", "ichimoku_rsi"])

    def test_layers_present(self):
        entries = {e["token"]: e for e in LC.build_triage(FIXTURE, lambda t: {})}
        names = {lay["layer"] for lay in entries["AAA"]["layers"]}
        for want in (LC.LAYER_STRUCTURE, LC.LAYER_HTF, LC.LAYER_DIVERGENCE,
                     LC.LAYER_FRESHNESS):
            self.assertIn(want, names)
        # warstwy ze swiec wymagaja swiec + obecnosci silnika-wlasciciela:
        # tu brak swiec -> brak warstw BB / percentyl RSI
        self.assertNotIn(LC.LAYER_BB, names)
        self.assertNotIn(LC.LAYER_RSI_PCT, names)

    def test_layers_from_candles(self):
        candles = {"1h": _candles(), "3h": _candles()}
        entries = {e["token"]: e for e in
                   LC.build_triage(FIXTURE, lambda t: candles)}
        cc = entries["CCC"]
        by = {lay["layer"]: lay for lay in cc["layers"]}
        self.assertIn(LC.LAYER_BB, by)
        self.assertIn(LC.LAYER_RSI_PCT, by)
        bb = by[LC.LAYER_BB]["values"][0]["value"]
        self.assertIsNotNone(bb["bandwidth_pctile"])
        self.assertGreaterEqual(bb["bandwidth_pctile"], 0.0)
        self.assertLessEqual(bb["bandwidth_pctile"], 100.0)
        rp = by[LC.LAYER_RSI_PCT]["values"][0]["value"]
        self.assertIsNotNone(rp["rsi"])
        self.assertGreaterEqual(rp["rsi_pctile"], 0.0)
        self.assertLessEqual(rp["rsi_pctile"], 100.0)
        # warstwa z dwoch silnikow (ichimoku_rsi ma 3 sygnaly -> 3 silnika)
        self.assertGreaterEqual(by[LC.LAYER_HTF]["engine_count"], 1)

    def test_structure_and_divergence_values(self):
        entries = {e["token"]: e for e in LC.build_triage(FIXTURE, lambda t: {})}
        lay = {l["layer"]: l for l in entries["AAA"]["layers"]}
        st = lay[LC.LAYER_STRUCTURE]["values"][0]["value"]
        self.assertTrue(st["bos"])
        self.assertTrue(st["poi"])
        self.assertFalse(st["sweep"])
        dv = lay[LC.LAYER_DIVERGENCE]["values"][0]["value"]
        self.assertTrue(dv["niedzwiedzia"])
        self.assertFalse(dv["bycza"])
        fr = lay[LC.LAYER_FRESHNESS]["values"][0]["value"]
        self.assertEqual(fr["bar_age"], 7)

    def test_no_llm_client_import(self):
        """Dowod DoD: modul nie importuje klienta LLM."""
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                "layers_core.py")).read()
        for bad in ("openai", "anthropic", "httpx", "requests", "urllib",
                    "google.generativeai", "litellm", "chat.completions"):
            self.assertNotIn(bad, src, "layers_core.py zawiera %r" % bad)
        import layers_run
        src2 = open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                 "layers_run.py")).read()
        for bad in ("openai", "anthropic", "httpx", "requests", "litellm"):
            self.assertNotIn(bad, src2, "layers_run.py zawiera %r" % bad)
        self.assertIsNone(getattr(layers_run, "LLM", None))

    def test_json_serialisable(self):
        entries = LC.build_triage(FIXTURE, lambda t: {})
        s = LC.dumps(entries)
        back = json.loads(s)
        self.assertEqual(len(back), 3)
        for e in back:
            for key in ("token", "signals", "layers", "overlap_count", "engine_set"):
                self.assertIn(key, e)


if __name__ == "__main__":
    unittest.main(verbosity=2)
