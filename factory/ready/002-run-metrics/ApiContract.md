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

PR 2 adds a second event type, `metrics report`, and the contract's second artifact kind, `metrics_report`. One is recorded per published week:

```json
{
  "id": "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
  "runId": "6f0e1d2c-3b4a-4958-8776-655443322110",
  "at": "2026-12-28T14:00:03.120Z",
  "repo": "playola-radio/factory",
  "design": "weekly-metrics",
  "type": "metrics report",
  "artifactId": "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f"
}
```

```json
{
  "id": "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
  "kind": "metrics_report",
  "at": "2026-12-28T14:00:03.120Z",
  "body": { "since": "2026-12-21", "until": "2026-12-27", "text": "factory metrics: PRs first started 2026-12-21 to 2026-12-27 …" }
}
```

- `repo` is the factory's own repo (the GitHub name of the checkout `bin/factory.ts` runs from).
- `design` is always `weekly-metrics`.
- `runId` is `derivedUuid("metrics report\n<since>\n<until>")`, so every report of a window shares it.
- `docs/reporting.md` documents both and says a server should not show them as a build.
- marge-web stores both unchanged today. Its own design adds the page and skips this type in its build history.

## Files `factory metrics` reads

All are read-only. It writes nothing, except `--publish` (PR 2).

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
| `pattern` | string | A JavaScript regular expression source that compiles with `new RegExp(pattern)`. It is matched against the output of each `Bash` call in a Claude step trace whose command names none of `factory/ready/`, `factory/done/`, `known-signatures.json` or `docs/run-scoring-roadmap.md`. |
| `fixLocation` | `"host"`, `"repo"` or `"factory"` | Where the fix belongs |
| `fix` | string, 1–200 characters | One line: what to do |

Any other key, or a broken rule, stops the command with exit 1 and a message naming the entry's position and `id`.

### Already on disk, unchanged

| File | What is read |
|---|---|
| `$FACTORY_HOME/events.jsonl` | Every line: `repo`, `design`, `pr`, `type`, `at`. |
| `$FACTORY_HOME/watch.json` | `repos[].path`, to map each repo to its clone's folder name. |
| `$FACTORY_HOME/runs/<basename>-<design>-build/traces/implement-pr-<n>.jsonl`, `gate-pr-<n>-round-<r>-fix.jsonl`, `review-pr-<n>-round-<r>.jsonl` | `tool_use` blocks (`id`, `name`, `input.command`) and the text of the `tool_result` blocks answering `Bash` calls (`"type":"user"` lines, `message.content[].type == "tool_result"`, joined on `tool_use_id`), and every `"type":"result"` line's `duration_ms`, `num_turns`, `total_cost_usd` and, for gate fixes, `structured_output.dispositions[].action`. |
| `$FACTORY_HOME/runs/<basename>-<design>-build/traces/gate-pr-<n>-round-<r>-*.last-message.json` | Only the file names, to count gate rounds. |
| `${XDG_STATE_HOME:-~/.local/state}/outside-voice/runs.jsonl` | `dir`, `seconds`, `ok`. The rows that count are those whose `dir` is `$FACTORY_HOME/worktrees/<owner>__<name>/factory__<design>__pr-<n>`. |

A line that is not JSON, or a trace that is missing, is skipped, never fatal.

## Command

```text
factory metrics [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--config <path>] [--publish]
```

- `--since` and `--until` are UTC dates, both inclusive. The default is the 30 days ending today.
- `--config` defaults to `$FACTORY_HOME/watch.json`. Without the file, every repo falls back to its GitHub name.
- It prints a plain-text report to stdout and exits 0, or exits 1 on an invalid `known-signatures.json` or a bad date.
- `--publish` (PR 2):
  - With no dates, it uses the 7 UTC days ending yesterday.
  - It does the GitHub calls below, then records the event.
  - When that window's `metrics report` is already in `events.jsonl`, it prints `already published` and exits 0.
  - A failed GitHub call exits 1 and records nothing.

## GitHub (PR 2), as the bot account from `settings.json`, with `GH_TOKEN` from `gh auth token --user <bot>`

| Call | When |
|---|---|
| `gh issue list -R <factory repo> --label factory-weekly-metrics --state open --json number --limit 1` | Every publish. |
| `gh label create factory-weekly-metrics -R <factory repo> --color 0E8A16 --description "Weekly factory metrics report"` (an existing label is fine) | No open issue was found. |
| `gh issue create -R <factory repo> --title "Weekly run metrics" --label factory-weekly-metrics --body "The factory comments last week's factory metrics report here every Monday. Run history: Marge."` | No open issue was found. |
| `gh issue comment <number> -R <factory repo> --body-file -` | Every publish. |

Comment body:

````markdown
**2026-12-21 to 2026-12-27:** clean runs 3 of 9 (33%) · 8 PRs merged · top friction: zsh-unquoted-glob (5 PRs), playwright-cli-missing (2), long-tmpdir-socket (1)

<details><summary>Full report</summary>

```text
<the report factory metrics prints for that window>
```

</details>
````
