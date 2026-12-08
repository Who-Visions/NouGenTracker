"""Backfill dailies/meta-app/ from the Muse runtime's own token table.

Why this file exists
-------------------
The fleet's dailies carry blade1tb, phoebus and whoart, but nothing for the
meta-app lane (this Linux box). Trckr's D1 ledger records only the main
agent's turns, and the live board bills those at full input rate because
cache_read is 0 on every Muse row. The lane's real flow -- every agent
message, main lane plus the subagents the loops spawn -- lives in exactly
one place on this box: the Muse runtime table
``agent.agent_message_token_usage`` (``agent.token_usage`` is empty, 0 rows).
This script turns that table into schema-3 daily files so the fleet totals
finally include this lane.

Source and method (reproduce it)
--------------------------------
Aggregates come from ``muse.db`` (bounded read-only SELECT). Per message
the table holds input_tokens (the full prompt/context for that message),
output_tokens and created_at (epoch seconds). The split below is computed in
SQL, one row per agent ordered by created_at, tie-broken by message_id::

    WITH hatch_cte_ordered AS (
      SELECT agent_id, message_id, input_tokens, output_tokens, created_at,
        lag(input_tokens) OVER (
          PARTITION BY agent_id ORDER BY created_at, message_id
        ) AS prev_input
      FROM agent.agent_message_token_usage
    ),
    hatch_cte_split AS (
      SELECT agent_id, message_id, input_tokens, output_tokens, created_at,
        prev_input,
        CASE WHEN prev_input IS NULL THEN input_tokens
             WHEN input_tokens >= prev_input THEN input_tokens - prev_input
             ELSE input_tokens END AS fresh_input,
        CASE WHEN prev_input IS NULL THEN 0
             WHEN input_tokens >= prev_input THEN prev_input
             ELSE 0 END AS cache_read_est
      FROM hatch_cte_ordered
    )
    SELECT (timezone('America/New_York',
              (TIMESTAMP 'epoch' + created_at * INTERVAL '1 second')
              ::timestamptz))::date AS day_et,
      count(*) AS messages, sum(input_tokens) AS input_sum,
      sum(fresh_input) AS fresh_sum, sum(cache_read_est) AS cache_sum,
      sum(output_tokens) AS output_sum
    FROM hatch_cte_split GROUP BY day_et ORDER BY day_et;

That is the #88 sender contract applied at message granularity: the
repeated prefix is cache read (estimated), growth since the previous
message is fresh input, the first message of an agent is all fresh, and a
shrunk context (compaction) counts as fresh. ``split_message`` below is
the same rule in Python; the SQL is its transcription for scale.

What is estimated, and the known bias
--------------------------------------
Every count here lands in ``estimated`` (following the Gemini
"(estimated)" model precedent) and ``exact`` stays all zeros: the runtime
table reports no cache split, so the fresh/cache division is inferred,
never measured. Output is measured per message but rides with its
invocation into ``estimated``, as the rollup does for estimated models.

Known bias, stated plainly: a spawned subagent's first message re-carries
the parent's context, and this method counts all of it fresh. So ``fresh``
is an UPPER bound and ``cache_read`` a LOWER bound; if Muse caches the
shared parent prefix across spawns, true fresh is much lower and true
cache much higher. Dec 7 is the extreme case: 585 of 702 messages are
first-messages, 443M of 479M input. Do not quote these fresh numbers as
billed fresh tokens -- they are the contract's estimate.

Counter and sketch
------------------
``counter`` is a blake2b-6 digest of the canonical AST of the counting
functions in THIS file (same construction as ``fleet_dailies._ast_digest``,
different function set). It fingerprints this counting code, not
``token_tracker.py``'s, so this machine forms its own cohort by design;
edit ``split_message`` and the counter moves. ``sketch`` is []: the
bounded ``muse.db`` read surface cannot return per-invocation
fingerprints, so overlap detection cannot run for these days and the
loader's empty-sketch path is the honest one.

Machine, range, partial days
----------------------------
Machine is ``meta-app`` (the lane label; the box has no other fleet
name). Range is the table's whole history, 2026-10-22..2026-12-08.
2026-10-22 is partial: the table starts mid-day (first row ~18:47 EDT,
~5.3h of activity). The current day is partial per the usual rule.

Usage: python analysis/backfill_meta_app.py /tmp/meta_app_aggregates.json
"""

