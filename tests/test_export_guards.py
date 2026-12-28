"""A day no model could have produced is not published, and the Worker's price
files move in the same commit as the settled days they are built from."""
import json
import subprocess
from datetime import date, datetime

import pytest

import fleet_dailies as fd
import history_prices as hp
import token_tracker as tt

LIMIT = fd.CONTEXT_CEILING

# Published before this check existed. The whoart days are the old transcript estimate;
# the phoebus days have real per-model counts but keep the old estimate in their totals.
KNOWN = {"whoart/2026-09-08", "whoart/2026-09-12",
         "phoebus/2026-09-06", "phoebus/2026-09-07", "phoebus/2026-09-08"}


def inv(day, read, source="Antigravity (Fallback)"):
    return {"timestamp": datetime.fromisoformat(f"{day}T12:00:00"), "source": source, "model": "m",
            "input_tokens": 0, "output_tokens": 5, "cache_creation": 0, "cache_read": read, "reasoning": 0}


def export(tmp_path, calls, **kw):
    return fd.export_days(calls, machine="boxa", today=date(2026, 9, 10), dailies_dir=tmp_path, **kw)


def test_an_impossible_day_is_held_and_the_rest_are_written(tmp_path):
    held = {}
    paths = export(tmp_path, [inv("2026-09-07", LIMIT), inv("2026-09-08", LIMIT + 1), inv("2026-09-08", 10)], held=held)
    assert [p.stem for p in paths] == ["2026-09-07"]
    assert list(held) == ["2026-09-08"]
    assert held["2026-09-08"].startswith("1 call(s)") and f"{LIMIT + 1:,}" in held["2026-09-08"]


def test_a_held_day_leaves_the_published_file_alone(tmp_path):
    [path] = export(tmp_path, [inv("2026-09-08", 100)])
    before = path.read_bytes()
    assert export(tmp_path, [inv("2026-09-08", LIMIT * 2)]) == []
    assert path.read_bytes() == before


@pytest.mark.parametrize("source", ["Muse", "OpenAI Codex"])
def test_a_record_that_can_cover_several_calls_is_not_judged(tmp_path, source):
    assert len(export(tmp_path, [inv("2026-09-08", LIMIT * 3, source)])) == 1


def test_a_published_day_is_judged_against_every_call_of_the_day():
    day = {"invocations": 2, "sources": {"Antigravity (Fallback)": {"cache_read": LIMIT * 2}}}
    assert fd.impossible_day(day) is None
    day["sources"]["Antigravity (Fallback)"]["input_tokens"] = 2
    assert "per call" in fd.impossible_day(day)
    assert fd.impossible_day({"invocations": 0, "sources": day["sources"]}) is None


def test_no_new_impossible_day_is_published():
    bad = set()
    for path in fd.DAILIES_DIR.glob("*/2*.json"):
        if fd.impossible_day(json.loads(path.read_text(encoding="utf-8"))):
            bad.add(f"{path.parent.name}/{path.stem}")
    assert bad <= KNOWN, sorted(bad - KNOWN)


def test_validate_names_an_impossible_day(tmp_path, monkeypatch, capsys):
    (tmp_path / "dailies" / "boxa").mkdir(parents=True)
    (tmp_path / "dailies" / "boxa" / "2026-09-08.json").write_text(json.dumps(
        {"invocations": 1, "sources": {"Antigravity (Fallback)": {"cache_read": LIMIT + 1}}}))
    monkeypatch.chdir(tmp_path)
    assert tt.backpedal_report(tt.backpedal_validate(fd, machine="boxa")) is True
    assert "2026-09-08.json: Antigravity (Fallback)" in capsys.readouterr().out


@pytest.fixture
def built(monkeypatch):
    calls = []
    monkeypatch.setattr(hp, "main", lambda records: calls.append(1))
    monkeypatch.setattr(hp.fs, "_read_dailies", lambda _: [{"date": "2026-11-20", "models": {"m": {}}}])
    monkeypatch.setattr(hp, "_rate", lambda model, day: [1.0, 2.0, 0.1, "doc"])
    monkeypatch.setattr(hp, "committed_table", lambda: {"m": [
        {"from": "2026-11-01", "until": "2026-11-30", "rate": [1.0, 2.0, 0.1, "doc-cached"]}]})
    return calls


def test_a_settled_day_rebuilds_the_price_files(built):
    assert hp.refresh_for(["2026-11-20"]) == ([hp.OUT_JS, hp.OUT_FIXTURE], None)
    assert built == [1]


def test_a_recent_day_does_not(built):
    assert hp.refresh_for(["2026-12-26"]) == ([], None)
    assert built == []


def test_a_machine_with_other_prices_does_not_rewrite_published_rates(built, monkeypatch):
    monkeypatch.setattr(hp, "_rate", lambda model, day: [9.0, 2.0, 0.1, "doc"])
    paths, problem = hp.refresh_for(["2026-11-20"])
    assert paths == [] and built == [] and "m 2026-11-20" in problem


def test_the_committed_table_is_readable():
    assert hp.committed_table()["gemini-3.8-flash"]


@pytest.fixture
def repo(tmp_path, monkeypatch):
    def git(*args):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args],
                              cwd=tmp_path, check=True, capture_output=True, text=True).stdout
    git("init", "-q")
    for day in ("2026-11-20", "2026-11-21", "2026-12-26"):
        path = tmp_path / "dailies" / "boxa" / f"{day}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{}")
    git("add", "-A")
    git("commit", "-qm", "base")
    rebuilt = tmp_path / "prices.js"

    def refresh(days):
        rebuilt.write_text(",".join(days))
        return [rebuilt], None

    monkeypatch.setattr(hp, "ROOT", tmp_path)
    monkeypatch.setattr(hp, "refresh_for", refresh)
    git.edit = lambda day, text: (tmp_path / "dailies" / "boxa" / f"{day}.json").write_text(text)
    git.staged = lambda: git("diff", "--cached", "--name-only").split()
    return git


def test_the_hook_stages_the_price_files_with_a_settled_day(repo):
    repo.edit("2026-11-20", "{ }")
    repo("add", "dailies")
    assert hp.staged() == 0
    assert "prices.js" in repo.staged()


@pytest.mark.parametrize("loose_day", ["2026-11-20", "2026-11-21", "2026-11-22"])
def test_the_hook_refuses_when_disk_and_commit_differ(repo, capsys, loose_day):
    """The same day partly staged, another edited day, and a new untracked day."""
    repo.edit("2026-11-20", "{ }")
    repo("add", "dailies")
    repo.edit(loose_day, "{  }")
    assert hp.staged() == 1
    assert loose_day in capsys.readouterr().err
    assert "prices.js" not in repo.staged()


def test_the_hook_ignores_loose_files_when_no_settled_day_is_staged(repo):
    repo.edit("2026-12-26", "{ }")
    repo("add", "dailies")
    repo.edit("2026-11-20", "{ }")
    assert hp.staged() == 0
    assert "prices.js" not in repo.staged()
