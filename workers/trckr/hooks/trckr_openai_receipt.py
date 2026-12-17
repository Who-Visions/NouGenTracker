"""Forward one measured OpenAI Responses API receipt to Trckr.

Feed completed response objects (for streaming, the response inside
response.completed). Hosted ChatGPT workers need a runtime exporter first;
the response transcript alone is not an input to this bridge.
Default: validate and print the usage-only record. --send opts into ingest.
"""
import argparse
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.request

INGEST = "https://trckr.nougenai.com/v1/turns"


def counter(record, field):
    value = record.get(field)
    if type(value) is not int or value < 0:
        raise ValueError(f"missing or invalid measured counter: {field}")
    return value


def make_turn(receipt, *, lane, session_id):
    if not isinstance(receipt, dict):
        raise ValueError("a provider response object is required")
    if receipt.get("type") == "response.completed":
        receipt = receipt.get("response")
    if not isinstance(receipt, dict) or receipt.get("status") != "completed":
        raise ValueError("expected a completed OpenAI response")
    request_id, model = receipt.get("id"), receipt.get("model")
    if not all(isinstance(s, str) and s.strip() for s in (request_id, model, lane, session_id)):
        raise ValueError("response ID, actual model, lane and session are required")
    if not request_id.startswith("resp_"):
        raise ValueError("expected a provider Responses API ID")
    usage = receipt.get("usage")
    if not isinstance(usage, dict):
        raise ValueError("unmeasured: no provider usage receipt")
    detail = usage.get("input_tokens_details")
    if not isinstance(detail, dict):
        raise ValueError("unmeasured: no cache breakdown")
    cached = counter(detail, "cached_tokens")
    total_input = counter(usage, "input_tokens")
    output = counter(usage, "output_tokens")
    if cached > total_input:
        raise ValueError("cached input exceeds total input")
    if "total_tokens" in usage and counter(usage, "total_tokens") != total_input + output:
        raise ValueError("provider token totals do not reconcile")
    if total_input + output == 0:
        raise ValueError("unmeasured: empty provider usage")
    at = dt.datetime.fromtimestamp(counter(receipt, "created_at"), dt.timezone.utc)
    turn = {
        "request_id": request_id, "model": model, "provider": "openai",
        "client": "openai-responses", "lane": lane, "session_id": session_id,
        "at": at.isoformat(), "input_tokens": total_input - cached,
        "cache_read_tokens": cached, "output_tokens": output,
    }
    out_detail = usage.get("output_tokens_details")
    if isinstance(out_detail, dict) and "reasoning_tokens" in out_detail:
        reasoning = counter(out_detail, "reasoning_tokens")
        if reasoning > output:
            raise ValueError("reasoning tokens exceed output")
        turn["reasoning_tokens"] = reasoning
    return turn


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def ingest(turn, key):
    req = urllib.request.Request(
        INGEST, json.dumps({"turns": [turn]}).encode(), method="POST",
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=15) as resp:
        receipt = json.load(resp)
    rows = receipt.get("turns") if isinstance(receipt, dict) else None
    if not isinstance(rows, list) or not any(
        isinstance(row, dict) and row.get("ok") is True
        and row.get("request_id") == turn["request_id"] for row in rows
    ):
        raise ValueError("Trckr did not acknowledge this request ID")
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lane", required=True)
    parser.add_argument("--session-id", required=True)
    parser.add_argument("--send", action="store_true")
    args = parser.parse_args()
    try:
        turn = make_turn(json.load(sys.stdin), lane=args.lane, session_id=args.session_id)
        if args.send:
            key = os.getenv("TRCKR_INGEST_KEY")
            if not key:
                raise ValueError("missing TRCKR_INGEST_KEY")
            ingest(turn, key)
            print(json.dumps({"accepted": True, "request_id": turn["request_id"],
                              "lane": turn["lane"], "readback_verified": False}))
        else:
            print(json.dumps(turn))
    except urllib.error.HTTPError as exc:
        print(f"Trckr HTTP {exc.code}; do not count as verified", file=sys.stderr)
        return 1
    except (ValueError, OverflowError, OSError) as exc:
        print(f"Receipt not verified: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
