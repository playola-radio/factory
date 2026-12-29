# 003 — API contract

The factory calls no new endpoint.

## `POST /v1/factory/sync` (`changed` in content only; owned by the report server, marge-web for Playola; the factory's side is `docs/reporting.md`)

The shape is unchanged. Events gain one `type` value, `pr scored`, and artifacts one `kind`, `pr_score`.
The contract already allows them: a `type` is any text up to 60 characters and a `kind` up to 40 (`docs/reporting.md`), and marge-web stores both generically (phase 1 checked `isText(type, 60)` in its validator). Marge needs no change.

```json
{
  "id": "3e8c0b4a-91d2-4f6a-8b7e-5c4d3a2b1f00",
  "runId": "4024f323-aa95-42cb-a7d4-6922d9828dd3",
  "at": "2026-12-30T08:14:07.512Z",
  "repo": "playola-radio/playola",
  "design": "012-show-transitions",
  "pr": 1,
  "type": "pr scored",
  "artifactId": "3e8c0b4a-91d2-4f6a-8b7e-5c4d3a2b1f00"
}
```

```json
{
  "id": "3e8c0b4a-91d2-4f6a-8b7e-5c4d3a2b1f00",
  "kind": "pr_score",
  "at": "2026-12-30T08:14:07.512Z",
  "body": {
    "scorer": "env_friction",
    "scorerVersion": "1",
    "score": 0.2,
    "passed": false,
    "grader": "antigravity/gemini-4-neon-high",
    "instances": [
      { "signature": "playwright-cli-missing", "evidence": "playwright-cli not found", "toolCallsLost": 3, "fixLocation": "host", "fixHint": "Install playwright-cli on the factory Mac where the watcher's PATH can find it." }
    ]
  }
}
```

- `runId` is the PR's latest `pr merged` / `pr closed` event's, resolved as `lib/sync.ts` resolves older lines, so the event joins the build Marge already has. It never creates a build.
- One per PR per production `scorerVersion`. A later version sends another; a server keeps both and tells them apart by `scorerVersion`.
- `docs/reporting.md` adds `pr scored` to "Types today" under "The pull request", says it can arrive long after the PR merged and is not a build step, and documents the `pr_score` body.

## Commands

```text
factory score [--limit <n>] [--tier heavy|mid|light] [--replay --version <v>] [--config <path>]
```

- Grades up to `--limit` (default 10) eligible PRs not yet in `scores.jsonl` at the version, newest terminal event first (Design.md decisions 1, 7, 8).
- `--tier` defaults to `heavy`. `--config` defaults to `$FACTORY_HOME/watch.json` (to find trace folders, as `factory metrics` does).
- `--replay` needs `--version`, which must match `^[a-z0-9][a-z0-9._-]{0,31}$` and not `^\d+$`; `--version` without `--replay` is refused.
- Prints one line per PR (`graded <repo> <design> PR <n>: score <s>, <k> instances`, `skipped …: <why>`, `failed …: <why>`) and a last line (`graded X, failed Y, stopped: <why>` or `done`).
- Exit 0 when it finished, ran out of eligible PRs or yielded to a build; 1 after two failures in a row, on a bad flag, or on an invalid `known-signatures.json`.

```text
factory digest [--days <n>] [--version <v>] [--config <path>]
```

- `--days` default 30: PRs whose first `pr started` is in the `n` UTC days ending today. `--version` default `SCORER_VERSION`.
- Read-only, no model call, no lock. Prints plain text (Design.md decision 11). Exit 1 only on a bad flag or an invalid `known-signatures.json`.

## outside-voice (one call per PR)

```text
OUTSIDE_VOICE_PROVIDER=antigravity outside-voice --tier heavy --schema <factory>/schemas/score-env-friction.json -o <scratch>/answer.json -
```

- Spawned with `cwd` = a fresh `fs.mkdtempSync(path.join(os.tmpdir(), 'factory-score-'))`, in its own process group, the prompt on stdin. Read-only (no `--write`).
- Answer (`schemas/score-env-friction.json`):

```json
{ "instances": [ { "signature": "demo-db-stale-data", "evidence": "Error: stations not found: {\"withIntros\":null}", "toolCallsLost": 40, "fixLocation": "repo", "fixHint": "Refresh the demo database's spins and intros after restoring the production dump." } ] }
```

## Files read

| File | What is read |
|---|---|
| `$FACTORY_HOME/events.jsonl` | `repo`, `design`, `pr`, `type`, `at`, `runId` (resolved for old lines), to find eligible PRs and the `runId`. |
| `$FACTORY_HOME/watch.json` | Trace folders, as phase 1 (`traceFolderFor`). |
| `$FACTORY_HOME/runs/<basename>-<design>-build/traces/implement-pr-<n>.jsonl`, `gate-pr-<n>-round-<r>-fix.jsonl`, `review-pr-<n>-round-<r>.jsonl` | Streamed: `assistant` `tool_use` and `text` blocks, `user` `tool_result` blocks (`content`, `is_error`, `tool_use_id`), `parent_tool_use_id`, `system`/`task_notification` (`status`, `summary`), `result` (`structured_output.status`, `.blockers`). Never the top-level `tool_use_result`. |
| `known-signatures.json` (factory repo) | Every entry, validated as phase 1 does. |
| `${XDG_STATE_HOME:-~/.local/state}/outside-voice/runs.jsonl` | The row whose `dir` is the call's scratch folder: `provider`, `model`. |
| `$FACTORY_HOME/worktrees/*/build.pid` | Whether a live process holds any (`lockHeld`). |
| `$FACTORY_HOME/scores.jsonl` | Every line, for the ledger and the digest. |

## launchd

`deploy/com.playola.factory-score.plist.template`: label `com.playola.factory-score`, `StartCalendarInterval` `Hour 2 Minute 0` (every day), no `RunAtLoad`, `FACTORY_HOME` set, runs `/bin/bash __REPO_DIR__/deploy/run-score.sh`, stdout and stderr to `__FACTORY_HOME__/score.log`.
`deploy/run-score.sh` sources `$FACTORY_HOME/env` only, then `exec node "$REPO_DIR/bin/factory.ts" score`.
`deploy/install-launchd.sh [label …]` and `uninstall-launchd.sh [label …]`: with labels, only those (each must be one of the known labels, else exit 1 naming it); with none, all, as today.
