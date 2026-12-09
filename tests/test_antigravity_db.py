"""Exact Antigravity usage read from conversations/*.db."""
import sqlite3

import token_tracker as tt


def varint(n):
    out = bytearray()
    while True:
        byte, n = n & 127, n >> 7
        out.append(byte | (128 if n else 0))
        if not n:
            return bytes(out)


def num(field, value):
    return varint(field << 3) + varint(value)


def msg(field, body):
    return varint(field << 3 | 2) + varint(len(body)) + body


def step(when, enum, it, ot, cr, nanos=0):
    return msg(1, num(1, when) + num(2, nanos)) + msg(9, num(1, enum) + num(2, it) + num(3, ot) + num(5, cr))


def make_db(path, steps, gens=()):
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE steps (idx integer primary key, metadata blob)")
    conn.execute("CREATE TABLE gen_metadata (idx integer primary key, data blob)")
    conn.executemany("INSERT INTO steps VALUES (?, ?)", enumerate(steps))
    conn.executemany("INSERT INTO gen_metadata VALUES (?, ?)", enumerate(gens))
    conn.commit()
    conn.close()


def test_counts_each_call_once_and_covers_every_cascade_with_usage(tmp_path):
    one = step(1_790_000_000, 7, 100, 20, 900)
    two = step(1_790_000_060, 7, 5, 6, 1000)
    gen = msg(1, msg(4, num(1, 7)) + msg(19, b"gemini-3.7-flash"))
    make_db(tmp_path / "a" / "aaa.db", [one, two, None, b"\xff\xff"], [gen])
    make_db(tmp_path / "b" / "copy.db", [one])
    make_db(tmp_path / "b" / "empty.db", [msg(1, num(1, 1_790_000_000))])
    (tmp_path / "b" / "broken.db").write_bytes(b"not a database")

    calls, covered = tt.read_antigravity_dbs([str(tmp_path / "a"), str(tmp_path / "b"), str(tmp_path / "gone")])

    assert [(c["input_tokens"], c["output_tokens"], c["cache_read"]) for c in calls] == [(100, 20, 900), (5, 6, 1000)]
    assert {c["model"] for c in calls} == {"gemini-3.7-flash"}
    assert covered == {"aaa", "copy"}


def test_identical_calls_in_the_same_second_are_both_counted(tmp_path):
    first = step(1_790_000_000, 7, 100, 20, 900, nanos=1)
    second = step(1_790_000_000, 7, 100, 20, 900, nanos=2)
    make_db(tmp_path / "aaa.db", [first, second])
    make_db(tmp_path / "copy.db", [first, second])

    calls, _ = tt.read_antigravity_dbs([str(tmp_path)])

    assert len(calls) == 2
