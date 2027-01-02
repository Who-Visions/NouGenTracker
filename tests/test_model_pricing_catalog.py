"""Offline catalog coverage and official pricing regressions, 2026-09-29."""
import json
import math
import subprocess
import sys
from pathlib import Path

import pytest

import pricing_catalog as catalog
import pricing_live
import token_tracker as tracker

FIXTURES = Path(__file__).with_name("fixtures")


@pytest.fixture(autouse=True)
def offline(monkeypatch, tmp_path):
    pricing_live.reset_process_state()
    monkeypatch.setenv("NOUGEN_PRICING_CACHE_PATH", str(tmp_path / "cache.json"))
    pricing_live._ATTEMPTED_VENDORS.update(v for v, _ in pricing_live.VENDOR_SOURCES)
    yield
    pricing_live.reset_process_state()


def test_every_openai_catalog_id_is_accounted_for():
    expected = json.loads((FIXTURES / "openai_catalog_ids.json").read_text(encoding="utf-8"))
    assert len(expected) == 101
    assert all(catalog.lookup_model(model) is not None for model in expected)


def test_claude_standard_table_has_exact_catalog_rows():
    parsed = pricing_live.parse_anthropic_pricing((FIXTURES / "claude_standard_catalog.md").read_text(encoding="utf-8"))
    assert len(parsed) == 32  # 18 canonical models, plus dotted spelling aliases
    for model, rates in parsed.items():
        record = catalog.lookup_model(model)
        assert record is not None
        text = record["rates"]["text"]
        assert (text["input"], text["output"], text["cache_read"]) == rates


@pytest.mark.parametrize("model,rates", sorted(catalog.text_prices().items()))
def test_text_shadow_bill_uses_catalog_fallback(model, rates):
    assert tracker.price_for(model)[:3] == rates[:3]


def test_no_nan_negative_or_missing_provenance_in_catalog():
    data = catalog.load_catalog()
    # 197 models / 97 aliases (2026-12-23: +claude-opus-5-6 and claude-sonnet-5-6 from
    # Anthropic's page, same rates as 5.5); before that
    # 195 / 97 (2026-12-08: +muse-ember-1.1 from Meta's page, free
    # through 2026-12-15, $0.07/$0.002/$0.35 from 2026-12-16); before that
    # 194 / 97 (2026-12-01: +claude-fable-5-2 and claude-haiku-5-5 from Anthropic's page); before that 192 / 95: the 185 / 89 of 2026-11-25 (which added Muse Spark) plus the
    # 2026-12-01 re-read of the Meta page: +7 records (Wonder, Spark 1.2/1.1/1.2-contributor,
    # Ember, Image, Voice Transcribe) and +6 Wonder/Ember alias spellings.
    assert len(data["models"]) == 197
    assert len(data["aliases"]) == 97
    for record in data["models"].values():
        assert record["source_url"].startswith("https://")
        # The 2026-09-29 snapshot; the Meta rows were verified later (2026-11-25, re-read 2026-12-01, Ember 1.1 2026-12-08); the Claude 5.6 rows 2026-12-23.
        assert record["verified_on"] in ("2026-09-29", "2026-11-25", "2026-12-01", "2026-12-08", "2026-12-23")
        for rates in record["rates"].values():
            assert all(math.isfinite(rate) and rate >= 0 for rate in rates.values())


def test_snapshot_inference_keeps_estimate_provenance():
    assert catalog.lookup_model("gpt-4o-2024-08-06")["price_source"] == "est"
    assert tracker.price_for("gpt-4o-2024-08-06")[3] == pricing_live.EST
    # The explicit older snapshot has its own published rate, not today's rate.
    assert tracker.price_for("gpt-4o-2024-05-13")[:3] == (5.0, 15.0, 0.0)


def test_canceled_sonnet_increase_ignores_stale_cache():
    pricing_live._MEMORY_CACHE["claude-sonnet-5"] = (3.0, 15.0, 0.3)
    for day in ("2026-08-31", "2026-09-01", "2026-09-29"):
        assert tracker.price_for("claude-sonnet-5", day)[:3] == (2.0, 10.0, 0.2)


def test_google_published_future_transition_is_dated():
    for model in ("gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"):
        assert tracker.price_for(model, "2026-12-31")[:3] == (.75, 3.75, .075)
        assert tracker.price_for(model, "2027-01-01")[:3] == (1.5, 7.5, .15)
        assert catalog.lookup_model(model, "2026-12-31")["metered"]["cache_million_token_hours"] == .5
        assert catalog.lookup_model(model, "2027-01-01")["metered"]["cache_million_token_hours"] == 1.0


