# NouGen//Trckr

Per-turn token and cost tracking as an MCP connector, at **https://trckr.nougenai.com/mcp**.

Every model request a session makes (Claude, GPT, Gemini, OpenRouter lanes, local Ollama) is priced the way the provider bills it: per component (input, output, cache read, 5 minute and 1 hour cache writes), at the prompt-size tier the request fell in, on the dated schedule that applied that day. Prices come straight off each provider's own pricing page, and every price carries the page it was read from, when, and the snapshot hash of the bytes.

## Rules the code keeps

- **Never a guessed price.** A field a page does not publish is `n/a`. A model no page lists is `unpriced`, with the reason. A row that fails a sanity gate (output below input, cache read at or above input, a rate over $1,000/MTok) is refused, not repaired.
- **Deterministic pools.** Each provider has an ordered list of its own official URLs. The first that answers 200 with parseable rows wins. Same bytes + same parser version = same `snapshot_id`; re-reading an unchanged page only bumps `last_seen_at`.
- **Delta guard.** A rate that moves more than 50% between reads is held (shown, flagged, not billed) until a second read confirms it.
- **Exact money.** Rates scale to integer micro-dollars; cost is computed in nano-dollars with BigInt and rounded half-even once.
- **Free plans are shadow, not free work.** A turn sent with `plan: "meta-free"` (any plan ending in `free`) is stored as `shadow`: $0 billed, cost shown at list rate. `trckr_usage` splits `shadow_cost_usd` from `actual_cost_usd`.
- **No tokens, no price.** A turn that reports 0 tokens in every field is stored as `no_tokens` with no cost, so a lane whose hook is not reading usage shows up as a gap, not as $0.
- **Muse sends both ends of its cache read.** Meta reports input and output per turn but no cache figure, so every saved Muse turn must carry `cache_read_low_tokens` and `cache_read_high_tokens`. Low is what the turn chain proves was re-read: per agent, the smaller of this input and the previous one. High adds the context an agent inherited before its first turn. Both are parts of the whole input (`input_tokens + cache_read_tokens`), so `0 <= low <= high <= whole input`. A turn with one end, no ends or an impossible pair is refused with the reason. When the cache was measured, send the same number twice. No flat percentage.
- **The reader picks the end.** `trckr_usage` and `trckr_session` take `cache: "high"` (default, the headline) or `"low"`, and the signed-in board has a High / Low switch. Every total reports both hit rates and both costs. Cold (no-cache) cost is the same either way. Rows saved before the range have one figure and read the same in both; re-send one with both ends to correct it in place.
- **Local is $0, not unknown.** `provider: ollama | lmstudio | local | vllm | mlx` turns keep their tokens at $0, labeled self-hosted.

| Pool | Read from |
| --- | --- |
| Anthropic | `platform.claude.com/docs/en/about-claude/pricing.md`, then the page |
| OpenAI | `developers.openai.com/api/docs/pricing?latest-pricing=standard` (Markdown), then HTML hydration |
| Google Gemini | `ai.google.dev/gemini-api/docs/pricing.md.txt` (Standard tab) |
| Google Cloud (Gemini 3.7 Flash, 3.5 Flash, 2.5) | `cloud.google.com/model-garden/pricing`, Global Standard rates as read Dec 27 2026; used only when no live page lists the model |
| OpenRouter | `openrouter.ai/api/v1/models` |
| Meta (Muse Spark) | `dev.meta.ai/models/muse-spark`; when a plain fetch parses no cards, the card as read by a browser on Dec 4 2026 stands in, labeled `+pinned` with that read's date |

## Surfaces

| Path | What |
| --- | --- |
| `/mcp` | MCP, Streamable HTTP (JSON). OAuth 2.1 bearer. |
| `/.well-known/oauth-*`, `/register`, `/authorize`, `/token` | OAuth 2.1 with dynamic registration and PKCE S256, same shape as shards and Eye |
| `/` | Live board: price pools, price table, and (signed in) today's spend, the turn feed and per-day totals |
| `/connect` | Setup for Claude, Claude Code, ChatGPT, Codex, Gemini CLI, Cursor and the hook |
| `POST /v1/turns` | Hook ingest. `Authorization: Bearer trk_...` from `trckr_ingest_key`. One turn, an array, or `{turns:[...]}`. Idempotent on lane + `request_id`. |
| `GET /v1/prices` | The current pools as JSON |

