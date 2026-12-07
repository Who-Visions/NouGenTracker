# NouGen Trckr (Chrome extension)

Track your AI spend. A free Chrome extension that finds your AI chat sessions on its own and shows
what each one costs, per turn, session, minute, hour, day, week, month and year, with the cache rate.

- **Sites:** claude.ai, chatgpt.com, gemini.google.com.
- **Prices:** pulled at runtime from Trckr's public feed, `GET https://trckr.nougenai.com/v1/prices`
  (no key, CORS open). Trckr reads each provider's own pricing page every 30 minutes. Nothing in
  this extension hard-codes a price or a model list.
- **Your data:** numbers only, kept in the browser (`chrome.storage.local`). Each row is a timestamp,
  site, session id, model, token counts, cost, and the price page and read time it was priced from.
  Message text is read in memory to count tokens and dropped. Nothing leaves the browser unless you
  switch on **Sync to my NouGen** and paste a Trckr ingest key.
- **No account.** Install and it works.

## Load it

1. Open `chrome://extensions` and switch on **Developer mode**.
2. **Load unpacked** and pick this `extension` folder.
3. Open Claude, ChatGPT or Gemini and chat. The overlay sits bottom right; the toolbar popup holds
   the roll-ups, CSV export and settings.

Web Store build: `npm run pack` writes `dist/nougen-trckr-<version>.zip` with only the files the
manifest loads.

## Exact vs estimated

| Figure | Basis |
| --- | --- |
| Price per million tokens, tiers, dated changes | Exact, from the provider's page via Trckr, with source URL and read time |
| Money math | Exact: integer nano-dollars, half-even rounding, same code path as the Trckr worker (tests check it to the nano-dollar) |
| Model | Read from the page's model picker, matched to Trckr's list by id, then display name, then a version-locked word match. A label with no version ("Fast") stays unpriced, never guessed |
| Tokens | **Estimated.** These consumer pages publish no usage. Fixed rule: CJK characters count 1 each, other text `ceil(chars / 4)` |
| Cache rate | **Estimated.** Each turn re-sends the conversation: earlier messages are a cache read if the last reply came within the cache life (default 5 minutes, settable), else the whole prompt is written again |
| Roll-ups | Exact sums of the stored per-turn rows, bucketed by the browser's time zone (ISO weeks) |

Replies already on a page when you first open a conversation count toward that session's overlay
but not toward the time roll-ups, since their time is unknown.

## Test

```
npm test                    # pricing parity with the Trckr worker, cache model, roll-ups, manifest, zip
npm i --no-save jsdom && npm test   # adds the DOM tests: site discovery and "no chat text stored"
```
