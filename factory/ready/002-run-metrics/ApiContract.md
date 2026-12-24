# 002 — API contract

The factory calls no new endpoint.

**`POST /v1/factory/sync`** (`changed`, owned by the report server, marge-web for Playola; the factory's side is in `docs/reporting.md`):
- The shape is unchanged.
- Events gain one `type` value: `git push failed`. It carries the usual fields (`id`, `runId`, `at`, `repo`, `design`, `pr` when known) and no `artifactId`.
- The contract already says to accept types the server does not know, and marge-web's validator does (`isText(type, 60)` in `server/src/lib/factorySync/factorySync.lib.ts` at marge-web `9eaa861`).
- Marge needs no change.

```json
{
  "id": "5b0c1e2a-7d44-4c1b-9a0e-2f6d8c3b1a90",
  "runId": "20ee59a1-3c2b-4f7e-8d6a-1b2c3d4e5f60",
  "at": "2026-12-14T18:02:11.204Z",
  "repo": "playola-radio/playola",
  "design": "006-resume-sizes-running-scores",
  "pr": 2,
  "type": "git push failed"
}
```

`docs/reporting.md` adds it to "Types today", under "The pull request".

## Files `factory metrics` reads

All are read-only. It writes nothing.

### `known-signatures.json` (factory repo root): new

```json
[
  {
    "id": "playwright-cli-missing",
    "pattern": "playwright-cli not found",
    "fixLocation": "host",
    "fix": "Install playwright-cli on the factory Mac where the watcher's PATH can find it."
  }
]
```

| Key | Type | Rule |
|---|---|---|
| `id` | string | `^[a-z][a-z0-9-]{1,59}$`, unique in the file |
| `pattern` | string | A JavaScript regular expression source that compiles with `new RegExp(pattern)`. It is matched against each tool result's text in a Claude step trace. |
| `fixLocation` | `"host"`, `"repo"` or `"factory"` | Where the fix belongs |
| `fix` | string, 1–200 characters | One line: what to do |

Any other key, or a broken rule, stops the command with exit 1 and a message naming the entry's position and `id`.

### Already on disk, unchanged

| File | What is read |
|---|---|
| `$FACTORY_HOME/events.jsonl` | Every line: `repo`, `design`, `pr`, `type`, `at`. |
| `$FACTORY_HOME/watch.json` | `repos[].path`, to map each repo to its clone's folder name. |
| `$FACTORY_HOME/runs/<basename>-<design>-build/traces/implement-pr-<n>.jsonl`, `gate-pr-<n>-round-<r>-fix.jsonl`, `review-pr-<n>-round-<r>.jsonl` | Tool-result text (`"type":"user"` lines, `message.content[].type == "tool_result"`), and every `"type":"result"` line's `duration_ms`, `num_turns`, `total_cost_usd` and, for gate fixes, `structured_output.dispositions[].action`. |
| `$FACTORY_HOME/runs/<basename>-<design>-build/traces/gate-pr-<n>-round-<r>-*.last-message.json` | Only the file names, to count gate rounds. |
| `${XDG_STATE_HOME:-~/.local/state}/outside-voice/runs.jsonl` | `dir`, `seconds`, `ok`. The rows that count are those whose `dir` is `$FACTORY_HOME/worktrees/<owner>__<name>/factory__<design>__pr-<n>`. |

A line that is not JSON, or a trace that is missing, is skipped, never fatal.

## Command

```text
factory metrics [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--config <path>]
```

- `--since` and `--until` are UTC dates, both inclusive. The default is the 30 days ending today.
- `--config` defaults to `$FACTORY_HOME/watch.json`. Without the file, every repo falls back to its GitHub name.
- It prints a plain-text report to stdout and exits 0, or exits 1 on an invalid `known-signatures.json` or a bad date.