Tools: `trckr_prices`, `trckr_price`, `trckr_turn_cost`, `trckr_record_turn`, `trckr_session`, `trckr_usage`, `trckr_pools`, `trckr_refresh`, `trckr_ingest_key`. The fleet's daily rollups stay on NouGenShards `tracker_daily` / `tracker_spend`; Trckr is the per-turn layer under them.

Google sign-in uses the fleet's shared Google client and returns to Trckr's own `https://trckr.nougenai.com/oauth/google/callback`, which must be listed as an authorized redirect URI on that client. Setting the `GOOGLE_REDIRECT_URI` var to Eye's callback instead makes Trckr send `state` prefixed `trckr~` so Eye relays the browser here (Who-Visions/nougeneye `CALLBACK_RELAYS`). Until `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set, sign-in pages say so (503) and the public price board still works.

The OAuth signing secret comes from `TRCKR_SIGNING_SECRET` when set. Otherwise the Worker mints 48 random bytes into D1 (`settings`, migration 0002) on first boot and keeps using them, so a cloud deploy needs no secret pasted by hand.

## Run it

```sh
cd workers/trckr
npm test                      # parsers on saved provider pages, engine, OAuth, MCP, hook
TRCKR_SEED_SAMPLE=1 npm run dev   # http://localhost:8787, D1 on node:sqlite, sign-in stubbed locally
```

## Deploy (named yes only)

Production deploys from the cloud through Cloudflare Workers Builds, with no machine of Dave's involved:

1. Cloudflare dashboard, Workers & Pages, Create, Import a repository: `Who-Visions/NouGenTracker`.
2. Worker name `nougen-trckr`, root directory `workers/trckr`, build command empty, deploy command `node deploy/cf_build.mjs`.
3. After the first build, Worker `nougen-trckr`, Settings, Variables and Secrets: add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` as secrets.

`deploy/cf_build.mjs` uses the token Workers Builds injects to find or create the `nougen-trckr` D1 database, check `wrangler.jsonc` pins it, apply migrations and `wrangler deploy` (the top level is production), which binds `trckr.nougenai.com` as a custom domain. Every push to the production branch redeploys. Roll back from the Worker's Deployments tab.

From a shell with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` exported, `npm run deploy:cloud` does the same thing. `deploy/deploy_prod.py` is the older Keymaker-node path with a built-in smoke test and rollback.

## Budgets: caps Trckr enforces

A session registers a dollar cap and stop rule at its start. Trckr prices its real token usage at list price and answers `ok`, `warn` or `over`. Dave's call on who hears what: the spending AI gets the warning first (at `warn_pct`, default 80, through its own check, so it can wrap up and write a handoff shard); only a session at its cap raises an alert to the coordinator; nobody pings the human at 80%.

Two watchers, one ledger:

| Side | Runs | Sees | Enforces with |
| --- | --- | --- | --- |
| Local, no cloud | `hooks/trckr_watch.py` from launchd or cron every minute, no model calls | Claude Code transcripts on that machine (`~/.claude/projects`), priced from the cached price board | signal files read by `hooks/trckr_budget_gate.py`: wrap-up note in the AI's context at the warning, every tool call denied at the cap |
| Cloud | this Worker, cron every 5 minutes, D1 `nougen-trckr` | only what is reported to it: per-turn rows (`trckr_record_turn`, the Stop hook, the local watcher pushing with `TRCKR_INGEST_KEY`) and cumulative session usage (`trckr_budget` with `usage`) | `trckr_budget` / `GET /v1/budget` answer `stop: true`; one `budget_over` POST per batch to `TRCKR_ALERT_URL` |

The cloud side cannot see a session that reports nothing. A cloud Claude session feeds it by calling `trckr_budget` each turn with its own cumulative usage; a provider-wide usage feed would need a provider admin usage key, which Trckr does not have.

```sh
python3 hooks/trckr_watch.py set <session_id> 8 --label "Trckr budgets" --stop-rule "write a handoff shard"
python3 hooks/trckr_watch.py set default 20      # every session without its own cap
python3 hooks/trckr_watch.py status
# cron: * * * * * /usr/bin/python3 ~/.claude/hooks/trckr_watch.py
```

## Claude Code hook

`hooks/trckr_stop_hook.py` (stdlib only) runs on Stop, reads new turns from the session transcript (one per `requestId`, with 5m and 1h cache writes split), and posts them. Needs `TRCKR_INGEST_KEY`; optional `TRCKR_LANE`, `TRCKR_URL`. It never blocks the session.

