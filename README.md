# dsh-session-compact

DSH session-log slimming: on open, rewrite a long session log down to the
conversation that is still visible, so opening it stays fast.

## What it does

DeepSeek Harness stores every session as an append-only event log. Long
sessions accumulate hundreds of MB of tool traffic, streaming fragments and
replay data that the UI never shows again. Opening such a session reads all of
it into memory.

This plugin hooks `sessionPersistence.loadStored` (the open entry point) and,
when a log is larger than `minKB`, rewrites it:

- keeps the **surface** (the events still visible: user/assistant messages,
  tool results) and the **turn/step skeleton** (`turn/start`, `step/start`,
  `step/end`, `turn/end`) so the session statistics stay intact;
- keeps the **session knobs** (`permission/preset`, `sandbox/mode`,
  `approval/policy`, `model/selection`) so a resumed session does not fall back
  to default permissions or model;
- keeps every `tool/result` that answers a `tool_calls` block — dropping them
  makes the next turn fail with `400 insufficient tool messages`;
- archives the original log as `<log>.orig-slim`, so nothing is lost and a
  rollback is a file rename.

It never modifies DSH itself.

## Verified

Sandbox run on a real session: **210 KB -> 21 KB**, 54 events, human-message
SHA unchanged, `tool_call`/`tool/result` pairing 24/24, permission knobs
preserved, DSH loads the result normally.

> Note: DSH's own compaction already replaces older turn/step events, so a
> long session's on-screen turn count can shrink after slimming. The original
> log keeps the full picture.

## Install

```yaml
# profile's cordis.patch.yml, under the insert list
- id: dsh-session-compact
  name: 'file:///path/to/dsh-session-compact/index.js'
  config:
    enabled: true
    minKB: 100          # only slim logs bigger than this
    logFile: ''         # optional debug log path
```

Restart DSH after adding it. No dependency on `@deepseek-ai` packages: the two
internal modules it needs are resolved from the running DSH installation at
call time.

## Safety

- Any failure falls back to the untouched log; opening is never blocked.
- If the rewritten log is not smaller (>= 90% of the original), it is discarded.
- `rollback-all.ps1` restores the session and removes the plugin entry.
- `backup-session.ps1` copies the current largest session to a backup folder.

## License

MIT