def test_rosalind_billing_start_is_not_backdated():
    assert tracker.price_for("gpt-rosalind-research", "2026-09-29")[:3] == (0.0, 0.0, 0.0)
    assert tracker.price_for("gpt-rosalind-research", "2026-10-05")[:3] == (5.0, 25.0, .5)


def test_embedding_moderation_and_duration_keep_their_units():
    assert tracker.price_for("text-embedding-3-small")[:3] == (.02, 0.0, 0.0)
    assert tracker.price_for("omni-moderation-latest")[:3] == (0.0, 0.0, 0.0)
    assert catalog.lookup_model("gpt-live-1")["metered"] == {"minutes": .05}
    assert catalog.lookup_model("tts-1")["metered"] == {"characters_per_million": 15.0}
    assert "gpt-live-1" not in catalog.text_prices()
    assert "gpt-image-2" not in catalog.text_prices()


def test_audio_image_and_text_prices_are_separate():
    r = catalog.lookup_model("gpt-realtime-2.1")
    assert r["rates"]["text"]["output"] == 24.0
    assert r["rates"]["audio"]["output"] == 64.0
    r = catalog.lookup_model("gemini-3.8-live")
    assert r["rates"]["text"] == {"input": .75, "output": 4.5}
    assert r["rates"]["audio"] == {"input": 3.0, "output": 12.0}
    assert catalog.lookup_model("gemini-3.1-flash-lite")["rates"]["audio"]["input"] == .5


def test_unpriced_legacy_is_explicit_and_not_fabricated():
    r = catalog.lookup_model("claude-2.1")
    assert r["billing_status"] == "unpriced"
    assert r["rates"] == {}
    assert catalog.lookup_model("imaginary-new-model") is None


def test_openai_markdown_standard_pro_cache_absence_and_tier_isolation():
    table = (FIXTURES / "openai_standard_catalog.md").read_text(encoding="utf-8")
    parsed = pricing_live.parse_openai_pricing(table)
    assert parsed["gpt-6.1-sol"] == (2.0, 10.0, .1)
    assert parsed["gpt-5-pro"] == (15.0, 120.0, 0.0)
    cheaper = table.replace("### Standard pricing data", "### Batch pricing data")
    assert pricing_live.parse_openai_pricing(cheaper) == {}
    finetuning = "Finetuning\n" + table
    assert pricing_live.parse_openai_pricing(finetuning) == {}


@pytest.mark.parametrize("day,expected", [
    ("2026-12-31", (.75, 3.75, .075)),
    ("2027-01-01", (1.5, 7.5, .15)),
])
def test_google_parser_does_not_bill_audio_output_as_text(day, expected):
    parsed = pricing_live.parse_gemini_pricing(
        (FIXTURES / "gemini_standard_catalog.html").read_text(encoding="utf-8"),
        as_of=day,
    )
    assert "gemini-3.8-flash-tts" not in parsed
    assert "gemini-2.5-flash-image" not in parsed
    assert parsed["gemini-3.8-flash"] == expected


def test_lookup_is_a_copy_and_has_no_mutating_side_effect():
    r = catalog.lookup_model("gpt-6.1-sol")
    r["rates"]["text"]["input"] = 99
    assert catalog.lookup_model("gpt-6.1-sol")["rates"]["text"]["input"] == 2


@pytest.mark.parametrize("day", ["garbage", "2027-1-1", "2027-02-30", "2027-01-01junk", "", 20270101])
def test_invalid_pricing_date_is_rejected(day):
    with pytest.raises(ValueError):
        catalog.lookup_model("gemini-3.8-flash", day)


def test_pricing_date_objects_select_the_same_boundary():
    import datetime
    for day in (datetime.date(2027, 1, 1), datetime.datetime(2027, 1, 1, 12)):
        assert catalog.lookup_model("gemini-3.8-flash", day)["rates"]["text"]["input"] == 1.5


@pytest.mark.parametrize("date_arg", ["2027-01-01", ""])
def test_cli_requires_a_model_even_for_an_empty_date(monkeypatch, capsys, date_arg):
    monkeypatch.setattr("sys.argv", ["pricing_catalog.py", "--date", date_arg])
    with pytest.raises(SystemExit) as exc:
        catalog.main()
    assert exc.value.code == 2
    captured = capsys.readouterr()
    assert "--date requires --model" in captured.err
    assert captured.out == ""


