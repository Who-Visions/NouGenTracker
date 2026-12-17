"""Per-model pricing for the cost the usage hook displays."""

import importlib.util
import json
import os
import pathlib
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from unittest import mock


def _load_hook(name="nougen_usage_turn_hook"):
    path = pathlib.Path(__file__).resolve().parents[1] / "workers" / "trckr" / "hooks" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"{name}_rates", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


hook = _load_hook()


def _band(inp, out, cached, **extra):
    return {"input": inp, "output": out, "cache_read": cached, **extra}


TABLE = {"providers": [
    {"provider": "openrouter", "models": [{"model": "gemini-3-8-flash", "bands": [_band(99, 99, 99)]}]},
    {"provider": "google", "models": [
        {"model": "gemini-3-8-flash", "bands": [
            _band(1, 4, 0.1, valid_until="2000-01-01"),
            _band(2, 8, 0.2, valid_from="2000-01-01"),
        ]},
        {"model": "gemini-2-5-flash-lite", "bands": [_band(5, 6, None)]},
    ]},
]}


class RatesTest(unittest.TestCase):
    def setUp(self):
        env = {k: v for k, v in os.environ.items() if k not in hook.RATE_ENV_KEYS}
        patcher = mock.patch.dict(os.environ, env, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_dotted_name_matches_current_first_party_band(self):
        self.assertEqual(hook._rates_for("Gemini 3.8 Flash", TABLE), (2.0, 0.2, 8.0))

    def test_no_substring_match(self):
        self.assertIsNone(hook._rates_for("gemini-2-5-flash", TABLE))

    def test_missing_cache_rate_uses_input_rate(self):
        self.assertEqual(hook._rates_for("gemini-2-5-flash-lite", TABLE), (5.0, 5.0, 6.0))

    def test_effort_suffix_is_dropped(self):
        for name in ("gemini-3-8-flash-low", "gemini-3-8-flash-tiered-high"):
            self.assertEqual(hook._rates_for(name, TABLE), (2.0, 0.2, 8.0))

    def test_env_rates_win(self):
        os.environ["NOUGEN_AGY_INPUT_RATE_PER_M"] = "1"
        self.assertIsNone(hook._rates_for("gemini-3-8-flash", TABLE))

    def test_cost_mixes_model_rates_with_flat_rest(self):
        m = 1_000_000
        by_model = {"gemini-3-8-flash": {"in": m, "out": m, "cache_read": m}}
        got = hook._cost_by_model(2 * m, m, m, by_model, TABLE)
        self.assertAlmostEqual(got, 2 + 8 + 0.2 + hook.INPUT_RATE_PER_M)

    def test_no_table_keeps_flat_cost(self):
        by_model = {"x": {"in": 10, "out": 10, "cache_read": 10}}
        self.assertAlmostEqual(hook._cost_by_model(10, 10, 10, by_model, None), hook._cost_usd(10, 10, 10))

    def test_offline_fetch_is_not_retried_within_ttl(self):
        with tempfile.TemporaryDirectory() as tmp:
            down = mock.Mock(side_effect=urllib.error.URLError("down"))
            with mock.patch.object(hook, "PRICE_CACHE", pathlib.Path(tmp) / "prices.json"), \
                    mock.patch.object(urllib.request, "urlopen", down):
                hook._load_price_table()
                hook._load_price_table()
            self.assertEqual(down.call_count, 1)

    def test_stale_cache_survives_failed_refresh(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = pathlib.Path(tmp) / "prices.json"
            cache.write_text(json.dumps({**TABLE, "_read": 0}), encoding="utf-8")
            with mock.patch.object(hook, "PRICE_CACHE", cache), \
                    mock.patch.object(urllib.request, "urlopen", side_effect=urllib.error.URLError("down")):
                table = hook._load_price_table()
            self.assertEqual(table["providers"], TABLE["providers"])
            self.assertEqual(json.loads(cache.read_text(encoding="utf-8"))["_read"], 0)

    def test_failed_hook_fetch_does_not_stop_the_watcher_refreshing(self):
        watch = _load_hook("trckr_watch")
        with tempfile.TemporaryDirectory() as tmp:
            cache = pathlib.Path(tmp) / "prices.json"
            with mock.patch.object(hook, "PRICE_CACHE", cache),                     mock.patch.object(urllib.request, "urlopen", side_effect=urllib.error.URLError("down")):
                self.assertIsNone(hook._load_price_table())
            self.assertFalse(cache.exists())
            up = mock.MagicMock()
            up.return_value.__enter__.return_value.read.return_value = json.dumps(TABLE).encode()
            with mock.patch.object(watch, "HOME", pathlib.Path(tmp)),                     mock.patch.object(urllib.request, "urlopen", up):
                index = watch.prices(time.time())
            self.assertEqual(up.call_count, 1)
            self.assertIn("gemini-3-8-flash", index)


if __name__ == "__main__":
    unittest.main()
