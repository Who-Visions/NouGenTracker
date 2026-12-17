"""Count exported visible Dot transcript tokens; never estimate runtime usage."""
import argparse
import json
import sys
from collections import Counter

VISIBLE = {"user", "assistant"}


def audit(document, encode):
    if not isinstance(document, list) or not document:
        raise ValueError("expected a nonempty list of history pages, newest to oldest")
    counts = Counter()
    seen = {}
    truncated = []
    identity = document[0].get("threadId") if isinstance(document[0], dict) else None
    if not isinstance(identity, str) or not identity:
        raise ValueError("history must identify one thread")
    for page in document:
        if not isinstance(page, dict) or page.get("threadId") != identity:
            raise ValueError("history pages must all belong to the same thread")
        if not isinstance(page.get("items"), list):
            raise ValueError("history page missing items")
        for item in page["items"]:
            if not isinstance(item, dict):
                raise ValueError("invalid history item")
            role = item.get("role")
            if role not in VISIBLE:
                continue
            item_id, text = item.get("id"), item.get("text")
            if not isinstance(item_id, str) or not item_id or not isinstance(text, str):
                raise ValueError("visible item missing ID or text")
            entry = (role, text, item.get("truncated") is True)
            if item_id in seen:
                if seen[item_id] != entry:
                    raise ValueError("conflicting duplicate history item")
                continue
            seen[item_id] = entry
            if entry[2]:
                truncated.append(item_id)
            counts[role] += len(encode(text))
    terminal_page = "nextCursor" in document[-1] and document[-1]["nextCursor"] is None
    return {
        "metric": "visible_transcript_text_tokens",
        "user_text_tokens": counts["user"],
        "assistant_text_tokens": counts["assistant"],
        "visible_text_tokens": sum(counts.values()),
        "unique_visible_items": len(seen),
        "terminal_page_present": terminal_page,
        "truncated_visible_items": len(truncated),
        "runtime_input_tokens": None,
        "runtime_input_status": "unmeasured",
        "cache_tokens": None,
    }


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--encoding", required=True, help="Explicit tiktoken encoding (e.g. o200k_base)")
    a = p.parse_args()
    try:
        import tiktoken
        encoder = tiktoken.get_encoding(a.encoding)
        report = audit(json.load(sys.stdin), encoder.encode_ordinary)
    except (ImportError, ValueError, OSError) as exc:
        print(f"Transcript not counted: {exc}", file=sys.stderr)
        return 1
    report["encoding"] = a.encoding
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
