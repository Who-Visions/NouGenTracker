"""Read one fresh codex exec --json run from stdin; emit gross input, not a bill."""
import argparse
import json
import sys


def read_close(lines):
    run_id = None
    usage = None
    for line in lines:
        event = json.loads(line)
        if not isinstance(event, dict):
            raise ValueError("invalid Codex event")
        kind = event.get("type")
        if kind in {"turn.failed", "error"}:
            raise ValueError("runner reported failure; no complete usage receipt")
        if kind == "thread.started":
            if run_id is not None or not isinstance(event.get("thread_id"), str) or not event["thread_id"]:
                raise ValueError("expected one fresh Codex thread")
            run_id = event["thread_id"]
        if kind == "turn.completed":
            if run_id is None or usage is not None:
                raise ValueError("expected one completed turn in a fresh thread")
            usage = event.get("usage")
            if not isinstance(usage, dict):
                raise ValueError("completed turn did not report usage")
    if run_id is None or usage is None:
        raise ValueError("no complete Codex close receipt")
    gross = usage.get("input_tokens")
    if type(gross) is not int or gross <= 0:
        raise ValueError("no measured positive gross input")
    return {"run_id": run_id, "source": "codex-exec-stdout", "scope": "one fresh turn",
            "total_input_tokens": gross, "trckr_ingested": False}


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    try:
        print(json.dumps(read_close(sys.stdin)))
    except ValueError as exc:
        print(f"Codex run unmeasured: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
