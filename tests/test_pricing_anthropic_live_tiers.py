"""Anthropic pricing page regressions found 2026-12-01 against the live page."""
import importlib.util
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("pricing_live_t", ROOT / "pricing_live.py")
pl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pl)

PAGE = """
| Model | Base Input Tokens | 5m Cache Writes | 1h Cache Writes | Cache Hits & Refreshes | Output Tokens |
|---|---|---|---|---|---|
| Claude Fable 5.2 | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |
| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |

*<sup>1 Cache hits and refreshes on Claude Fable 5.2, Claude Mythos 5.2, Claude Fable 5.1, and Claude Mythos 5.1 are priced at 0.025x the base input price.</sup>*
"""


def test_ratio_stated_after_the_model_list_is_learned():
    learned = pl.learn_claude_cache_ratios(PAGE)
    assert learned["fable-5.2"] == 0.025 and learned["mythos-5.1"] == 0.025


def test_fable_5_2_is_not_rejected_by_the_cache_ratio_gate():
    parsed = pl.parse_anthropic_pricing(PAGE)
    assert parsed["claude-fable-5.2"] == (8.0, 40.0, 0.2)


def test_long_context_tier_row_does_not_overwrite_the_standard_tier():
    parsed = pl.parse_anthropic_pricing(PAGE)
    assert parsed["claude-haiku-5.5"] == (0.1, 0.5, 0.01)
