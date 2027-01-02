# Desktop ticker

An always-on-top ticker in the lower right corner: time, tokens and spend for this computer's Claude Code and
Antigravity sessions, priced from `trckr.nougenai.com/v1/prices`. Windows.

```powershell
npm install
.\start.cmd                 # run it now
.\install-startup.ps1       # run it at every sign-in (undo: -Remove)
npm test
```

- **Follows you:** the bottom ticker goes to the session you last typed in. Pick one in the title menu to pin it.
- **Pulses:** gold when it moves, purple when that session saves a shard, red when it relays.
- **Other computers:** put SSH host names in `feeds.json`, for example `["laptop"]`. Only session titles, reply
  ids, model names, times and token counts come back; no conversation text leaves the host. Each host needs
  key-based SSH and Node.
- Antigravity prompts do not count as typing: its logs do not separate a person from an agent.
