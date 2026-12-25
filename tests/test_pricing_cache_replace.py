import json
import os

import pricing_live

MODELS = {"m": (1.0, 2.0, 0.1)}


def test_replace_retries_transient_lock(tmp_path, monkeypatch):
    real, calls = os.replace, []

    def flaky(src, dst):
        calls.append(src)
        if len(calls) < 4:
            raise PermissionError("locked")
        real(src, dst)

    monkeypatch.setattr(pricing_live.os, "replace", flaky)
    monkeypatch.setenv("NOUGEN_PRICING_REPLACE_ATTEMPTS", "4")
    path = tmp_path / "pricing_cache.json"
    pricing_live.save_cache(MODELS, cache_path=path)
    assert "m" in json.loads(path.read_text(encoding="utf-8"))["models"]
    assert not list(tmp_path.glob("*.tmp"))


def test_persistent_lock_keeps_previous_cache(tmp_path, monkeypatch):
    path = tmp_path / "pricing_cache.json"
    path.write_text('{"models": {}}', encoding="utf-8")

    calls = []

    def locked(src, dst):
        calls.append(src)
        raise PermissionError("locked")

    monkeypatch.setattr(pricing_live.os, "replace", locked)
    monkeypatch.setenv("NOUGEN_PRICING_REPLACE_ATTEMPTS", "2")
    pricing_live.save_cache(MODELS, cache_path=path)
    assert len(calls) == 2
    assert path.read_text(encoding="utf-8") == '{"models": {}}'
    assert not list(tmp_path.glob("*.tmp"))
