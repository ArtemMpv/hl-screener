#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
triage_t3_llm.py — transport LLM dla etapu T3.

Dwa transporty:
  * hermes_cli — lokalny Hermes CLI (`hermes -z <prompt> -m <model>`),
    działa na maszynie z zalogowanym providerem (MiniMax OAuth).
  * openai_http — endpoint OpenAI-compatible (klucz w env: OPENAI_API_KEY /
    LLM_API_KEY + LLM_BASE_URL). Na VPS-ie klucz w konfigu/ENV.

ZASADA: do LLM idzie TYLKO payload z `triage_t3.llm_payload()` (cechy + zestaw
sygnalow). Swiece/OHLC/tp/sl nie sa w payloadzie — pilnuje tego
`triage_t3.assert_no_candles`.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from typing import Any, Dict, Optional

HERMES_BIN = os.environ.get("HERMES_BIN", "hermes")


def _extract_json(text: str) -> Optional[Dict[str, Any]]:
    t = (text or "").strip()
    if not t:
        return None
    start = t.find("{")
    end = t.rfind("}")
    if start < 0 or end <= start:
        return None
    raw = t[start:end + 1]
    for cand in (raw, raw.replace("\n", " ")):
        try:
            d = json.loads(cand)
            if isinstance(d, dict):
                return d
        except Exception:
            continue
    return None


def hermes_cli_transport(model: str = "minimax/MiniMax-M2.7", timeout_s: int = 120,
                         binary: str = HERMES_BIN):
    """Zwraca callable(payload) -> werdykt (dict) albo None przy bledzie."""

    def _call(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        prompt = (
            "Jesteś asystentem triage w systemie tradingowym. Poniżej JSON z cechami "
            "deterministycznymi i zestawem sygnałów dla jednego tokena.\n"
            "NIE ma tam świec ani poziomów — nie zgaduj cen.\n"
            "Odpowiedz WYŁĄCZNIE JSON: {\"triage_note\": \"1-3 zdania po polsku\", "
            "\"proposed_weight\": 0-100, \"confidence\": 0-100}\n"
            "triage_note: 1-3 zdania uzasadniające wagę. proposed_weight: Twoja "
            "ocena wiarygodności setupu w %.\n\nJSON:\n" + json.dumps(payload, ensure_ascii=False)
        )
        try:
            proc = subprocess.run(
                [binary, "-z", prompt, "-m", model, "-t", ""],
                capture_output=True, text=True, timeout=timeout_s)
        except Exception:
            return None
        if proc.returncode != 0:
            return None
        return _extract_json(proc.stdout)

    return _call


def openai_http_transport(base_url: Optional[str] = None, api_key: Optional[str] = None,
                          model: str = "minimax/MiniMax-M2.7", timeout_s: int = 120):
    """OpenAI-compatible /chat/completions. Klucz z env (nie z pliku)."""
    base_url = (base_url or os.environ.get("LLM_BASE_URL")
                or "https://api.minimax.chat/v1").rstrip("/")
    api_key = api_key or os.environ.get("LLM_API_KEY") or os.environ.get("OPENAI_API_KEY")

    def _call(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        if not api_key:
            return None
        body = {
            "model": model,
            "temperature": 0,
            "messages": [
                {"role": "system",
                 "content": "Odpowiadaj WYŁĄCZNIE JSON: {\"triage_note\": str, "
                            "\"proposed_weight\": 0-100, \"confidence\": 0-100}. "
                            "triage_note = 1-3 zdania po polsku."},
                {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
            ],
        }
        try:
            import urllib.request
            req = urllib.request.Request(
                base_url + "/chat/completions",
                data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json",
                         "Authorization": "Bearer " + api_key},
                method="POST")
            with urllib.request.urlopen(req, timeout=timeout_s) as r:
                data = json.loads(r.read().decode("utf-8"))
            txt = data["choices"][0]["message"]["content"]
        except Exception:
            return None
        return _extract_json(txt)

    return _call


def stub_transport(weight: int = 55, note: str = "Zgodność warstw przemawia za setupem."):
    """Deterministyczny transport (testy, offline)."""

    def _call(payload: Dict[str, Any]) -> Dict[str, Any]:
        return {"triage_note": note, "proposed_weight": weight,
                "confidence": weight}

    return _call


def build_transport(cfg: Dict[str, Any]):
    """Wybiera transport wg konfigu. Zwraca callable albo None."""
    llm = cfg.get("llm") or {}
    kind = (llm.get("transport") or "").lower()
    if kind == "stub":
        return stub_transport()
    if kind == "openai-http":
        return openai_http_transport(model=llm.get("model") or "minimax/MiniMax-M2.7",
                                     timeout_s=int(llm.get("timeout_s", 120)))
    if kind in ("hermes-cli", "hermes_cli", ""):
        return hermes_cli_transport(model=llm.get("model") or "minimax/MiniMax-M2.7",
                                    timeout_s=int(llm.get("timeout_s", 120)))
    return None