@pytest.mark.parametrize("model_arg", ["", "   ", "imaginary-new-model"])
def test_cli_invalid_model_does_not_dump_the_catalog(monkeypatch, capsys, model_arg):
    monkeypatch.setattr("sys.argv", ["pricing_catalog.py", "--model", model_arg])
    with pytest.raises(SystemExit) as exc:
        catalog.main()
    assert exc.value.code == 2
    captured = capsys.readouterr()
    assert "model is not in the verified catalog" in captured.err
    assert captured.out == ""


@pytest.mark.parametrize("date_arg", ["", "2027-02-30", "2027-01-01junk"])
def test_cli_bad_date_reports_an_error_without_a_traceback(monkeypatch, capsys, date_arg):
    monkeypatch.setattr("sys.argv", ["pricing_catalog.py", "--model", "gemini-3.8-flash", "--date", date_arg])
    with pytest.raises(SystemExit) as exc:
        catalog.main()
    assert exc.value.code == 2
    captured = capsys.readouterr()
    assert "error:" in captured.err
    assert "Traceback" not in captured.err
    assert captured.out == ""


@pytest.mark.parametrize("day,input_rate,storage_rate", [
    ("2026-12-31", .75, .5),
    ("2027-01-01", 1.5, 1.0),
])
def test_cli_valid_date_emits_only_the_requested_model(monkeypatch, capsys, day, input_rate, storage_rate):
    monkeypatch.setattr("sys.argv", ["pricing_catalog.py", "--model", "gemini-3.8-flash", "--date", day])
    catalog.main()
    captured = capsys.readouterr()
    result = json.loads(captured.out)
    assert captured.err == ""
    assert result["model"] == "gemini-3.8-flash"
    assert result["rates"]["text"]["input"] == input_rate
    assert result["metered"]["cache_million_token_hours"] == storage_rate
    assert "models" not in result


@pytest.mark.parametrize("date_arg,expected_status", [("2027-01-01", 0), ("2027-02-30", 2)])
def test_standalone_cli_from_another_directory(tmp_path, date_arg, expected_status):
    result = subprocess.run(
        [sys.executable, str(Path(catalog.__file__).resolve()),
         "--model", "gemini-3.8-flash", "--date", date_arg],
        cwd=tmp_path, capture_output=True, text=True, timeout=10,
    )
    assert result.returncode == expected_status
    if expected_status == 0:
        record = json.loads(result.stdout)
        assert record["rates"]["text"]["input"] == 1.5
        assert record["metered"]["cache_million_token_hours"] == 1.0
        assert result.stderr == ""
    else:
        assert result.stdout == ""
        assert "error:" in result.stderr
        assert "Traceback" not in result.stderr
    assert not list(tmp_path.iterdir())  # The CLI must not write in the caller's directory.


# --- Meta Model API, read from https://dev.meta.ai/docs/pricing-rate-limits on 2026-12-01 ---
META_TEXT = {  # model: (input, output, cached input) USD per 1M tokens, Standard or Contributor
    "muse-wonder-1.0": (4.0, 20.0, 0.2),
    "muse-spark-1.3": (1.25, 4.25, 0.15),
    "muse-spark-1.2": (1.25, 4.25, 0.15),
    "muse-spark-1.1": (1.25, 4.25, 0.15),
    "muse-spark-1.3-contributor": (0.1, 0.2, 0.002),
    "muse-spark-1.2-contributor": (0.1, 0.2, 0.002),
    "muse-ember-1.0": (0.1, 0.5, 0.004),
}


@pytest.mark.parametrize("model,rates", sorted(META_TEXT.items()))
def test_meta_text_rates_match_the_published_page(model, rates):
    record = catalog.lookup_model(model)
    assert record is not None and record["vendor"] == "meta"
    assert record["billing_status"] == "priced"
    assert record["source_url"] == "https://dev.meta.ai/docs/pricing-rate-limits.md"
    assert tracker.price_for(model)[:3] == rates


def test_meta_ember_bills_the_whole_request_at_long_context_rates_above_200k():
    record = catalog.lookup_model("muse-ember-1.0")
    assert record["long_context_threshold"] == 200000
    assert record["long_context_modalities"]["text"] == {"cache_read": 0.012, "input": 0.3, "output": 1.5}


def test_meta_web_search_grounding_is_metered_separately_on_reasoning_models():
    for model in ("muse-wonder-1.0", "muse-spark-1.3", "muse-spark-1.2", "muse-spark-1.1", "muse-ember-1.0"):
        assert catalog.lookup_model(model)["metered"]["web_search_grounding_usd_per_1k"] == 2.5
    assert catalog.lookup_model("muse-spark-1.3-contributor")["metered"] == {}


