"""The dailies importer sends Antigravity counts in full and keeps Muse labeled as an estimate."""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "analysis"))
import backfill_dailies as bd  # noqa: E402


def test_antigravity_is_verified_and_muse_stays_estimated():
    row = {"input_tokens": 10, "output_tokens": 1}
    doc = {"models": {"gemini-3-flash-preview (estimated)": row, "claude-opus-5": row,
                      "muse-spark-1-3 (estimated)": row}}
    got = {t["model"]: t["accounting"] for t in bd.turns_for("m", "2026-12-07", doc)}
    assert got == {"gemini-3-flash-preview": "verified", "claude-opus-5": "verified",
                   "muse-spark-1-3": "estimated"}


def test_fleet_summary_runs_as_a_script(tmp_path):
    """main() runs before anything defined below it exists, so helpers must sit above."""
    out = tmp_path / "d.html"
    r = subprocess.run([sys.executable, "fleet_summary.py", "--out", str(out)], cwd=ROOT,
                       capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr[-800:]
    assert out.exists()
