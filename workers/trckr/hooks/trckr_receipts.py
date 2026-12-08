"""Built vs burned: discover what a Claude Code session built from its own transcript.

Pattern-based, no model calls. Only tool results are scanned (never what the assistant wrote), and
each result is read next to the tool call that produced it, so a merge receipt needs a merge call,
a push receipt a git push, a deploy receipt a deploy. Found receipts are POSTed to /v1/receipts,
which is idempotent (owner + session + kind + ref), so re-sending is harmless.

Kinds found:
  pr_merged  `gh api .../pulls/N/merge` JSON ("merged": true + sha), or `gh pr merge` output
  commit     a `git push` that moved a branch (old..new sha), or a new branch whose commit was seen
  shard      the id a shards_capture tool call returned
  deploy     wrangler "Current Version ID", a Vercel dpl_ id, a Cloud Run revision, a deploy_id field

Never raises into the caller: discover() and post_receipts() swallow their own errors.
"""
import json
import re
import urllib.request

SHA = r"[0-9a-f]{7,40}"
MERGED_JSON = re.compile(r'"merged"\s*:\s*true')
MERGE_SHA = re.compile(r'"sha"\s*:\s*"([0-9a-f]{40})"')
PULL_NO = re.compile(r"repos/([\w.-]+/[\w.-]+)/pulls/(\d+)/merge")
GH_MERGED = re.compile(r"Merged pull request ([\w.-]+/[\w.-]+#\d+|#\d+)")
PUSH_RANGE = re.compile(rf"^\s*[+ ]?\s*({SHA})\.\.\.?({SHA})\s+(\S+)\s+->\s+(\S+)", re.M)
PUSH_NEW = re.compile(r"^\s*\*\s+\[new branch\]\s+(\S+)\s+->\s+(\S+)", re.M)
COMMIT_LINE = re.compile(rf"^\[([^\s\]]+)(?: \(root-commit\))? ({SHA})\] (.+)$", re.M)
PUSH_REMOTE = re.compile(r"^To (\S+)", re.M)
SHARD_ID = re.compile(r'"(?:shard_id|id)"\s*:\s*"([^"]{4,120})"|\bshard[ _]id[:=]\s*([\w:.-]{4,120})', re.I)
DEPLOY_IDS = [
    re.compile(r"Current Version ID:\s*([0-9a-f-]{36})"),
    re.compile(r"\b(dpl_[A-Za-z0-9]{10,})\b"),
    re.compile(r"Revision \[([\w.-]+)\] has been deployed"),
    re.compile(r'"deploy(?:ment)?_id"\s*:\s*"([^"]{4,120})"'),
]


def _text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(_text(c.get("text") if isinstance(c, dict) else c) for c in content)
    if isinstance(content, dict):
        return _text(content.get("text") or json.dumps(content))
    return ""


def _blocks(row):
    c = (row.get("message") or {}).get("content")
    return c if isinstance(c, list) else []


def _call_text(use):
    """What a tool call did, as text: its name plus its input (a Bash command, MCP args)."""
    inp = use.get("input") or {}
    cmd = inp.get("command") if isinstance(inp, dict) else None
    return f"{use.get('name', '')} {cmd if isinstance(cmd, str) else json.dumps(inp)}"


MAX_COMMITS = 50  # branch -> (sha, subject) kept between runs; only the newest matter


def discover(rows, session_id, uses=None, commits=None):
    """Receipts in parsed transcript rows. `uses` maps tool_use_id to call text across calls, so a
    result whose call sits in an earlier slice of the file is still matched to it. `commits` maps
    branch to (sha, subject) the same way, so a commit in one turn and its new-branch push in a
    later turn (a later hook run) still yield the commit receipt. Both are updated in place."""
    uses = {} if uses is None else uses
    commits = {} if commits is None else commits
    found = {}

    def add(kind, ref, title, at):
        found.setdefault((kind, ref), {"session_id": session_id, "kind": kind, "ref": ref, "title": title, "at": at})

    try:
        for row in rows:
            for b in _blocks(row):
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_use" and b.get("id"):
                    uses[b["id"]] = _call_text(b)
                if b.get("type") != "tool_result" or b.get("is_error"):
                    continue
                call = uses.get(b.get("tool_use_id"), "")
                text = _text(b.get("content"))
                at = row.get("timestamp")
                _scan(call, text, at, add, commits)
    except Exception:  # noqa: BLE001 - discovery must never break the hook
        pass
    for branch in list(commits)[:-MAX_COMMITS]:
        commits.pop(branch, None)
    return list(found.values())


def _scan(call, text, at, add, commits):
    known = bool(call)
    low = call.lower()
    # Merged PR: gh api PUT .../pulls/N/merge answers {"sha": ..., "merged": true, ...}.
    if MERGED_JSON.search(text) and (not known or "merge" in low):
        sha = MERGE_SHA.search(text)
        if sha:
            pr = PULL_NO.search(call)
            add("pr_merged", sha.group(1), f"{pr.group(1)}#{pr.group(2)}" if pr else None, at)
    if not known or "merge" in low:
        for m in GH_MERGED.finditer(text):
            add("pr_merged", m.group(1), m.group(0), at)
    # Commits made in this result, remembered so a first push of a new branch can name its sha.
    for m in COMMIT_LINE.finditer(text):
        commits.pop(m.group(1), None)
        commits[m.group(1)] = (m.group(2), m.group(3))
    if not known or "git push" in low or "git_push" in low:
        remote = PUSH_REMOTE.search(text)
        where = remote.group(1) if remote else None
        for m in PUSH_RANGE.finditer(text):
            add("commit", m.group(2), f"{m.group(4)}{f' on {where}' if where else ''}", at)
        for m in PUSH_NEW.finditer(text):
            seen = commits.get(m.group(1))
            if seen:
                add("commit", seen[0], f"{m.group(2)}: {seen[1][:120]}", at)
    if "shards_capture" in low:
        m = SHARD_ID.search(text)
        if m:
            add("shard", m.group(1) or m.group(2), None, at)
    if not known or "deploy" in low:
        for rx in DEPLOY_IDS:
            for m in rx.finditer(text):
                add("deploy", m.group(1), None, at)


def post_receipts(url, key, receipts, timeout):
    """POST receipts to /v1/receipts. Returns True when the server took the batch."""
    req = urllib.request.Request(
        url,
        data=json.dumps({"receipts": receipts}).encode(),
        headers={"authorization": f"Bearer {key}", "content-type": "application/json", "user-agent": "trckr-stop-hook/2"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return 200 <= resp.status < 300
