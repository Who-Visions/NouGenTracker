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
SQL, one row per agent ordered by created_at, tie-broken by message_id.
A spawned child's first message also consults its parent: the parent's
context at spawn (``agent.subagent_spawns`` joined to the token table)
bounds the inherited portion, and ``min(input, parent_context)`` counts
as cache read (estimated). The parent's context at spawn is the spawning
turn's own input -- the parent token row whose ``message_id`` is the
spawn's ``parent_message_id`` -- falling back to the parent's most
recent input before the spawn when that row is missing::

    WITH hatch_cte_ordered AS (
      SELECT agent_id, message_id, input_tokens, output_tokens, created_at,
        lag(input_tokens) OVER (
          PARTITION BY agent_id ORDER BY created_at, message_id
        ) AS prev_input,
        row_number() OVER (
          PARTITION BY agent_id ORDER BY created_at, message_id
        ) AS rn
      FROM agent.agent_message_token_usage
    ),
    hatch_cte_plast_time AS (
      SELECT s.child_agent_id AS agent_id, MAX(u.created_at) AS plast_at
      FROM agent.subagent_spawns s
      JOIN agent.agent_message_token_usage u
        ON u.agent_id = s.parent_agent_id AND u.created_at <= s.created_at
      GROUP BY s.child_agent_id
    ),
    hatch_cte_plast AS (
      SELECT pt.agent_id AS agent_id, MAX(u.input_tokens) AS p_last
      FROM hatch_cte_plast_time pt
      JOIN agent.subagent_spawns s ON s.child_agent_id = pt.agent_id
      JOIN agent.agent_message_token_usage u
        ON u.agent_id = s.parent_agent_id AND u.created_at = pt.plast_at
      GROUP BY pt.agent_id
    ),
    hatch_cte_spawn AS (
      SELECT s.child_agent_id AS agent_id, u.input_tokens AS spawn_input
      FROM agent.subagent_spawns s
      JOIN agent.agent_message_token_usage u
        ON u.agent_id = s.parent_agent_id
        AND u.message_id = s.parent_message_id
    ),
    hatch_cte_split AS (
      SELECT o.agent_id, o.message_id, o.input_tokens, o.output_tokens,
        o.created_at,
        CASE
          WHEN o.rn = 1 AND sp.spawn_input IS NOT NULL
            THEN LEAST(o.input_tokens, sp.spawn_input)
          WHEN o.rn = 1 AND pl.p_last IS NOT NULL
            THEN LEAST(o.input_tokens, pl.p_last)
          WHEN o.prev_input IS NULL THEN 0
          WHEN o.input_tokens >= o.prev_input THEN o.prev_input
          ELSE 0 END AS cache_read_est,
        CASE
          WHEN o.rn = 1 AND sp.spawn_input IS NOT NULL
            THEN o.input_tokens - LEAST(o.input_tokens, sp.spawn_input)
          WHEN o.rn = 1 AND pl.p_last IS NOT NULL
            THEN o.input_tokens - LEAST(o.input_tokens, pl.p_last)
          WHEN o.prev_input IS NULL THEN o.input_tokens
          WHEN o.input_tokens >= o.prev_input
            THEN o.input_tokens - o.prev_input
          ELSE o.input_tokens END AS fresh_input
      FROM hatch_cte_ordered o
      LEFT JOIN hatch_cte_plast pl ON pl.agent_id = o.agent_id
      LEFT JOIN hatch_cte_spawn sp ON sp.agent_id = o.agent_id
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
message is fresh input, a spawned child's first message counts the
portion repeating its parent's context at spawn as cache read, and a shrunk
context (compaction) counts as fresh. ``split_message`` below is the
same rule in Python; the SQL is its transcription for scale.

What is estimated, and the known bias
--------------------------------------
Every count here lands in ``estimated`` (following the Gemini
"(estimated)" model precedent) and ``exact`` stays all zeros: the runtime
table reports no cache split, so the fresh/cache division is inferred,
never measured. Output is measured per message but rides with its
invocation into ``estimated``, as the rollup does for estimated models.

The first-message bias, tightened 2026-12-08 (v3): a spawned subagent's
first message re-carries the parent's context. The evidence is decisive
-- a child's first input averages 3.03M tokens against a ~655-token
spawn brief (758 of 758 children larger than 1.25x their brief), so the
starting context is inherited, not written fresh. The parent's context
at spawn is the spawning turn's own input: the parent token row whose
``message_id`` is the spawn's ``parent_message_id`` (747 of 759
children). Where that row is missing, fall back to the parent's most
recent input before the spawn; where the parent left no row at all, the
child stays all fresh (6 parents never have any token row, 2 have rows
but no spawning-turn match). The v3 bound tightens both ways: the
spawning-turn input is usually larger than the most recent pre-spawn row
(352 of 462 -- v2 understated the inherited portion) and sometimes
smaller (110 of 462 -- the parent's context was compacted before
spawning, and v2 credited the pre-compaction peak the child never
inherited). The bound stays conservative: the child inherits the
spawning-turn context plus the spawn call itself, so the spawning-turn
input is still a lower bound on the inherited portion. ``fresh`` is
still an UPPER bound and ``cache_read`` a LOWER bound. Across the 48
days v3 moves a further 313,162,786 tokens fresh -> cache versus v2
(verified per day; Dec 7: cache 20,482,044 -> 38,718,439, fresh
458,725,522 -> 440,489,127).

What the table cannot do, stated plainly: root agents have no parent.
Dec 7's 585 first-messages are 557 root agents (``kind='root'``,
``parent_agent_id`` NULL) with no session predecessor in the table, so
their 387.3M tokens stay all-fresh. Checked and closed 2026-12-08: 0 of
the 557 have a parent link, 0 share a session (557 distinct
``root_session_id``s), ``agent.sessions`` carries no resume link, and
``prompt_floor_seq`` is empty on all 557 -- there is no signal anywhere
for what a root agent started with, so all-fresh is the floor, not a
gap. Do not quote these fresh numbers as billed fresh tokens -- they
are the contract's estimate, now with the parent-attributed portion
removed.

Re-export note (v3, 2026-12-08 evening): the live table no longer
contains 14 Dec 1 messages the v2 export saw (11,665,840 input, 66,932
output; their cache contribution nets to zero, consistent with all-fresh
first messages). Cause unknown; the live table is the source of truth
and the v3 totals reflect it. Also: the parent-last rule uses
``created_at <= spawn`` (not ``<``) -- a parent row stamped at the exact
spawn second counts, which moves 229,422 tokens on Nov 27 versus the
strict ``<`` reading.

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


def split_message(prev_input, input_tokens, parent_last=None,
                  spawn_turn_input=None):
    """Split one message's full-context input into (fresh, cache_read).

    First message of an agent: all fresh, unless the agent is a spawned
    child whose parent's context at spawn is known -- then the portion
    that repeats the parent's context is cache read (estimated):
    min(input, parent_context). The parent's context at spawn is the
    spawning turn's own input (the parent token row whose message_id is
    the spawn's parent_message_id); if that row is missing, fall back to
    the parent's most recent input before the spawn. Growth over the
    previous message: the growth is fresh, the repeated prefix is cache
    read. Shrunk context (compaction): the new context is fresh.
    """
    if prev_input is None:
        parent_context = (spawn_turn_input if spawn_turn_input is not None
                          else parent_last)
        if parent_context is None:
            return input_tokens, 0
        cache = min(input_tokens, parent_context)
        return input_tokens - cache, cache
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