def test_meta_image_and_voice_use_the_per_unit_meters_not_token_rates():
    image = catalog.lookup_model("muse-image-1.0")
    assert image["metered"] == {"images": 0.01} and image["rates"] == {}
    voice = catalog.lookup_model("muse-voice-transcribe-1.0")
    assert voice["metered"] == {"minutes": pytest.approx(0.18 / 60)} and voice["rates"] == {}


@pytest.mark.parametrize("spelling,target", [
    ("muse-wonder", "muse-wonder-1.0"), ("meta/muse-wonder", "muse-wonder-1.0"), ("meta-muse-wonder", "muse-wonder-1.0"),
    ("muse-ember", "muse-ember-1.0"), ("meta/muse-ember", "muse-ember-1.0"), ("meta-muse-ember", "muse-ember-1.0"),
])
def test_meta_alias_spellings_resolve_to_the_canonical_record(spelling, target):
    got, want = catalog.lookup_model(spelling), catalog.lookup_model(target)
    assert got.pop("requested_model") == spelling   # lookup records which spelling was asked for
    assert want.pop("requested_model") == target
    assert got == want


# --- Anthropic page read 2026-12-01: the two models that were missing from the catalog ---
def test_claude_fable_5_2_matches_the_published_row():
    r = catalog.lookup_model("claude-fable-5-2")
    assert r["vendor"] == "anthropic" and r["billing_status"] == "priced"
    assert r["rates"]["text"] == {"input": 8.0, "output": 40.0, "cache_read": 0.2, "cache_write_5m": 10.0, "cache_write_1h": 16.0}
    assert tracker.price_for("claude-fable-5-2")[:3] == (8.0, 40.0, 0.2)


def test_claude_haiku_5_5_has_a_100k_prompt_tier():
    r = catalog.lookup_model("claude-haiku-5-5")
    assert r["rates"]["text"] == {"input": 0.1, "output": 0.5, "cache_read": 0.01, "cache_write_5m": 0.125, "cache_write_1h": 0.2}
    assert r["long_context_threshold"] == 100000
    assert r["long_context_modalities"]["text"] == {"input": 0.5, "output": 2.5, "cache_read": 0.05, "cache_write_5m": 0.625, "cache_write_1h": 1.0}
    assert tracker.price_for("claude-haiku-5-5")[:3] == (0.1, 0.5, 0.01)


@pytest.mark.parametrize("spelling,target", [("claude-fable-5.2", "claude-fable-5-2"), ("claude-haiku-5.5", "claude-haiku-5-5")])
def test_dotted_spellings_of_the_new_claude_models_resolve(spelling, target):
    got, want = catalog.lookup_model(spelling), catalog.lookup_model(target)
    got.pop("requested_model"), want.pop("requested_model")
    assert got == want


def test_ember_1_1_free_window_ends_at_the_pacific_instant_not_utc_midnight():
    import datetime as dt
    utc = dt.timezone.utc
    # Free through 23:59 Pacific Dec 15, 2026; paid from 2026-12-16T08:00:00Z.
    # Dec 15 20:00 ET is already Dec 16 in UTC but still inside the free window.
    evening_et = dt.datetime(2026, 12, 16, 1, 0, tzinfo=utc)
    assert catalog.lookup_model("muse-ember-1.1", evening_et)["rates"]["text"]["input"] == 0.0
    assert tracker.price_for("muse-ember-1.1", evening_et)[:3] == (0.0, 0.0, 0.0)
    # One minute before the instant: still free. At the instant: paid.
    assert catalog.lookup_model("muse-ember-1.1", dt.datetime(2026, 12, 16, 7, 59, tzinfo=utc))["rates"]["text"]["input"] == 0.0
    paid = dt.datetime(2026, 12, 16, 8, 0, tzinfo=utc)
    assert catalog.lookup_model("muse-ember-1.1", paid)["rates"]["text"] == {"cache_read": 0.002, "input": 0.07, "output": 0.35}
    assert tracker.price_for("muse-ember-1.1", paid)[:3] == (0.07, 0.35, 0.002)
    # Day-granularity callers keep the date boundary.
    assert catalog.lookup_model("muse-ember-1.1", "2026-12-15")["rates"]["text"]["input"] == 0.0
    assert catalog.lookup_model("muse-ember-1.1", "2026-12-16")["rates"]["text"]["input"] == 0.07