## Usage counts once

The same usage can arrive as live turns, as a backfilled daily (`<machine>-dailies-backfill`), or under two
lane names. Every 5 minutes `src/dedupe.js` looks at the days that changed and marks the extra copies in
`turns.duplicate_of`. Totals skip marked rows; nothing is deleted, and a mark flips when fuller data arrives.

- Each model of a machine's day counts from the live turns once they hold 99% of the daily's tokens for it, else
  from the daily. Antigravity always uses the daily.
- A mark is about a whole day of every lane, so narrower questions count differently. One lane counts everything
  it recorded. Part of a day counts live turns, since a daily has no time of day. A session and its budget leave
  out only copies the session holds itself.
- Two copies of one request can be stamped seconds apart, so a window edge that falls between them can miss it.
- `trckr_usage` says what it left out (`left_out`), what the all-lane total counts under another lane
  (`counted_elsewhere`), and which dailies a part day could not use (`untimed`).
- A lane that carries a machine's own usage but is not named `<machine>-claude-code`, `-codex` or `-agy` goes in
  the `TRCKR_LANE_MACHINES` variable, as JSON: `{"lane":"machine"}`.
- To undo: `UPDATE turns SET duplicate_of = NULL`, and take the pass out of `scheduled()`.

## Native Codex receipts and daily coverage gate

The local Tracker counts Codex's `token_count` events, but the Claude-only nightly
sweep did not forward them. Use the same sweep (no second ledger) with explicitly
configured machine and source. A local receipt is **measured tokens**, not a
provider invoice. Its derived `codex-rollout:` ID is repeatable but is not a
provider response ID. The existing Responses API adapter remains the preferred
route when true provider request IDs are available. Hosted ChatGPT/Dot runtimes
without an actual usage exporter remain **unmeasured**, not zero. Never infer
provider counters from visible conversation text.

Dry-run on the machine with authorized Codex logs (no ingestion):

```sh
python workers/trckr/hooks/trckr_nightly_sweep.py --hours 26 --dry-run \
  --codex-sessions "$HOME/.codex/sessions" --codex-lane blade1tb-codex
```

Each accepted native increment must reconcile both its cumulative snapshot and
last reported call, include the actual turn model, provider and timestamp,
and have valid nested cache and reasoning counters. Duplicate snapshots and
identical copies count once; malformed, multi-call, resume-prefix or missing
counter events are recorded as gaps. Only usage/time/model/session metadata is
sent, never transcript content. Reasoning stays inside output; cache reads are
subtracted from gross input. An exact server acknowledgment is required; a
plain HTTP 200 or wrong ID never proves acceptance.

**Cutover:** after reviewing the dry run and checking for overlapping writers,
choose a UTC boundary and one canonical machine lane. Do not backfill old
periods blindly: old rollups/alternate request IDs may describe the same usage.
Pass `--codex-not-before <reviewed ISO timestamp>` to enable writes, or configure
`TRCKR_CODEX_SESSIONS`, `TRCKR_CODEX_LANE`, `TRCKR_CODEX_NOT_BEFORE` in the
existing nightly scheduler environment. The current Claude path is unchanged
until a Codex source is configured. A failure leaves source logs untouched;
rerun the failed window after recovery (normal overlap is 26 hours).

For every closed Eastern day, query `trckr_usage` with `group_by: lane`, the
exact machine lane, and that day's offset-aware start/end; save the returned
JSON. Compare the actual local daily, not an estimated usage report:

```sh
python workers/trckr/hooks/trckr_daily_coverage.py \
  --daily dailies/blade1tb/2026-12-29.json --usage readback.json \
  --lane blade1tb-codex --source 'OpenAI Codex'
```

The audit compares disjoint input/cache/output buckets, folds local reasoning
back into gross output, reports missing sources/lanes and mismatches explicitly,
and refuses partial days or mismatched windows. It supports explicit Claude
Code, Codex, Antigravity and Gemini CLI machine lanes. A matching aggregate
is not proof of request-level parity: independently verify session readback
and stable receipt IDs before enabling a lane. Missing prices remain separate
from measured tokens. Daily auditing is read-only; schedule the readback using
an authorized tenant reader, not an ingest key. No live host registration,
production deploy, data replay or hosted Dot exporter is implied by this code.