import ast
import hashlib
import json
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from fleet_dailies import _canonical, _without_docstrings  # noqa: E402

MACHINE = "meta-app"
MODEL = "muse-spark-1-3 (estimated)"
SOURCE = "Muse"
GENERATED_BY = "muse-db"
SCHEMA_VERSION = 3
FIRST_DAY = "2026-10-22"
COUNTING_FUNCTIONS = ("split_message",)
TOKEN_FIELDS = (
    "input_tokens",
    "output_tokens",
    "cache_creation",
    "cache_read",
    "reasoning",
)


def split_message(prev_input, input_tokens):
    """Split one message's full-context input into (fresh, cache_read).

    First message of an agent: all fresh. Growth over the previous
    message: the growth is fresh, the repeated prefix is cache read.
    Shrunk context (compaction): the new context is fresh.
    """
    if prev_input is None:
        return input_tokens, 0
    if input_tokens >= prev_input:
        return input_tokens - prev_input, prev_input
    return input_tokens, 0


def counter_fingerprint(source_path):
    """blake2b-6 digest of the counting functions' canonical ASTs."""
    tree = ast.parse(Path(source_path).read_text(encoding="utf-8"))
    found = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in COUNTING_FUNCTIONS:
            found[node.name] = _canonical(_without_docstrings(node))
    parts = [f"{name}:{found.get(name, '<missing>')}"
             for name in sorted(COUNTING_FUNCTIONS)]
    return hashlib.blake2b(
        "\x1e".join(parts).encode("utf-8"), digest_size=6).hexdigest()


def build_record(day, agg, counter, generated_at, today):
    """Build one schema-3 daily record from a day's aggregates."""
    fresh = int(agg["fresh_sum"])
    cache = int(agg["cache_sum"])
    output = int(agg["output_sum"])
    total_input = int(agg["input_sum"])
    assert fresh + cache == total_input, \
        f"{day}: fresh {fresh} + cache {cache} != input {total_input}"
    fields = {
        "input_tokens": fresh,
        "output_tokens": output,
        "cache_creation": 0,
        "cache_read": cache,
        "reasoning": 0,
    }
    zeros = {f: 0 for f in TOKEN_FIELDS}
    return {
        "schema": SCHEMA_VERSION,
        "counter": counter,
        "machine": MACHINE,
        "date": day,
        "partial": day == FIRST_DAY or day >= today,
        "generated_at": generated_at,
        "generated_by": GENERATED_BY,
        "invocations": int(agg["messages"]),
        "totals": dict(fields),
        "exact": dict(zeros),
        "estimated": dict(fields),
        "sketch": [],
        "sources": {SOURCE: dict(fields)},
        "models": {MODEL: dict(fields)},
        "provider_stats": {},
    }


def main(argv):
    aggregates_path = Path(argv[1])
    root = Path(__file__).resolve().parent.parent
    out_dir = root / "dailies" / MACHINE
    out_dir.mkdir(parents=True, exist_ok=True)
    data = json.loads(aggregates_path.read_text(encoding="utf-8"))
    counter = counter_fingerprint(Path(__file__).resolve())
    generated_at = datetime.now().astimezone().isoformat(timespec="seconds")
    today = datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d")
    written = []
    total_messages = 0
    total_input = 0
    total_fresh = 0
    total_cache = 0
    total_output = 0
    for day_row in sorted(data["days"], key=lambda r: r["day_et"]):
        day = day_row["day_et"]
        record = build_record(day, day_row, counter, generated_at, today)
        path = out_dir / f"{day}.json"
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n",
                       encoding="utf-8")
        tmp.replace(path)
        written.append(path)
        total_messages += int(day_row["messages"])
        total_input += int(day_row["input_sum"])
        total_fresh += int(day_row["fresh_sum"])
        total_cache += int(day_row["cache_sum"])
        total_output += int(day_row["output_sum"])
    print(f"counter: {counter}")
    print(f"wrote {len(written)} files to {out_dir}")
    print(f"messages: {total_messages}")
    print(f"input (full context): {total_input}")
    print(f"fresh (estimated): {total_fresh}")
    print(f"cache_read (estimated): {total_cache}")
    print(f"output: {total_output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
