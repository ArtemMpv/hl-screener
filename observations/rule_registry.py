#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""rule_registry.py - rejestr wersji regul (karta t_536920d6).

Jeden plik JSON (`rules_versions.json`) trzyma liste regul -> wersja -> data.
Ten modul go wczytuje i udostepnia dwa helpery:

  rules_stamp()  - zwarty slownik {nazwa_reguly: wersja} do zapisu
                    w `context_json` nowej obserwacji i pozycji (klucz 'rules')
  rules_meta()   - pelny opis (wersja + data + opis), do raportow i audytu

Zasady:
  * ZERO logiki decyzyjnej - modul niczego nie wplywa na scoring/bramki.
  * Brak pliku JSON -> pusty stamp (obserwacje powstaja bez wersji, ale
    pipeline sie nie wywala).
  * Wersja ksiedrowana w kodzie (JSON) + data; zmiana reguly = zmiana
    wpisu w JSON + nowa wersja (konwencja: YYYY-MM-DD.N, N rośnie przy
    kazdej zmianie w dniu).
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, 'rules_versions.json')

_CACHE = None


def _load():
    global _CACHE
    if _CACHE is not None:
        return _CACHE
    try:
        with open(PATH, 'r', encoding='utf-8') as f:
            data = json.load(f)
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    rules = data.get('rules')
    if not isinstance(rules, dict):
        rules = {}
    _CACHE = {
        'registry_version': data.get('registry_version'),
        'updated_utc': data.get('updated_utc'),
        'rules': rules,
    }
    return _CACHE


def rules_stamp():
    """Zwarty slownik {regula: wersja} - do zapisu w context_json."""
    reg = _load()['rules']
    return {k: (v.get('version') if isinstance(v, dict) else None)
            for k, v in reg.items()}


def rules_meta():
    """Pelny rejestr (regula -> {version, date, desc, source})."""
    return _load()


def registry_version():
    return _load().get('registry_version')


if __name__ == '__main__':
    print(json.dumps(_load(), indent=2, ensure_ascii=False))
