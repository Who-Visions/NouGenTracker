"""The daily publisher must release its lock on every exit once it holds it."""
import re
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scheduler" / "tracker_daily_publish.ps1"


def test_every_exit_after_the_lock_goes_through_quit():
    lines = SCRIPT.read_text(encoding="utf-8").splitlines()
    start = next(i for i, line in enumerate(lines) if line.startswith("function Quit("))
    bare = [line.strip() for line in lines[start + 1:] if re.search(r"\bexit\s+\d", line.split("#")[0])]
    assert bare == []
